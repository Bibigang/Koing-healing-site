// sw.js — cache-first app shell for 지켜봄. Bump VERSION to invalidate.
const VERSION = 'jkb-v3';
const SHELL_CACHE = `${VERSION}-shell`;
const RUNTIME_CACHE = `${VERSION}-runtime`;
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon.svg',
  './fonts/gamdasal.woff2',
  './js/app.js',
  './js/copy.js',
  './js/store.js',
  './js/session.js',
  './js/vision.js',
  './js/audio.js',
  './js/sensors.js',
];
// Third-party assets worth keeping offline (MediaPipe bundle/wasm/model, font CSS).
const RUNTIME_HOSTS = ['cdn.jsdelivr.net', 'storage.googleapis.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !RUNTIME_HOSTS.includes(url.hostname)) return;
  if (sameOrigin && !url.pathname.startsWith(new URL('./', self.registration.scope).pathname)) return;

  event.respondWith(
    (async () => {
      const cacheName = sameOrigin ? SHELL_CACHE : RUNTIME_CACHE;
      const cache = await caches.open(cacheName);
      // navigations: serve the shell regardless of query string (?demo=1 etc.)
      const key = req.mode === 'navigate' ? './index.html' : req;
      const cached = await cache.match(key, { ignoreSearch: req.mode === 'navigate' });
      const network = fetch(req)
        .then((res) => {
          if (res && (res.ok || res.type === 'opaque')) cache.put(key, res.clone()).catch(() => {});
          return res;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(network); // refresh in background
        return cached;
      }
      const res = await network;
      return res || new Response('offline', { status: 503, statusText: 'offline' });
    })(),
  );
});
