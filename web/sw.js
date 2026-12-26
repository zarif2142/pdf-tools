// Offline support. All of the site's own files are cached on first visit, so
// the tools keep working with no connection. The deploy workflow replaces
// __BUILD__ with the commit id, which makes browsers fetch a fresh copy of
// everything after each update.

const VERSION = "__BUILD__";
const CACHE = `pdftools-${VERSION}`;
const VIEWS = "pdftools-views"; // results opened with "Open" (see viewUrl in app.js)

const CORE = [
  "./",
  "index.html",
  "app.css",
  "app.js",
  "images.js",
  "images-to-pdf.js",
  "zip.js",
  "worker.js",
  "safe-worker.js",
  "pdf-preview.js",
  "scan.js",
  "scan-core.js",
  "scan-worker.js",
  "scan.css",
  "fill-core.js",
  "edit-core.js",
  "fill-sign.js",
  "doc-edit.js",
  "page-text.js",
  "manifest.webmanifest",
  "icon.svg",
  "icon-192.png",
  "vendor/qpdf/qpdf.js",
  "vendor/qpdf/qpdf.wasm",
  "vendor/pdfjs/pdf.min.mjs",
  "vendor/pdfjs/pdf.worker.min.mjs",
  "vendor/pdfjs/wasm/openjpeg.wasm",
  "vendor/pdfjs/wasm/jbig2.wasm",
  "vendor/pdfjs/wasm/qcms_bg.wasm",
  "vendor/heic-to/heic-to.js",
  "vendor/fonts/arimo.woff2",
  "vendor/fonts/arimo-700-normal.woff2",
  "vendor/fonts/arimo-400-italic.woff2",
  "vendor/fonts/arimo-700-italic.woff2",
  "vendor/fonts/tinos.woff2",
  "vendor/fonts/tinos-700-normal.woff2",
  "vendor/fonts/tinos-400-italic.woff2",
  "vendor/fonts/tinos-700-italic.woff2",
  "vendor/fonts/cousine.woff2",
  "vendor/fonts/cousine-700-normal.woff2",
  "vendor/fonts/cousine-400-italic.woff2",
  "vendor/fonts/cousine-700-italic.woff2",
  "vendor/fonts/dancing-script.woff2",
  "vendor/fonts/great-vibes.woff2",
  "vendor/fonts/homemade-apple.woff2",
];

self.addEventListener("install", (e) => {
  // "reload" skips the browser's own cache, which can hold files up to ten
  // minutes old: without it a new version could be stored with old files in it
  const fresh = CORE.map((f) => new Request(f, { cache: "reload" }));
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(fresh)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("pdftools-") && k !== CACHE && k !== VIEWS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Cache first; anything else from this site (fonts, character maps) is cached
// the first time it's needed.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // a result opened from the page, at an address ending in its file name, so
  // saving it from the browser's PDF viewer keeps that name
  if (url.pathname.includes("/view/")) {
    e.respondWith(caches.open(VIEWS).then((c) => c.match(url.href)).then((hit) => hit ||
      new Response("This file is no longer here. Make it again in PDF Tools.", { status: 404, headers: { "Content-Type": "text/plain" } })));
    return;
  }
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    }),
  );
});
