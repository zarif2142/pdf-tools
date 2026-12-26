// Scan pages: photograph paper (or pick photos), straighten and clean up each
// page, and keep them in a list. Loaded only when the tool is opened.
//
// A page is its original photo plus settings (corners, turn, filter,
// brightness, contrast), so every edit can be changed or undone later. It all
// lives in memory: nothing is written to the device, and closing the tab
// clears it.

import { decodeToBitmap, isHeic } from "./images.js";
import { imagesToPdf } from "./images-to-pdf.js";
import { pdfPreview } from "./pdf-preview.js";
import { safeWorker } from "./safe-worker.js";
import { cameraHint, fitSize, insetQuad, moveCorner, movePage, scanName, DETECT_SIDE, QUALITIES } from "./scan-core.js";

const FILTER_NAMES = [["document", "Document"], ["original", "Original"], ["grayscale", "Grayscale"], ["bw", "Black & white"]];
const CORNER_NAMES = ["Top left corner", "Top right corner", "Bottom right corner", "Bottom left corner"];
const PREVIEW_SIDE = 1200;
const THUMB_SIDE = 480;

let h, icon, fmtSize, app; // app: the helpers app.js shares with its tools
let root = null;
let screen = null; // { el, back, close }
let pages = [];
let draft = null; // the page being cropped or edited, not yet in the list
let queue = []; // photos picked but not looked at yet
let queueTotal = 0;
let notice = null; // shown once at the top of the next start or list screen
let undo = null;
let flashWanted = false;
let facing = "environment";
let entryHash = "";
let saved = false; // the pages as they are now have been shared or downloaded
const choices = { size: "letter", quality: "balanced", name: "" };
let nextId = 1;

// -------------------------------------------------------------- worker ---

let worker = null;
let jobs = new Map();
let jobId = 0;

function ask(op, args, transfer = []) {
  if (!worker) {
    worker = safeWorker("scan-worker.js", { module: true });
    worker.onmessage = ({ data }) => {
      const j = jobs.get(data.id);
      jobs.delete(data.id);
      if (data.error) j?.reject(new Error(data.error));
      else j?.resolve(data.result);
    };
    worker.onerror = (e) => {
      e.preventDefault();
      jobs.forEach((j) => j.reject(new Error("The scanner stopped unexpectedly.")));
      stopWorker();
    };
  }
  return new Promise((resolve, reject) => {
    jobs.set(++jobId, { resolve, reject });
    worker.postMessage({ id: jobId, op, args }, transfer);
  });
}

function stopWorker() {
  worker?.terminate();
  worker = null;
  jobs = new Map();
}

// ---------------------------------------------------------- open, leave ---

const unsaved = () => (pages.length > 0 && !saved) || !!draft;

function warnOnClose(e) {
  if (unsaved()) { e.preventDefault(); e.returnValue = ""; }
}

// Asked by the app before it switches to another tool
export function okToLeaveScan() {
  if (!unsaved()) return true;
  const n = pages.length;
  return confirm(n > 0 ? `Leave and lose your ${n === 1 ? "scanned page" : `${n} scanned pages`}? They are not saved.`
    : "Leave and lose this photo? It is not saved.");
}

export function scanView(ctx) {
  ({ h, icon, fmtSize } = app = ctx);
  root = h("div", { class: "scan" });
  entryHash = location.hash;
  addEventListener("beforeunload", warnOnClose);
  addEventListener("popstate", onBack);
  document.addEventListener("visibilitychange", onVisibility);
  addEventListener("pagehide", stopCamera);
  startScreen();
  return root;
}

export function disposeScan() {
  if (!root) return;
  screen?.close?.();
  removeEventListener("beforeunload", warnOnClose);
  removeEventListener("popstate", onBack);
  document.removeEventListener("visibilitychange", onVisibility);
  removeEventListener("pagehide", stopCamera);
  stopCamera();
  stopWorker();
  root = screen = draft = undo = notice = null;
  pages = [];
  queue = [];
  saved = false;
  choices.name = "";
}

// The phone's Back button goes back one screen instead of leaving the tool:
// every screen after the first sits on one extra history entry.
function onBack() {
  if (!root || location.hash !== entryHash) return;
  screen?.back?.();
}

function show(el, { back = null, close = null } = {}) {
  screen?.close?.();
  screen = { el, back, close };
  root.replaceChildren(el);
  root.closest(".tool")?.classList.toggle("scan-deep", !!back); // hides the tool's own heading after the first screen
  if (back && !history.state?.scan) history.pushState({ scan: true }, "");
  window.scrollTo(0, 0);
  el.querySelector("h2")?.focus({ preventScroll: true }); // screen readers start at the new screen's title
}

const goBack = () => (history.state?.scan ? history.back() : screen?.back?.());

const title = (text) => h("h2", { class: "scan-title", tabindex: "-1" }, text);
const button = (label, onclick, cls = "") => h("button", { type: "button", class: `btn big ${cls}`, onclick }, label);
const topRow = (text) => h("div", { class: "scan-top" }, h("button", { type: "button", class: "btn scan-back", "aria-label": "Back", onclick: goBack }, "←"), title(text));

function noticeBox() {
  if (!notice) return null;
  const box = h("p", { class: `scan-notice ${notice.kind || "warn"}`, role: "status" }, notice.text);
  notice = null;
  return box;
}

function photoInput({ camera = false, target = null } = {}) {
  const input = h("input", { type: "file", accept: camera ? "image/*" : "image/*,.heic,.heif", hidden: true,
    multiple: !camera && !target, capture: camera && "environment",
    onchange: () => { const f = [...input.files]; input.value = ""; if (f.length) takeFiles(f, target); } });
  return input;
}

// ------------------------------------------------------------- 1. start ---

const home = () => (pages.length ? listScreen() : startScreen());

function startScreen() {
  draft = null;
  const pick = photoInput();
  const choice = (name, label, sub, onclick, cls) => h("button", { type: "button", class: `scan-choice ${cls}`, onclick },
    icon(name), h("span", {}, h("strong", {}, label), h("span", {}, sub)));
  show(h("div", { class: "scan-start" }, title("Scan paper into a PDF"), noticeBox(),
    choice("camera", "Take photo", "Use the camera now", () => cameraScreen(), "primary"),
    choice("photos", "Choose photos", "Pick photos you already took", () => pick.click(), ""),
    pick,
    h("p", { class: "hint" }, "Your photos stay on this device. Nothing is sent anywhere.")));
}

// ------------------------------------------------------------ 2. camera ---

let camera = null; // { stream, track, video }

function stopCamera() {
  if (!camera) return;
  camera.track?.applyConstraints?.({ advanced: [{ torch: false }] }).catch(() => {});
  camera.stream?.getTracks().forEach((t) => t.stop());
  if (camera.video) camera.video.srcObject = null;
  camera = null;
}

function onVisibility() {
  if (!screen?.camera) return;
  if (document.hidden) stopCamera(); // also puts the flash out
  else screen.camera();
}

const CAMERA_PROBLEMS = {
  NotAllowedError: ["The camera is blocked", "To allow it, tap the icon beside the web address, then Permissions, then Camera. Or use one of these:"],
  NotFoundError: ["No camera found", "This device doesn't seem to have a camera. You can choose photos instead:"],
  NotReadableError: ["The camera is busy", "Another app may be using it. Close that app and try again, or use one of these:"],
  insecure: ["The camera can't open here", "This page needs a secure address (https) to use the camera. You can use one of these:"],
  other: ["The camera didn't open", "You can use one of these instead:"],
};

function cameraProblem(name, target) {
  const [head, text] = CAMERA_PROBLEMS[name] || CAMERA_PROBLEMS.other;
  const phone = photoInput({ camera: true, target }), pick = photoInput({ target });
  show(h("div", { class: "scan-start" }, topRow(head), h("p", {}, text),
    button("Use the phone's camera app", () => phone.click(), "primary"),
    button("Choose photos", () => pick.click()),
    name !== "insecure" && button("Try the camera again", () => cameraScreen(target)),
    phone, pick), { back: () => afterRetake(target) });
}

// Where Back leads from the camera: the page being retaken, or the list
const afterRetake = (target) => (target ? cornerScreen(target) : home());

async function openCamera() {
  const size = { width: { ideal: 3840 }, height: { ideal: 2160 } };
  const tries = [{ facingMode: { ideal: facing }, ...size }, { facingMode: { ideal: facing } }, true];
  let error;
  for (const video of tries) {
    try { return await navigator.mediaDevices.getUserMedia({ video, audio: false }); }
    catch (e) { error = e; if (e.name === "NotAllowedError" || e.name === "NotFoundError") break; }
  }
  throw error;
}

function cameraScreen(target = null) {
  if (!target) draft = null;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return cameraProblem("insecure", target);

  const video = h("video", { playsinline: true, muted: true, autoplay: true, "aria-label": "Camera view" });
  video.muted = true;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "scan-outline");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
  svg.append(shape);
  const hint = h("p", { class: "scan-hint", role: "status" }, "Opening the camera…");
  const flash = h("button", { type: "button", class: "cam-btn", hidden: true, onclick: () => setFlash(!flashWanted) });
  const swap = h("button", { type: "button", class: "cam-btn", hidden: true,
    onclick: () => { facing = facing === "environment" ? "user" : "environment"; begin(); }, "aria-label": "Switch camera" }, "Switch");
  const shutter = h("button", { type: "button", class: "shutter", "aria-label": "Take photo", disabled: true, onclick: shoot });
  const pick = photoInput({ target });
  const view = h("div", { class: "scan-camera" }, h("h2", { class: "sr-only", tabindex: "-1" }, "Camera"), video, svg,
    h("div", { class: "cam-top" }, h("button", { type: "button", class: "cam-btn", onclick: goBack }, "✕ Close"), flash, swap),
    hint,
    h("div", { class: "cam-bottom" },
      h("button", { type: "button", class: "cam-btn", onclick: () => pick.click() }, "Choose photos"), shutter,
      pages.length && !target ? h("button", { type: "button", class: "cam-btn", onclick: goBack }, `Done (${pages.length})`) : h("span")),
    pick);

  let open = true, turn = 0, timer = 0, recent = [];

  async function setFlash(on) {
    flashWanted = on;
    try { await camera?.track.applyConstraints({ advanced: [{ torch: on }] }); }
    catch { flashWanted = false; flash.hidden = true; }
    flash.textContent = flashWanted ? "Flash on" : "Flash off";
    flash.setAttribute("aria-pressed", String(flashWanted));
    flash.classList.toggle("on", flashWanted);
  }

  async function begin() {
    const mine = ++turn;
    stopCamera();
    clearTimeout(timer);
    shutter.disabled = true;
    recent = [];
    outline(null);
    let stream;
    try { stream = await openCamera(); } catch (e) {
      console.error(e);
      if (open && mine === turn) cameraProblem(e.name, target);
      return;
    }
    if (!open || mine !== turn || document.hidden) return stream.getTracks().forEach((t) => t.stop());
    const track = stream.getVideoTracks()[0];
    camera = { stream, track, video };
    video.srcObject = stream;
    track.onended = () => { if (open && camera?.track === track) cameraProblem("NotReadableError", target); };
    await video.play().catch(() => {});
    if (!open || mine !== turn) return;
    shutter.disabled = false;
    hint.textContent = "Point at the page";
    // only phones that say they have a light get the button
    flash.hidden = !track.getCapabilities?.().torch;
    if (!flash.hidden) setFlash(flashWanted);
    navigator.mediaDevices.enumerateDevices().then((d) => { swap.hidden = d.filter((x) => x.kind === "videoinput").length < 2; }).catch(() => {});
    watch(mine);
  }

  // Looks for the page a few times a second in a tiny copy of the picture. The
  // preview never waits for it, and neither does the shutter.
  const small = document.createElement("canvas");
  async function watch(mine) {
    if (!open || mine !== turn) return;
    const t = performance.now();
    if (video.videoWidth && !document.hidden) {
      const s = fitSize(video.videoWidth, video.videoHeight, Infinity, DETECT_SIDE);
      if (small.width !== s.w || small.height !== s.h) { small.width = s.w; small.height = s.h; }
      const ctx = small.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingQuality = "medium";
      ctx.drawImage(video, 0, 0, s.w, s.h);
      const px = ctx.getImageData(0, 0, s.w, s.h).data;
      let quad;
      try { quad = await ask("detect", { pixels: px, w: s.w, h: s.h }, [px.buffer]); }
      catch (e) { console.error(e); hint.textContent = "Fit the page in the picture"; return; } // no outline, camera still works
      if (!open || mine !== turn) return;
      recent = [...recent, quad].slice(-4);
      const say = cameraHint(recent);
      if (hint.textContent !== say.text) hint.textContent = say.text;
      view.classList.toggle("ready", say.ready);
      outline(quad);
    }
    const took = performance.now() - t;
    timer = setTimeout(() => watch(mine), Math.max(100, took)); // busy at most half the time
  }

  // The video is fitted inside the screen, so nothing captured is hidden: place
  // the outline to match
  function outline(quad) {
    shape.style.display = quad ? "" : "none";
    if (!quad) return;
    const W = video.clientWidth, H = video.clientHeight;
    const s = Math.min(W / video.videoWidth, H / video.videoHeight);
    const w = video.videoWidth * s, ht = video.videoHeight * s;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    shape.setAttribute("points", quad.map((p) => `${(p.x * w + (W - w) / 2).toFixed(1)},${(p.y * ht + (H - ht) / 2).toFixed(1)}`).join(" "));
  }

  async function shoot() {
    if (shutter.disabled) return;
    shutter.disabled = true;
    view.classList.add("shot");
    try {
      const bitmap = await createImageBitmap(video);
      queue = [];
      queueTotal = 0;
      await takeBitmap(bitmap, "camera", target);
    } catch (e) {
      console.error(e);
      if (!open) return;
      view.classList.remove("shot");
      shutter.disabled = false;
      hint.textContent = "That didn't work. Try again.";
    }
  }

  show(view, { back: () => afterRetake(target), close: () => {
    open = false;
    clearTimeout(timer);
    stopCamera();
    document.body.classList.remove("scan-full");
  } });
  screen.camera = begin;
  document.body.classList.add("scan-full");
  begin();
}

// ------------------------------------------------------- photos coming in ---

function busyScreen(text) {
  show(h("div", { class: "scan-busy" }, title(text), h("progress", { "aria-label": "Progress" })), { back: home });
}

function takeFiles(files, target) {
  if (target) files = files.slice(0, 1);
  queue = files;
  queueTotal = files.length;
  nextPhoto(target);
}

const skipped = [];
async function nextPhoto(target = null) {
  const file = queue.shift();
  if (!file) {
    draft = null;
    if (skipped.length) {
      const heic = skipped.some(isHeic);
      notice = { text: `Couldn't open ${skipped.map((f) => f.name).join(", ")}. ` + (heic
        ? "It is an iPhone photo (HEIC) this browser can't read. Open it in your photos app, take a screenshot of it, and choose the screenshot."
        : "The file may be damaged, or not a photo. Try taking the photo again.") };
      skipped.length = 0;
    }
    return target ? afterRetake(target) : home();
  }
  busyScreen(queueTotal > 1 ? `Opening photo ${queueTotal - queue.length} of ${queueTotal}…` : "Opening the photo…");
  const mine = screen;
  try {
    const bitmap = await decodeToBitmap(file);
    if (screen !== mine) return bitmap.close();
    await takeBitmap(bitmap, "file", target);
  } catch (e) {
    console.error(e);
    if (screen !== mine) return;
    skipped.push(file);
    nextPhoto(target);
  }
}

async function takeBitmap(bitmap, source, target) {
  const mine = screen;
  const p = await ask("prepare", { bitmap }, [bitmap]);
  if (screen !== mine) return;
  const photo = { blob: p.blob, w: p.w, h: p.h, found: p.quad, quad: p.quad || insetQuad(), source };
  // a retake keeps the page's place and look, but not its old corners or turn
  draft = target ? { ...target, ...photo, rot: 0 } : { ...photo, rot: 0, filter: "document", brightness: 0, contrast: 0 };
  cornerScreen(draft);
}

const step = () => (queueTotal > 1 && !draft?.id ? `Photo ${queueTotal - queue.length} of ${queueTotal}: ` : "");

function draw(canvas, bitmap) {
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close();
}

function cannotShow(e) {
  console.error(e);
  notice = { kind: "error", text: "This phone couldn't prepare that page. Close other apps and tabs, then try again." };
  draft = null;
  home();
}

// ----------------------------------------------------------- 3. corners ---

function cornerScreen(d) {
  draft = d;
  let quad = d.quad;
  const photo = h("canvas", { "aria-label": "Your photo", role: "img" });
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 1 1");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = '<path class="shade" fill-rule="evenodd"/><polygon class="edge"/>';
  const loupe = h("canvas", { class: "loupe", width: "264", height: "264", hidden: true, "aria-hidden": "true" });
  const handles = CORNER_NAMES.map((name, i) => {
    const b = h("button", { type: "button", class: "corner", "aria-label": `${name}. Drag, or use the arrow keys.` });
    let grab = null;
    const at = (e) => { const r = photo.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      b.focus({ preventScroll: true });
      b.setPointerCapture(e.pointerId);
      const p = at(e); // keep the corner where it was under the finger, so it never jumps
      grab = { x: quad[i].x - p.x, y: quad[i].y - p.y };
      b.classList.add("held");
      place(i);
    });
    b.addEventListener("pointermove", (e) => {
      if (!grab) return;
      const p = at(e);
      quad = moveCorner(quad, i, { x: p.x + grab.x, y: p.y + grab.y });
      place(i);
    });
    const drop = () => { grab = null; b.classList.remove("held"); place(); };
    b.addEventListener("pointerup", drop);
    b.addEventListener("pointercancel", drop);
    b.addEventListener("keydown", (e) => {
      const d2 = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d2) return;
      e.preventDefault();
      const n = e.shiftKey ? 0.03 : 0.005;
      quad = moveCorner(quad, i, { x: quad[i].x + d2[0] * n, y: quad[i].y + d2[1] * n });
      place(i);
    });
    b.addEventListener("blur", () => { if (!grab) loupe.hidden = true; });
    return b;
  });
  const stage = h("div", { class: "scan-stage" }, photo, svg, handles, loupe);

  // held: the corner being moved, shown enlarged on the far side of the photo
  function place(held) {
    const pts = quad.map((p) => `${p.x},${p.y}`);
    svg.querySelector(".edge").setAttribute("points", pts.join(" "));
    svg.querySelector(".shade").setAttribute("d", `M0,0H1V1H0Z M${pts.join("L")}Z`);
    handles.forEach((b, i) => { b.style.left = `${quad[i].x * 100}%`; b.style.top = `${quad[i].y * 100}%`; });
    loupe.hidden = held == null || !photo.width;
    if (loupe.hidden) return;
    const p = quad[held], ctx = loupe.getContext("2d"), S = loupe.width;
    loupe.classList.toggle("right", p.x < 0.5);
    const zoom = (2.6 * S) / 132 * (photo.clientWidth / photo.width);
    ctx.fillStyle = "#222";
    ctx.fillRect(0, 0, S, S);
    ctx.save();
    ctx.translate(S / 2, S / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-p.x * photo.width, -p.y * photo.height);
    ctx.drawImage(photo, 0, 0);
    ctx.strokeStyle = "#2f7bff";
    ctx.lineWidth = 5 / zoom;
    ctx.beginPath();
    quad.forEach((q, k) => ctx[k ? "lineTo" : "moveTo"](q.x * photo.width, q.y * photo.height));
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  const pick = photoInput({ target: d.id ? d : null });
  const isPage = !!d.id;
  show(h("div", { class: "scan-corners" }, topRow(d.found ? `${step()}Check the corners` : `${step()}Drag the corners to the page edges`),
    h("p", { class: "hint" }, d.found ? "Drag a dot if it isn't on a corner of the page." : "We couldn't find the page by itself. Put one dot on each corner."),
    stage,
    h("div", { class: "scan-actions stick" }, button("Use these corners", () => editScreen({ ...d, quad }), "primary")),
    h("div", { class: "scan-pair" },
        button("Reset corners", () => { quad = d.found || insetQuad(); place(); }),
        d.source === "camera" ? button("Retake", () => cameraScreen(isPage ? d : null))
          : button("Choose different photo", () => pick.click())),
    pick), { back: () => (isPage ? editScreen(sameOrSaved(d)) : leaveDraft()) });
  place();

  const { w, h: ht } = fitSize(d.w, d.h, Infinity, 1600);
  createImageBitmap(d.blob, { resizeWidth: w, resizeHeight: ht, resizeQuality: "medium" })
    .then((b) => { draw(photo, b); place(); }, cannotShow);
}

// Backing out of a retake returns to the page as it was
function sameOrSaved(d) {
  const saved = pages.find((p) => p.id === d.id);
  return saved.blob === d.blob ? d : saved;
}

function leaveDraft() {
  if (!confirm("Discard this photo?")) return cornerScreen(draft);
  queue = [];
  queueTotal = 0;
  draft = null;
  home();
}

// -------------------------------------------------------------- 4. edit ---

function editScreen(d) {
  draft = d = { ...d }; // a copy: an existing page only changes on "Use this page"
  const canvas = h("canvas", { class: "scan-preview", role: "img", "aria-label": "How the page will look" });
  let running = false, again = false;
  const mine = () => screen?.el === view;

  // Always finishes on the newest settings without piling up work
  async function update() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const r = await ask("render", { ...settings(d), maxSide: PREVIEW_SIDE });
        if (mine()) draw(canvas, r.bitmap); else r.bitmap.close();
      } while (again && mine());
      view.classList.remove("loading");
    } catch (e) { if (mine()) cannotShow(e); } finally { running = false; }
  }

  const filters = FILTER_NAMES.map(([id, label]) => h("button", { type: "button", class: "chip", "aria-pressed": String(d.filter === id),
    onclick: (e) => {
      d.filter = id;
      filters.forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
      update();
    } }, label));
  const slider = (key, label) => {
    const input = h("input", { type: "range", min: "-50", max: "50", step: "1", value: String(d[key]),
      oninput: () => { d[key] = Number(input.value); update(); } });
    return { input, el: h("label", { class: "scan-slider" }, h("span", {}, label), input) };
  };
  const bright = slider("brightness", "Brightness"), contrast = slider("contrast", "Contrast");
  const isPage = !!d.id;
  const pick = photoInput({ target: isPage ? d : null });

  const view = h("div", { class: "scan-edit loading" }, topRow(isPage ? `Edit page ${pages.findIndex((p) => p.id === d.id) + 1}` : `${step()}Does it look right?`),
    h("div", { class: "scan-frame" }, canvas),
    h("div", { class: "scan-actions stick" }, button("Use this page", (e) => { e.currentTarget.disabled = true; keep(d); }, "primary")),
    h("div", { class: "chips", role: "group", "aria-label": "Look" }, filters),
    h("div", { class: "scan-tools" },
      button("Turn ↻", () => { d.rot = (d.rot + 90) % 360; update(); }),
      button("Corners", () => cornerScreen(d)),
      d.source === "camera" ? button("Retake", () => cameraScreen(isPage ? d : null)) : button("New photo", () => pick.click())),
    bright.el, contrast.el,
    h("button", { type: "button", class: "btn ghost", onclick: () => {
      d.brightness = d.contrast = 0;
      bright.input.value = contrast.input.value = "0";
      update();
    } }, "Reset brightness and contrast"),
    pick);
  show(view, { back: () => (isPage ? (draft = null, listScreen()) : cornerScreen(d)) });
  update();
}

const settings = ({ blob, quad, rot, filter, brightness, contrast }) => ({ blob, quad, rot, filter, brightness, contrast });

async function keep(d) {
  const mine = screen;
  try {
    const r = await ask("render", { ...settings(d), maxSide: THUMB_SIDE });
    if (screen !== mine) return r.bitmap.close();
    d.thumb = document.createElement("canvas");
    draw(d.thumb, r.bitmap);
    d.bytes = r.bytes;
  } catch (e) { return cannotShow(e); }
  const at = pages.findIndex((p) => p.id === d.id);
  if (at >= 0) pages[at] = d;
  else { d.id = nextId++; pages.push(d); }
  undo = null;
  draft = null;
  saved = false;
  nextPhoto(); // or the page list, when there are no more photos waiting
}

// ------------------------------------------------------------- 5. pages ---

function listScreen(focus) {
  draft = null;
  const n = pages.length;
  const pick = photoInput();
  // stays at the same place in the list, however long it is
  const change = (next, label, u = null) => {
    const y = window.scrollY;
    pages = next; undo = u; saved = false;
    listScreen(label);
    window.scrollTo(0, y);
  };
  const icn = (label, glyph, onclick, disabled) => h("button", { type: "button", class: "icon-btn", "aria-label": label, title: label, disabled, onclick }, glyph);

  const rows = pages.map((p, i) => {
    const thumb = h("canvas", { "aria-hidden": "true" });
    thumb.width = p.thumb.width;
    thumb.height = p.thumb.height;
    thumb.getContext("2d").drawImage(p.thumb, 0, 0);
    const name = `page ${i + 1}`;
    return h("li", { class: "scan-page" },
      h("button", { type: "button", class: "scan-thumb", "aria-label": `Edit ${name}`, onclick: () => editScreen(p) }, thumb),
      h("div", { class: "scan-page-main" },
        h("strong", {}, `Page ${i + 1}`),
        h("div", { class: "scan-page-tools" },
          button("Edit", () => editScreen(p)),
          icn(`Move ${name} up`, "↑", () => change(movePage(pages, i, i - 1), [`Move page ${i} up`, `Move page ${i} down`]), i === 0),
          icn(`Move ${name} down`, "↓", () => change(movePage(pages, i, i + 1), [`Move page ${i + 2} down`, `Move page ${i + 2} up`]), i === n - 1),
          icn(`Copy ${name}`, "⧉", () => change([...pages.slice(0, i + 1), { ...p, id: nextId++ }, ...pages.slice(i + 1)], `Copy ${name}`)),
          icn(`Delete ${name}`, "✕", () => change(pages.filter((x) => x !== p), null, { page: p, at: i })))));
  });
  const gone = undo;
  const size = pages.reduce((s, p) => s + p.bytes, 0);
  show(h("div", { class: "scan-list" },
    topRow(n ? `Your pages (${n})` : "No pages left"), noticeBox(),
    n > 0 && h("p", { class: "hint" }, `About ${fmtSize(size)} as a PDF. Pages are not saved until you make the PDF.`),
    h("ol", { class: "scan-pages" }, rows),
    button("Add from your photos", () => pick.click()),
    h("div", { class: "scan-actions stick" },
      gone && h("p", { class: "scan-notice", role: "status" }, `Page ${gone.at + 1} deleted.`,
        button("Undo", () => change([...pages.slice(0, gone.at), gone.page, ...pages.slice(gone.at)], `Edit page ${gone.at + 1}`))),
      button("Add another page", () => cameraScreen(), n ? "" : "primary"),
      n > 0 && button("Make PDF", makeScreen, "primary")),
    pick), { back: leaveList });
  // the first of these that can be used: page 1 has no working Move up
  for (const label of [focus || []].flat()) {
    const b = root.querySelector(`[aria-label="${label}"]:not(:disabled)`);
    if (b) { b.focus({ preventScroll: true }); break; }
  }
}

function leaveList() {
  if (!okToLeaveScan()) return listScreen();
  startAgain();
}

function startAgain() {
  pages = [];
  undo = null;
  saved = false;
  choices.name = "";
  startScreen();
}

// --------------------------------------------------------- 6. make the PDF ---

function choice(name, options) {
  return h("div", { class: "chips", role: "group", "aria-label": name }, options.map(([value, label, sub]) =>
    h("button", { type: "button", class: "chip", "aria-pressed": String(choices[name] === value), onclick: (e) => {
      choices[name] = value;
      e.currentTarget.parentNode.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
    } }, label, sub && h("small", {}, sub))));
}

function makeScreen() {
  const suggested = scanName(new Date());
  const input = h("input", { type: "text", class: "name-input", value: choices.name || suggested, autocomplete: "off", spellcheck: "false",
    enterkeyhint: "done", oninput: () => { choices.name = input.value; }, onkeydown: (e) => { if (e.key === "Enter") input.blur(); } });
  const part = (label, el) => h("div", { class: "scan-part" }, h("strong", {}, label), el);
  show(h("div", { class: "scan-make" }, topRow("Make your PDF"),
    h("label", { class: "scan-part" }, h("strong", {}, "Name"), h("span", { class: "name-row" }, input, h("span", { class: "ext" }, ".pdf"))),
    part("Paper size", choice("size", [["letter", "Letter", "Canada and US"], ["a4", "A4", "Most other countries"]])),
    part("Quality", choice("quality", [["small", "Small", "Easy to email"], ["balanced", "Balanced", "Good for most"], ["best", "Best", "Bigger file"]])),
    h("div", { class: "scan-actions stick" }, button("Make PDF", () => makePdf(app.cleanName(input.value.trim().replace(/(\.pdf)+$/i, ""), suggested)), "primary"))),
  { back: listScreen });
}

async function makePdf(name) {
  const n = pages.length, list = [...pages];
  const text = h("p", { class: "scan-progress", role: "status" }, "Getting ready…");
  const bar = h("progress", { max: "1", value: "0", "aria-label": "Progress" });
  show(h("div", { class: "scan-busy" }, title("Making your PDF"), text, bar, button("Stop", goBack)), { back: makeScreen });
  const mine = screen, here = () => screen === mine;
  const say = (words, part) => { text.textContent = words; bar.value = part; };
  try {
    const jpegs = [];
    for (let i = 0; i < n; i++) {
      say(`Working on page ${i + 1} of ${n}…`, (i / n) * 0.8);
      const r = await ask("render", { ...settings(list[i]), ...QUALITIES[choices.quality] });
      if (!here()) return;
      jpegs.push(r.blob);
    }
    say("Putting the pages together…", 0.85);
    const built = await imagesToPdf(jpegs, choices.size, null, name);
    if (!here()) return;
    say("Checking the PDF…", 0.92);
    const r = await app.job({ op: "runQpdf", inputs: [built.data], commands: [{
      args: ["/in0.pdf", "--object-streams=generate", "/out/x.pdf"], outputs: ["/out/x.pdf"], names: ["x"],
      expectPages: [n], label: "Checking…" }] });
    const data = r.files[0].data;
    await app.doubleCheck(data, null, n);
    if (here()) resultScreen(name, data);
  } catch (e) {
    console.error(e);
    if (!here()) return;
    notice = { kind: "error", text: "The PDF couldn't be made. Your pages are still here. Close other apps and tabs, or pick Small quality, then try again." };
    listScreen();
  }
}

// ------------------------------------------------------------ 7. result ---

function resultScreen(name, data) {
  const file = new File([data], `${name}.pdf`, { type: "application/pdf" });
  const url = URL.createObjectURL(file);
  const preview = pdfPreview(app, data);
  const told = h("p", { class: "scan-notice ok", role: "status", hidden: true });
  const tell = (text) => { saved = true; told.textContent = text; told.hidden = false; };
  const download = h("a", { class: "btn big", href: url, download: file.name,
    onclick: () => tell("Downloaded. Look in your Downloads folder.") }, "Download");
  let canShare = false;
  try { canShare = !!navigator.canShare?.({ files: [file] }); } catch {}
  const share = canShare && button("Share", async () => {
    try {
      await navigator.share({ files: [file] });
      tell("Shared.");
    } catch (e) {
      if (e.name === "AbortError") return; // closed the share menu
      console.error(e);
      download.click();
    }
  }, "primary");
  if (!share) download.classList.add("primary");
  show(h("div", { class: "scan-result" }, topRow("Your PDF is ready"),
    h("p", { class: "hint" }, `${file.name}, ${fmtSize(file.size)}`),
    preview.el,
    h("div", { class: "scan-actions stick" }, told, share, download),
    h("div", { class: "scan-pair" }, button("Back to pages", goBack),
      button("Scan something new", () => { if (okToLeaveScan()) startAgain(); }))),
  { back: listScreen, close: () => {
    preview.close();
    setTimeout(() => URL.revokeObjectURL(url), 60000); // a download may still be reading it
  } });
}
