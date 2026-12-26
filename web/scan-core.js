// The scanner's logic: finding a page in a photo, straightening it, and the
// clean-up filters. Plain arithmetic on pixel arrays with no DOM, so it runs in
// the scan worker, on the page, and in Node for the tests (tests/scan-core.test.mjs).
//
// A "quad" is the page's four corners as {x, y}, always in the order top left,
// top right, bottom right, bottom left. Stored quads use fractions of the photo
// (0 to 1), so they fit any size the photo is drawn at.

// ------------------------------------------------------------- corners ---

const cross = (a, b, c) => (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function orderCorners(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4;
  const cy = points.reduce((s, p) => s + p.y, 0) / 4;
  // clockwise on screen (y points down), then start at the one nearest the top left
  const round = [...points].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let first = 0;
  for (let i = 1; i < 4; i++) if (round[i].x + round[i].y < round[first].x + round[first].y) first = i;
  return [0, 1, 2, 3].map((i) => ({ x: round[(first + i) % 4].x, y: round[(first + i) % 4].y }));
}

export function quadArea(q) {
  let a = 0;
  for (let i = 0; i < 4; i++) { const p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; }
  return a / 2; // positive when the corners are in order
}

// Usable: the corners go round in order, no side crosses another, none is
// squashed flat. Works on fractional quads.
export function isValidQuad(q, minArea = 0.002, minSide = 0.02) {
  if (!Array.isArray(q) || q.length !== 4) return false;
  if (!q.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) return false;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const ab = dist(a, b), bc = dist(b, c);
    if (ab < minSide || cross(a, b, c) <= 0.05 * ab * bc) return false; // turns by at least 3 degrees
  }
  return quadArea(q) >= minArea;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// A corner dragged to a new place, or the quad unchanged if that would twist it.
export function moveCorner(q, i, to) {
  const next = q.map((p, k) => (k === i ? { x: clamp(to.x, 0, 1), y: clamp(to.y, 0, 1) } : p));
  return isValidQuad(next) ? next : q;
}

export const insetQuad = (m = 0.08) =>
  [{ x: m, y: m }, { x: 1 - m, y: m }, { x: 1 - m, y: 1 - m }, { x: m, y: 1 - m }];

// Moves every side inwards by d, so a found outline that is a hair too wide
// doesn't leave a dark line of table along the page's edge.
export const tuckIn = (q, d) => q.map((p, i) => {
  const out = { ...p };
  for (const n of [q[(i + 1) % 4], q[(i + 3) % 4]]) {
    const len = Math.hypot(n.x - p.x, n.y - p.y) || 1;
    out.x += (d * (n.x - p.x)) / len;
    out.y += (d * (n.y - p.y)) / len;
  }
  return out;
});

export const scaleQuad = (q, sx, sy) => q.map((p) => ({ x: p.x * sx, y: p.y * sy }));

// ---------------------------------------------------------------- sizes ---

// Shrinks (never enlarges) to at most this many pixels and this long a side.
export function fitSize(w, h, maxPixels, maxSide = Infinity) {
  const s = Math.min(1, Math.sqrt(maxPixels / (w * h)), maxSide / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

// The true width/height of a flat rectangle photographed at an angle (Zhang &
// He, "Whiteboard scanning"). Assumes the photo wasn't cropped off-centre.
// Returns null when the view is too square-on to tell, where side lengths are
// already right, or when the answer would need an impossible lens.
function trueRatio(q, W, H) {
  const u = W / 2, v = H / 2;
  const m = [q[0], q[1], q[3], q[2]].map((p) => [p.x - u, p.y - v, 1]); // tl tr bl br
  const x3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const [m1, m2, m3, m4] = m;
  const k2 = dot(x3(m1, m4), m3) / dot(x3(m2, m4), m3);
  const k3 = dot(x3(m1, m4), m2) / dot(x3(m3, m4), m2);
  const n2 = m2.map((c, i) => k2 * c - m1[i]);
  const n3 = m3.map((c, i) => k3 * c - m1[i]);
  if (Math.abs(n2[2]) < 0.04 || Math.abs(n3[2]) < 0.04) return null;
  const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
  const long = Math.max(W, H);
  if (!(f2 > (0.5 * long) ** 2 && f2 < (2.5 * long) ** 2)) return null;
  const len = (n) => Math.sqrt((n[0] * n[0] + n[1] * n[1]) / f2 + n[2] * n[2]);
  return len(n2) / len(n3);
}

// Size of the straightened page for a quad in pixels of a W x H photo.
export function outputSize(q, W, H, maxPixels, maxSide) {
  let w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  let h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const measured = w / h, r = trueRatio(q, W, H);
  // corners are never exact, so only a modest correction is believed
  if (r && r / measured > 0.6 && r / measured < 1.67) { if (r > measured) w = h * r; else h = w / r; }
  return fitSize(w, h, maxPixels, maxSide);
}

// -------------------------------------------------------- straightening ---

// 3x3 matrix taking the unit square to the quad.
export function squareToQuad([a, b, c, d]) {
  const sx = a.x - b.x + c.x - d.x, sy = a.y - b.y + c.y - d.y;
  const dx1 = b.x - c.x, dx2 = d.x - c.x, dy1 = b.y - c.y, dy2 = d.y - c.y;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
  return [b.x - a.x + g * b.x, d.x - a.x + h * d.x, a.x, b.y - a.y + g * b.y, d.y - a.y + h * d.y, a.y, g, h, 1];
}

// Pulls the quad (in source pixels) out of an RGBA image as a w x h rectangle.
export function warp(src, sw, sh, quad, w, h) {
  const m = squareToQuad(quad);
  const out = new Uint8ClampedArray(w * h * 4);
  const maxX = sw - 1.001, maxY = sh - 1.001;
  for (let y = 0, o = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++, o += 4) {
      const u = (x + 0.5) / w;
      const z = m[6] * u + m[7] * v + 1;
      let px = (m[0] * u + m[1] * v + m[2]) / z - 0.5;
      let py = (m[3] * u + m[4] * v + m[5]) / z - 0.5;
      px = px < 0 ? 0 : px > maxX ? maxX : px;
      py = py < 0 ? 0 : py > maxY ? maxY : py;
      const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0;
      const i = (y0 * sw + x0) * 4, j = i + sw * 4;
      const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
      out[o] = src[i] * wa + src[i + 4] * wb + src[j] * wc + src[j + 4] * wd;
      out[o + 1] = src[i + 1] * wa + src[i + 5] * wb + src[j + 1] * wc + src[j + 5] * wd;
      out[o + 2] = src[i + 2] * wa + src[i + 6] * wb + src[j + 2] * wc + src[j + 6] * wd;
      out[o + 3] = 255;
    }
  }
  return out;
}

// -------------------------------------------------------------- filters ---

export const FILTERS = ["document", "original", "grayscale", "bw"];

// The colour of the bare paper across the page, as a coarse grid: for each
// cell, a bright (not the brightest) value of each channel. Cells covered by
// something dark borrow from the paper around them.
export function paperGrid(px, w, h) {
  const cell = Math.max(8, Math.round(Math.max(w, h) / 40));
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const raw = new Float32Array(gw * gh * 3);
  const step = Math.max(1, Math.floor(cell / 16));
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      hist.forEach((b) => b.fill(0));
      let n = 0;
      for (let y = gy * cell; y < Math.min(h, (gy + 1) * cell); y += step) {
        for (let x = gx * cell; x < Math.min(w, (gx + 1) * cell); x += step, n++) {
          const i = (y * w + x) * 4;
          hist[0][px[i]]++; hist[1][px[i + 1]]++; hist[2][px[i + 2]]++;
        }
      }
      for (let c = 0; c < 3; c++) {
        let left = n * 0.2, v = 255;
        while (v > 0 && (left -= hist[c][v]) > 0) v--;
        raw[(gy * gw + gx) * 3 + c] = v;
      }
    }
  }
  const lum = (a, i) => a[i] + a[i + 1] + a[i + 2];
  let filled = raw;
  const R = 4;
  // Ink and pictures borrow the paper colour from around them, working inwards
  // from the edge, so the middle of a large picture gets it too.
  for (let pass = 0, changed = true; changed && pass < 12; pass++) {
    changed = false;
    const next = filled.slice();
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const at = (gy * gw + gx) * 3, own = lum(filled, at);
        let best = at;
        for (let y = Math.max(0, gy - R); y <= Math.min(gh - 1, gy + R); y++) {
          for (let x = Math.max(0, gx - R); x <= Math.min(gw - 1, gx + R); x++) {
            const k = (y * gw + x) * 3;
            if (lum(filled, k) > lum(filled, best)) best = k;
          }
        }
        // A shadow keeps the paper's tint and is rarely below a third of its
        // brightness. Anything else this dark is ink or a picture.
        const light = lum(filled, best) || 1;
        let tint = 0;
        for (let c = 0; c < 3; c++) tint = Math.max(tint, Math.abs(filled[at + c] / (own || 1) - filled[best + c] / light));
        if (own < 0.32 * light || (own < 0.8 * light && tint > 0.05)) {
          for (let c = 0; c < 3; c++) next[at + c] = filled[best + c];
          changed = true;
        }
      }
    }
    filled = next;
  }
  // smooth, so no cell edges show
  const grid = new Float32Array(filled.length);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let y = Math.max(0, gy - 1); y <= Math.min(gh - 1, gy + 1); y++)
      for (let x = Math.max(0, gx - 1); x <= Math.min(gw - 1, gx + 1); x++) { s += filled[(y * gw + x) * 3 + c]; n++; }
    grid[(gy * gw + gx) * 3 + c] = Math.max(24, s / n);
  }
  return { grid, gw, gh, cell };
}

// Where paper starts being plain white, from how grainy the photo is. Clean
// photos keep faint pencil; dark, grainy ones need more room to hide the grain.
export function whitePoint(px, w, h, { grid, gw, cell }) {
  const diffs = [];
  const step = Math.max(1, Math.round(Math.sqrt((w * h) / 20000)));
  for (let y = 0; y < h; y += step) for (let x = 0; x < w - 2; x += step) {
    const i = (y * w + x) * 4 + 1; // green, the cleanest channel
    diffs.push(Math.abs(px[i] - px[i + 8]) / grid[(((y / cell) | 0) * gw + ((x / cell) | 0)) * 3 + 1]);
  }
  const grain = diffs.sort((a, b) => a - b)[diffs.length >> 1] / 0.95; // about one standard deviation
  return clamp(0.95 - 1.5 * grain, 0.72, 0.93);
}

// How bright a pixel ends up, from its brightness relative to the paper (0..1+).
export function documentTone(v, white = 0.93) {
  if (v >= white) return 255;
  const t = (v - 0.06) / (white - 0.06);
  return t <= 0 ? 0 : 255 * t ** 1.3; // the bend keeps light pencil visible
}
export function bwTone(v, white = 0.93) {
  return 255 * clamp((v - white + 0.25) / 0.14, 0, 1); // a short ramp, so letters have smooth edges
}

export function adjustTone(v, brightness, contrast) {
  const k = contrast >= 0 ? 1 + contrast / 40 : 1 + contrast / 70;
  return clamp((v - 128) * k + 128 + brightness * 1.6, 0, 255);
}

const TABLE = 512; // tone tables cover paper-relative brightness 0..2

// Applies a filter plus brightness and contrast (-50..50) in place.
export function applyFilter(px, w, h, { filter = "document", brightness = 0, contrast = 0 } = {}) {
  const adjust = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) adjust[i] = Math.round(adjustTone(i, brightness, contrast));

  if (filter === "original" || filter === "grayscale") {
    for (let i = 0; i < px.length; i += 4) {
      if (filter === "grayscale") {
        px[i] = px[i + 1] = px[i + 2] = adjust[(px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8];
      } else { px[i] = adjust[px[i]]; px[i + 1] = adjust[px[i + 1]]; px[i + 2] = adjust[px[i + 2]]; }
    }
    return px;
  }

  const tone = filter === "bw" ? bwTone : documentTone;
  const paper = paperGrid(px, w, h), { grid, gw, gh, cell } = paper;
  const white = whitePoint(px, w, h, paper);
  const table = new Uint8ClampedArray(TABLE);
  for (let i = 0; i < TABLE; i++) table[i] = adjust[Math.round(tone((i * 2) / TABLE, white))];
  const k = TABLE / 2;
  for (let y = 0, i = 0; y < h; y++) {
    const gy = clamp((y + 0.5) / cell - 0.5, 0, gh - 1), y0 = gy | 0, y1 = Math.min(gh - 1, y0 + 1), fy = gy - y0;
    const r0 = y0 * gw * 3, r1 = y1 * gw * 3;
    for (let x = 0; x < w; x++, i += 4) {
      const gx = clamp((x + 0.5) / cell - 0.5, 0, gw - 1), x0 = gx | 0, x1 = Math.min(gw - 1, x0 + 1), fx = gx - x0;
      const a = r0 + x0 * 3, b = r0 + x1 * 3, c = r1 + x0 * 3, d = r1 + x1 * 3;
      const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
      const R = grid[a] * wa + grid[b] * wb + grid[c] * wc + grid[d] * wd;
      const G = grid[a + 1] * wa + grid[b + 1] * wb + grid[c + 1] * wc + grid[d + 1] * wd;
      const B = grid[a + 2] * wa + grid[b + 2] * wb + grid[c + 2] * wc + grid[d + 2] * wd;
      if (filter === "bw") {
        const v = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) / (R * 77 + G * 150 + B * 29);
        px[i] = px[i + 1] = px[i + 2] = table[Math.min(TABLE - 1, (v * k) | 0)];
      } else {
        px[i] = table[Math.min(TABLE - 1, ((px[i] / R) * k) | 0)];
        px[i + 1] = table[Math.min(TABLE - 1, ((px[i + 1] / G) * k) | 0)];
        px[i + 2] = table[Math.min(TABLE - 1, ((px[i + 2] / B) * k) | 0)];
      }
    }
  }
  return px;
}

// ------------------------------------------------------ finding the page ---

export const DETECT_SIDE = 360; // photos are shrunk to this before looking for the page

function blur(src, w, h) { // 1 4 6 4 1, both ways
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const r = y * w, a = Math.max(0, x - 2), b = Math.max(0, x - 1), d = Math.min(w - 1, x + 1), e = Math.min(w - 1, x + 2);
    tmp[r + x] = (src[r + a] + src[r + e] + 4 * (src[r + b] + src[r + d]) + 6 * src[r + x]) / 16;
  }
  for (let y = 0; y < h; y++) {
    const a = Math.max(0, y - 2) * w, b = Math.max(0, y - 1) * w, c = y * w, d = Math.min(h - 1, y + 1) * w, e = Math.min(h - 1, y + 2) * w;
    for (let x = 0; x < w; x++) out[c + x] = (tmp[a + x] + tmp[e + x] + 4 * (tmp[b + x] + tmp[d + x]) + 6 * tmp[c + x]) / 16;
  }
  return out;
}

// Strength and direction of the colour change at every pixel, thinned to ridges.
function edges(px, w, h) {
  const n = w * h, gx = new Float32Array(n), gy = new Float32Array(n), mag = new Float32Array(n);
  for (let c = 0; c < 3; c++) {
    const ch = new Float32Array(n);
    for (let i = 0; i < n; i++) ch[i] = px[i * 4 + c];
    const b = blur(ch, w, h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const dx = b[i - w + 1] + 2 * b[i + 1] + b[i + w + 1] - b[i - w - 1] - 2 * b[i - 1] - b[i + w - 1];
      const dy = b[i + w - 1] + 2 * b[i + w] + b[i + w + 1] - b[i - w - 1] - 2 * b[i - w] - b[i - w + 1];
      const m = Math.hypot(dx, dy);
      if (m > mag[i]) { mag[i] = m; gx[i] = dx; gy[i] = dy; }
    }
  }
  const ridge = [];
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x, m = mag[i];
    if (m < 6) continue; // sensor noise
    const ax = Math.abs(gx[i]), ay = Math.abs(gy[i]);
    const step = ax > 2.4 * ay ? 1 : ay > 2.4 * ax ? w : gx[i] * gy[i] > 0 ? w + 1 : w - 1;
    if (m >= mag[i - step] && m > mag[i + step]) ridge.push(i);
  }
  return { gx, gy, mag, ridge };
}

const ANGLES = 180;
const COS = Float32Array.from({ length: ANGLES }, (_, t) => Math.cos((t * Math.PI) / ANGLES));
const SIN = Float32Array.from({ length: ANGLES }, (_, t) => Math.sin((t * Math.PI) / ANGLES));

// The strongest straight lines (Hough transform), as { c, s, r }: x*c + y*s = r
function findLines(e, w, h, count) {
  const diag = Math.ceil(Math.hypot(w, h)), bins = 2 * diag + 1;
  const votes = new Float32Array(ANGLES * bins);
  const sorted = Float32Array.from(e.ridge, (i) => e.mag[i]).sort();
  const strong = sorted[Math.floor(sorted.length * 0.85)] || 1;
  for (const i of e.ridge) {
    const x = i % w, y = (i / w) | 0;
    // faint edges still count, so white paper on a white table has a chance
    const weight = Math.sqrt(Math.min(1, e.mag[i] / strong));
    const at = Math.round((Math.atan2(e.gy[i], e.gx[i]) * ANGLES) / Math.PI);
    for (let d = -3; d <= 3; d++) {
      const t = (at + d + 2 * ANGLES) % ANGLES;
      votes[t * bins + Math.round(x * COS[t] + y * SIN[t]) + diag] += weight;
    }
  }
  const score = (t, r) => votes[t * bins + r] + 0.6 * ((votes[t * bins + r - 1] || 0) + (votes[t * bins + r + 1] || 0));
  const minVotes = Math.min(w, h) * 0.12;
  const peaks = [];
  for (let t = 0; t < ANGLES; t++) for (let r = 1; r < bins - 1; r++) {
    if (votes[t * bins + r] < minVotes / 3) continue;
    const s = score(t, r);
    if (s >= minVotes) peaks.push({ t, r: r - diag, s });
  }
  peaks.sort((a, b) => b.s - a.s);
  const lines = [];
  const cx = w / 2, cy = h / 2;
  for (const p of peaks) {
    if (lines.length >= count) break;
    const same = lines.some((l) => {
      const dt = Math.abs(l.t - p.t), turn = Math.min(dt, ANGLES - dt);
      if (turn > 7) return false;
      // compare where each passes the middle of the photo
      const a = p.r - (cx * COS[p.t] + cy * SIN[p.t]);
      let b = l.r - (cx * COS[l.t] + cy * SIN[l.t]);
      if (dt > ANGLES / 2) b = -b;
      return Math.abs(a - b) < 5 + turn;
    });
    if (!same) lines.push({ ...p, c: COS[p.t], s: SIN[p.t] });
  }
  return lines;
}

function meet(a, b) {
  const d = a.c * b.s - b.c * a.s;
  if (Math.abs(d) < 0.3) return null; // nearly parallel
  return { x: (a.r * b.s - b.r * a.s) / d, y: (a.c * b.r - b.c * a.r) / d };
}

// Share of a side that has a matching edge under it. `lighter` is the share
// where the inside is the lighter part, as paper usually is.
function sideSupport(e, w, h, a, b, inX, inY, floor) {
  const len = dist(a, b), n = Math.max(8, Math.min(48, Math.round(len / 4)));
  let hit = 0, lighter = 0;
  for (let k = 0; k < n; k++) {
    const f = (k + 0.5) / n, x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f;
    let best = 0, sign = 0;
    for (let d = -2; d <= 2; d++) {
      const px = Math.round(x + inX * d), py = Math.round(y + inY * d);
      if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) continue;
      const i = py * w + px, m = e.mag[i];
      if (m <= best || m < floor) continue;
      const along = (e.gx[i] * inX + e.gy[i] * inY) / m;
      if (Math.abs(along) > 0.88) { best = m; sign = along; }
    }
    if (best) { hit++; if (sign > 0) lighter++; }
  }
  return { hit: hit / n, lighter: lighter / n };
}

function inward(a, b) { // unit normal pointing into a clockwise quad
  const l = dist(a, b) || 1;
  return [-(b.y - a.y) / l, (b.x - a.x) / l];
}

function scoreQuad(e, w, h, q, floor) {
  let min = 1, sum = 0, runOn = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], [nx, ny] = inward(a, b);
    const s = sideSupport(e, w, h, a, b, nx, ny, floor);
    const side = Math.max(s.lighter, 0.75 * s.hit) * 0.7 + s.hit * 0.3;
    if (side < 0.3) return null;
    min = Math.min(min, side);
    sum += side;
    // a line that carries on past the corners belongs to the table, not the page
    const ext = 0.15;
    const a2 = { x: a.x - (b.x - a.x) * ext, y: a.y - (b.y - a.y) * ext };
    const b2 = { x: b.x + (b.x - a.x) * ext, y: b.y + (b.y - a.y) * ext };
    runOn += sideSupport(e, w, h, a2, a, nx, ny, floor).hit + sideSupport(e, w, h, b, b2, nx, ny, floor).hit;
  }
  const area = quadArea(q) / (w * h);
  const support = 0.5 * min + 0.5 * (sum / 4);
  return { min, support, score: support * area ** 0.22 * (1 - 0.3 * (runOn / 8)) };
}

// Fits each side to the edge pixels beside it, for corners finer than the
// line search's one-degree steps.
function refine(e, w, h, q) {
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], [nx, ny] = inward(a, b);
    const len = dist(a, b);
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (const k of e.ridge) {
      const x = k % w, y = (k / w) | 0;
      const off = (x - a.x) * nx + (y - a.y) * ny;
      if (Math.abs(off) > 3) continue;
      const t = ((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / (len * len);
      if (t < 0.04 || t > 0.96) continue;
      if (Math.abs(e.gx[k] * nx + e.gy[k] * ny) < 0.88 * e.mag[k]) continue;
      n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
    }
    if (n < 8) { const c = nx, s = ny; lines.push({ c, s, r: a.x * c + a.y * s }); continue; }
    const mx = sx / n, my = sy / n;
    const dir = 0.5 * Math.atan2(2 * (sxy / n - mx * my), sxx / n - mx * mx - (syy / n - my * my));
    const c = -Math.sin(dir), s = Math.cos(dir);
    lines.push({ c, s, r: mx * c + my * s });
  }
  const out = [0, 1, 2, 3].map((i) => meet(lines[(i + 3) % 4], lines[i]));
  const moved = 0.04 * Math.max(w, h);
  return out.every((p, i) => p && dist(p, q[i]) < moved) ? out : q;
}

// Looks for a page in a small RGBA image. Returns { quad, score } with the quad
// in fractions, or null when nothing looks enough like a page.
export function detectPage(px, w, h) {
  const e = edges(px, w, h);
  if (e.ridge.length < 40) return null;
  const lines = findLines(e, w, h, 26);
  const mags = Float32Array.from(e.ridge, (i) => e.mag[i]).sort();
  const floor = Math.max(6, Math.min(40, mags[Math.floor(mags.length * 0.5)] * 0.6));

  // opposite sides: two lines at a similar angle, some way apart
  const pairs = [];
  const gap = 0.12 * Math.min(w, h);
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    const a = lines[i], b = lines[j];
    const same = a.c * b.c + a.s * b.s;
    if (Math.abs(same) < 0.77) continue; // within 40 degrees
    const da = a.r - (a.c * w + a.s * h) / 2, db = (b.r - (b.c * w + b.s * h) / 2) * Math.sign(same);
    if (Math.abs(da - db) >= gap) pairs.push([a, b]);
  }

  let best = null;
  const slack = 0.03 * Math.max(w, h);
  for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
    const [a, b] = pairs[i], [c, d] = pairs[j];
    if (Math.abs(a.c * c.c + a.s * c.s) > 0.77) continue; // must cross, not run alongside
    const pts = [meet(a, c), meet(a, d), meet(b, d), meet(b, c)];
    if (!pts.every((p) => p && p.x > -slack && p.y > -slack && p.x < w + slack && p.y < h + slack)) continue;
    const q = orderCorners(pts);
    if (!isValidQuad(q, 0.05 * w * h, 0.1 * Math.min(w, h))) continue;
    // nothing can beat the best so far on size alone
    if (best && (quadArea(q) / (w * h)) ** 0.22 <= best.score) continue;
    const s = scoreQuad(e, w, h, q, floor);
    if (s && (!best || s.score > best.score)) best = { ...s, q };
  }
  if (!best || best.min < 0.42 || best.support < 0.58) return null;
  const quad = refine(e, w, h, best.q).map((p) => ({ x: clamp(p.x / w, 0, 1), y: clamp(p.y / h, 0, 1) }));
  return isValidQuad(quad) ? { quad, score: best.support } : null;
}

// ----------------------------------------------------------- live camera ---

// What to tell the person, from the last few detections (newest last; null
// where nothing was found).
export function cameraHint(recent) {
  const last = recent.at(-1);
  if (!last) return { ready: false, text: "Point at the page" };
  if (quadArea(last) < 0.22) return { ready: false, text: "Move closer" };
  const run = recent.slice(-3);
  const steady = run.length === 3 && run.every((q) => q && q.every((p, i) => dist(p, last[i]) < 0.025));
  return steady ? { ready: true, text: "Looks good" } : { ready: false, text: "Hold steady" };
}

// --------------------------------------------------------- making the PDF ---

// Longest side in pixels and JPEG quality of each page. On US Letter these are
// about 130, 200 and 290 dots per inch.
export const QUALITIES = {
  small: { maxSide: 1400, quality: 0.6 },
  balanced: { maxSide: 2200, quality: 0.75 },
  best: { maxSide: 3300, quality: 0.88 },
};

export function scanName(date) {
  const two = (n) => String(n).padStart(2, "0");
  return `Scan-${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

// ------------------------------------------------------------ page list ---

export function movePage(list, from, to) {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const out = [...list];
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
}
