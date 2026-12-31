// There is none any more: it kept copies of files the browser keeps by itself (Cache-Control: immutable), and every request
// for a picture went through it. A browser that still has it asks for this file, and is rid of it and of its copies.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))).then(() => self.registration.unregister())
));
