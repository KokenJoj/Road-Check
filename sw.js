// Offline support: app files = network first (always fresh when online),
// MediaPipe library/wasm/model = cache first (versioned URLs never change).
const VER = 'sds-2.0.1';
// no 'index.html' here: hosts like Cloudflare Pages redirect it to './', and a redirected
// response cannot be used to answer a page navigation
const APP = ['./', 'css/style.css', 'js/app.js', 'js/engine.js', 'js/testmode.js', 'js/i18n.js', 'js/storage.js',
  'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];
const CDN = /^https:\/\/(cdn\.jsdelivr\.net\/npm\/@mediapipe|storage\.googleapis\.com\/mediapipe-models)\//;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VER).then(c => c.addAll(APP)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VER && k !== 'sds-cdn').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (CDN.test(req.url)) {
    e.respondWith(caches.open('sds-cdn').then(async c => {
      const hit = await c.match(req); if (hit) return hit;
      const res = await fetch(req); if (res.ok) c.put(req, res.clone()); return res;
    }));
    return;
  }
  if (new URL(req.url).origin !== location.origin) return;
  e.respondWith(fetch(req).then(res => {
    if (res.ok && !res.redirected) { const cp = res.clone(); caches.open(VER).then(c => c.put(req, cp)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || (req.mode === 'navigate' ? caches.match('./') : undefined))));
});
