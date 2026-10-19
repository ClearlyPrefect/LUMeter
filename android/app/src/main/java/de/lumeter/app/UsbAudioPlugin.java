package de.lumeter.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.WindowManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;

/**
 * Native Audioaufnahme fuer LuMeter.
 *
 * Warum nativ: Chrome auf Android waehlt Eingaenge ueber das Telefonie-Routing
 * und faellt bei USB-Interfaces still auf das interne Mikrofon zurueck. Ausserdem
 * erfaehrt der Browser weder Kanalzahl noch Kanalbelegung eines USB-Geraets.
 *
 * Dieses Plugin
 *  - listet alle Eingangsgeraete mit Typ, Kanalzahlen und Abtastraten,
 *  - oeffnet das gewaehlte Geraet fest per setPreferredDevice,
 *  - nimmt alle Kanaele des Geraets per Kanal-Index-Maske auf und reicht das
 *    gewaehlte Kanalpaar als Float32 (little endian, interleaved) an JS weiter,
 *  - meldet, welches Geraet Android tatsaechlich verwendet (getRoutedDevice).
 *
 * Die Messung selbst (K-Weighting, Gating, True Peak) bleibt im JS-Code, damit
 * Web-App und Android-App identisch messen.
 */
@CapacitorPlugin(
    name = "UsbAudio",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class UsbAudioPlugin extends Plugin {

    private static final int SEND_INTERVAL_MS = 50;
    private static final int MAX_INDEX_CHANNELS = 24; // Grenze von AudioFormat

    private AudioManager audioManager;
    private AudioDeviceCallback deviceCallback;

    private volatile boolean running = false;
    private AudioRecord record;
    private Thread captureThread;

    // --- Lebenszyklus --------------------------------------------------------

    @Override
    public void load() {
        audioManager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        deviceCallback = new AudioDeviceCallback() {
            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
                notifyListeners("devicesChanged", new JSObject());
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
                notifyListeners("devicesChanged", new JSObject());
            }
        };
        audioManager.registerAudioDeviceCallback(deviceCallback, new Handler(Looper.getMainLooper()));
    }

    @Override
    protected void handleOnDestroy() {
        stopCapture();
        if (audioManager != null && deviceCallback != null) {
            audioManager.unregisterAudioDeviceCallback(deviceCallback);
        }
    }

    // --- Geraeteliste --------------------------------------------------------

    @PluginMethod
    public void listInputs(PluginCall call) {
        JSArray list = new JSArray();
        for (AudioDeviceInfo d : audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            list.put(describe(d));
        }
        JSObject ret = new JSObject();
        ret.put("devices", list);
        ret.put("unprocessedSupported", unprocessedSupported());
        ret.put("sdk", Build.VERSION.SDK_INT);
        ret.put("model", Build.MANUFACTURER + " " + Build.MODEL);
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            ret.put("appVersionName", pi.versionName);
            ret.put("appVersionCode", Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? (int) pi.getLongVersionCode() : pi.versionCode);
        } catch (PackageManager.NameNotFoundException ignored) { }
        call.resolve(ret);
    }

    private JSObject describe(AudioDeviceInfo d) {
        JSObject o = new JSObject();
        o.put("id", d.getId());
        o.put("type", d.getType());
        o.put("typeName", typeName(d.getType()));
        o.put("productName", String.valueOf(d.getProductName()));
        o.put("isUsb", isUsb(d.getType()));
        o.put("isBuiltin", d.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC);
        o.put("channelCounts", toArray(d.getChannelCounts()));
        o.put("channelIndexMasks", toArray(d.getChannelIndexMasks()));
        o.put("sampleRates", toArray(d.getSampleRates()));
        o.put("maxChannels", maxChannels(d));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            o.put("address", d.getAddress());
        }
        return o;
    }

    // --- Start / Stopp -------------------------------------------------------

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "onMicPermission");
            return;
        }
        startCapture(call);
    }

    @PermissionCallback
    private void onMicPermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            startCapture(call);
        } else {
            call.reject("Mikrofon-Berechtigung verweigert", "PERMISSION_DENIED");
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopCapture();
        call.resolve();
    }

    private void startCapture(PluginCall call) {
        stopCapture();

        Integer deviceId = call.getInt("deviceId");
        AudioDeviceInfo device = deviceId == null ? null : findInput(deviceId);
        if (device == null) {
            call.reject("Gewaehltes Eingangsgeraet nicht gefunden", "DEVICE_NOT_FOUND");
            return;
        }

        int total = Math.min(maxChannels(device), MAX_INDEX_CHANNELS);
        int[] picked = readPicked(call, total);
        if (picked == null) {
            call.reject("Ungueltige Kanalauswahl fuer dieses Geraet", "BAD_CHANNELS");
            return;
        }
        int rate = chooseRate(device, call.getInt("sampleRate", 48000));

        // Versuchsreihenfolge: alle Kanaele per Index-Maske (Float, dann 16 Bit),
        // danach klassische Positionsmaske fuer Mono/Stereo-Geraete.
        List<int[]> attempts = new ArrayList<>(); // {useIndexMask, channels, encoding}
        attempts.add(new int[] { 1, total, AudioFormat.ENCODING_PCM_FLOAT });
        attempts.add(new int[] { 1, total, AudioFormat.ENCODING_PCM_16BIT });
        if (total <= 2) {
            attempts.add(new int[] { 0, total, AudioFormat.ENCODING_PCM_FLOAT });
            attempts.add(new int[] { 0, total, AudioFormat.ENCODING_PCM_16BIT });
        }

        int[] sources = unprocessedSupported()
            ? new int[] { MediaRecorder.AudioSource.UNPROCESSED, MediaRecorder.AudioSource.VOICE_RECOGNITION }
            : new int[] { MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC };

        StringBuilder errors = new StringBuilder();
        AudioRecord rec = null;
        int usedChannels = 0, usedEncoding = 0, usedSource = 0;
        boolean usedIndexMask = false;
        boolean preferredAccepted = false;

        outer:
        for (int source : sources) {
            for (int[] a : attempts) {
                AudioRecord r = tryOpen(source, a[0] == 1, a[1], a[2], rate, errors);
                if (r == null) continue;
                preferredAccepted = r.setPreferredDevice(device);
                try {
                    r.startRecording();
                } catch (IllegalStateException e) {
                    errors.append("startRecording: ").append(e.getMessage()).append("; ");
                    r.release();
                    continue;
                }
                if (r.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                    errors.append("nicht aufnahmebereit; ");
                    r.release();
                    continue;
                }
                rec = r;
                usedChannels = a[1];
                usedEncoding = a[2];
                usedSource = source;
                usedIndexMask = a[0] == 1;
                break outer;
            }
        }

        if (rec == null) {
            call.reject("Eingang konnte nicht geoeffnet werden: " + errors, "OPEN_FAILED");
            return;
        }

        record = rec;
        running = true;
        keepScreenOn(true);

        final AudioRecord fRec = rec;
        final int fChannels = usedChannels;
        final int fEncoding = usedEncoding;
        final int fRate = fRec.getSampleRate();
        final int[] fPicked = picked;
        captureThread = new Thread(() -> captureLoop(fRec, fChannels, fEncoding, fRate, fPicked), "LuMeterCapture");
        captureThread.setPriority(Thread.MAX_PRIORITY);
        captureThread.start();

        JSObject ret = new JSObject();
        ret.put("sampleRate", fRate);
        ret.put("deviceChannels", fChannels);
        ret.put("channels", toArray(picked));
        ret.put("encoding", fEncoding == AudioFormat.ENCODING_PCM_FLOAT ? "float" : "pcm16");
        ret.put("source", sourceName(usedSource));
        ret.put("indexMask", usedIndexMask);
        ret.put("preferredAccepted", preferredAccepted);
        ret.put("requested", describe(device));
        AudioDeviceInfo routed = rec.getRoutedDevice();
        if (routed != null) ret.put("routed", describe(routed));
        call.resolve(ret);
    }

    private AudioRecord tryOpen(int source, boolean indexMask, int channels, int encoding, int rate, StringBuilder errors) {
        try {
            AudioFormat.Builder fb = new AudioFormat.Builder()
                .setEncoding(encoding)
                .setSampleRate(rate);
            if (indexMask) {
                fb.setChannelIndexMask((1 << channels) - 1);
            } else {
                fb.setChannelMask(channels == 1 ? AudioFormat.CHANNEL_IN_MONO : AudioFormat.CHANNEL_IN_STEREO);
            }
            AudioFormat fmt = fb.build();

            int bytesPerSample = encoding == AudioFormat.ENCODING_PCM_FLOAT ? 4 : 2;
            int minBuf = AudioRecord.getMinBufferSize(rate,
                channels == 1 ? AudioFormat.CHANNEL_IN_MONO : AudioFormat.CHANNEL_IN_STEREO, encoding);
            int wanted = rate / 5 * channels * bytesPerSample; // 200 ms Puffer
            int bufSize = Math.max(wanted, minBuf > 0 ? minBuf * 4 : wanted);

            AudioRecord r = new AudioRecord.Builder()
                .setAudioSource(source)
                .setAudioFormat(fmt)
                .setBufferSizeInBytes(bufSize)
                .build();
            if (r.getState() != AudioRecord.STATE_INITIALIZED) {
                errors.append(describeAttempt(source, indexMask, channels, encoding)).append(" nicht initialisiert; ");
                r.release();
                return null;
            }
            return r;
        } catch (Exception e) {
            errors.append(describeAttempt(source, indexMask, channels, encoding))
                .append(" ").append(e.getClass().getSimpleName()).append("; ");
            return null;
        }
    }

    private void stopCapture() {
        running = false;
        Thread t = captureThread;
        if (t != null) {
            try { t.join(500); } catch (InterruptedException ignored) { }
        }
        captureThread = null;
        AudioRecord r = record;
        record = null;
        if (r != null) {
            try { r.stop(); } catch (IllegalStateException ignored) { }
            r.release();
        }
        keepScreenOn(false);
    }

    // --- Aufnahmeschleife ----------------------------------------------------

    private void captureLoop(AudioRecord rec, int channels, int encoding, int rate, int[] picked) {
        int framesPerSend = Math.max(1, rate * SEND_INTERVAL_MS / 1000);
        int outCh = picked.length;
        float[] in = new float[framesPerSend * channels];
        short[] in16 = encoding == AudioFormat.ENCODING_PCM_16BIT ? new short[framesPerSend * channels] : null;
        float[] out = new float[framesPerSend * outCh];
        ByteBuffer bytes = ByteBuffer.allocate(out.length * 4).order(ByteOrder.LITTLE_ENDIAN);

        int routedId = -1;
        int sends = 0;

        while (running) {
            int samples = 0;
            int need = framesPerSend * channels;
            // Blockierend genau ein Sendepaket lesen.
            while (running && samples < need) {
                int n;
                if (in16 != null) {
                    n = rec.read(in16, samples, need - samples, AudioRecord.READ_BLOCKING);
                    for (int i = 0; i < n; i++) in[samples + i] = in16[samples + i] / 32768f;
                } else {
                    n = rec.read(in, samples, need - samples, AudioRecord.READ_BLOCKING);
                }
                if (n < 0) {
                    JSObject err = new JSObject();
                    err.put("code", n);
                    err.put("message", "Lesefehler " + n + " (Geraet getrennt?)");
                    notifyListeners("captureError", err);
                    running = false;
                    return;
                }
                samples += n;
            }
            if (!running) break;

            // Gewaehltes Kanalpaar aus dem Mehrkanal-Rahmen herausziehen.
            int frames = samples / channels;
            for (int f = 0; f < frames; f++) {
                int base = f * channels;
                for (int c = 0; c < outCh; c++) out[f * outCh + c] = in[base + picked[c]];
            }
            bytes.clear();
            bytes.asFloatBuffer().put(out, 0, frames * outCh);
            byte[] raw = new byte[frames * outCh * 4];
            bytes.get(raw, 0, raw.length);

            JSObject msg = new JSObject();
            msg.put("data", Base64.encodeToString(raw, Base64.NO_WRAP));
            msg.put("frames", frames);
            msg.put("channels", outCh);
            notifyListeners("pcm", msg);

            // Routing einmal pro Sekunde pruefen und Aenderungen melden.
            if (sends++ % (1000 / SEND_INTERVAL_MS) == 0) {
                AudioDeviceInfo routed = rec.getRoutedDevice();
                int id = routed == null ? -1 : routed.getId();
                if (id != routedId) {
                    routedId = id;
                    JSObject r = new JSObject();
                    if (routed != null) r.put("routed", describe(routed));
                    notifyListeners("routed", r);
                }
            }
        }
    }

    // --- Hilfsfunktionen -----------------------------------------------------

    private AudioDeviceInfo findInput(int id) {
        for (AudioDeviceInfo d : audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (d.getId() == id) return d;
        }
        return null;
    }

    private int[] readPicked(PluginCall call, int total) {
        JSArray arr = call.getArray("channels");
        try {
            if (arr == null || arr.length() == 0) {
                return total >= 2 ? new int[] { 0, 1 } : new int[] { 0 };
            }
            int n = Math.min(arr.length(), 2);
            int[] p = new int[n];
            for (int i = 0; i < n; i++) {
                p[i] = arr.getInt(i);
                if (p[i] < 0 || p[i] >= total) return null;
            }
            return p;
        } catch (Exception e) {
            return null;
        }
    }

    /** Groesste Kanalzahl laut Geraet; Index-Masken zaehlen mit, 2 als Rueckfall. */
    private static int maxChannels(AudioDeviceInfo d) {
        int max = 0;
        for (int c : d.getChannelCounts()) max = Math.max(max, c);
        for (int m : d.getChannelIndexMasks()) max = Math.max(max, Integer.bitCount(m));
        return max > 0 ? max : 2;
    }

    private static int chooseRate(AudioDeviceInfo d, int preferred) {
        int[] rates = d.getSampleRates();
        if (rates.length == 0) return preferred; // Geraet akzeptiert beliebige Raten
        int best = rates[0];
        for (int r : rates) {
            if (r == preferred) return r;
            if (Math.abs(r - preferred) < Math.abs(best - preferred)) best = r;
        }
        return best;
    }

    private boolean unprocessedSupported() {
        return "true".equals(audioManager.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED));
    }

    private void keepScreenOn(boolean on) {
        if (getActivity() == null) return;
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }

    private static boolean isUsb(int type) {
        return type == AudioDeviceInfo.TYPE_USB_DEVICE
            || type == AudioDeviceInfo.TYPE_USB_HEADSET
            || type == AudioDeviceInfo.TYPE_USB_ACCESSORY;
    }

    private static JSArray toArray(int[] values) {
        JSArray a = new JSArray();
        for (int v : values) a.put(v);
        return a;
    }

    private static String describeAttempt(int source, boolean indexMask, int channels, int encoding) {
        return sourceName(source) + "/" + (indexMask ? "index" : "position") + "/" + channels + "ch/"
            + (encoding == AudioFormat.ENCODING_PCM_FLOAT ? "float" : "pcm16");
    }

    private static String sourceName(int s) {
        switch (s) {
            case MediaRecorder.AudioSource.UNPROCESSED: return "UNPROCESSED";
            case MediaRecorder.AudioSource.VOICE_RECOGNITION: return "VOICE_RECOGNITION";
            case MediaRecorder.AudioSource.MIC: return "MIC";
            default: return String.valueOf(s);
        }
    }

    private static String typeName(int t) {
        switch (t) {
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: return "Internes Mikrofon";
            case AudioDeviceInfo.TYPE_USB_DEVICE: return "USB-Geraet";
            case AudioDeviceInfo.TYPE_USB_HEADSET: return "USB-Headset";
            case AudioDeviceInfo.TYPE_USB_ACCESSORY: return "USB-Zubehoer";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return "Kabel-Headset";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: return "Bluetooth";
            case AudioDeviceInfo.TYPE_TELEPHONY: return "Telefonie";
            case AudioDeviceInfo.TYPE_FM_TUNER: return "FM-Tuner";
            case AudioDeviceInfo.TYPE_TV_TUNER: return "TV-Tuner";
            case AudioDeviceInfo.TYPE_LINE_ANALOG: return "Line analog";
            case AudioDeviceInfo.TYPE_LINE_DIGITAL: return "Line digital";
            case AudioDeviceInfo.TYPE_IP: return "IP";
            case AudioDeviceInfo.TYPE_BUS: return "Bus";
            case AudioDeviceInfo.TYPE_REMOTE_SUBMIX: return "Remote Submix";
            default: return "Typ " + t;
        }
    }
}
