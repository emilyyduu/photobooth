// ---------- Settings ----------
let countdownSeconds = 3;       // changed with the timer buttons in the top bar
const PAUSE_BETWEEN_SHOTS = 800; // ms
const MIRROR = true;             // selfie-style, like a real photobooth
const OUTPUT_TYPE = 'image/jpeg';
const OUTPUT_QUALITY = 0.92;

// ---------- State ----------
let templates = [];   // { id, name, img, slots, uploaded }
let current = null;   // the chosen template
let shots = [];       // captured canvases
let stream = null;
let resultBlob = null;
let viewingId = null; // id of the gallery photo on the result screen
let busy = false;
let recorder = null;
let recording = null; // promise that resolves to the finished video Blob (or null)
let videoBlob = null; // video for the photo on the result screen

const $ = (id) => document.getElementById(id);
const video = $('video');
if (MIRROR) video.classList.add('mirror');

// ---------- Screens ----------
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(id).classList.add('active');
  $('nav').hidden = id !== 'booth'; // timer only matters once a template is picked
  $('backTop').hidden = id === 'pick';  // nothing to go back to from the start screen
  window.scrollTo(0, 0);
}

// ---------- Back / forward (two-finger swipe, browser buttons) ----------
// Each screen change adds a step to the browser's history, so a trackpad swipe
// (or the browser's own back/forward buttons) moves between screens.
let here = { screen: 'pick', step: 0 };
history.replaceState(here, '');

// Swiping back on the start screen shouldn't leave the site mid-party.
// A "wall" entry sits behind the start screen; hitting it bounces you back.
// (Added on the first tap, because browsers ignore history added without one.)
let walled = false;
function buildWall() {
  if (walled || here.step !== 0) return;
  walled = true;
  history.replaceState({ wall: true }, '');
  history.pushState(here, '');
}
['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, buildWall, { once: true, capture: true }));
let lastResult = null; // so swiping forward can bring the result back

function addStep(screen) {
  here = { screen, step: here.step + 1 };
  history.pushState(here, '');
}

window.addEventListener('popstate', (e) => {
  if (!e.state) return;
  if (e.state.wall) {               // tried to swipe past the start screen
    history.pushState(here, '');
    return;
  }
  if (busy) {                       // mid-countdown: stay put
    history.pushState(here, '');
    return;
  }
  here = e.state;
  if (here.screen === 'booth' && current) startBooth(current, true);
  else if (here.screen === 'result' && lastResult) {
    const r = lastResult;
    showResult(r.blob, r.id, r.fresh, r.video, true);
  } else showHome();
});

function showHome() {
  stopCamera();
  show('pick');
  renderGallery();
}

// Back button: rewind the history to the start screen (the swipe handler draws it)
function goHome() {
  if (busy) return;
  if (here.step > 0) history.go(-here.step);
  else showHome();
}

// ---------- Timer setting ----------
try { countdownSeconds = Number(localStorage.getItem('timer')) || 3; } catch (e) {}

function renderTimer() {
  document.querySelectorAll('[data-timer]').forEach((b) => {
    b.classList.toggle('on', Number(b.dataset.timer) === countdownSeconds);
  });
}
document.querySelectorAll('[data-timer]').forEach((b) => {
  b.onclick = () => {
    countdownSeconds = Number(b.dataset.timer);
    try { localStorage.setItem('timer', countdownSeconds); } catch (e) {}
    renderTimer();
  };
});
renderTimer();

// ---------- Filter setting (Colour / B&W) ----------
let filter = 'color';
try { filter = localStorage.getItem('filter') === 'bw' ? 'bw' : 'color'; } catch (e) {}

function renderFilter() {
  document.querySelectorAll('[data-filter]').forEach((b) => {
    b.classList.toggle('on', b.dataset.filter === filter);
  });
  // Live preview and the strip thumbnails go grey straight away (CSS),
  // the final photo is converted properly in makeResult
  $('booth').classList.toggle('bw', filter === 'bw');
}
document.querySelectorAll('[data-filter]').forEach((b) => {
  b.onclick = () => {
    filter = b.dataset.filter;
    try { localStorage.setItem('filter', filter); } catch (e) {}
    renderFilter();
  };
});
renderFilter();

// Turns a canvas black and white, with a little extra contrast.
// Done by hand because Safari doesn't support canvas filters.
function toBlackAndWhite(src) {
  const c = document.createElement('canvas');
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const CONTRAST = 1.1;
  for (let i = 0; i < d.length; i += 4) {
    const grey = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    const v = (grey - 128) * CONTRAST + 128;
    d[i] = d[i + 1] = d[i + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// ---------- Template names ----------
// Renames are saved on this device. To name a built-in template for every device,
// use {"file": "2.png", "name": "Pink scallops"} in templates/templates.json.
let customNames = {};
try { customNames = JSON.parse(localStorage.getItem('templateNames')) || {}; } catch (e) {}

function saveName(t, name) {
  name = name.trim();
  if (!name || name === t.defaultName) delete customNames[t.id];
  else customNames[t.id] = name;
  t.name = customNames[t.id] || t.defaultName;
  try { localStorage.setItem('templateNames', JSON.stringify(customNames)); } catch (e) {}
}


// ---------- Loading templates ----------
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function loadTemplates() {
  templates = [];

  // Built-in templates: listed in templates/templates.json
  try {
    const list = await (await fetch('templates/templates.json', { cache: 'no-cache' })).json();
    for (const entry of list) {
      const file = typeof entry === 'string' ? entry : entry.file;
      const defaultName = (typeof entry === 'object' && entry.name) || prettyName(file);
      const img = await loadImage('templates/' + file);
      templates.push(makeTemplate(file, defaultName, img, false));
    }
  } catch (e) {
    console.warn('Could not load built-in templates', e);
  }

  // Templates uploaded on this device
  for (const rec of await dbAll('templates')) {
    const img = await loadImage(URL.createObjectURL(rec.blob));
    templates.push(makeTemplate(rec.id, rec.name, img, true));
  }

  renderGrid();
}

function makeTemplate(id, defaultName, img, uploaded) {
  const slots = detectSlots(img);
  return {
    id, img, slots, uploaded, defaultName,
    name: customNames[id] || defaultName,
    preview: makePreview(img, slots),
  };
}

// Card thumbnail: the template with its photo gaps shaded in,
// so you can see where the photos go (and light templates don't disappear)
function makePreview(img, slots) {
  const scale = Math.min(1, 700 / img.naturalHeight);
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#c3cde6';
  slots.forEach((s) => ctx.fillRect(s.x * scale, s.y * scale, s.w * scale, s.h * scale));
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

function prettyName(file) {
  return file.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' ');
}

const PENCIL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg>';

const BIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderGrid() {
  const grid = $('grid');
  grid.innerHTML = '';
  for (const t of templates) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="card-stage"><img alt=""></div>
      <div class="card-name">
        <span></span>
        <button class="rename" title="Rename template" aria-label="Rename template">${PENCIL}</button>
      </div>`;
    card.querySelector('img').src = t.preview;
    const label = card.querySelector('span');
    label.textContent = t.name;
    card.onclick = (e) => {
      if (e.target.closest('.card-name input, .rename, .trash')) return;
      startBooth(t);
    };
    card.querySelector('.rename').onclick = () => editName(t, card);

    // Templates added on this device get a bin button next to the pencil
    if (t.uploaded) {
      const x = document.createElement('button');
      x.className = 'trash';
      x.title = 'Delete template';
      x.setAttribute('aria-label', 'Delete template');
      x.innerHTML = BIN;
      x.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`Remove "${t.name}" from this device?`)) return;
        await dbDelete('templates', t.id);
        delete customNames[t.id];
        loadTemplates();
      };
      card.querySelector('.card-name').appendChild(x);
    }
    grid.appendChild(card);
  }
}

// Swap the name for a text box. Enter or tapping away saves, Esc cancels.
function editName(t, card) {
  const row = card.querySelector('.card-name');
  const input = document.createElement('input');
  input.type = 'text';
  input.value = t.name;
  input.maxLength = 40;
  input.setAttribute('aria-label', 'Template name');
  row.replaceChildren(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) saveName(t, input.value);
    renderGrid();
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
}

// Scrolling up/down with a mouse wheel moves the template and photo rows sideways
function wheelSideways(el) {
  el.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;    // already sideways (trackpad)
    if (el.scrollWidth <= el.clientWidth) return;             // nothing to scroll
    el.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
}
wheelSideways($('grid'));
wheelSideways($('gallery'));

// ---------- Gallery of past photos ----------
async function renderGallery() {
  const photos = (await dbAll('photos')).sort((a, b) => b.created - a.created);
  const gallery = $('gallery');
  gallery.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
  gallery.innerHTML = '';
  $('gallery-section').hidden = photos.length === 0;

  for (const p of photos) {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(p.blob);
    img.alt = 'Saved photo';
    img.onclick = () => showResult(p.blob, p.id, false, p.video);
    gallery.appendChild(img);
  }
}

// ---------- Finding the photo slots ----------
// Scans the PNG for transparent areas and returns a box for each one,
// ordered top-to-bottom, then left-to-right. So you never have to type coordinates.
function detectSlots(img) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const scale = Math.min(1, 1000 / Math.max(W, H)); // scan a smaller copy, it's much faster
  const w = Math.round(W * scale), h = Math.round(H * scale);

  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const alpha = ctx.getImageData(0, 0, w, h).data;

  const seen = new Uint8Array(w * h);
  const boxes = [];
  const isClear = (i) => alpha[i * 4 + 3] < 128;

  for (let start = 0; start < w * h; start++) {
    if (seen[start] || !isClear(start)) continue;
    let minX = w, minY = h, maxX = 0, maxY = 0, count = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      const x = i % w, y = (i / w) | 0;
      count++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (const n of [i - 1, i + 1, i - w, i + w]) {
        if (n < 0 || n >= w * h) continue;
        if ((n === i - 1 && x === 0) || (n === i + 1 && x === w - 1)) continue;
        if (!seen[n] && isClear(n)) { seen[n] = 1; stack.push(n); }
      }
    }
    // Ignore tiny specks (anti-aliasing, little transparent details)
    if (count > w * h * 0.01) {
      // Bleed: make the photo a bit bigger than the gap so it tucks under the
      // template's edges. The template is drawn on top, so the extra is hidden.
      const pad = Math.ceil(1 / scale) + 6;
      const x1 = Math.max(0, minX / scale - pad);
      const y1 = Math.max(0, minY / scale - pad);
      const x2 = Math.min(W, (maxX + 1) / scale + pad);
      const y2 = Math.min(H, (maxY + 1) / scale + pad);
      boxes.push({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    }
  }

  // No transparent area? Treat the whole template as an overlay on one photo.
  if (!boxes.length) return [{ x: 0, y: 0, w: W, h: H }];

  const rowTolerance = H * 0.05;
  boxes.sort((a, b) => (Math.abs(a.y - b.y) > rowTolerance ? a.y - b.y : a.x - b.x));
  return boxes;
}

// ---------- Uploading templates ----------
$('upload').onchange = async (e) => {
  for (const file of e.target.files) {
    await dbPut('templates', { id: 'up-' + Date.now() + '-' + file.name, name: prettyName(file.name), blob: file });
  }
  e.target.value = '';
  loadTemplates();
};

// ---------- Camera ----------
async function startCamera() {
  if (stream) return;
  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
}

// ---------- Video recording ----------
// Records the camera (no audio, not mirrored) from Start until the last photo is taken.
function startRecording() {
  recorder = null;
  recording = null;
  if (!stream || typeof MediaRecorder === 'undefined') return;
  const type = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    .find((t) => MediaRecorder.isTypeSupported(t));
  try {
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recording = new Promise((resolve) => {
      rec.onstop = () => resolve(chunks.length ? new Blob(chunks, { type: rec.mimeType || type || 'video/webm' }) : null);
      rec.onerror = () => resolve(null);
    });
    rec.start();
    recorder = rec;
  } catch (e) {
    recorder = null;
    recording = null;
  }
}

function stopRecording() {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  recorder = null;
}

function stopCamera() {
  stopRecording();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}

async function startBooth(t, fromHistory = false) {
  current = t;
  shots = [];
  recording = null;
  if (!fromHistory) addStep('booth');
  show('booth');
  setPreviewShape(0);
  renderStrip();
  setPhase('ready');
  try {
    await startCamera();
  } catch (err) {
    $('status').textContent = 'Camera access is blocked. Allow it in your browser settings.';
    $('shoot').disabled = true;
  }
}

// ready: waiting to start / shooting: countdown running / review: all taken, tap one to retake
function setPhase(phase) {
  const n = current.slots.length;
  const shooting = phase === 'shooting';
  $('shoot').hidden = phase === 'review';
  $('print').hidden = phase !== 'review';
  $('retakeAll').hidden = phase !== 'review';
  [$('shoot'), $('print'), $('retakeAll'), $('backTop')].forEach((b) => (b.disabled = shooting));
  $('strip').classList.toggle('reviewing', phase === 'review');
  if (phase === 'ready') $('status').textContent = '';
  if (phase === 'review') $('status').textContent = 'Tap a photo to retake it';
}

// Shape the live preview like the slot it's filling, so what you see is what you get
function setPreviewShape(i) {
  const s = current.slots[i];
  $('frame').style.aspectRatio = `${s.w} / ${s.h}`;
  $('frame').style.setProperty('--ar', s.w / s.h); // used to fill the screen on laptops
}

// The side strip: one numbered placeholder per slot, filled in as you go
function renderStrip() {
  const strip = $('strip');
  strip.innerHTML = '';
  current.slots.forEach((s, i) => {
    const box = document.createElement('div');
    box.className = 'shot';
    box.style.aspectRatio = `${s.w} / ${s.h}`;
    box.textContent = i + 1;
    box.onclick = () => retakeOne(i);
    strip.appendChild(box);
  });
}

function fillStrip(i, canvas) {
  const box = $('strip').children[i];
  const img = document.createElement('img');
  img.src = canvas.toDataURL('image/jpeg', 0.6);
  box.textContent = '';
  box.appendChild(img);
  box.classList.remove('filled');
  void box.offsetWidth; // replay the pop animation
  box.classList.add('filled');
}

function markActive(i) {
  [...$('strip').children].forEach((b, j) => b.classList.toggle('active', j === i));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Countdown, then capture photo number i
async function takeShot(i) {
  setPreviewShape(i);
  markActive(i);
  $('status').textContent = `${i + 1} / ${current.slots.length}`;
  for (let n = countdownSeconds; n > 0; n--) {
    const count = $('count');
    count.textContent = n;
    count.classList.remove('tick');
    void count.offsetWidth; // replay the bounce for each number
    count.classList.add('tick');
    await wait(1000);
  }
  $('count').textContent = '';
  const shot = captureFrame();
  shots[i] = shot;
  fillStrip(i, shot);
  flash();
  await wait(PAUSE_BETWEEN_SHOTS);
  markActive(-1);
}

$('shoot').onclick = async () => {
  if (busy) return;
  busy = true;
  setPhase('shooting');
  shots = [];
  renderStrip();
  startRecording();
  for (let i = 0; i < current.slots.length; i++) await takeShot(i);
  stopRecording();
  busy = false;
  setPhase('review');
};

async function retakeOne(i) {
  if (busy || !$('strip').classList.contains('reviewing')) return;
  busy = true;
  setPhase('shooting');
  await takeShot(i);
  busy = false;
  setPhase('review');
}

$('retakeAll').onclick = () => $('shoot').onclick();
$('print').onclick = () => { if (!busy) makeResult(); };

function flash() {
  const f = $('flash');
  f.classList.remove('go');
  void f.offsetWidth; // restart the animation
  f.classList.add('go');
}

function captureFrame() {
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  const ctx = c.getContext('2d');
  if (MIRROR) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, 0, 0);
  return c;
}

// ---------- Putting it together ----------
// Draw each photo into its slot (cropped to fill), then lay the template on top.
function drawCover(ctx, src, box) {
  const sr = src.width / src.height, br = box.w / box.h;
  let sw = src.width, sh = src.height, sx = 0, sy = 0;
  if (sr > br) { sw = sh * br; sx = (src.width - sw) / 2; }
  else { sh = sw / br; sy = (src.height - sh) / 2; }
  ctx.drawImage(src, sx, sy, sw, sh, box.x, box.y, box.w, box.h);
}

async function makeResult() {
  const { img, slots } = current;
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  slots.forEach((s, i) => drawCover(ctx, filter === 'bw' ? toBlackAndWhite(shots[i]) : shots[i], s));
  ctx.drawImage(img, 0, 0);

  const blob = await new Promise((r) => c.toBlob(r, OUTPUT_TYPE, OUTPUT_QUALITY));
  const id = 'photo-' + Date.now();
  stopCamera();
  const video = recording ? await recording : null;
  await dbPut('photos', { id, blob, video, created: Date.now() }); // keep a copy in the gallery
  showResult(blob, id, true, video);
}

// fresh = just taken, so play the printing animation
function showResult(blob, id, fresh, video, fromHistory = false) {
  lastResult = { blob, id, fresh, video };
  if (!fromHistory) addStep('result');
  const animate = fresh && !fromHistory; // only print once, not every time you swipe back to it
  resultBlob = blob;
  videoBlob = video || null;
  $('saveVideo').hidden = !videoBlob;
  viewingId = id;
  const out = $('output');
  const printer = $('printer');
  const collect = $('save');
  if (out.src) URL.revokeObjectURL(out.src);

  printer.classList.remove('printing');
  collect.classList.remove('ready', 'hiding');
  $('retake').hidden = !fresh;
  $('deletePhoto').hidden = fresh;

  const done = () => {
    collect.classList.remove('hiding');
    collect.classList.add('ready');
  };

  if (animate) {
    collect.classList.add('hiding');
    out.onload = () => {
      void printer.offsetWidth;
      printer.classList.add('printing');
    };
    out.onanimationend = (e) => { if (e.animationName === 'print') done(); };
  } else {
    out.onload = null;
    out.onanimationend = null;
    done();
  }

  out.src = URL.createObjectURL(blob);
  show('result');
}

// ---------- Saving ----------
// Downloads the file straight to the device (no share sheet).
$('save').onclick = () => {
  const ext = OUTPUT_TYPE === 'image/png' ? 'png' : 'jpg';
  return saveFile(new File([resultBlob], `photobooth-${Date.now()}.${ext}`, { type: resultBlob.type }));
};

$('saveVideo').onclick = () => {
  const ext = videoBlob.type.includes('mp4') ? 'mp4' : 'webm';
  return saveFile(new File([videoBlob], `photobooth-${Date.now()}.${ext}`, { type: videoBlob.type }));
};

function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$('deletePhoto').onclick = async () => {
  if (!confirm('Delete this photo?')) return;
  await dbDelete('photos', viewingId);
  lastResult = null;
  goHome();
};

// ---------- Full screen ----------
const fsBtn = $('fullscreen');
const fsRoot = document.documentElement;
const fsSupported = !!(fsRoot.requestFullscreen || fsRoot.webkitRequestFullscreen);
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
function renderFullscreen() { fsBtn.textContent = fsElement() ? 'Exit full screen' : 'Full screen'; }
if (fsSupported) {
  fsBtn.hidden = false;
  fsBtn.onclick = () => {
    if (fsElement()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else (fsRoot.requestFullscreen || fsRoot.webkitRequestFullscreen).call(fsRoot);
  };
  document.addEventListener('fullscreenchange', renderFullscreen);
  document.addEventListener('webkitfullscreenchange', renderFullscreen);
}

// ---------- Navigation ----------
$('retake').onclick = () => {
  if (here.step > 0 && history.length > 1) history.back(); // the camera is the step before
  else startBooth(current);
};
$('backTop').onclick = goHome;

// ---------- Tiny IndexedDB helper (templates + photos, stored on this device) ----------
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('photobooth', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('templates')) db.createObjectStore('templates', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function dbTx(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(request && request.result);
    tx.onerror = () => reject(tx.error);
  });
}
const dbAll = (store) => dbTx(store, 'readonly', (s) => s.getAll()).then((r) => r || []);
const dbPut = (store, rec) => dbTx(store, 'readwrite', (s) => s.put(rec));
const dbDelete = (store, id) => dbTx(store, 'readwrite', (s) => s.delete(id));

loadTemplates();
renderGallery();
