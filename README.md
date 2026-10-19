# LuMeter

EBU R128 / ITU-R BS.1770-4 Loudness-Meter (Stereo). Eine Codebasis, zwei Wege:

| Plattform | Form | Audioeingang |
| --- | --- | --- |
| Windows / Desktop | Web-App im Browser (GitHub Pages) | `getUserMedia` |
| Android | App (Capacitor-Huelle um dieselbe Web-App) | natives Plugin `UsbAudio` |

Warum Android nativ: Chrome auf Android waehlt Eingaenge ueber das Telefonie-Routing
und faellt bei USB-Interfaces still auf das interne Mikrofon zurueck. Kanalzahl und
Kanalbelegung eines USB-Geraets kennt der Browser nicht. Das Plugin listet alle
Eingaenge mit Kanalzahl, setzt das gewaehlte Geraet fest (`setPreferredDevice`), nimmt
alle Kanaele auf und liefert das gewaehlte Kanalpaar an dieselbe Messung wie im Browser.

## Fuer Tester: Android-App
1. Am Telefon die Releases-Seite des Repos oeffnen, beim neuesten Release `LuMeter.apk` laden und installieren
   (Installation aus unbekannten Quellen fuer den Browser bzw. Dateimanager erlauben).
2. Interface per OTG anschliessen (stromhungrige Interfaces: aktiver Hub mit Netzteil).
3. LuMeter oeffnen. Unter **Eingang** das USB-Geraet waehlen; die Liste zeigt Typ und
   Kanalzahl. Unter **Kanaele** das Kanalpaar waehlen (H8 Multitrack: z. B. 1/2 oder
   die Summen-Kanaele).
4. **Start**, Mikrofon-Berechtigung erlauben.

Die Statuszeile zeigt, welches Geraet Android tatsaechlich verwendet. Nimmt Android
trotzdem vom internen Mikrofon auf, erscheint eine Warnung. Dann unter **Diagnose**
„Diagnose kopieren“ tippen und den Text melden.

## Fuer Tester: Browser am PC
Seite (GitHub Pages) in Chrome oder Edge oeffnen, Eingang waehlen, **Start**,
Mikrofon-Freigabe erlauben. Windows-Eingang: Pegel 100, Audioverbesserungen aus.

## Version
Die Version steht oben rechts in der App und in der ersten Zeile der Diagnose,
in der Android-App ergaenzt um die Build-Nummer, z. B. `0.4.0 (Build 12)`.
Einzige Quelle ist `version.js`; Offline-Cache und Android-Build lesen sie von dort.
Bei jedem Release dort erhoehen.

## Bedienung
- **Anhalten** gibt den Eingang frei und behaelt alle Werte; **Start** misst I und LRA weiter.
- **Zuruecksetzen** beginnt eine neue Messung.
- Referenz frei waehlbar (0,5-LU-Schritte). Beispiel: +9 LU → −14 LUFS wird als 0 LU angezeigt.
- „Bei 0 dBTP“: Integrated nach Normalisierung des True Peak auf 0 dBTP (I − TP),
  relativ zur Referenz; daneben PLR (TP − I).

## Kurztest Kalibrierung
1-kHz-Sinus auf L und R, Eingangsgain so, dass **Sample Peak −23,0 dBFS** zeigt,
Referenz 0 LU (−23), Zuruecksetzen, 30 s laufen lassen.
Soll: **Integrated 0,0 LU** (±0,1). Nur linker Kanal: −3,0 LU.

## Android-App bauen
**Automatisch (empfohlen):** Bei jedem Hochladen auf `main` baut GitHub Actions das APK
(`.github/workflows/android.yml`) und legt ein Release mit `LuMeter.apk` an. Lokal ist
dafuer nichts noetig. Fortschritt unter **Actions**, Ergebnis unter **Releases**.
Einmalig pruefen: **Settings > Actions > General > Workflow permissions** auf
„Read and write permissions“, sonst darf der Workflow kein Release anlegen.

Alle Builds sind mit `android/app/lumeter-debug.keystore` signiert. Neue APKs lassen sich
dadurch ueber alte installieren. Der Schluessel ist nur fuer Testversionen gedacht.

**Lokal (optional):** Node.js (LTS), JDK 21, Android SDK mit Plattform 36.
```
npm install
npm run sync
```
Dann in Android Studio `npm run open` und **Build > Build APK(s)**, oder auf der
Kommandozeile mit `android/local.properties`:
```
sdk.dir=E\:\\Program Files (x86)\\Microsoft Visual Studio\\Shared\\Android\\android-sdk
```
```
set JAVA_HOME=E:\Program Files\OpenJDK\jdk-21.0.11.10-hotspot
cd android
gradlew.bat assembleDebug
```
Ergebnis: `android/app/build/outputs/apk/debug/app-debug.apk`.

## Lokal im Browser (Entwicklung)
```
py -m http.server 8000      # oder: npx serve -l 8000
```
Dann `http://localhost:8000`. `file://` funktioniert nicht.

## Dateien
| Datei | Inhalt |
| --- | --- |
| `version.js` | Versionsnummer (einzige Quelle) |
| `index.html`, `styles.css` | Oberflaeche |
| `app.js` | Eingang (Browser oder Plugin), M/S/I/LRA, Gating, Referenz, Einstellungen, Diagnose |
| `r128-processor.js` | AudioWorklet: K-Weighting, Sample-Peak, True-Peak (4x); nimmt Browser-Eingang oder PCM vom Plugin |
| `sw.js`, `manifest.webmanifest`, `icon-*.png` | Offline-Betrieb und Installation im Browser |
| `android/app/src/main/java/de/lumeter/app/UsbAudioPlugin.java` | Natives Plugin: Geraeteliste, Kanalwahl, Aufnahme, Routing-Pruefung |
| `android/app/src/main/java/de/lumeter/app/MainActivity.java` | Registriert das Plugin |
| `capacitor.config.json`, `package.json`, `scripts/copy-web.mjs` | Capacitor-Projekt |

## Messung
- K-Weighting-Koeffizienten aus der tatsaechlichen Abtastrate; bei 48 kHz identisch mit
  den Referenzwerten der Spezifikation.
- Gepruefte Sollwerte: 1 kHz, −23 dBFS auf L+R → −23,0 LUFS; 997 Hz, 0 dBFS nur L →
  −3,01 LUFS (44,1 / 48 / 96 kHz). Ueber den App-Pfad (PCM vom Plugin) identisch.

## Bekannte Grenzen
- Browser: nur die ersten zwei Kanaele, keine Kanalwahl; auf Android unzuverlaessige
  Geraetewahl (deshalb die App).
- App: Erscheint ein Interface nicht in Androids eigener Geraeteliste, kann auch die App
  es nicht oeffnen.
- Integrated/LRA halten alle Bloecke im Speicher; unkritisch bis einige Stunden.
