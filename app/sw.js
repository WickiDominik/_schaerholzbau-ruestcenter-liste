// Offline-Cache: App-Dateien werden beim ersten Laden gespeichert, Updates im Hintergrund geholt.
const CACHE = "cwlm-viewer-v3";
// Bei jedem Update auf dem Server CACHE hochzählen (v1 → v2 …)
const FILES = ["./", "index.html", "cwlm-reader.js", "viewer3d.js", "vendor/three/three.bundle.js", "manifest.webmanifest", "icon.svg", "icon-180.png", "icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const hit = await cache.match(e.request);
    const net = fetch(e.request).then(r => { if (r.ok) cache.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
