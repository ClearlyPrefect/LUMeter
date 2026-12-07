// app.js
// LuMeter: Audio-Setup, Fenster- und Gating-Logik nach EBU R128 /
// ITU-R BS.1770-4, UI-Steuerung, Einstellungen, Diagnose, Offline-Betrieb.
//
// Zwei Eingangswege, eine Messung:
//   - Browser (Windows/Desktop): getUserMedia -> AudioWorklet-Eingang.
//   - Android-App (Capacitor): natives Plugin "UsbAudio" oeffnet das gewaehlte
//     Geraet fest (setPreferredDevice), nimmt alle Kanaele auf und liefert das
//     gewaehlte Kanalpaar als PCM. Der Main-Thread reicht es an denselben
//     Worklet weiter. Grund: Chrome auf Android faellt bei USB-Interfaces still
//     auf das interne Mikrofon zurueck und kennt keine Kanalbelegung.
//   Im Android-Browser liefert Chrome USB-Interfaces nur als Mono (Kanal 1 = L).
//   Die Web-App erkennt das (Plattform oder Mono-Track) und verweist auf die App.
//
// Das Worklet liefert alle 100 ms einen K-gewichteten mean square je Kanal,
// Sample- und True-Peak sowie Diagnosewerte (Kanalzahl, |L - R|). Hier
// entstehen daraus die gleitenden Fenster (M = 400 ms, S = 3 s) und die
// gegateten Groessen (I, LRA). Intern LUFS, Anzeige in LU relativ zur Referenz.
//
// Bedienung: Start/Anhalten + Zuruecksetzen. "Anhalten" gibt den Eingang frei
// und behaelt alle Werte; erneutes "Start" misst I und LRA weiter.

const R128_LUFS = -23;           // EBU R128: 0 LU
const LOUDNESS_OFFSET = -0.691;  // BS.1770-Konstante
const ABS_GATE_LUFS = -70;       // absolutes Gate

const M_BLOCKS = 4;   // 400 ms in 100-ms-Bloecken
const S_BLOCKS = 30;  // 3 s

// Mono-Erkennung: L und R gelten als identisch, wenn |L - R| unter dieser
// Schwelle bleibt (ca. -120 dBFS), waehrend Signal anliegt.
const LR_IDENTICAL = 1e-6;
const MONO_BLOCKS_FOR_WARNING = 20; // 2 s am Stueck

const zToLufs = (z) => LOUDNESS_OFFSET + 10 * Math.log10(z);
const Z_ABS_GATE = Math.pow(10, (ABS_GATE_LUFS - LOUDNESS_OFFSET) / 10);
const ampToDb = (a) => (a > 0 ? 20 * Math.log10(a) : -Infinity);

// --- Version ---------------------------------------------------------------
// Quelle: version.js. In der App ergaenzt um die Build-Nummer aus GitHub Actions.
const APP_VERSION = self.LUMETER_VERSION || 'unbekannt';
let appBuild = null;
const versionLabel = () => (appBuild ? `${APP_VERSION} (Build ${appBuild})` : APP_VERSION);

function showVersion() {
  el('app-version').textContent = `v${versionLabel()}`;
  el('foot-version').textContent = `LuMeter ${versionLabel()}`;
}

// --- Plattform -------------------------------------------------------------
const CAP = window.Capacitor;
const NATIVE = !!(CAP && typeof CAP.isNativePlatform === 'function' && CAP.isNativePlatform());
const usbAudio = (method, options = {}) => CAP.nativePromise('UsbAudio', method, options);

// Android im Browser: Chrome oeffnet USB-Interfaces dort nur als Mono (Kanal 1 = L).
// Im Desktop-Modus meldet sich Android als "X11; Linux"; dann greift erst die
// Mono-Erkennung am geoeffneten Track.
const IS_ANDROID = !NATIVE && (
  (navigator.userAgentData && navigator.userAgentData.platform === 'Android')
  || /Android/i.test(navigator.userAgent)
);

// Ziel des Buttons "App laden". Bis der Play-Store-Eintrag steht: GitHub-Releases.
const APP_DOWNLOAD_URL = 'https://github.com/ClearlyPrefect/LUMeter/releases/latest';

const APP_HINT_TEXT = {
  mono: 'Dieser Browser liefert nur einen Kanal (bei USB-Interfaces den linken). '
    + 'Eine Stereo-Messung ist so nicht moeglich: R wird nicht erfasst, die Werte stimmen nur bei '
    + 'ausgewogenen Mischungen ungefaehr. Fuer korrekte Werte die LuMeter-App verwenden.',
  android: 'Android erkannt: Chrome liefert USB-Interfaces hier nur in Mono (linker Kanal). '
    + 'Fuer eine Stereo-Messung die LuMeter-App verwenden.',
};

// --- Einstellungen (localStorage, defensiv) --------------------------------
const STORE_KEY = 'lumeter.settings.v1';
const DEFAULTS = { deviceId: '', refLu: 0, nativeDevice: '', channelStart: {} };

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULTS, channelStart: {} };
    const s = JSON.parse(raw);
    return {
      deviceId: typeof s.deviceId === 'string' ? s.deviceId : DEFAULTS.deviceId,
      refLu: Number.isFinite(s.refLu) ? s.refLu : DEFAULTS.refLu,
      // Native Geraete-IDs aendern sich beim Umstecken; gemerkt wird der Name.
      nativeDevice: typeof s.nativeDevice === 'string' ? s.nativeDevice : '',
      channelStart: s.channelStart && typeof s.channelStart === 'object' ? s.channelStart : {},
    };
  } catch {
    return { ...DEFAULTS, channelStart: {} };
  }
}

function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* egal */ }
}

const settings = loadSettings();
const refLufs = () => R128_LUFS + settings.refLu;

// --- Zustand ---------------------------------------------------------------
let audioCtx = null;
let workletNode = null;
let mediaStream = null;
let sourceNode = null;
let running = false;
let wakeLock = null;

const blocks = [];        // {msL, msR} je 100-ms-Block, fuer M/S-Fenster
const integBlocks = [];   // z der 400-ms-Bloecke (I-Gating)
const lraBlocks = [];     // z der 3-s-Bloecke (LRA-Gating)

let mLufs = -Infinity;
let sLufs = -Infinity;
let iLufs = -Infinity;
let lra = 0;
let mMaxLufs = -Infinity;
let sMaxLufs = -Infinity;
let samplePeakDb = -Infinity;
let truePeakDb = -Infinity;

// Diagnose
let lastChannels = null;
let monoBlockRun = 0;
let inputWarning = '';
let openedTrack = null;
let requestedDeviceId = '';
let trackMono = null;        // Browser: geoeffneter Track nur 1 Kanal (null = unbekannt)
let appHintKind = '';        // '', 'android' oder 'mono'
const appHintDismissed = { android: false, mono: false };

// Nativ
let nativeDevices = [];      // Ergebnis von listInputs().devices
let nativeListInfo = null;   // listInputs() ohne Geraete (Modell, SDK, ...)
let nativeStart = null;      // Ergebnis von start()
let nativeRouted = null;     // zuletzt gemeldetes tatsaechlich genutztes Geraet
let nativeListeners = [];

// --- DOM -------------------------------------------------------------------
const el = (id) => document.getElementById(id);
const deviceSelect = el('device');
const channelField = el('channel-field');
const channelSelect = el('channels');
const startBtn = el('start');
const resetBtn = el('reset');
const refInput = el('ref');
const refLufsEl = el('ref-lufs');
const statusEl = el('status');
const warnEl = el('input-warn');
const barFill = el('bar-fill');
const barTarget = el('bar-target');
const diagEl = el('diag');
const diagText = el('diag-text');
const diagCopy = el('diag-copy');
const grantBtn = el('grant');
const appHint = el('app-hint');
const appHintText = el('app-hint-text');
const appHintLink = el('app-hint-link');
const appHintClose = el('app-hint-close');

function setStatus(msg, kind = '') {
  statusEl.textContent = msg;
  statusEl.dataset.kind = kind;
}

function setWarning(msg) {
  if (msg === inputWarning) return;
  inputWarning = msg;
  warnEl.textContent = msg;
  warnEl.hidden = !msg;
}

// --- Geraeteliste: Browser ---------------------------------------------------
async function refreshDevices() {
  if (NATIVE) return refreshNativeDevices();
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((d) => d.kind === 'audioinput');
    const wanted = deviceSelect.value || settings.deviceId;
    deviceSelect.innerHTML = '';
    inputs.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      // Ohne Freigabe sind Labels leer; manche USB-Geraete melden auch danach
      // keinen Namen.
      opt.textContent = d.label || `Eingang ${i + 1} (ohne Namen)`;
      deviceSelect.appendChild(opt);
    });
    if (wanted && inputs.some((d) => d.deviceId === wanted)) deviceSelect.value = wanted;

    // Ohne Mikrofon-Freigabe liefert der Browser nur einen anonymen Eintrag
    // (oder gar keinen). Die vollstaendige Liste gibt es erst nach der Freigabe.
    const needsGrant = inputs.length === 0 || inputs.every((d) => !d.label);
    grantBtn.hidden = !needsGrant || running;
    if (running) return;
    if (needsGrant) {
      setStatus('Audio-Eingaenge noch nicht freigegeben: „Eingaenge freigeben“ tippen, dann Eingang waehlen.', 'warn');
    } else if (statusEl.dataset.kind === 'warn' && statusEl.textContent.startsWith('Audio-Eingaenge noch nicht')) {
      setStatus('Freigegeben. Eingang waehlen und Start druecken.', 'ok');
    }
  } catch (err) {
    setStatus(`Geraeteliste nicht lesbar: ${err.message}`, 'error');
  }
}

// Freigabe holen, Stream sofort wieder schliessen, Liste neu lesen.
async function grantAccess() {
  grantBtn.disabled = true;
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    s.getTracks().forEach((t) => t.stop());
  } catch (err) {
    grantBtn.disabled = false;
    failStart(err, 'Freigabe fehlgeschlagen');
    return;
  }
  grantBtn.disabled = false;
  await refreshDevices();
  if (deviceSelect.options.length === 0) {
    setStatus('Freigegeben, aber kein Audioeingang gefunden. Interface angeschlossen?', 'error');
  }
  updateDiagnostics();
}

// --- Hinweis: Android-App statt Browser ------------------------------------
// Mono-Track hat Vorrang vor dem vorbeugenden Android-Hinweis.
function updateAppHint() {
  if (NATIVE) return;
  const kind = trackMono ? 'mono' : IS_ANDROID ? 'android' : '';
  appHintKind = kind;
  const show = !!kind && !appHintDismissed[kind];
  if (show) {
    appHintText.textContent = APP_HINT_TEXT[kind];
    appHint.dataset.kind = kind;
  }
  appHint.hidden = !show;
}

function detectTrackMono(track) {
  if (!track) return null;
  let known = false;
  let mono = false;
  try {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (caps.channelCount && typeof caps.channelCount.max === 'number') {
      known = true;
      if (caps.channelCount.max <= 1) mono = true;
    }
  } catch { /* nicht unterstuetzt */ }
  const s = track.getSettings ? track.getSettings() : {};
  if (typeof s.channelCount === 'number') {
    known = true;
    if (s.channelCount <= 1) mono = true;
  }
  return known ? mono : null;
}

// --- Geraeteliste: Android-App ---------------------------------------------
const deviceKey = (d) => `${d.productName}|${d.type}`;
const findNative = (id) => nativeDevices.find((d) => String(d.id) === String(id));

async function refreshNativeDevices() {
  try {
    const res = await usbAudio('listInputs');
    nativeDevices = (res.devices || []).slice();
    nativeListInfo = { model: res.model, sdk: res.sdk, unprocessedSupported: res.unprocessedSupported };
    if (res.appVersionCode) { appBuild = res.appVersionCode; showVersion(); }
  } catch (err) {
    setStatus(`Geraeteliste nicht lesbar: ${err.message || err}`, 'error');
    return;
  }
  // USB zuerst, internes Mikrofon zuletzt.
  const rank = (d) => (d.isUsb ? 0 : d.isBuiltin ? 2 : 1);
  nativeDevices.sort((a, b) => rank(a) - rank(b));

  const current = findNative(deviceSelect.value);
  const wantedKey = current ? deviceKey(current) : settings.nativeDevice;
  deviceSelect.innerHTML = '';
  for (const d of nativeDevices) {
    const opt = document.createElement('option');
    opt.value = String(d.id);
    const name = d.productName && d.productName !== 'null' ? d.productName : 'ohne Namen';
    opt.textContent = `${name} – ${d.typeName}, ${d.maxChannels} Kan.`;
    deviceSelect.appendChild(opt);
  }
  const match = nativeDevices.find((d) => deviceKey(d) === wantedKey)
    || nativeDevices.find((d) => d.isUsb)
    || nativeDevices[0];
  if (match) deviceSelect.value = String(match.id);
  if (nativeDevices.length === 0) setStatus('Kein Audioeingang gefunden. Interface angeschlossen?', 'error');
  else if (!nativeDevices.some((d) => d.isUsb)) setStatus('Kein USB-Eingang gefunden. Android meldet nur: ' + nativeDevices.map((d) => d.typeName).join(', '), 'warn');
  refreshChannelOptions();
}

// Kanalpaare 1/2, 3/4, ... ; bei ungerader Zahl der letzte Kanal einzeln.
function channelOptions(count) {
  const opts = [];
  for (let c = 0; c < count; c += 2) {
    if (c + 1 < count) opts.push({ start: c, channels: [c, c + 1], label: `${c + 1}/${c + 2}` });
    else opts.push({ start: c, channels: [c], label: `${c + 1} (Mono)` });
  }
  return opts;
}

function refreshChannelOptions() {
  const d = findNative(deviceSelect.value);
  channelSelect.innerHTML = '';
  if (!d) return;
  const opts = channelOptions(d.maxChannels);
  for (const o of opts) {
    const opt = document.createElement('option');
    opt.value = String(o.start);
    opt.textContent = `Kanal ${o.label}`;
    channelSelect.appendChild(opt);
  }
  const saved = settings.channelStart[deviceKey(d)];
  if (saved !== undefined && opts.some((o) => o.start === saved)) channelSelect.value = String(saved);
}

function selectedChannels() {
  const d = findNative(deviceSelect.value);
  if (!d) return [0, 1];
  const start = Number(channelSelect.value) || 0;
  const o = channelOptions(d.maxChannels).find((x) => x.start === start);
  return o ? o.channels : [0, 1];
}

// --- Start / Anhalten ------------------------------------------------------
async function createEngine(sampleRate) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  audioCtx = sampleRate ? new Ctx({ sampleRate }) : new Ctx();
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  await audioCtx.audioWorklet.addModule('r128-processor.js');
  workletNode = new AudioWorkletNode(audioCtx, 'r128-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    // Native Kanalzahl durchreichen; das Worklet meldet sie zurueck.
    channelCountMode: 'max',
    channelInterpretation: 'discrete',
  });
  workletNode.port.onmessage = onBlock;
}

function beginMeasuring() {
  // M/S-Fenster nach einer Unterbrechung neu aufbauen. I und LRA laufen mit
  // den bisherigen Bloecken weiter.
  blocks.length = 0;
  lastChannels = null;
  monoBlockRun = 0;
  setWarning('');
  running = true;
  updateControls();
  setStatus(runningStatus(), 'ok');
  requestWakeLock();
  updateDiagnostics();
  requestAnimationFrame(render);
}

async function start() {
  if (NATIVE) return startNative();

  requestedDeviceId = deviceSelect.value || settings.deviceId;
  const audio = {
    channelCount: { ideal: 2 },
    // Zwingend fuer eine Messung: jede Signalverarbeitung aus.
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  if (requestedDeviceId) audio.deviceId = { exact: requestedDeviceId };

  // Kein stiller Rueckfall auf das Standardgeraet.
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
  } catch (err) {
    await refreshDevices();
    if (err.name === 'OverconstrainedError' || err.name === 'NotFoundError') {
      setStatus('Gewaehlter Eingang ist nicht verfuegbar. Interface pruefen und Eingang neu waehlen.', 'error');
    } else {
      failStart(err);
    }
    updateDiagnostics();
    return;
  }

  openedTrack = mediaStream.getAudioTracks()[0] || null;
  const ts = openedTrack && openedTrack.getSettings ? openedTrack.getSettings() : {};
  // Mono-Hinweis erscheint bei jedem Start erneut, solange nur Mono ankommt.
  trackMono = detectTrackMono(openedTrack);
  appHintDismissed.mono = false;
  updateAppHint();
  await refreshDevices();
  if (ts.deviceId) {
    deviceSelect.value = ts.deviceId;
    settings.deviceId = ts.deviceId;
    saveSettings();
  }

  try {
    await createEngine();
  } catch (err) {
    await teardown();
    failStart(err, 'Audio-Engine konnte nicht starten');
    return;
  }
  sourceNode = audioCtx.createMediaStreamSource(mediaStream);
  sourceNode.connect(workletNode);

  beginMeasuring();
  if (requestedDeviceId && ts.deviceId && ts.deviceId !== requestedDeviceId) {
    setWarning('Der Browser hat ein anderes Geraet geoeffnet als gewaehlt.');
  }
}

async function startNative() {
  const d = findNative(deviceSelect.value);
  if (!d) {
    setStatus('Kein Eingang gewaehlt.', 'error');
    return;
  }
  const channels = selectedChannels();
  settings.nativeDevice = deviceKey(d);
  settings.channelStart[deviceKey(d)] = channels[0];
  saveSettings();

  startBtn.disabled = true;
  setStatus('Oeffne Eingang …');
  try {
    // Listener vor dem Start, damit kein Paket verloren geht.
    nativeListeners = [
      CAP.addListener('UsbAudio', 'pcm', onNativePcm),
      CAP.addListener('UsbAudio', 'routed', (e) => { nativeRouted = e && e.routed ? e.routed : null; checkRouting(); }),
      CAP.addListener('UsbAudio', 'captureError', (e) => onNativeError(e)),
    ];
    nativeStart = await usbAudio('start', { deviceId: d.id, channels });
    nativeRouted = nativeStart.routed || null;
    await createEngine(nativeStart.sampleRate);
  } catch (err) {
    await teardown();
    startBtn.disabled = false;
    setStatus(`Eingang konnte nicht geoeffnet werden: ${err.message || err}`, 'error');
    updateControls();
    updateDiagnostics();
    return;
  }
  startBtn.disabled = false;
  beginMeasuring();
  checkRouting();
}

// Base64 (Float32 little endian, interleaved) -> je Kanal ein Float32Array.
function onNativePcm(e) {
  if (!running || !workletNode || !e || !e.data) return;
  const bin = atob(e.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const inter = new Float32Array(bytes.buffer);
  const n = e.channels || 1;
  const frames = Math.floor(inter.length / n);
  const out = [];
  for (let c = 0; c < n; c++) {
    const ch = new Float32Array(frames);
    for (let f = 0; f < frames; f++) ch[f] = inter[f * n + c];
    out.push(ch);
  }
  workletNode.port.postMessage({ type: 'pcm', channels: out }, out.map((a) => a.buffer));
}

// Android meldet, welches Geraet die Aufnahme tatsaechlich bedient.
function checkRouting() {
  if (!NATIVE || !running || !nativeStart) return;
  const req = nativeStart.requested;
  const r = nativeRouted;
  if (r && req && r.id !== req.id) {
    setWarning(`Android nimmt von „${r.productName}“ (${r.typeName}) auf, nicht vom gewaehlten Geraet. Die Werte stammen nicht vom Interface.`);
  } else if (r && r.isBuiltin && req && !req.isBuiltin) {
    setWarning('Android nimmt vom internen Mikrofon auf. Die Werte stammen nicht vom Interface.');
  } else if (inputWarning.startsWith('Android nimmt')) {
    setWarning('');
  }
  setStatus(runningStatus(), 'ok');
  updateDiagnostics();
}

async function onNativeError(e) {
  await halt();
  setStatus(`Aufnahme abgebrochen: ${(e && e.message) || 'unbekannter Fehler'}`, 'error');
}

function runningStatus() {
  const rate = audioCtx ? `${audioCtx.sampleRate} Hz` : '';
  if (NATIVE && nativeStart) {
    const dev = nativeRouted || nativeStart.requested;
    const name = dev && dev.productName && dev.productName !== 'null' ? dev.productName : 'Geraet ohne Namen';
    const ch = nativeStart.channels.map((c) => c + 1).join('/');
    return `Misst: ${name} (${dev ? dev.typeName : ''}), Kanal ${ch} von ${nativeStart.deviceChannels}, ${rate}`;
  }
  const label = openedTrack && openedTrack.label ? openedTrack.label : 'Geraet ohne Namen';
  const ch = lastChannels ? `, ${lastChannels} ${lastChannels === 1 ? 'Kanal' : 'Kanaele'}` : '';
  return `Misst: ${label} (${rate}${ch})`;
}

function failStart(err, prefix = 'Zugriff auf den Eingang fehlgeschlagen') {
  const hint = err && err.name === 'NotAllowedError'
    ? ' Mikrofon-Freigabe fuer diese Seite erlauben.'
    : '';
  setStatus(`${prefix}: ${err && err.message ? err.message : err}.${hint}`, 'error');
  updateControls();
}

async function teardown() {
  if (NATIVE) {
    try { await usbAudio('stop'); } catch { /* egal */ }
    for (const l of nativeListeners) { try { await l.remove(); } catch { /* egal */ } }
    nativeListeners = [];
  }
  if (workletNode) { workletNode.port.postMessage('stop'); workletNode.disconnect(); workletNode = null; }
  if (sourceNode) { sourceNode.disconnect(); sourceNode = null; }
  if (mediaStream) { mediaStream.getTracks().forEach((t) => t.stop()); mediaStream = null; }
  if (audioCtx) { try { await audioCtx.close(); } catch { /* egal */ } audioCtx = null; }
}

async function halt() {
  running = false;
  await teardown();
  releaseWakeLock();
  updateControls();
  setStatus('Angehalten. Werte bleiben stehen; Start misst weiter, Zuruecksetzen beginnt neu.', 'warn');
}

function updateControls() {
  startBtn.textContent = running ? 'Anhalten' : 'Start';
  startBtn.dataset.state = running ? 'running' : '';
  deviceSelect.disabled = running;
  channelSelect.disabled = running;
  if (running) grantBtn.hidden = true;
  document.body.dataset.halted = !running && Number.isFinite(iLufs) ? 'true' : 'false';
}

// --- Bildschirm wach halten (Browser; die App macht das nativ) -------------
async function requestWakeLock() {
  if (NATIVE || !('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* nicht kritisch */ }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running && !wakeLock) requestWakeLock();
});

// --- Messwertberechnung ----------------------------------------------------
function windowZ(count) {
  if (blocks.length < count) return null;
  let sumL = 0, sumR = 0;
  for (let i = blocks.length - count; i < blocks.length; i++) {
    sumL += blocks[i].msL;
    sumR += blocks[i].msR;
  }
  return sumL / count + sumR / count; // Kanalgewichte L = R = 1.0
}

function checkInput(b) {
  if (b.channels !== lastChannels) {
    lastChannels = b.channels;
    if (running) setStatus(runningStatus(), 'ok');
    updateDiagnostics();
  }
  // Routing-Warnungen der App haben Vorrang.
  if (inputWarning.startsWith('Android nimmt')) return;
  // Browser mit Mono-Track: Der App-Hinweis erklaert das bereits.
  if (!NATIVE && trackMono) {
    if (inputWarning && !inputWarning.startsWith('Der Browser')) setWarning('');
    return;
  }
  if (b.channels < 2) {
    setWarning(NATIVE
      ? 'Mono-Kanal gewaehlt: Er wird auf beide Seiten gelegt und als Stereo-Summe gemessen.'
      : 'Nur 1 Kanal empfangen. Vermutlich oeffnet das Geraet das interne Mikrofon statt des Interfaces. Die Werte sind keine Stereo-Messung.');
    return;
  }
  // Zwei Kanaele, aber identisch: Mono-Quelle oder vom System verdoppelter Mono-Eingang.
  const hasSignal = b.peak > 1e-4; // ca. -80 dBFS
  if (hasSignal && b.lrDiff < LR_IDENTICAL) monoBlockRun++;
  else if (hasSignal) monoBlockRun = 0;
  if (monoBlockRun >= MONO_BLOCKS_FOR_WARNING) {
    setWarning('L und R sind identisch. Entweder ist die Quelle Mono, oder das System liefert einen Mono-Eingang (z. B. internes Mikrofon) doppelt.');
  } else if (monoBlockRun === 0 && inputWarning && !inputWarning.startsWith('Der Browser')) {
    setWarning('');
  }
}

function onBlock(e) {
  const b = e.data;
  checkInput(b);
  blocks.push({ msL: b.msL, msR: b.msR });

  const sp = ampToDb(b.peak);
  if (sp > samplePeakDb) samplePeakDb = sp;
  const tp = ampToDb(b.truePeak);
  if (tp > truePeakDb) truePeakDb = tp;

  const zM = windowZ(M_BLOCKS);
  if (zM !== null) {
    mLufs = zM > 0 ? zToLufs(zM) : -Infinity;
    if (mLufs > mMaxLufs) mMaxLufs = mLufs;
    integBlocks.push(zM); // 400-ms-Block alle 100 ms = 75 % Overlap
    recomputeIntegrated();
  }

  const zS = windowZ(S_BLOCKS);
  if (zS !== null) {
    sLufs = zS > 0 ? zToLufs(zS) : -Infinity;
    if (sLufs > sMaxLufs) sMaxLufs = sLufs;
    lraBlocks.push(zS);
    recomputeLra();
  }

  if (blocks.length > S_BLOCKS) blocks.splice(0, blocks.length - S_BLOCKS);
}

function recomputeIntegrated() {
  let sum = 0, n = 0;
  for (const z of integBlocks) if (z >= Z_ABS_GATE) { sum += z; n++; }
  if (n === 0) { iLufs = -Infinity; return; }
  const zRel = (sum / n) * 0.1; // relatives Gate: -10 LU
  let sum2 = 0, n2 = 0;
  for (const z of integBlocks) if (z >= Z_ABS_GATE && z >= zRel) { sum2 += z; n2++; }
  iLufs = n2 > 0 ? zToLufs(sum2 / n2) : -Infinity;
}

function recomputeLra() {
  let sum = 0, n = 0;
  for (const z of lraBlocks) if (z >= Z_ABS_GATE) { sum += z; n++; }
  if (n < 2) { lra = 0; return; }
  const zRel = (sum / n) * 0.01; // relatives Gate: -20 LU
  const kept = [];
  for (const z of lraBlocks) if (z >= Z_ABS_GATE && z >= zRel) kept.push(zToLufs(z));
  if (kept.length < 2) { lra = 0; return; }
  kept.sort((a, b) => a - b);
  lra = percentile(kept, 95) - percentile(kept, 10);
}

function percentile(sorted, p) {
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function reset() {
  blocks.length = 0;
  integBlocks.length = 0;
  lraBlocks.length = 0;
  mLufs = sLufs = iLufs = -Infinity;
  mMaxLufs = sMaxLufs = -Infinity;
  samplePeakDb = truePeakDb = -Infinity;
  lra = 0;
  monoBlockRun = 0;
  if (workletNode) workletNode.port.postMessage('reset');
  if (!running) setStatus('Zurueckgesetzt.');
  updateControls();
  render(true);
}

// --- Referenz --------------------------------------------------------------
function applyRef(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return;
  settings.refLu = Math.max(-20, Math.min(30, Math.round(v * 2) / 2));
  refInput.value = String(settings.refLu);
  refLufsEl.textContent = `0 LU = ${refLufs().toFixed(1)} LUFS`;
  document.querySelectorAll('[data-ref]').forEach((b) => {
    b.setAttribute('aria-pressed', Number(b.dataset.ref) === settings.refLu ? 'true' : 'false');
  });
  saveSettings();
  render(true);
}

// --- Diagnose --------------------------------------------------------------
const short = (id) => (id ? `${String(id).slice(0, 8)}…` : '');

function describeNative(d) {
  if (!d) return '(keins)';
  const name = d.productName && d.productName !== 'null' ? d.productName : '(ohne Namen)';
  return `"${name}" ${d.typeName} id=${d.id} kanaele=${JSON.stringify(d.channelCounts)} `
    + `indexmasken=${JSON.stringify(d.channelIndexMasks)} raten=${JSON.stringify(d.sampleRates)} max=${d.maxChannels}`;
}

async function updateDiagnostics() {
  const lines = [];
  lines.push(`LuMeter ${versionLabel()} Diagnose ${new Date().toISOString()}`);
  lines.push(`Modus: ${NATIVE ? 'Android-App (nativ)' : 'Browser'}`);
  lines.push(`Browser: ${navigator.userAgent}`);

  if (NATIVE) {
    if (nativeListInfo) {
      lines.push(`Geraet: ${nativeListInfo.model}, Android-SDK ${nativeListInfo.sdk}, UNPROCESSED-Quelle: ${nativeListInfo.unprocessedSupported}`);
    }
    lines.push(`Eingaenge laut Android (${nativeDevices.length}):`);
    nativeDevices.forEach((d, i) => lines.push(`  ${i + 1}. ${describeNative(d)}`));
    if (nativeStart) {
      lines.push(`Angefordert: ${describeNative(nativeStart.requested)}`);
      lines.push(`Tatsaechlich genutzt: ${describeNative(nativeRouted)}`);
      lines.push(`Geoeffnet: ${nativeStart.deviceChannels} Kanaele, ${nativeStart.sampleRate} Hz, ${nativeStart.encoding}, Quelle ${nativeStart.source}, `
        + `Indexmaske ${nativeStart.indexMask}, Vorzugsgeraet akzeptiert ${nativeStart.preferredAccepted}`);
      lines.push(`Gemessene Kanaele: ${nativeStart.channels.map((c) => c + 1).join('/')}`);
    } else {
      lines.push('Geoeffnet: nichts');
    }
  } else {
    lines.push(`Sicherer Kontext: ${window.isSecureContext}`);
    const yn = (v) => (v === null ? 'unbekannt' : v ? 'ja' : 'nein');
    lines.push(`Plattform: Android erkannt ${yn(IS_ANDROID)}, Mono laut Track ${yn(trackMono)}, App-Hinweis ${appHintKind || 'keiner'}`);
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      lines.push(`Eingaenge laut Browser (${inputs.length}):`);
      inputs.forEach((d, i) => {
        const mark = d.deviceId === requestedDeviceId ? ' [gewaehlt]' : '';
        lines.push(`  ${i + 1}. "${d.label || '(ohne Namen)'}" id=${short(d.deviceId)} gruppe=${short(d.groupId)}${mark}`);
      });
    } catch (err) {
      lines.push(`Eingaenge: Fehler ${err.message}`);
    }
    lines.push(`Angefordert: id=${short(requestedDeviceId) || '(Standard)'}`);
    if (openedTrack) {
      const s = openedTrack.getSettings ? openedTrack.getSettings() : {};
      lines.push(`Geoeffnet: "${openedTrack.label || '(ohne Namen)'}" id=${short(s.deviceId)}`);
      lines.push(`Track-Einstellungen: ${JSON.stringify(s)}`);
      if (openedTrack.getCapabilities) {
        try { lines.push(`Track-Faehigkeiten: ${JSON.stringify(openedTrack.getCapabilities())}`); } catch { /* egal */ }
      }
    } else {
      lines.push('Geoeffnet: nichts');
    }
  }
  if (audioCtx) lines.push(`AudioContext: ${audioCtx.sampleRate} Hz`);
  lines.push(`Kanaele im Worklet: ${lastChannels ?? 'noch keine Daten'}`);
  lines.push(`Warnung: ${inputWarning || 'keine'}`);
  diagText.textContent = lines.join('\n');
}

async function copyDiagnostics() {
  await updateDiagnostics();
  const text = diagText.textContent;
  try {
    await navigator.clipboard.writeText(text);
    diagCopy.textContent = 'Kopiert';
  } catch {
    // Rueckfall: Text markieren, damit er manuell kopiert werden kann.
    const r = document.createRange();
    r.selectNodeContents(diagText);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    diagCopy.textContent = 'Markiert – jetzt kopieren';
  }
  setTimeout(() => { diagCopy.textContent = 'Diagnose kopieren'; }, 2500);
}

// --- Rendern ---------------------------------------------------------------
// Abs-Pruefung verhindert die Anzeige "-0.0".
const fmt = (v, dp = 1) => (Number.isFinite(v) ? (Math.abs(v) < 0.5 * Math.pow(10, -dp) ? 0 : v).toFixed(dp) : '—');
const toRef = (lufs) => lufs - refLufs();

// Balkenskala: -18 bis +9 LU relativ zur Referenz
const SCALE_MIN = -18, SCALE_MAX = 9;
const scalePct = (lu) => {
  const c = Math.max(SCALE_MIN, Math.min(SCALE_MAX, lu));
  return ((c - SCALE_MIN) / (SCALE_MAX - SCALE_MIN)) * 100;
};

function render(once = false) {
  const m = toRef(mLufs);
  el('m-val').textContent = fmt(m);
  el('s-val').textContent = fmt(toRef(sLufs));
  el('i-val').textContent = fmt(toRef(iLufs));
  el('lra-val').textContent = fmt(lra);
  el('mmax-val').textContent = fmt(toRef(mMaxLufs));
  el('smax-val').textContent = fmt(toRef(sMaxLufs));
  el('peak-val').textContent = fmt(samplePeakDb);
  el('tp-val').textContent = fmt(truePeakDb);
  el('i-lufs').textContent = Number.isFinite(iLufs) ? `${iLufs.toFixed(1)} LUFS` : '';

  // PLR = True Peak - Integrated. Peak-normalisiert: Integrated, wenn der
  // True Peak auf 0 dBTP normalisiert wird (I - TP), relativ zur Referenz.
  const plr = truePeakDb - iLufs;
  const normLufs = iLufs - truePeakDb;
  el('norm-val').textContent = fmt(toRef(normLufs));
  el('plr-aux').textContent = Number.isFinite(plr) ? `PLR ${plr.toFixed(1)} LU` : '';

  el('peak-card').dataset.over = samplePeakDb >= -0.1 ? 'true' : 'false';
  el('tp-card').dataset.over = truePeakDb > -1 ? 'true' : 'false';

  // Hoehe fuer den senkrechten Balken (Desktop), --fill fuer den waagerechten (Telefon).
  const pct = `${Number.isFinite(m) ? scalePct(m) : 0}%`;
  barFill.style.height = pct;
  barFill.style.setProperty('--fill', pct);
  let zone = 'low';
  if (m >= 6) zone = 'over';
  else if (m >= 1) zone = 'high';
  else if (m >= -3) zone = 'target';
  barFill.dataset.zone = zone;

  if (running && once !== true) requestAnimationFrame(render);
}

// --- Verdrahtung -----------------------------------------------------------
barTarget.style.bottom = `${scalePct(0)}%`;
barTarget.style.setProperty('--target-x', `${scalePct(0)}%`);

startBtn.addEventListener('click', () => (running ? halt() : start()));
resetBtn.addEventListener('click', reset);
deviceSelect.addEventListener('change', () => {
  if (NATIVE) {
    const d = findNative(deviceSelect.value);
    if (d) { settings.nativeDevice = deviceKey(d); saveSettings(); }
    refreshChannelOptions();
  } else {
    settings.deviceId = deviceSelect.value;
    saveSettings();
  }
});
channelSelect.addEventListener('change', () => {
  const d = findNative(deviceSelect.value);
  if (d) { settings.channelStart[deviceKey(d)] = Number(channelSelect.value); saveSettings(); }
});
refInput.addEventListener('change', () => applyRef(refInput.value));
document.querySelectorAll('[data-ref]').forEach((b) => {
  b.addEventListener('click', () => applyRef(b.dataset.ref));
});
diagEl.addEventListener('toggle', () => { if (diagEl.open) updateDiagnostics(); });
diagCopy.addEventListener('click', copyDiagnostics);
grantBtn.addEventListener('click', grantAccess);
appHintLink.href = APP_DOWNLOAD_URL;
appHintClose.addEventListener('click', () => {
  if (appHintKind) appHintDismissed[appHintKind] = true;
  updateAppHint();
});

if (NATIVE) {
  channelField.hidden = false;
  CAP.addListener('UsbAudio', 'devicesChanged', () => { if (!running) refreshNativeDevices(); updateDiagnostics(); });
  refreshNativeDevices().then(() => {
    if (nativeDevices.length) setStatus('Bereit. Eingang und Kanaele waehlen, dann Start.');
  });
} else if (!window.isSecureContext) {
  setStatus('Seite muss ueber HTTPS oder localhost geoeffnet werden, sonst gibt der Browser keinen Audioeingang frei.', 'error');
  startBtn.disabled = true;
} else if (!navigator.mediaDevices || !window.AudioWorkletNode) {
  setStatus('Dieser Browser unterstuetzt kein getUserMedia/AudioWorklet. Aktuelles Chrome oder Edge verwenden.', 'error');
  startBtn.disabled = true;
} else {
  navigator.mediaDevices.addEventListener?.('devicechange', () => { refreshDevices(); updateDiagnostics(); });
  // Freigabe in den Seiteneinstellungen geaendert: Liste neu lesen.
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: 'microphone' })
      .then((p) => { p.onchange = () => { if (!running) refreshDevices(); }; })
      .catch(() => { /* nicht unterstuetzt */ });
  }
  setStatus('Bereit. Eingang waehlen und Start druecken.');
  refreshDevices();
  updateAppHint();
}

showVersion();
applyRef(settings.refLu);
updateControls();

// Offline-Betrieb im Browser. Die App bringt ihre Dateien selbst mit.
if (!NATIVE && 'serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* optional */ });
}
