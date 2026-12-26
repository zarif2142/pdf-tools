// Run from the repo root:  node --test
import test from "node:test";
import assert from "node:assert/strict";
import {
  orderCorners, isValidQuad, moveCorner, insetQuad, scaleQuad, quadArea, fitSize, outputSize,
  squareToQuad, warp, paperGrid, documentTone, bwTone, adjustTone, applyFilter, detectPage, cameraHint, movePage, scanName, tuckIn,
} from "../web/scan-core.js";
import { imagesToPdf } from "../web/images-to-pdf.js";

const P = (x, y) => ({ x, y });
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} is not within ${tol} of ${b}`);

// A solid background with a page (a filled quad) on it
function scene(w, h, quad, { table = [60, 45, 35], page = [240, 240, 235], shade = () => 1 } = {}) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const inside = quad && quad.every((a, i) => {
      const b = quad[(i + 1) % 4];
      return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) >= 0;
    });
    const c = inside ? page : table, i = (y * w + x) * 4;
    for (let k = 0; k < 3; k++) px[i + k] = c[k] * shade(x, y) + ((x * 7 + y * 13) % 5) - 2;
    px[i + 3] = 255;
  }
  return px;
}

// ------------------------------------------------------------- corners

test("corners come out top left, top right, bottom right, bottom left from any order", () => {
  const want = [P(10, 12), P(90, 8), P(95, 130), P(5, 125)];
  const orders = [[0, 1, 2, 3], [3, 1, 0, 2], [2, 0, 3, 1], [1, 0, 3, 2], [3, 2, 1, 0]];
  for (const o of orders) assert.deepEqual(orderCorners(o.map((i) => want[i])), want);
});

test("a tilted page keeps its corners in clockwise order", () => {
  const q = orderCorners([P(60, 136), P(43, 15), P(6, 96), P(108, 52)]);
  assert.ok(quadArea(q) > 0);
  assert.ok(isValidQuad(scaleQuad(q, 1 / 120, 1 / 160)));
});

test("quads that cross, fold, squash or have bad numbers are refused", () => {
  assert.ok(isValidQuad(insetQuad()));
  const [a, b, c, d] = insetQuad();
  assert.ok(!isValidQuad([a, c, b, d]), "bowtie");
  assert.ok(!isValidQuad([a, d, c, b]), "wrong way round");
  assert.ok(!isValidQuad([a, b, P(0.2, 0.2), d]), "folded in");
  assert.ok(!isValidQuad([a, b, P(0.92, 0.09), P(0.08, 0.09)]), "flat");
  assert.ok(!isValidQuad([a, a, c, d]), "two corners together");
  assert.ok(!isValidQuad([a, b, P(NaN, 1), d]), "not a number");
  assert.ok(!isValidQuad([a, b, c]), "three corners");
  assert.ok(!isValidQuad(null));
});

test("dragging a corner moves it, stays on the photo, and can't twist the page", () => {
  const q = insetQuad();
  assert.deepEqual(moveCorner(q, 0, P(0.2, 0.1))[0], P(0.2, 0.1));
  assert.deepEqual(moveCorner(q, 0, P(-3, -3))[0], P(0, 0));
  assert.equal(moveCorner(q, 0, P(0.99, 0.99)), q);
  assert.deepEqual(q, insetQuad(), "the original is untouched");
});

test("dragging to random places never makes an unusable quad", () => {
  let q = insetQuad(), seed = 1;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2000; i++) { q = moveCorner(q, i % 4, P(rnd() * 1.4 - 0.2, rnd() * 1.4 - 0.2)); assert.ok(isValidQuad(q)); }
});

// --------------------------------------------------------------- sizes

test("sizes shrink to the cap, keep their shape, and never grow", () => {
  assert.deepEqual(fitSize(1000, 500, 1e9), { w: 1000, h: 500 });
  const s = fitSize(4000, 3000, 3e6);
  assert.ok(s.w * s.h <= 3.01e6);
  near(s.w / s.h, 4 / 3, 0.01);
  assert.deepEqual(fitSize(4000, 1000, 1e9, 2000), { w: 2000, h: 500 });
});

test("a square-on page keeps its size", () => {
  assert.deepEqual(outputSize([P(100, 100), P(950, 100), P(950, 1200), P(100, 1200)], 1050, 1300, 1e9), { w: 850, h: 1100 });
});

test("a page photographed at an angle gets its real proportions back", () => {
  // a US Letter page seen by a camera with a known lens, tipped back and turned
  const W = 3000, H = 4000, f = 3300;
  for (const [tip, turn] of [[0.5, 0.25], [0.7, -0.3], [0.35, 0.4]]) {
    const see = (x, y) => {
      const x1 = x * Math.cos(turn), z1 = x * Math.sin(turn);
      const y2 = y * Math.cos(tip) - z1 * Math.sin(tip), z2 = y * Math.sin(tip) + z1 * Math.cos(tip);
      return P(W / 2 + (f * x1) / (z2 + 20), H / 2 + (f * y2) / (z2 + 20));
    };
    const { w, h } = outputSize([see(-4.25, -5.5), see(4.25, -5.5), see(4.25, 5.5), see(-4.25, 5.5)], W, H, 8e6);
    near(w / h, 8.5 / 11, 0.01, `tip ${tip} turn ${turn}:`);
  }
});

test("the page is capped so a phone doesn't run out of memory", () => {
  const { w, h } = outputSize([P(0, 0), P(6000, 0), P(6000, 8000), P(0, 8000)], 6000, 8000, 8e6);
  assert.ok(w * h <= 8.01e6);
});

// ------------------------------------------------------- straightening

test("the matrix takes the unit square to the four corners", () => {
  const q = [P(12, 30), P(200, 10), P(230, 300), P(3, 270)], m = squareToQuad(q);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], i) => {
    const z = m[6] * u + m[7] * v + m[8];
    near((m[0] * u + m[1] * v + m[2]) / z, q[i].x, 1e-6);
    near((m[3] * u + m[4] * v + m[5]) / z, q[i].y, 1e-6);
  });
});

test("straightening leaves only the page", () => {
  const q = [P(40, 30), P(160, 20), P(185, 170), P(15, 180)];
  const out = warp(scene(200, 200, q), 200, 200, q.map((p) => P(p.x + 0.5, p.y + 0.5)), 80, 100);
  let table = 0;
  for (let y = 2; y < 98; y++) for (let x = 2; x < 78; x++) if (out[(y * 80 + x) * 4] < 200) table++;
  assert.equal(table, 0);
});

test("straightening the whole photo at full size changes nothing", () => {
  const src = scene(20, 30, [P(5, 5), P(15, 5), P(15, 25), P(5, 25)]);
  const out = warp(src, 20, 30, [P(0, 0), P(20, 0), P(20, 30), P(0, 30)], 20, 30);
  for (let i = 0; i < src.length; i++) near(out[i], src[i], 1);
});

// ------------------------------------------------------------- filters

const whole = (w, h) => [P(-1, -1), P(w + 1, -1), P(w + 1, h + 1), P(-1, h + 1)];
const at = (px, w, x, y) => px[(y * w + x) * 4];

test("the Document filter turns a shadowed page white and keeps the ink", () => {
  const w = 400, h = 400;
  const px = scene(w, h, whole(w, h), { shade: (x) => 1 - 0.55 * (x / w) }); // fades to under half brightness
  for (const x of [40, 200, 360]) for (let y = 100; y < 300; y++) for (let k = 0; k < 3; k++) for (let t = 0; t < 3; t++) px[(y * w + x + t) * 4 + k] *= 0.25;
  applyFilter(px, w, h, { filter: "document" });
  for (const x of [20, 100, 300, 380]) assert.ok(at(px, w, x, 200) > 245, `paper at ${x} is ${at(px, w, x, 200)}`);
  for (const x of [41, 201, 361]) assert.ok(at(px, w, x, 200) < 70, `ink at ${x} is ${at(px, w, x, 200)}`);
});

test("a hard-edged deep shadow is cleaned up, and a solid coloured block is not", () => {
  const w = 400, h = 400, dark = scene(w, h, whole(w, h), { shade: (x) => (x > 200 ? 0.42 : 1) });
  applyFilter(dark, w, h, { filter: "document" });
  assert.ok(at(dark, w, 300, 200) > 245, `paper in the shadow is ${at(dark, w, 300, 200)}`);
  const px = scene(w, h, whole(w, h));
  for (let y = 0; y < 60; y++) for (let x = 0; x < w; x++) px.set([40, 90, 160, 255], (y * w + x) * 4);
  applyFilter(px, w, h, { filter: "document" });
  const i = (20 * w + 200) * 4;
  assert.ok(px[i] < 60 && px[i + 2] > 120 && px[i + 2] < 220, `the blue block is ${px.slice(i, i + 3)}`);
});

test("the Document filter keeps light pencil and coloured stamps", () => {
  assert.ok(documentTone(0.88) < 245, "light pencil is still visible");
  assert.equal(documentTone(0.95), 255, "bare paper is white");
  const w = 200, h = 200, px = scene(w, h, whole(w, h));
  for (let y = 80; y < 90; y++) for (let x = 50; x < 150; x++) px.set([200, 40, 50, 255], (y * w + x) * 4);
  applyFilter(px, w, h, { filter: "document" });
  const i = (85 * w + 100) * 4;
  assert.ok(px[i] > 150 && px[i + 1] < 60 && px[i + 2] < 60, "the red stamp stays red");
});

test("the middle of a large picture isn't mistaken for a shadow", () => {
  const w = 400, h = 400, px = scene(w, h, whole(w, h));
  for (let y = 120; y < 280; y++) for (let x = 120; x < 280; x++) px.set([110, 85, 75, 255], (y * w + x) * 4);
  const { grid, gw, cell } = paperGrid(px, w, h);
  assert.ok(grid[((200 / cell) | 0) * gw * 3 + ((200 / cell) | 0) * 3] > 200);
});

test("grain in a dark photo comes out white, not speckled", () => {
  const w = 300, h = 300, px = scene(w, h, whole(w, h), { page: [54, 54, 52] });
  let seed = 9;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  for (let i = 0; i < px.length; i += 4) { const n = 9 * (rnd() + rnd() + rnd()); for (let k = 0; k < 3; k++) px[i + k] += n; }
  applyFilter(px, w, h, { filter: "bw" });
  let specks = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] < 128) specks++;
  assert.ok(specks < w * h * 0.002, `${specks} dark specks`);
});

test("tones never go backwards", () => {
  for (const f of [documentTone, bwTone]) for (let v = 0, last = -1; v < 2; v += 0.01) { assert.ok(f(v) >= last - 1e-9); last = f(v); }
});

test("black and white gives black ink on white paper with nothing in between but letter edges", () => {
  const w = 200, h = 200, px = scene(w, h, whole(w, h), { shade: (x, y) => 1 - 0.4 * (y / h) });
  for (let y = 95; y < 105; y++) for (let x = 40; x < 160; x++) px.set([50, 50, 60, 255], (y * w + x) * 4);
  applyFilter(px, w, h, { filter: "bw" });
  assert.equal(at(px, w, 100, 100), 0);
  assert.equal(at(px, w, 100, 20), 255);
  assert.equal(at(px, w, 100, 190), 255);
});

test("brightness and contrast do nothing at zero and the right thing otherwise", () => {
  for (const v of [0, 77, 128, 255]) assert.equal(adjustTone(v, 0, 0), v);
  assert.ok(adjustTone(100, 20, 0) > 100);
  assert.ok(adjustTone(100, 0, 20) < 100 && adjustTone(160, 0, 20) > 160);
  assert.ok(adjustTone(100, 0, -20) > 100 && adjustTone(160, 0, -20) < 160);
  assert.equal(adjustTone(250, 50, 50), 255);
});

test("Original leaves every pixel alone; Grayscale removes colour", () => {
  const src = scene(30, 30, whole(30, 30), { page: [200, 90, 40] });
  assert.deepEqual(applyFilter(src.slice(), 30, 30, { filter: "original" }), src);
  const g = applyFilter(src.slice(), 30, 30, { filter: "grayscale" });
  assert.ok(g[0] === g[1] && g[1] === g[2]);
});

// ------------------------------------------------------ finding the page

const W = 270, H = 360;
const error = (r, q) => Math.max(...r.quad.map((p, i) => Math.hypot(p.x - q[i].x / W, p.y - q[i].y / H)));

test("finds a page on a dark table, white on white, at an angle, and in the dark", () => {
  const square = [P(45, 50), P(225, 46), P(230, 300), P(40, 305)];
  const angled = [P(80, 80), P(200, 74), P(250, 290), P(22, 280)];
  const cases = {
    dark: [square, {}],
    "white on white": [square, { table: [222, 221, 217], page: [241, 241, 238] }],
    angled: [angled, {}],
    dim: [square, { table: [16, 12, 10], page: [50, 50, 48] }],
    "a card": [[P(75, 135), P(200, 132), P(203, 212), P(74, 214)], {}],
  };
  for (const [name, [q, o]] of Object.entries(cases)) {
    const r = detectPage(scene(W, H, q, o), W, H);
    assert.ok(r, `${name}: nothing found`);
    assert.ok(error(r, q) < 0.02, `${name}: off by ${error(r, q)}`);
  }
});

test("says so when there is no page", () => {
  assert.equal(detectPage(scene(W, H, null), W, H), null);
  assert.equal(detectPage(new Uint8ClampedArray(W * H * 4), W, H), null);
});

test("camera guidance", () => {
  const q = insetQuad(), small = insetQuad(0.3), shaken = q.map((p) => P(p.x + 0.05, p.y));
  assert.equal(cameraHint([]).text, "Point at the page");
  assert.equal(cameraHint([q, null]).text, "Point at the page");
  assert.equal(cameraHint([small, small, small]).text, "Move closer");
  assert.equal(cameraHint([q, q]).text, "Hold steady");
  assert.equal(cameraHint([q, shaken, q]).text, "Hold steady");
  assert.deepEqual(cameraHint([null, q, q, q]), { ready: true, text: "Looks good" });
});

// ------------------------------------------------------------ page list

test("reordering pages", () => {
  const l = ["a", "b", "c", "d"];
  assert.deepEqual(movePage(l, 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(movePage(l, 3, 0), ["d", "a", "b", "c"]);
  assert.deepEqual(l, ["a", "b", "c", "d"], "the original is untouched");
  for (const [f, t] of [[0, 0], [-1, 1], [0, 4], [9, 0]]) assert.equal(movePage(l, f, t), l);
});

test("tucking in moves each side by the same distance", () => {
  const q = tuckIn([{ x: 10, y: 20 }, { x: 110, y: 20 }, { x: 110, y: 320 }, { x: 10, y: 320 }], 2);
  assert.deepEqual(q, [{ x: 12, y: 22 }, { x: 108, y: 22 }, { x: 108, y: 318 }, { x: 12, y: 318 }]);
});

// -------------------------------------------------------- making the PDF

test("the suggested name uses the local date", () => {
  assert.equal(scanName(new Date(2026, 11, 26, 23, 59)), "Scan-2026-12-26");
  assert.equal(scanName(new Date(2027, 0, 5)), "Scan-2027-01-05");
});

test("pages keep their order, sit on the chosen paper, and wide ones turn it sideways", async () => {
  // just enough of a JPEG for its size to be read: start, frame header, scan
  const jpeg = (w, h) => new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0, 0xff, 0xda, 0, 2, 0xff, 0xd9])], { type: "image/jpeg" });
  const text = async (size) => Buffer.from((await imagesToPdf([jpeg(1700, 2200), jpeg(2200, 1700), jpeg(400, 1900)], size, null, "Scan")).data).toString("latin1");
  const letter = await text("letter");
  assert.deepEqual([...letter.matchAll(/MediaBox \[0 0 ([\d.]+ [\d.]+)\]/g)].map((m) => m[1]), ["612 792", "792 612", "612 792"]);
  assert.deepEqual([...letter.matchAll(/\/Width (\d+)/g)].map((m) => m[1]), ["1700", "2200", "400"]);
  assert.match(await text("a4"), /MediaBox \[0 0 595\.28 841\.89\]/);
  for (const m of letter.matchAll(/q ([\d.-]+) [\d.-]+ [\d.-]+ ([\d.-]+) /g)) near(m[1] / m[2], [1700 / 2200, 2200 / 1700, 400 / 1900].find((r) => Math.abs(r - m[1] / m[2]) < 0.01) ?? 0, 0.01, "not stretched:");
});
