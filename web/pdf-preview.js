// Shows a finished PDF on the page itself, drawn by pdf.js. Phones differ in
// what they do with a PDF in a frame or a new tab (Android often downloads it
// or shows nothing), so this never relies on the browser's own viewer.

const ZOOMS = [1, 1.5, 2, 3];
const MAX_PIXELS = 5e6; // per page, so a zoomed page can't use up a phone's memory

// tools: { h, openPdfjs }. Returns { el, ready, close }; close() frees the memory.
export function pdfPreview({ h, openPdfjs }, data) {
  let doc = null, closed = false, zoom = 0, resize = 0;
  const pages = []; // { box, canvas, page, w, h, seen, drawn }

  const view = h("div", { class: "pv-pages", tabindex: "0", role: "group", "aria-label": "PDF preview" });
  const count = h("span", { class: "pv-count", role: "status" }, "Opening…");
  const zoomButton = (label, glyph, by) => h("button", { type: "button", class: "icon-btn", "aria-label": label, onclick: () => setZoom(zoom + by) }, glyph);
  const smaller = zoomButton("Zoom out", "−", -1), bigger = zoomButton("Zoom in", "+", 1);
  smaller.disabled = true;
  const el = h("section", { class: "pv" }, h("div", { class: "pv-bar" }, count, smaller, bigger), view);

  // Only pages on or near the screen are kept drawn
  const watcher = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = pages.find((x) => x.box === e.target);
      p.seen = e.isIntersecting;
      if (p.seen) draw(p);
      else if (p.drawn) { p.canvas.width = p.canvas.height = 0; p.drawn = 0; }
    }
  }, { root: view, rootMargin: "800px 0px" });

  const pageCanvas = (n) => h("canvas", { role: "img", "aria-label": `Page ${n}` });
  const pageWidth = () => Math.max(120, view.clientWidth - 20) * ZOOMS[zoom];

  function layout() {
    const w = pageWidth();
    for (const p of pages) { p.box.style.width = `${w}px`; p.box.style.height = `${(w * p.h) / p.w}px`; }
  }

  async function draw(p) {
    const want = pageWidth();
    if (closed || p.busy || p.drawn === want) return;
    p.busy = true;
    try {
      let scale = (want * Math.min(3, window.devicePixelRatio || 1)) / p.w;
      scale *= Math.min(1, Math.sqrt(MAX_PIXELS / (p.w * p.h * scale * scale)));
      const viewport = p.page.getViewport({ scale });
      const canvas = pageCanvas(p.page.pageNumber);
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await p.page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport, intent: "print" }).promise;
      if (closed) return;
      p.canvas.replaceWith(canvas);
      p.canvas.width = p.canvas.height = 0;
      p.canvas = canvas;
      p.drawn = want;
      p.page.cleanup();
    } catch (e) {
      if (!closed) console.error(e);
    } finally { p.busy = false; }
    if (closed) return;
    if (!p.seen) { p.canvas.width = p.canvas.height = 0; p.drawn = 0; } else if (p.drawn && p.drawn !== pageWidth()) draw(p);
  }

  function redraw() {
    layout();
    pages.filter((p) => p.seen).forEach(draw);
  }

  function setZoom(to) {
    const next = Math.min(ZOOMS.length - 1, Math.max(0, to));
    if (next === zoom) return;
    // keep the middle of the view in the middle
    const k = ZOOMS[next] / ZOOMS[zoom];
    const x = (view.scrollLeft + view.clientWidth / 2) * k, y = (view.scrollTop + view.clientHeight / 2) * k;
    zoom = next;
    smaller.disabled = zoom === 0;
    bigger.disabled = zoom === ZOOMS.length - 1;
    redraw();
    view.scrollTo(x - view.clientWidth / 2, y - view.clientHeight / 2);
  }

  function currentPage() {
    const mid = view.scrollTop + view.clientHeight / 2;
    const at = pages.findIndex((p) => p.box.offsetTop + p.box.offsetHeight > mid);
    const text = `Page ${(at < 0 ? pages.length : at + 1)} of ${pages.length}`;
    if (count.textContent !== text) count.textContent = text;
  }
  view.addEventListener("scroll", currentPage, { passive: true });

  const sizes = new ResizeObserver(() => { clearTimeout(resize); resize = setTimeout(() => !closed && redraw(), 150); });

  async function open() {
    const d = await openPdfjs(data);
    if (closed) return d.close();
    doc = d;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      if (closed) return;
      const { width, height } = page.getViewport({ scale: 1 });
      const canvas = pageCanvas(i);
      const box = h("div", { class: "pv-page" }, canvas);
      pages.push({ box, canvas, page, w: width, h: height, seen: false, drawn: 0 });
      view.append(box);
    }
    layout();
    currentPage();
    pages.forEach((p) => watcher.observe(p.box));
    sizes.observe(view);
  }

  const ready = open().catch((e) => {
    if (closed) return;
    console.error(e);
    el.replaceChildren(h("p", { class: "hint" }, "The preview couldn't be shown here, but the PDF is ready."));
  });

  return { el, ready, close() {
    if (closed) return;
    closed = true;
    watcher.disconnect();
    sizes.disconnect();
    clearTimeout(resize);
    pages.forEach((p) => { p.canvas.width = p.canvas.height = 0; });
    doc?.close();
  } };
}
