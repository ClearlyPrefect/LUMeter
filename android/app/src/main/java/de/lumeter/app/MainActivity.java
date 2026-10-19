package de.lumeter.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Eigenes Plugin vor dem Start der Bridge registrieren.
        registerPlugin(UsbAudioPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
