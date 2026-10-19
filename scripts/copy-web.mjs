// Kopiert die Web-App aus dem Repo-Hauptverzeichnis nach www/ (webDir fuer Capacitor).
// Das Hauptverzeichnis bleibt die Quelle fuer GitHub Pages; www/ wird nur erzeugt.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'www');
const files = [
  'index.html', 'version.js', 'app.js', 'r128-processor.js', 'styles.css', 'sw.js',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of files) cpSync(join(root, f), join(out, f));
console.log(`www/ aktualisiert (${files.length} Dateien)`);
