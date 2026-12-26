// The scanner's heavy work, off the main thread. Lives as long as the scan tool
// is open; app.js starts it through safe-worker.js so it can't reach any other
// site. Photos arrive and leave as memory only; nothing is stored.

import { applyFilter, detectPage, fitSize, outputSize, scaleQuad, tuckIn, warp, DETECT_SIDE, QUALITIES } from "./scan-core.js";

// Photos are kept at up to 12 megapixels and pages made at up to 8 (about US
// Letter at 300 dpi). One 12 MP photo is 48 MB once opened, so this is what
// keeps a mid-range phone within its memory. Only one is ever open at a time.
const PHOTO_PIXELS = 12e6;
const PHOTO_SIDE = 4096;
const PAGE_PIXELS = 8e6;

function draw(source, w, h) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff"; // see-through pictures get white paper
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  return { canvas, ctx };
}

const free = (canvas) => { canvas.width = canvas.height = 0; };

function findPage(bitmap) {
  const s = fitSize(bitmap.width, bitmap.height, Infinity, DETECT_SIDE);
  // halve in steps first: one big jump would turn fine texture into false edges
  let src = bitmap, w = bitmap.width, h = bitmap.height, last = null;
  while (w > s.w * 3) {
    w = Math.round(w / 2); h = Math.round(h / 2);
    const next = draw(src, w, h).canvas;
    if (last) free(last);
    src = last = next;
  }
  const { canvas, ctx } = draw(src, s.w, s.h);
  const px = ctx.getImageData(0, 0, s.w, s.h).data;
  if (last) free(last);
  free(canvas);
  const quad = detectPage(px, s.w, s.h)?.quad;
  return quad ? scaleQuad(tuckIn(scaleQuad(quad, s.w, s.h), 1.25), 1 / s.w, 1 / s.h) : null;
}

// A new photo: keep an upright copy at a safe size (without location or camera
// details) and look for the page in it.
async function prepare({ bitmap }) {
  const { w, h } = fitSize(bitmap.width, bitmap.height, PHOTO_PIXELS, PHOTO_SIDE);
  const { canvas } = draw(bitmap, w, h);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 });
  let quad = null;
  try { quad = findPage(canvas); } catch (e) { console.error(e); } // corners can still be set by hand
  free(canvas);
  return { blob, w, h, quad };
}

function detect({ pixels, w, h }) {
  return detectPage(pixels, w, h)?.quad || null;
}

// The last straightened preview, so moving a slider only redoes the filter
let flat = null;

async function straighten({ blob, quad, maxSide }) {
  const key = JSON.stringify([quad, maxSide]);
  if (flat && flat.blob === blob && flat.key === key) return flat;
  flat = null;
  const bmp = await createImageBitmap(blob);
  const W = bmp.width, H = bmp.height;
  const inPhoto = scaleQuad(quad, W, H);
  const full = outputSize(inPhoto, W, H, PAGE_PIXELS);
  const out = fitSize(full.w, full.h, Infinity, maxSide);
  // read only the part of the photo around the page, shrunk to match the output
  const s = Math.min(1, (out.w / full.w) * 1.25);
  const xs = inPhoto.map((p) => p.x), ys = inPhoto.map((p) => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs)) - 2), y0 = Math.max(0, Math.floor(Math.min(...ys)) - 2);
  const cw = Math.min(W, Math.ceil(Math.max(...xs)) + 2) - x0, ch = Math.min(H, Math.ceil(Math.max(...ys)) + 2) - y0;
  const sw = Math.max(2, Math.round(cw * s)), sh = Math.max(2, Math.round(ch * s));
  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, x0, y0, cw, ch, 0, 0, sw, sh);
  bmp.close();
  const src = ctx.getImageData(0, 0, sw, sh).data;
  free(canvas);
  const local = inPhoto.map((p) => ({ x: ((p.x - x0) * sw) / cw, y: ((p.y - y0) * sh) / ch }));
  const made = { blob, key, w: out.w, h: out.h, full, px: warp(src, sw, sh, local, out.w, out.h) };
  if (maxSide <= 1600) flat = made; // full-size pages are too big to keep around
  return made;
}

// Makes a page from its photo and settings: { blob, quad, rot, filter,
// brightness, contrast, maxSide, quality }. Gives a picture to show, or a JPEG
// when a quality is asked for, plus a guess at the page's size in a Balanced PDF.
async function render(page) {
  const f = await straighten(page);
  const px = applyFilter(f === flat ? f.px.slice() : f.px, f.w, f.h, page);
  const turned = page.rot % 180 !== 0;
  let canvas = new OffscreenCanvas(f.w, f.h);
  canvas.getContext("2d").putImageData(new ImageData(px, f.w, f.h), 0, 0);
  if (page.rot) {
    const r = new OffscreenCanvas(turned ? f.h : f.w, turned ? f.w : f.h);
    const ctx = r.getContext("2d");
    ctx.translate(r.width / 2, r.height / 2);
    ctx.rotate((page.rot * Math.PI) / 180);
    ctx.drawImage(canvas, -f.w / 2, -f.h / 2);
    free(canvas);
    canvas = r;
  }
  const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: page.quality ?? QUALITIES.balanced.quality });
  const out = { w: canvas.width, h: canvas.height };
  if (page.quality) { free(canvas); return { ...out, blob: jpeg }; }
  // detail grows more slowly than pixel count
  const real = fitSize(f.full.w, f.full.h, Infinity, QUALITIES.balanced.maxSide);
  out.bytes = Math.round(jpeg.size * ((real.w * real.h) / (f.w * f.h)) ** 0.88);
  out.bitmap = canvas.transferToImageBitmap();
  return out;
}

const OPS = { prepare, detect, render };
let queue = Promise.resolve(); // one job at a time, so only one photo is open

onmessage = ({ data: { id, op, args } }) => {
  queue = queue.then(async () => {
    try {
      const result = await OPS[op](args);
      postMessage({ id, result }, result?.bitmap ? [result.bitmap] : []);
    } catch (e) {
      postMessage({ id, error: e?.message || String(e) });
    }
  });
};
