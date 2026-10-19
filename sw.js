// sw.js – Offline-Betrieb.
// Strategie: Netz zuerst, Cache als Rueckfall. So kommt jede neue Version
// sofort an, solange Netz da ist, und ohne Netz laeuft die zuletzt geladene.

// Cache-Name folgt der Version: neue Version = neuer Cache, alter wird geloescht.
importScripts('version.js');
const CACHE = `lumeter-${self.LUMETER_VERSION}`;
const FILES = [
  './',
  './index.html',
  './version.js',
  './styles.css',
  './app.js',
  './r128-processor.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
  );
});
