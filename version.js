// version.js – einzige Quelle der LuMeter-Version.
// Bei jedem Release hier erhoehen. Daraus lesen: Oberflaeche und Diagnose
// (app.js), Offline-Cache (sw.js) und Android-Build (android/app/build.gradle).
// "self" funktioniert sowohl im Fenster als auch im Service Worker.
self.LUMETER_VERSION = '0.4.1';
