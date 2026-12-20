/* ================= FocusShot 主界面逻辑 ================= */
import {
  createProject, buildSegments, outputDuration, outToSrc, srcToOut,
  CursorTrack, generateZooms, inferClicks, canvasSizeFor, clamp, fmtTime,
  uid, BG_PRESETS, parseSRT,
  ensureSegments, splitSegmentAt, cutFromSegments, moveSegment, segAt, segOutLen
} from './core.js';
import { SceneRenderer } from './scene.js';
import { Recorder } from './recorder.js';
import { exportTimeline } from './exporter.js';
import { detectSilences, transcribeAudio, blobToWav } from './ai.js';

const api = window.fsApi;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const S = {
  view: 'record',
  project: null,
  blobs: { screen: null, cam: null },
  videos: { screen: null, cam: null },
  track: null,
  renderer: null,
  segs: [],
  playing: false,
  srcTime: 0,
  selection: null,
  tlZoom: 1,
  bgImage: null,
  audio: { ctx: null, dest: null, chain: null, source: null },
  undo: [],
  settings: { ai: { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: '', model: 'FunAudioLLM/SenseVoiceSmall' }, exportDir: '' },
  exporting: false,
  phone: { serial: null, recordPath: null, mirroring: false, importing: false, maxSize: 0, fps: 30, bitrate: 8000000, devices: [] }
};

// 调试/自动化入口（页面一加载就可用）
window.__focusshot = { S };

/* ---------------- 通用 UI ---------------- */
let toastTimer = null;
function toast(msg, ms = 2400) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function openModal({ title, body, foot, wide = false }) {
  $('#modal-title').textContent = title;
  const b = $('#modal-body');
  b.innerHTML = '';
  if (typeof body === 'string') b.innerHTML = body;
  else if (body) b.appendChild(body);
  const f = $('#modal-foot');
  f.innerHTML = '';
  if (foot) foot.forEach((btn) => f.appendChild(btn));
  $('#modal').classList.toggle('wide', wide);
  $('#modal-mask').classList.remove('hidden');
}
function closeModal() { $('#modal-mask').classList.add('hidden'); }

function mkBtn(label, cls, onClick) {
  const b = document.createElement('button');
  b.className = 'btn ' + (cls || 'ghost');
  b.textContent = label;
  b.onclick = onClick;
  return b;
}

/* ---------------- 桌面级录制入口（框选 + 悬浮条 + 全局热键） ---------------- */
function bindDesktopCapture() {
  // 悬浮控制条动作
  api.onRecAction((action) => {
    if (action === 'stop') stopRecording();
    else if (action === 'cancel') cancelRecording();
  });
  // 全局快捷键：Ctrl+Shift+F8 开录（先框选）/ Ctrl+Shift+F9 停止
  api.onHotkey((type) => {
    if (type === 'start') {
      if (recorder.recording) return;
      if (S.view !== 'record') switchView('record');
      startRecording();
    } else if (type === 'stop') {
      if (recorder.recording) stopRecording();
    }
  });
  // 页面内热键兜底（窗口在前台时）
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.code === 'F8' && !recorder.recording) { e.preventDefault(); startRecording(); }
  });
}

/* ---------------- 初始化 ---------------- */
const recorder = new Recorder();
let editorLoop = null;

async function init() {
  const info = await api.info();
  console.log('[FocusShot]', info);
  bindTabs();
  bindRecordUI();
  bindSidebar();
  bindStage();
  bindTimeline();
  bindRail();
  bindTimelineMenuGlobal();
  bindPlayheadDrag();
  bindTop();
  bindDesktopCapture();
  bindPhone();
  buildBgSwatches();

  await refreshSources();
  await refreshMics();

  // 主循环（统一驱动编辑器刷新）
  editorLoop = requestAnimationFrame(loop);

  const logErr = (src, err) => {
    const detail = err && (err.stack || err.message) || String(err);
    console.error(detail);
    try { api.writeLog(`${src}: ${detail}`); } catch (e) { /* 忽略 */ }
  };
  window.addEventListener('error', (e) => logErr('renderer-error', e.error || e.message));
  window.addEventListener('unhandledrejection', (e) => logErr('renderer-rejection', e.reason));
}

function bindTabs() {
  $$('#tabs .tab').forEach((t) => {
    t.onclick = () => {
      const v = t.dataset.view;
      if (v === 'editor' && !S.project) { toast('还没有可编辑的项目，先录制或导入一段视频'); return; }
      switchView(v);
    };
  });
}

function switchView(v) {
  S.view = v;
  $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === v));
  $('#view-record').classList.toggle('active', v === 'record');
  $('#view-phone').classList.toggle('active', v === 'phone');
  $('#view-editor').classList.toggle('active', v === 'editor');
  $('#btn-export').disabled = !(v === 'editor' && S.project);
  if (v === 'editor') { resizePreview(); if (S.project) { renderTimeline(); keepPlayheadVisible(); } }
  if (v === 'record' && S.videos.screen) pause();
  if (v === 'phone') refreshPhoneDevices();
}

/* ================= 录制页 ================= */
async function refreshSources() {
  const list = $('#source-list');
  list.innerHTML = '<div class="empty">正在扫描可录制画面…</div>';
  try {
    const sources = await recorder.loadSources();
    S.sources = sources;
    renderSources();
  } catch (e) {
    list.innerHTML = `<div class="empty">扫描失败：${e.message}</div>`;
  }
}

let sourceFilter = 'screen';
function renderSources() {
  const list = $('#source-list');
  const items = (S.sources || []).filter((s) => s.type === sourceFilter);
  $('#source-count').textContent = `${items.length} 个${sourceFilter === 'screen' ? '屏幕' : '窗口'}`;
  if (!items.length) {
    list.innerHTML = '<div class="empty">没有找到可录制的画面</div>';
    return;
  }
  list.innerHTML = '';
  items.forEach((s) => {
    const card = document.createElement('div');
    card.className = 'source-card' + (recorder.selected && recorder.selected.id === s.id ? ' active' : '');
    card.innerHTML = `
      <div class="source-thumb">${s.thumbnail ? `<img src="${s.thumbnail}" />` : ''}</div>
      <div class="source-meta">
        ${s.appIcon ? `<img class="appicon" src="${s.appIcon}" />` : ''}
        <span class="name">${s.name}</span>
      </div>`;
    card.onclick = () => {
      recorder.selected = s;
      renderSources();
    };
    list.appendChild(card);
  });
}

async function refreshMics() {
  const sel = $('#mic-select');
  const mics = await recorder.loadMics();
  sel.innerHTML = '';
  const none = document.createElement('option');
  none.value = 'none';
  none.textContent = '不录音';
  sel.appendChild(none);
  const def = document.createElement('option');
  def.value = '';
  def.textContent = '系统默认麦克风';
  sel.appendChild(def);
  mics.forEach((m, i) => {
    const o = document.createElement('option');
    o.value = m.deviceId;
    o.textContent = m.label || `麦克风 ${i + 1}`;
    sel.appendChild(o);
  });
  sel.value = '';
}

function bindRecordUI() {
  $$('#source-tabs .seg-btn').forEach((b) => {
    b.onclick = () => {
      sourceFilter = b.dataset.type;
      $$('#source-tabs .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      renderSources();
    };
  });
  $('#btn-refresh-sources').onclick = refreshSources;
  $('#btn-record').onclick = startRecording;
  $('#btn-stop').onclick = stopRecording;
  $('#btn-import').onclick = () => $('#import-file')?.click() || pickImportFile();

  $$('#rec-aspect .chip').forEach((c) => {
    c.onclick = () => {
      $$('#rec-aspect .chip').forEach((x) => x.classList.toggle('active', x === c));
      S.recAspect = c.dataset.v;
    };
  });
  S.recAspect = '16:9';
  $$('#rec-res .chip').forEach((c) => {
    c.onclick = () => {
      $$('#rec-res .chip').forEach((x) => x.classList.toggle('active', x === c));
      S.recRes = Number(c.dataset.v) || 0;
    };
  });
  S.recRes = 1080;
  $$('#rec-countdown .chip').forEach((c) => {
    c.onclick = () => {
      $$('#rec-countdown .chip').forEach((x) => x.classList.toggle('active', x === c));
      S.countdown = Number(c.dataset.v);
    };
  });
  S.countdown = 3;
}

let importInput = null;
function pickImportFile() {
  if (!importInput) {
    importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = 'video/*';
    importInput.onchange = async () => {
      const f = importInput.files[0];
      if (!f) return;
      const v = document.createElement('video');
      const url = URL.createObjectURL(f);
      v.src = url; v.muted = true;
      await new Promise((res) => { v.onloadedmetadata = res; v.onerror = res; });
      let dur = v.duration;
      if (!isFinite(dur)) { v.currentTime = 1e6; await new Promise((r) => setTimeout(r, 300)); dur = v.duration || 0; v.currentTime = 0; }
      openEditor({
        screenBlob: f,
        camBlob: null,
        cursor: [],
        duration: dur,
        width: v.videoWidth,
        height: v.videoHeight,
        name: f.name.replace(/\.[^.]+$/, '')
      });
      importInput.value = '';
    };
  }
  importInput.click();
}

/* ================= 手机录屏（安卓） ================= */
function escPhone(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function refreshPhoneDevices() {
  const list = $('#phone-device-list');
  if (!list) return;
  list.innerHTML = '<div class="empty">正在扫描设备…</div>';
  try {
    const res = await api.phone.list();
    S.phone.devices = res.devices || [];
    renderPhoneDevices();
  } catch (e) {
    list.innerHTML = `<div class="empty">扫描失败：${escPhone(e.message || e)}</div>`;
  }
}

function renderPhoneDevices() {
  const list = $('#phone-device-list');
  if (!list) return;
  const devices = S.phone.devices;
  $('#phone-device-count').textContent = devices.length ? `${devices.length} 台设备` : '';
  if (!devices.length) {
    list.innerHTML = '<div class="empty">未检测到手机<br/>请用数据线连接安卓手机，并在开发者选项中开启 USB 调试</div>';
    return;
  }
  list.innerHTML = '';
  const stateText = { device: '已连接', unauthorized: '待授权', offline: '离线', recovery: '恢复模式', 'no permissions': '无权限' };
  devices.forEach((d) => {
    const active = S.phone.serial === d.serial;
    const label = stateText[d.state] || d.state;
    const card = document.createElement('div');
    card.className = 'phone-card' + (active ? ' active' : '') + (d.authorized ? '' : ' disabled');
    card.innerHTML = `
      <div class="phone-thumb">📱</div>
      <div class="phone-meta">
        <div class="pname">${escPhone(d.model)}</div>
        <div class="pmeta">${escPhone(d.serial)} · ${escPhone(label)}</div>
      </div>
      <span class="phone-badge ${d.authorized ? 'ok' : 'warn'}">${d.authorized ? '可用' : escPhone(label)}</span>`;
    if (d.authorized) card.onclick = () => { S.phone.serial = d.serial; renderPhoneDevices(); };
    list.appendChild(card);
  });
}

function bindPhone() {
  $('#btn-phone-refresh').onclick = refreshPhoneDevices;
  $$('#phone-size .chip').forEach((c) => {
    c.onclick = () => {
      S.phone.maxSize = Number(c.dataset.v);
      $$('#phone-size .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  $$('#phone-fps .chip').forEach((c) => {
    c.onclick = () => {
      S.phone.fps = Number(c.dataset.v);
      $$('#phone-fps .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  const br = $('#phone-bitrate');
  if (br) br.onchange = () => { S.phone.bitrate = Number(br.value); };
  $('#btn-phone-mirror').onclick = startPhoneMirror;
  $('#btn-phone-stop').onclick = stopPhoneMirror;
  // 子进程无论被停止、关窗口还是断线退出，都由主进程回调导入成片
  api.phone.onMirrorEnded(handleMirrorEnded);
}

async function startPhoneMirror() {
  const p = S.phone;
  if (p.mirroring) return;
  if (!p.serial) { toast('请先在左侧选择一台已连接的手机'); return; }
  const dev = p.devices.find((d) => d.serial === p.serial);
  if (!dev || !dev.authorized) { toast('该设备尚未授权 USB 调试，请在手机上点「允许」后重新扫描'); return; }
  try {
    const res = await api.phone.mirror({
      serial: p.serial,
      maxSize: p.maxSize,
      fps: p.fps,
      bitrate: p.bitrate
    });
    p.mirroring = true;
    p.recordPath = res.recordPath;
    $('#btn-phone-mirror').classList.add('hidden');
    $('#btn-phone-stop').classList.remove('hidden');
    toast('已开始投屏，停止后成片自动导入');
  } catch (e) {
    console.error(e);
    toast('投屏失败：' + (e.message || e));
    refreshPhoneDevices();
  }
}

async function stopPhoneMirror() {
  const p = S.phone;
  if (!p.mirroring) return;
  const stopBtn = $('#btn-phone-stop');
  if (stopBtn) stopBtn.disabled = true;
  await api.phone.stop();
  // 导入由 phone:mirror-ended 事件统一触发，覆盖按钮停止 / 关窗口 / 断线三种情况
}

function handleMirrorEnded(data) {
  const p = S.phone;
  p.mirroring = false;
  $('#btn-phone-mirror').classList.remove('hidden');
  $('#btn-phone-stop').classList.add('hidden');
  const stopBtn = $('#btn-phone-stop');
  if (stopBtn) stopBtn.disabled = false;
  const recordPath = data && data.recordPath;
  if (!recordPath) { toast('未生成成片（录制可能被中断）'); return; }
  importPhoneRecording(recordPath);
}

async function importPhoneRecording(recordPath) {
  const p = S.phone;
  if (p.importing) return;
  p.importing = true;
  try {
    const buf = await api.readFile(recordPath);
    const blob = new Blob([buf], { type: 'video/x-matroska' });
    const v = document.createElement('video');
    const url = URL.createObjectURL(blob);
    v.src = url; v.muted = true;
    const meta = await new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
      v.onloadedmetadata = () => finish(true);
      v.onerror = () => finish(false);
      setTimeout(() => finish(v.videoWidth > 0), 1500);
    });
    if (!meta) { toast('成片无法解码，请用数据线重新录制'); return; }
    let dur = v.duration;
    if (!isFinite(dur)) { v.currentTime = 1e6; await new Promise((r) => setTimeout(r, 300)); dur = v.duration || 0; v.currentTime = 0; }
    if (!isFinite(dur) || dur <= 0) dur = 10;
    openEditor({
      screenBlob: blob,
      camBlob: null,
      cursor: [],
      duration: dur,
      width: v.videoWidth || 1080,
      height: v.videoHeight || 1920,
      keepAspect: true,
      name: '手机录屏 ' + new Date().toLocaleString('zh-CN', { hour12: false }).replace(/[/:]/g, '-')
    });
  } catch (e) {
    console.error(e);
    toast('导入成片失败：' + (e.message || e));
  } finally {
    p.importing = false;
  }
}

function runCountdown(sec) {
  return new Promise((resolve) => {
    if (!sec) return resolve();
    const box = $('#countdown');
    const num = $('#countdown-num');
    if (!box || !num) return resolve();
    box.classList.remove('hidden');
    let n = sec;
    num.textContent = n;
    const timer = setInterval(() => {
      n -= 1;
      if (n <= 0) {
        clearInterval(timer);
        box.classList.add('hidden');
        resolve();
      } else {
        num.textContent = n;
      }
    }, 1000);
  });
}

async function startRecording() {
  if (recorder.recording || S.starting) return;
  const api = window.fsApi;
  S.starting = true;
  try {
    const micId = $('#mic-select').value;
    const sysAudio = $('#opt-sysaudio').checked;
    const webcam = $('#opt-webcam').checked;

    // 没有手动选源时，自动选主屏幕（热键一键开录）
    if (!recorder.selected) {
      if (!S.sources || !S.sources.length) { S.sources = await recorder.loadSources(); }
      const firstScreen = (S.sources || []).find((s) => s.type === 'screen');
      if (!firstScreen) { toast('没有找到可录制的屏幕'); return; }
      recorder.selected = firstScreen;
      renderSources();
    }
    const src = recorder.selected;

    // ① 桌面框选（屏幕变暗，拖一个框）
    let crop = null;
    if (src.type !== 'window') {
      switchView('record');
      const snap = await api.sourceSnapshot({ displayId: src.displayId });
      if (snap && snap.bounds) {
        const picked = await api.openOverlay({ bounds: snap.bounds, snapshot: snap.dataUrl });
        if (!picked || !picked.rect) { toast('已取消录制'); return; }
        const b = picked.displayBounds || snap.bounds;
        const r = picked.rect;
        const isFull = r.w >= b.width - 3 && r.h >= b.height - 3;
        if (!isFull && r.w >= 32 && r.h >= 32) {
          crop = { x: r.x / b.width, y: r.y / b.height, w: r.w / b.width, h: r.h / b.height };
        }
      }
    }

    // ② 倒计时
    await runCountdown(S.countdown || 0);

    // ③ 收起主窗口，避免把 FocusShot 自己录进画面
    await api.win.hide();
    await new Promise((r) => setTimeout(r, 320));

    // ④ 开录（清晰度 + 区域裁剪在这里一次生效）
    const info = await recorder.start({
      source: src, micId, sysAudio, webcam, fps: 60,
      res: S.recRes || 0, crop
    });

    $('#btn-record').disabled = true;
    $('#hud').classList.add('hidden');

    // ⑤ 悬浮控制条（内容保护，不会被录进画面）
    await api.showHud({ startedAt: Date.now() });
    window.__recTimer = setInterval(recordingTick, 200);
    toast(`录制中 · ${info.width}×${info.height}`);
  } catch (e) {
    console.error(e);
    if (window.fsApi && window.fsApi.win) await window.fsApi.win.show();
    toast('录制失败：' + (e.message || e));
  } finally {
    S.starting = false;
  }
}

function recordingTick() {
  $('#hud-time').textContent = fmtTime(recorder.elapsed(), false);
}

async function stopRecording() {
  const api = window.fsApi;
  clearInterval(window.__recTimer);
  $('#hud').classList.add('hidden');
  $('#btn-record').disabled = false;
  await api.hideHud();
  await api.win.show();
  const t0 = performance.now();
  const res = await recorder.stop();
  try { api.writeLog(`recorder: stop finalized in ${(performance.now() - t0).toFixed(0)}ms`); } catch (e) {}
  if (!res) return;
  const t1 = performance.now();
  const cursor = res.cursor.map((p) => ({ t: p.t, x: p.x, y: p.y }));
  openEditor({
    screenBlob: res.screenBlob,
    camBlob: res.camBlob,
    cursor,
    duration: res.duration,
    width: res.width,
    height: res.height,
    cursorBaked: !!res.cursorBaked,
    name: '录制 ' + new Date().toLocaleString('zh-CN', { hour12: false }).replace(/[/:]/g, '-')
  });
  try { api.writeLog(`editor: openEditor dispatched in ${(performance.now() - t1).toFixed(0)}ms`); } catch (e) {}
}

async function cancelRecording() {
  const api = window.fsApi;
  clearInterval(window.__recTimer);
  $('#hud').classList.add('hidden');
  $('#btn-record').disabled = false;
  await api.hideHud();
  await api.win.show();
  await recorder.stop();
  toast('已取消本次录制');
}

/* ================= 编辑器 ================= */
async function openEditor({ screenBlob, camBlob, cursor, duration, width, height, name, cursorBaked = false, keepAspect = false }) {
  const t0 = performance.now();
  const p = createProject({
    name: name || '未命名项目',
    duration,
    width,
    height,
    srcAspect: width / height,
    cursor,
    cursorBaked,
    hasWebcam: !!camBlob
  });
  // 手机竖屏等非横屏素材：按源片原生比例建画布，避免被横屏比例拉伸
  p.style.aspect = keepAspect ? 'orig' : (S.recAspect || '16:9');
  p.trim.out = duration;
  ensureSegments(p);
  p.clicks = inferClicks(p);
  p.zooms = generateZooms(p, { depth: p.zoomOpts.depth });

  S.project = p;
  S.blobs = { screen: screenBlob, cam: camBlob };
  S.undo = [];
  S.tlZoom = 1;
  if ($('#tl-inner')) $('#tl-inner').style.width = '100%';

  await setupVideos();
  try { api.writeLog(`editor: videos ready in ${(performance.now() - t0).toFixed(0)}ms dur=${duration} ${width}x${height}`); } catch (e) {}
  setupAudioGraph();

  const canvas = $('#preview');
  S.renderer = new SceneRenderer(canvas);
  S.renderer.video = S.videos.screen;
  S.renderer.camVideo = S.videos.cam;
  S.track = new CursorTrack(cursor, { smooth: p.cursorStyle.smooth });
  S.renderer.track = S.track;

  rebuildSegs();
  resizePreview();
  syncUIFromProject();
  ensureThumbLadder();
  renderTimeline();
  switchView('editor');
  seekSrc(0);
  toast('已生成 ' + p.zooms.length + ' 个自动缩放点');
}

async function setupVideos() {
  const make = async (blob, muted) => {
    const v = document.createElement('video');
    v.src = URL.createObjectURL(blob);
    v.muted = muted;
    v.playsInline = true;
    v.preload = 'auto';
    await new Promise((res) => {
      let done = false;
      const finish = () => { if (!done) { done = true; res(); } };
      v.onloadedmetadata = finish;
      v.onerror = finish;
      setTimeout(finish, 1500);
    });
    if (!isFinite(v.duration)) {
      v.currentTime = 1e7;
      await new Promise((r) => setTimeout(r, 250));
      v.currentTime = 0;
    }
    return v;
  };
  S.videos.screen = await make(S.blobs.screen, false);
  S.videos.cam = S.blobs.cam ? await make(S.blobs.cam, true) : null;
}

function setupAudioGraph() {
  if (S.audio.ctx) { S.audio.ctx.close().catch(() => {}); S.audio.ctx = null; }
  try {
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(S.videos.screen);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 3200;
    presence.Q.value = 0.9;
    presence.gain.value = 3;
    const comp = ctx.createDynamicsCompressor();
    const gain = ctx.createGain();
    const dest = ctx.createMediaStreamDestination();
    src.connect(hp).connect(presence).connect(comp).connect(gain);
    gain.connect(ctx.destination);
    gain.connect(dest);
    S.audio = { ctx, src, hp, presence, comp, gain, dest };
    applyAudioSettings();
  } catch (e) {
    console.warn('[FocusShot] 音频图初始化失败', e);
    S.audio = { ctx: null };
  }
}

function applyAudioSettings() {
  const a = S.audio;
  const p = S.project;
  if (!a || !a.ctx) return;
  const enh = p.audio.enhance;
  a.hp.frequency.value = enh ? 95 : 10;
  a.presence.gain.value = enh ? 3.2 : 0;
  if (p.audio.normalize) {
    a.comp.threshold.value = -26;
    a.comp.knee.value = 24;
    a.comp.ratio.value = 3;
    a.comp.attack.value = 0.006;
    a.comp.release.value = 0.22;
    a.baseGain = 1.12;
  } else {
    a.comp.threshold.value = 0;
    a.comp.ratio.value = 1;
    a.baseGain = 1;
  }
  applySegVolume();
}

/** 当前所在段的音量 / 静音 / 整轨静音 → 增益 */
function applySegVolume() {
  const a = S.audio;
  if (!a || !a.ctx || !S.project) return;
  const f = S.project.trackFlags || {};
  if (f.video && f.video.muted) { a.gain.gain.value = 0; return; }
  const seg = S.segs && S.segs.length ? segAt(S.segs, S.srcTime) : null;
  const v = seg ? (seg.muted ? 0 : (seg.volume == null ? 1 : seg.volume)) : 1;
  a.gain.gain.value = (a.baseGain == null ? 1 : a.baseGain) * v;
}

function rebuildSegs() {
  S.segs = (buildSegments(S.project) || []).filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
  if (!S.segs.length && S.project.duration > 0) S.segs = [{ start: 0, end: S.project.duration, speed: 1 }];
}

function resizePreview() {
  if (!S.project || !S.renderer) return;
  const p = S.project;
  const size = canvasSizeFor(p.style.aspect, p.width, p.height);
  S.renderer.set(size);
  const canvas = $('#preview');
  const stage = $('#stage');
  const availW = stage.clientWidth - 36;
  const availH = stage.clientHeight - 36;
  const k = Math.min(availW / size.w, availH / size.h);
  canvas.style.width = Math.round(size.w * k) + 'px';
  canvas.style.height = Math.round(size.h * k) + 'px';
}

function loop() {
  requestAnimationFrame(loop);
  if (S.view !== 'editor' || !S.project) return;
  const v = S.videos.screen;
  if (!v) return;
  if (S.playing) {
    const st = v.currentTime;
    // 到达保留段末尾 → 跳到下一段
    if (S.segs.length) {
      const cur = S.segs.find((s) => st >= s.start - 0.06 && st <= s.end + 0.06);
      if (cur && st >= cur.end - 0.045) {
        const idx = S.segs.indexOf(cur);
        const next = S.segs[idx + 1];
        if (next) {
          v.currentTime = next.start;
        } else {
          v.pause();
          S.playing = false;
          S.srcTime = S.segs[S.segs.length - 1].end;
          updatePlayBtn();
        }
      }
    }
    if (!v.paused) S.srcTime = v.currentTime;
    // 倍速跟随当前段（剪映式：每段可独立 0.5×–3×）
    const segNow = S.segs && S.segs.length ? segAt(S.segs, v.currentTime) : null;
    const rate = segNow ? (segNow.speed || 1) : 1;
    if (Math.abs(v.playbackRate - rate) > 1e-3) v.playbackRate = rate;
    applySegVolume();
    if (S.videos.cam) {
      const c = S.videos.cam;
      if (Math.abs(c.currentTime - v.currentTime) > 0.22) c.currentTime = v.currentTime;
      if (c.paused && !v.paused) c.play().catch(() => {});
    }
  }
  updateTimeUI();
  S.renderer.render(S.project, S.srcTime, {});
}

function updateTimeUI() {
  if (!S.project) return;
  const total = outputDuration(S.segs);
  const outT = srcToOut(S.segs, S.srcTime);
  $('#time-label').textContent = `${fmtTime(outT)} / ${fmtTime(total)}`;
  if (!S.scrubbing) {
    const scrub = $('#scrub');
    scrub.value = String(total > 0 ? Math.round((outT / total) * 1000) : 0);
  }
  const ph = $('#tl-playhead');
  ph.style.left = `${(srcToOut(S.segs, S.srcTime) / Math.max(0.001, outputDuration(S.segs)) * 100).toFixed(4)}%`;
  // 播放头只覆盖标尺到动效轨底边，不拖一截空白
  const innerEl = $('#tl-inner'), rulerEl = $('#tl-ruler'), fxEl = $('#tl-fx');
  if (innerEl && rulerEl && fxEl) {
    const it = innerEl.getBoundingClientRect().top;
    const rt = rulerEl.getBoundingClientRect().top - it;
    const fb = fxEl.getBoundingClientRect().bottom - it;
    if (fb > rt) {
      ph.style.top = `${Math.round(rt)}px`;
      ph.style.height = `${Math.round(fb - rt + 2)}px`;
    }
  }
}

/* 播放头拖动（抓顶端方块或细杆都能拖） */
function bindPlayheadDrag() {
  const ph = $('#tl-playhead');
  const main = $('#tl-main');
  if (!ph || !main) return;
  let dragging = false;
  const apply = (clientX) => {
    const rect = main.getBoundingClientRect();
    const k = clamp((clientX - rect.left) / rect.width, 0, 1);
    const durOut = outputDuration(S.segs) || 1;
    pause();
    seekSrc(outToSrc(S.segs, k * durOut).src);
  };
  ph.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.ph-hit') && !e.target.closest('.ph-grip')) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    ph.classList.add('dragging');
    apply(e.clientX);
  });
  window.addEventListener('pointermove', (e) => { if (dragging) apply(e.clientX); });
  window.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = false;
    ph.classList.remove('dragging');
  });
}

function updatePlayBtn() {
  $('#btn-play').textContent = S.playing ? '❚❚' : '▶';
}

function play() {
  if (!S.project) return;
  if (S.audio.ctx && S.audio.ctx.state === 'suspended') S.audio.ctx.resume().catch(() => {});
  const total = outputDuration(S.segs);
  const outT = srcToOut(S.segs, S.srcTime);
  if (outT >= total - 0.05) seekSrc(outToSrc(S.segs, 0).src);
  S.playing = true;
  S.videos.screen.play().catch(() => {});
  updatePlayBtn();
}
function pause() {
  S.playing = false;
  if (S.videos.screen) S.videos.screen.pause();
  if (S.videos.cam) S.videos.cam.pause();
  updatePlayBtn();
}
function seekSrc(t) {
  if (!S.project) return;
  const p = S.project;
  t = clamp(t, 0, p.duration);
  S.srcTime = t;
  const v = S.videos.screen;
  if (v) {
    const wasPlaying = S.playing;
    v.currentTime = t;
    if (S.videos.cam) S.videos.cam.currentTime = Math.min(t, (S.videos.cam.duration || t));
    if (wasPlaying) v.play().catch(() => {});
  }
  updateTimeUI();
}

function bindStage() {
  $('#btn-play').onclick = () => (S.playing ? pause() : play());
  const scrub = $('#scrub');
  scrub.addEventListener('input', () => {
    if (!S.project) return;
    S.scrubbing = true;
    pause();
    const total = outputDuration(S.segs);
    const t = (Number(scrub.value) / 1000) * total;
    const m = outToSrc(S.segs, t);
    seekSrc(m.src);
  });
  scrub.addEventListener('change', () => { S.scrubbing = false; });
  $('#btn-fit').onclick = resizePreview;
  window.addEventListener('resize', () => { if (S.view === 'editor') { resizePreview(); renderTimeline(); } });

  // 画布拖动标注
  const canvas = $('#preview');
  const contentFractions = () => {
    const p = S.project;
    const { w: W, h: H } = S.renderer.size;
    const pad = (p.style.padding / 100) * Math.min(W, H);
    const barH = p.style.chrome ? Math.max(30, (H - 2 * pad) * 0.048) : 0;
    return {
      cx: pad / W,
      cy: (pad + barH) / H,
      cw: (W - 2 * pad) / W,
      ch: (H - 2 * pad - barH) / H
    };
  };
  const localPoint = (e) => {
    const rect = canvas.getBoundingClientRect();
    const f = contentFractions();
    return {
      x: ((e.clientX - rect.left) / rect.width - f.cx) / f.cw,
      y: ((e.clientY - rect.top) / rect.height - f.cy) / f.ch
    };
  };
  const canvasPixels = (e) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * S.renderer.size.w,
      y: ((e.clientY - rect.top) / rect.height) * S.renderer.size.h
    };
  };
  let drag = null;
  let camDrag = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (!S.project) return;
    // 优先命中摄像头气泡
    if (S.project.webcam.enabled && S.project.hasWebcam && S.videos.cam) {
      const r = S.renderer.getWebcamRect(S.project);
      const pt = canvasPixels(e);
      if (pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h) {
        camDrag = {
          dx: (pt.x - (r.x + r.w / 2)) / r.frame.w,
          dy: (pt.y - (r.y + r.h / 2)) / r.frame.h,
          fw: r.frame.w, fh: r.frame.h, bw: r.w, bh: r.h
        };
        canvas.style.cursor = 'grabbing';
        canvas.setPointerCapture(e.pointerId);
        return;
      }
    }
    const pt = localPoint(e);
    const list = S.project.annotations.filter((a) => S.srcTime >= a.start && S.srcTime <= a.end);
    for (let i = list.length - 1; i >= 0; i--) {
      const a = list[i];
      if (pt.x >= a.x && pt.x <= a.x + a.w && pt.y >= a.y && pt.y <= a.y + a.h) {
        S.selection = { type: 'annotation', id: a.id };
        drag = { a, startX: pt.x, startY: pt.y, ax: a.x, ay: a.y };
        selectAnnotation(a.id);
        canvas.setPointerCapture(e.pointerId);
        return;
      }
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (camDrag) {
      const px = canvasPixels(e);
      const f = camDrag;
      const nx = (px.x - f.dx * f.fw) / f.fw;
      const ny = (px.y - f.dy * f.fh) / f.fh;
      const cfg = S.project.webcam;
      cfg.wx = clamp(nx, f.bw / 2 / f.fw, 1 - f.bw / 2 / f.fw);
      cfg.wy = clamp(ny, f.bh / 2 / f.fh, 1 - f.bh / 2 / f.fh);
      cfg.layout = 'custom';
      return;
    }
    if (!drag) return;
    const pt = localPoint(e);
    drag.a.x = clamp(drag.ax + (pt.x - drag.startX), -0.1, 1.1);
    drag.a.y = clamp(drag.ay + (pt.y - drag.startY), -0.1, 1.1);
  });
  canvas.addEventListener('pointerup', () => {
    drag = null;
    if (camDrag) { camDrag = null; canvas.style.cursor = ''; }
  });
  canvas.addEventListener('dblclick', async (e) => {
    if (!S.project) return;
    const pt = localPoint(e);
    const a = [...S.project.annotations].reverse().find((x) => x.type === 'text'
      && pt.x >= x.x && pt.x <= x.x + x.w && pt.y >= x.y && pt.y <= x.y + x.h);
    if (!a) return;
    const txt = await askText('编辑文字', '修改标注内容', a.text);
    if (txt == null) return;
    a.text = txt;
    afterAnnotationChange();
  });

  document.addEventListener('keydown', (e) => {
    if (S.view !== 'editor') return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.code === 'Space') { e.preventDefault(); S.playing ? pause() : play(); }
    if (e.code === 'ArrowLeft') { pause(); seekSrc(S.srcTime - (e.shiftKey ? 1 : 1 / 30)); }
    if (e.code === 'ArrowRight') { pause(); seekSrc(S.srcTime + (e.shiftKey ? 1 : 1 / 30)); }
  });
}

/* ================= 侧栏 ================= */
function buildBgSwatches() {
  const box = $('#bg-swatches');
  box.innerHTML = '';
  BG_PRESETS.forEach((b) => {
    const d = document.createElement('div');
    d.className = 'swatch';
    d.style.background = b.css;
    d.title = b.name;
    d.dataset.id = b.id;
    d.onclick = () => {
      S.project.style.bg = { kind: 'preset', value: b.css, image: null };
      S.bgImage = null;
      S.renderer.bgImage = null;
      $$('#bg-swatches .swatch').forEach((x) => x.classList.toggle('active', x === d));
    };
    box.appendChild(d);
  });
}

function bindSidebar() {
  // 手风琴
  $$('.acc-head').forEach((h) => {
    h.onclick = () => h.parentElement.classList.toggle('open');
  });

  // 比例
  $$('#ed-aspect .chip').forEach((c) => {
    c.onclick = () => {
      S.project.style.aspect = c.dataset.v;
      $$('#ed-aspect .chip').forEach((x) => x.classList.toggle('active', x === c));
      resizePreview();
    };
  });

  $('#bg-color').oninput = (e) => {
    S.project.style.bg = { kind: 'color', value: e.target.value, image: null };
    S.bgImage = null; S.renderer.bgImage = null;
    $$('#bg-swatches .swatch').forEach((x) => x.classList.remove('active'));
  };
  $('#bg-image').onchange = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const img = new Image();
    img.onload = () => {
      S.bgImage = img;
      S.renderer.bgImage = img;
      S.project.style.bg = { kind: 'image', value: 'image', image: null };
    };
    img.src = URL.createObjectURL(f);
  };
  $('#bg-clear').onclick = () => {
    S.bgImage = null; S.renderer.bgImage = null;
    S.project.style.bg = { kind: 'preset', value: BG_PRESETS[0].css };
    $$('#bg-swatches .swatch').forEach((x, i) => x.classList.toggle('active', i === 0));
  };

  bindRange('s-padding', 'v-padding', (v) => `${v}%`, (v) => { S.project.style.padding = v; });
  bindRange('s-radius', 'v-radius', (v) => `${v}px`, (v) => { S.project.style.radius = v; });
  bindToggle('t-shadow', (on) => { S.project.style.shadow = on; });
  bindToggle('t-inset', (on) => { S.project.style.inset = on; });
  bindToggle('t-chrome', (on) => { S.project.style.chrome = on; });

  // 缩放
  bindToggle('t-autozoom', (on) => {
    S.project.zoomOpts.auto = on;
    if (on) S.project.zooms = generateZooms(S.project, { depth: S.project.zoomOpts.depth });
    else S.project.zooms = [];
    renderTimeline(); updateZoomCount();
  });
  bindRange('s-depth', 'v-depth', (v) => `${v.toFixed(2)}×`, (v) => {
    S.project.zoomOpts.depth = v;
    S.project.zooms.forEach((z) => { z.zoom = v; });
  });
  bindRange('s-zdur', 'v-zdur', (v) => `${v.toFixed(2)}s`, (v) => {
    S.project.zoomOpts.dur = v;
    // 改节奏时把「全自动」的缩放点按新参数重排，避免只改过渡、窗口太短又变成一下一下地弹
    if (S.project.zoomOpts.auto && (S.project.zooms || []).every((z) => z.auto)) {
      S.project.zooms = generateZooms(S.project, { depth: S.project.zoomOpts.depth });
    }
    renderTimeline();
  });
  bindToggle('t-follow', (on) => {
    S.project.zoomOpts.follow = on;
    S.project.zooms.forEach((z) => { z.follow = on; });
  });
  bindToggle('t-mblur', (on) => { S.project.zoomOpts.motionBlur = on; });
  $('#btn-regen-zoom').onclick = () => {
    pushUndo();
    S.project.zooms = generateZooms(S.project, { depth: S.project.zoomOpts.depth });
    renderTimeline(); updateZoomCount();
    toast('已重新生成 ' + S.project.zooms.length + ' 个缩放点');
  };
  $('#btn-clear-zoom').onclick = () => {
    pushUndo();
    S.project.zooms = [];
    renderTimeline(); updateZoomCount();
  };

  // 光标
  $$('#ed-cursor-style .chip').forEach((c) => {
    c.onclick = () => {
      S.project.cursorStyle.style = c.dataset.v;
      $$('#ed-cursor-style .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  bindRange('s-csize', 'v-csize', (v) => `${v.toFixed(2)}×`, (v) => { S.project.cursorStyle.size = v; });
  $$('#ed-click-fx .chip').forEach((c) => {
    c.onclick = () => {
      S.project.cursorStyle.clickFx = c.dataset.v;
      $$('#ed-click-fx .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  bindToggle('t-idlehide', (on) => { S.project.cursorStyle.idleHide = on; });
  bindToggle('t-smooth', (on) => {
    S.project.cursorStyle.smooth = on;
    S.track = new CursorTrack(S.project.cursor, { smooth: on });
    S.renderer.track = S.track;
  });

  // 摄像头
  bindToggle('t-webcam', (on) => { S.project.webcam.enabled = on; });
  $$('#ed-cam-shape .chip').forEach((c) => {
    c.onclick = () => {
      S.project.webcam.shape = c.dataset.v;
      $$('#ed-cam-shape .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  const presetPos = {
    br: [0.86, 0.82], bl: [0.14, 0.82], tr: [0.86, 0.18], tl: [0.14, 0.18], center: [0.5, 0.5]
  };
  $$('#ed-cam-layout .chip').forEach((c) => {
    c.onclick = () => {
      const p = presetPos[c.dataset.v] || [0.86, 0.82];
      S.project.webcam.layout = c.dataset.v;
      S.project.webcam.wx = p[0];
      S.project.webcam.wy = p[1];
      $$('#ed-cam-layout .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  bindRange('s-camsize', 'v-camsize', (v) => `${v}%`, (v) => { S.project.webcam.size = v / 100; });
  bindRange('s-camradius', 'v-camradius', (v) => `${v}%`, (v) => { S.project.webcam.radius = v / 100; });
  bindToggle('t-mirror', (on) => { S.project.webcam.mirror = on; });
  bindToggle('t-shrink', (on) => { S.project.webcam.shrink = on; });

  // 标注
  $$('[data-ann]').forEach((b) => {
    b.onclick = () => addAnnotation(b.dataset.ann);
  });

  // 声音
  bindToggle('t-enhance', (on) => { S.project.audio.enhance = on; applyAudioSettings(); });
  bindToggle('t-normalize', (on) => { S.project.audio.normalize = on; applyAudioSettings(); });
  bindToggle('t-silence', (on) => { S.project.audio.silence = on; if (!on) { S.project.cuts = []; renderTimeline(); } });
  $('#btn-detect-silence').onclick = runSilenceDetection;

  // 字幕
  bindToggle('t-subs', (on) => { S.project.subs.enabled = on; });
  bindRange('s-subsize', 'v-subsize', (v) => String(v), (v) => { S.project.subs.fontSize = v; });
  $$('#ed-subpos .chip').forEach((c) => {
    c.onclick = () => {
      S.project.subs.pos = c.dataset.v;
      $$('#ed-subpos .chip').forEach((x) => x.classList.toggle('active', x === c));
    };
  });
  $('#btn-ai-subs').onclick = runAISubtitles;
  $('#srt-file').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const text = await f.text();
    const cues = parseSRT(text);
    S.project.subs.cues = cues;
    S.project.subs.enabled = true;
    $('#t-subs').checked = true;
    $('#subs-info').textContent = `已导入 ${cues.length} 条字幕`;
    toast('已导入 ' + cues.length + ' 条字幕');
    e.target.value = '';
  };
}

function bindRange(id, labelId, fmt, onChange) {
  const el = document.getElementById(id);
  const lab = document.getElementById(labelId);
  if (!el) return;
  el.addEventListener('input', () => {
    const v = Number(el.value);
    if (lab) lab.textContent = fmt(v);
    if (S.project) onChange(v);
  });
}
function bindToggle(id, onChange) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('change', () => { if (S.project) onChange(el.checked); });
}

function updateZoomCount() {
  $('#zoom-count').textContent = `${S.project.zooms.length} 个缩放点`;
}

function syncUIFromProject() {
  const p = S.project;
  $('#proj-name').textContent = p.name;
  const total = outputDuration(S.segs);
  $('#proj-meta').textContent = `${p.width}×${p.height} · 原片 ${fmtTime(p.duration, false)} · 成片 ${fmtTime(total, false)}`;
  $('#btn-export').disabled = false;

  $$('#ed-aspect .chip').forEach((c) => c.classList.toggle('active', c.dataset.v === p.style.aspect));
  $('#s-padding').value = p.style.padding; $('#v-padding').textContent = `${p.style.padding}%`;
  $('#s-radius').value = p.style.radius; $('#v-radius').textContent = `${p.style.radius}px`;
  $('#t-shadow').checked = p.style.shadow;
  $('#t-inset').checked = p.style.inset;
  $('#t-chrome').checked = p.style.chrome;
  $$('#bg-swatches .swatch').forEach((x) => x.classList.toggle('active', x.style.background.includes(p.style.bg.value?.slice(0, 12) || '~~~')));

  // 老项目/本次录制若还是旧的快节奏（0.55s），统一放慢；自动缩放点也按新节奏重算
  if (!(p.zoomOpts.dur >= 0.85)) p.zoomOpts.dur = 0.95;
  if (p.zoomOpts.auto && p.duration > 1.2 && p.cursor && p.cursor.length > 10
      && (p.zooms || []).every((z) => z.auto) && (p.zooms || []).some((z) => (z.end - z.start) < 1.3)) {
    p.zooms = generateZooms(p, { depth: p.zoomOpts.depth });
    renderTimeline();
  }
  $('#t-autozoom').checked = p.zoomOpts.auto;
  $('#s-depth').value = p.zoomOpts.depth; $('#v-depth').textContent = `${p.zoomOpts.depth.toFixed(2)}×`;
  $('#s-zdur').value = p.zoomOpts.dur; $('#v-zdur').textContent = `${p.zoomOpts.dur.toFixed(2)}s`;
  $('#t-follow').checked = p.zoomOpts.follow;
  $('#t-mblur').checked = p.zoomOpts.motionBlur;
  updateZoomCount();

  $$('#ed-cursor-style .chip').forEach((c) => c.classList.toggle('active', c.dataset.v === p.cursorStyle.style));
  $('#s-csize').value = p.cursorStyle.size; $('#v-csize').textContent = `${p.cursorStyle.size.toFixed(2)}×`;
  $$('#ed-click-fx .chip').forEach((c) => c.classList.toggle('active', c.dataset.v === p.cursorStyle.clickFx));
  $('#t-idlehide').checked = p.cursorStyle.idleHide;
  $('#t-smooth').checked = p.cursorStyle.smooth;

  $('#t-webcam').checked = p.webcam.enabled;
  $$('#ed-cam-shape .chip').forEach((c) => c.classList.toggle('active', c.dataset.v === p.webcam.shape));
  $$('#ed-cam-layout .chip').forEach((c) => c.classList.toggle('active', c.dataset.v === p.webcam.layout));
  $('#s-camsize').value = Math.round(p.webcam.size * 100); $('#v-camsize').textContent = `${Math.round(p.webcam.size * 100)}%`;
  $('#s-camradius').value = Math.round(p.webcam.radius * 100); $('#v-camradius').textContent = `${Math.round(p.webcam.radius * 100)}%`;
  $('#t-mirror').checked = p.webcam.mirror;
  $('#t-shrink').checked = p.webcam.shrink;
  if (!p.hasWebcam) {
    $('#webcam-hint').textContent = '本次录制没有人像素材，可重新录制时勾选摄像头。';
    $('#t-webcam').disabled = true;
  } else {
    $('#webcam-hint').textContent = '已载入人像素材。';
    $('#t-webcam').disabled = false;
  }

  $('#t-enhance').checked = p.audio.enhance;
  $('#t-normalize').checked = p.audio.normalize;
  $('#t-silence').checked = p.audio.silence;
  $('#t-subs').checked = p.subs.enabled;
  $('#s-subsize').value = p.subs.fontSize; $('#v-subsize').textContent = String(p.subs.fontSize);
  $$('#ed-subpos .chip').forEach((c) => c.classList.toggle('active', c.dataset.v === p.subs.pos));
  if (p.subs.cues.length) $('#subs-info').textContent = `${p.subs.cues.length} 条字幕`;
  renderAnnList();
}

/* ================= 标注 ================= */
function addAnnotation(type) {
  const p = S.project;
  if (!p) return;
  pushUndo();
  const base = { id: uid(), type, start: S.srcTime, end: Math.min(p.duration, S.srcTime + 3) };
  let a;
  if (type === 'text') {
    askText('添加文字', '输入要显示的文字', '重点看这里').then((txt) => {
      if (txt == null) return;
      p.annotations.push({ ...base, x: 0.28, y: 0.42, w: 0.34, h: 0.1, text: txt, fontSize: 0.048, color: '#ffffff' });
      afterAnnotationChange();
    });
    return;
  }
  if (type === 'arrow') a = { ...base, x: 0.3, y: 0.35, w: 0.18, h: 0.16, color: '#ffd166' };
  else if (type === 'spotlight') a = { ...base, x: 0.3, y: 0.22, w: 0.4, h: 0.46 };
  else a = { ...base, x: 0.28, y: 0.55, w: 0.34, h: 0.16 };
  p.annotations.push(a);
  afterAnnotationChange();
  S.selection = { type: 'annotation', id: a.id };
  selectAnnotation(a.id);
}

function afterAnnotationChange() {
  renderAnnList();
  renderTimeline();
}

function renderAnnList() {
  const box = $('#ann-list');
  const p = S.project;
  if (!p) return;
  box.innerHTML = '';
  if (!p.annotations.length) {
    box.innerHTML = '<p class="sub">还没有标注</p>';
    return;
  }
  const names = { text: '文字', arrow: '箭头', spotlight: '聚光灯', blur: '模糊' };
  p.annotations.forEach((a) => {
    const row = document.createElement('div');
    row.className = 'ann-item' + (S.selection && S.selection.id === a.id ? ' active' : '');
    row.innerHTML = `<span class="tag">${names[a.type] || a.type}</span>
      <span>${fmtTime(a.start, false)} → ${fmtTime(a.end, false)}</span>
      <span class="del">删除</span>`;
    row.onclick = (e) => {
      if (e.target.classList.contains('del')) {
        pushUndo();
        S.project.annotations = S.project.annotations.filter((x) => x.id !== a.id);
        afterAnnotationChange();
        return;
      }
      S.selection = { type: 'annotation', id: a.id };
      seekSrc(a.start + 0.05);
      selectAnnotation(a.id);
    };
    box.appendChild(row);
  });
}

function selectAnnotation(id) {
  renderAnnList();
}

function askText(title, hint, def) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.innerHTML = `<label class="row-line">${hint}
      <input type="text" id="ask-input" value="${(def || '').replace(/"/g, '&quot;')}" />
    </label>`;
    const ok = mkBtn('确定', 'primary', () => { closeModal(); resolve(wrap.querySelector('#ask-input').value); });
    const cancel = mkBtn('取消', 'ghost', () => { closeModal(); resolve(null); });
    openModal({ title, body: wrap, foot: [cancel, ok] });
    setTimeout(() => {
      const inp = wrap.querySelector('#ask-input');
      inp.focus(); inp.select();
      inp.onkeydown = (e) => { if (e.key === 'Enter') ok.click(); };
    }, 30);
  });
}

/* ================= 时间轴 ================= */
function removeZoom(id) {
  const p = S.project;
  if (!p || !id) return;
  const i = (p.zooms || []).findIndex((z) => z.id === id);
  if (i < 0) return;
  pushUndo();
  p.zooms.splice(i, 1);
  if (S.selection && S.selection.id === id) S.selection = null;
  renderTimeline();
  updateZoomCount();
  toast('已删除缩放动效（可撤销）');
}

function removeClick(id) {
  const p = S.project;
  if (!p || !id) return;
  const before = (p.clicks || []).length;
  p.clicks = (p.clicks || []).filter((c) => c.id !== id);
  if (p.clicks.length === before) return;
  pushUndo();
  if (S.selection && S.selection.id === id) S.selection = null;
  renderTimeline();
  toast('已删除点击动效（可撤销）');
}

function removeSegment(id) {
  const p = S.project;
  if (!p || !id) return;
  ensureSegments(p);
  if (p.segments.length <= 1) { toast('至少要保留一段，可用两端手柄裁剪'); return; }
  pushUndo();
  p.segments = p.segments.filter((s) => s.id !== id);
  if (S.selection && S.selection.id === id) S.selection = null;
  rebuildSegs();
  renderTimeline();
  toast('已删除该段落（可撤销）');
}

function splitAtPlayhead() {
  const p = S.project;
  if (!p) return;
  ensureSegments(p);
  pushUndo();
  const i = splitSegmentAt(p, S.srcTime);
  if (i < 0) { toast('播放头不在段落内部，先把时间调到要切分的位置'); return; }
  rebuildSegs();
  renderTimeline();
  toast(`已切分为第 ${i} / ${p.segments.length} 段，可拖动换顺序`);
}

/* 剪映式时间码：00:00:26 / 00:03:05 */
function fmtClock(t) {
  const s = Math.max(0, Math.round(t || 0));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/* ---------- 剪映式胶片条：离线视频抽帧，按 0.5s 一档缓存 ---------- */
function ensureThumbLadder() {
  const v = S.videos && S.videos.screen;
  if (!v || !v.src) return;
  if (S.ladder && S.ladder.src === v.src) return;
  const ladder = { src: v.src, frames: new Map(), ready: false };
  S.ladder = ladder;
  S.stripCache = new Map();
  const H = 72;
  const el = document.createElement('video');
  el.src = v.src; el.muted = true; el.preload = 'auto';
  const canvas = document.createElement('canvas');
  (async () => {
    await new Promise((res) => { el.onloadedmetadata = res; el.onerror = res; setTimeout(res, 2500); });
    for (let i = 0; i < 40 && !(isFinite(el.duration) && el.duration > 0); i++) {
      await new Promise((r) => setTimeout(r, 120));
    }
    const W = Math.max(4, Math.round(((el.videoWidth || 16) / (el.videoHeight || 9)) * H));
    canvas.width = W; canvas.height = H;
    const g = canvas.getContext('2d');
    const dur = isFinite(el.duration) && el.duration > 0 ? el.duration : (S.project ? S.project.duration : 0);
    let n = 0;
    for (let t = 0; t < dur - 0.02; t += 0.5) {
      if (S.ladder !== ladder) return;
      const key = Math.round(t * 2) / 2;
      try {
        await new Promise((res) => {
          let done = false;
          const fin = () => { if (!done) { done = true; res(); } };
          el.onseeked = fin;
          setTimeout(fin, 450);
          el.currentTime = Math.min(key, Math.max(0, dur - 0.05));
        });
        g.drawImage(el, 0, 0, W, H);
        ladder.frames.set(key, canvas.toDataURL('image/jpeg', 0.5));
      } catch (e) { /* 跳过这一帧 */ }
      if (++n % 12 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    ladder.ready = true;
    if (S.project) renderTimeline();
  })();
  el.onerror = () => {};
}

/** 该段落要铺的缩略帧（按需循环取帧） */
function segFrames(seg, px) {
  const L = S.ladder;
  const inT = Number(seg.in != null ? seg.in : seg.start);
  const outT = Number(seg.out != null ? seg.out : seg.end);
  if (!Number.isFinite(inT) || !Number.isFinite(outT) || outT <= inT) return null;
  const key = `${seg.id}:${inT.toFixed(1)}:${outT.toFixed(1)}`;
  if (S.stripCache && S.stripCache.has(key)) return S.stripCache.get(key);
  if (!L || !L.frames.size) return null;
  const seq = [];
  for (let t = inT; t < outT - 0.01; t += 0.5) {
    const k = Math.round(t * 2) / 2;
    const f = L.frames.get(k);
    if (f) seq.push(f);
  }
  if (!seq.length) seq.push(L.frames.values().next().value);
  const need = clamp(Math.ceil((px || 200) / 96), 1, 40);
  const out = [];
  for (let i = 0; i < need; i++) out.push(seq[i % seq.length]);
  if (L.ready) { S.stripCache = S.stripCache || new Map(); S.stripCache.set(key, out); }
  return out;
}

/* 段落缩略图（单帧，兜底用） */
function segThumb(seg) {
  const v = S.videos && S.videos.screen;
  const t0 = seg.in != null ? seg.in : seg.start;
  const key = `${seg.id}:${Number(t0).toFixed(2)}`;
  S.thumbCache = S.thumbCache || {};
  if (S.thumbCache[key]) return S.thumbCache[key];
  if (!v || !v.videoWidth) return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  try {
    const c = document.createElement('canvas');
    const h = 68;
    const w = Math.round((v.videoWidth / v.videoHeight) * h);
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.drawImage(v, 0, 0, w, h);
    const url = c.toDataURL('image/jpeg', 0.6);
    S.thumbCache[key] = url;
    return url;
  } catch (e) {
    return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  }
}

function duplicateSegment(segId) {
  const p = S.project;
  if (!p) return;
  ensureSegments(p);
  const seg = segId
    ? p.segments.find((s) => s.id === segId)
    : S.selection && S.selection.type === 'seg'
      ? p.segments.find((s) => s.id === S.selection.id)
      : p.segments.find((s) => S.srcTime >= s.in && S.srcTime <= s.out);
  if (!seg) { toast('先选中一个段落'); return; }
  pushUndo();
  const i = p.segments.indexOf(seg);
  const copy = { id: uid(), in: seg.in, out: seg.out, speed: seg.speed || 1, volume: seg.volume, muted: seg.muted };
  p.segments.splice(i + 1, 0, copy);
  S.selection = { type: 'seg', id: copy.id };
  rebuildSegs();
  renderTimeline();
  
  toast('已复制该段落，紧跟在后面');
}

function renderTimeline() {
  const p = S.project;
  if (!p) return;
  ensureSegments(p);
  const inner = $('#tl-inner');
  if (!inner) return;
  const w = inner.clientWidth || 1000;
  const durOut = outputDuration(S.segs) || 1;
  const durSrc = p.duration || 1;
  // 成片时间映射
  const srcPct = (tSrc) => (srcToOut(S.segs, tSrc) / durOut) * 100;

  // 标尺（剪映式：主刻度带时间，之间画 5 等分小刻度）
  const ruler = $('#tl-ruler');
  ruler.innerHTML = '';
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => w / (durOut / s) > 96) || 600;
  const minor = step / 5;
  for (let t = 0; t <= durOut + 0.001; t += minor) {
    const isMajor = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    const d = document.createElement('div');
    d.className = 'tl-tick' + (isMajor ? ' major' : ' minor');
    d.style.left = `${(t / durOut) * 100}%`;
    if (isMajor) d.innerHTML = `<span>${fmtClock(t)}</span>`;
    ruler.appendChild(d);
  }

  // 段落块（成片顺序；可切分、拖动改顺序、裁剪、删除）
  const segsEl = $('#tl-segs');
  segsEl.innerHTML = '';
  let acc = 0;
  S.segs.forEach((s, i) => {
    const len = ((s.end || 0) - (s.start || 0)) / (s.speed || 1);
    const px = (len / durOut) * w;
    const frames = segFrames(s, px);
    const d = document.createElement('div');
    d.className = 'seg-block' + (S.selection && S.selection.type === 'seg' && S.selection.id === s.id ? ' selected' : '');
    d.style.left = `${(acc / durOut) * 100}%`;
    d.style.width = `${Math.max(0.35, (len / durOut) * 100)}%`;
    d.dataset.id = s.id;
    d.dataset.index = String(i);
    d.title = `段落 ${i + 1} · ${fmtTime(len, false)} · 源 ${fmtTime(s.start, false)}→${fmtTime(s.end, false)}｜拖动换顺序，两端手柄裁剪，双击一分为二，右键更多（速度/音量），× 删除`;
    const strip = frames
      ? `<div class="seg-strip">${frames.map((u) => `<i style="background-image:url(${u})"></i>`).join('')}</div>`
      : '';
    d.innerHTML = `${strip}
      <div class="seg-bar"><span class="seg-name">${(p.name || '视频').slice(0, 14)}</span>${s.speed && s.speed !== 1 ? `<span class="seg-speed">${s.speed}×</span>` : ''}${s.muted ? '<span class="seg-speed mute">静音</span>' : s.volume != null && s.volume < 0.999 ? `<span class="seg-speed vol">${Math.round(s.volume * 100)}%</span>` : ''}<span class="seg-dur">${fmtClock(len)}</span></div>
      <i class="seg-trim l"></i><i class="seg-trim r"></i><b class="del" title="删除这一段">×</b>`;
    segsEl.appendChild(d);
    acc += len;
  });
  if (!S.segs.length) {
    const d = document.createElement('div');
    d.className = 'seg-block';
    d.style.cssText = 'left:0;width:100%;opacity:.4;cursor:default';
    d.innerHTML = '<span class="len">所有段落已删除（Ctrl+Z 撤销）</span>';
    segsEl.appendChild(d);
  }

  // 缩放轨
  const zt = $('#tl-zoom');
  zt.innerHTML = '';
  p.zooms.forEach((z) => {
    const d = document.createElement('div');
    d.className = 'zoom-block' + (S.selection && S.selection.type === 'zoom' && S.selection.id === z.id ? ' selected' : '');
    d.style.left = `${srcPct(z.start)}%`;
    d.style.width = `${Math.max(0.6, ((z.end - z.start) / durOut) * 100)}%`;
    d.innerHTML = `<i class="grip l"></i><span>${z.zoom.toFixed(1)}×</span><i class="grip r"></i><b class="del" title="删除这个缩放动效">×</b>`;
    d.dataset.id = z.id;
    zt.appendChild(d);
  });
  // 标注条
  p.annotations.forEach((a) => {
    const d = document.createElement('div');
    d.className = 'ann-mark';
    d.style.left = `${srcPct(a.start)}%`;
    d.style.width = `${Math.max(0.4, ((a.end - a.start) / durOut) * 100)}%`;
    d.style.top = '22px';
    zt.appendChild(d);
  });

  // 动效轨（点击 / 光标动效，可单独增删改）
  const fx = $('#tl-fx');
  if (fx) {
    fx.querySelectorAll('.fx-block').forEach((n) => n.remove());
    (p.clicks || []).forEach((c) => {
      const life = c.dur || 0.52;
      const wPct = Math.max(1.2, (life / durOut) * 100);
      const d = document.createElement('div');
      d.className = 'fx-block' + (S.selection && S.selection.type === 'click' && S.selection.id === c.id ? ' selected' : '');
      d.style.left = `${srcPct(c.t)}%`;
      d.style.width = `${wPct}%`;
      d.title = '点击动效 · 拖动改时间，右侧手柄改时长，× 删除';
      d.innerHTML = `<i class="grip l"></i>${wPct > 4.2 ? '<span class="lbl">点击</span>' : ''}<i class="grip r"></i><b class="del" title="删除这个动效">×</b>`;
      d.dataset.id = c.id;
      fx.appendChild(d);
    });
  }

  updateTimeUI();
  syncRail();
  $('#proj-meta').textContent = `${p.width || '-'}×${p.height || '-'} · 原片 ${fmtTime(p.duration || 0, false)} · 成片 ${fmtTime(durOut, false)} · ${S.segs.length} 段`;
}

/* ---- 左侧轨道控制栏（剪映式 M / 锁 / 眼睛） ---- */
function trackFlags() {
  const p = S.project;
  if (!p.trackFlags) {
    p.trackFlags = {
      video: { hidden: false, locked: false, muted: false },
      zoom: { hidden: false, locked: false },
      fx: { hidden: false, locked: false }
    };
  }
  return p.trackFlags;
}

function syncRail() {
  const rail = $('#tl-rail');
  if (!rail || !S.project) return;
  const f = trackFlags();
  rail.querySelectorAll('.rail-btn').forEach((b) => {
    const [track, act] = b.dataset.act.split('-');
    const on = act === 'hide' ? !f[track].hidden : act === 'lock' ? f[track].locked : !f[track].muted;
    b.classList.toggle('off', !on);
    if (act === 'hide') b.textContent = f[track].hidden ? '🚫' : '👁';
    else if (act === 'lock') b.textContent = f[track].locked ? '🔒' : '🔓';
  });
  // 锁定的轨道变暗，提示不可编辑
  $('#tl-main')?.classList.toggle('locked', f.video.locked);
  $('#tl-zoom')?.classList.toggle('locked', f.zoom.locked);
  $('#tl-fx')?.classList.toggle('locked', f.fx.locked);
  $('#tl-main')?.classList.toggle('dim', f.video.hidden);
  $('#tl-zoom')?.classList.toggle('dim', f.zoom.hidden);
  $('#tl-fx')?.classList.toggle('dim', f.fx.hidden);
}

function bindRail() {
  const rail = $('#tl-rail');
  if (!rail) return;
  rail.addEventListener('click', (e) => {
    const b = e.target.closest('.rail-btn');
    if (!b || !S.project) return;
    const [track, act] = b.dataset.act.split('-');
    const f = trackFlags();
    pushUndo();
    if (act === 'hide') f[track].hidden = !f[track].hidden;
    else if (act === 'lock') f[track].locked = !f[track].locked;
    else if (act === 'mute') f[track].muted = !f[track].muted;
    applyAudioSettings();
    renderTimeline();
    
  });
}

/* ---- 片段右键菜单（剪映式：分割/复制/删除/速度/音量） ---- */
function closeTimelineMenu() {
  const m = $('#tl-menu');
  if (m) m.classList.remove('open');
}
function openTimelineMenu(x, y, seg) {
  const m = $('#tl-menu');
  if (!m) return;
  const p = S.project;
  const cur = seg.speed || 1;
  const vol = seg.volume == null ? 1 : seg.volume;
  m.innerHTML = `
    <div class="grp">片段</div>
    <div class="mi" data-act="split"><span>分割</span><span class="k">Ctrl+B</span></div>
    <div class="mi" data-act="dup"><span>复制</span><span class="k">Ctrl+D</span></div>
    <div class="mi" data-act="del"><span>删除</span><span class="k">Delete</span></div>
    <div class="sep"></div>
    <div class="grp">速度</div>
    ${[0.5, 1, 1.5, 2, 3].map((v) => `<div class="mi ${Math.abs(cur - v) < 1e-3 ? 'on' : ''}" data-act="speed" data-v="${v}"><span>${v === 1 ? '常规' : v + '×'}</span><span class="k">${v === 1 ? '1.0×' : ''}</span></div>`).join('')}
    <div class="sep"></div>
    <div class="grp">音量</div>
    ${[1, 0.7, 0.4, 0].map((v) => `<div class="mi ${Math.abs(vol - v) < 1e-3 ? 'on' : ''}" data-act="vol" data-v="${v}"><span>${v === 1 ? '原声' : v === 0 ? '静音' : Math.round(v * 100) + '%'}</span><span class="k">${Math.round(v * 100)}%</span></div>`).join('')}
    <div class="sep"></div>
    <div class="mi" data-act="info"><span>片段信息</span><span class="k"></span></div>`;
  m.classList.add('open');
  m.style.left = `${Math.max(8, Math.min(x, window.innerWidth - 210))}px`;
  m.style.top = `${Math.max(8, Math.min(y, window.innerHeight - (m.offsetHeight || 360) - 12))}px`;
  m.dataset.segid = seg.id;
  m.onclick = (e) => {
    const it = e.target.closest('.mi');
    if (!it) return;
    const segId = m.dataset.segid;
    const target = p.segments.find((s) => s.id === segId);
    if (!target) { closeTimelineMenu(); return; }
    const act = it.dataset.act;
    if (act === 'info') {
      const len = (target.out - target.in) / (target.speed || 1);
      closeTimelineMenu();
      openModal({
        title: '片段信息',
        body: `<div class="help"><div class="help-sec"><div class="hb">源区间</div><p>${fmtTime(target.in, false)} → ${fmtTime(target.out, false)}</p></div>
        <div class="help-sec"><div class="hb">成片时长</div><p>${fmtTime(len, false)}（${target.speed || 1}× 速度）</p></div>
        <div class="help-sec"><div class="hb">音量</div><p>${Math.round((target.volume == null ? 1 : target.volume) * 100)}%</p></div></div>`
      });
      return;
    }
    pushUndo();
    if (act === 'split') { seekSrcToEventSeg(target); splitAtPlayhead(); }
    else if (act === 'dup') duplicateSegment(segId);
    else if (act === 'del') removeSegment(segId);
    else if (act === 'speed') {
      target.speed = Number(it.dataset.v);
      const v = S.videos.screen;
      if (v) v.playbackRate = target.speed;
      rebuildSegs(); renderTimeline(); 
    } else if (act === 'vol') {
      const v = Number(it.dataset.v);
      target.volume = v;
      target.muted = v === 0;
      applySegVolume();
      renderTimeline(); 
    }
    closeTimelineMenu();
  };
}

function bindTimelineMenuGlobal() {
  const m = $('#tl-menu');
  if (!m) return;
  document.addEventListener('pointerdown', (e) => {
    if (!m.classList.contains('open')) return;
    if (m.contains(e.target)) return;
    if (e.target.closest('.seg-block')) return; // 右键换到别的片段时重新弹出
    closeTimelineMenu();
  }, true);
  window.addEventListener('blur', closeTimelineMenu);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeTimelineMenu();
  });
}

function seekSrcToEventSeg(seg) {
  // 右键某段后分割：把播放头挪到该段中点再切（若播放头不在该段内）
  const inSeg = S.srcTime > seg.in && S.srcTime < seg.out;
  if (!inSeg) seekSrc((seg.in + seg.out) / 2);
}


/* ---- 时间轴缩放（加减号 / 适应） ---- */
const TL_ZOOM_STEPS = [1, 1.5, 2, 3, 4, 6, 8, 12];
function setTimelineZoom(next) {
  S.tlZoom = clamp(next, 1, 12);
  const inner = $('#tl-inner');
  if (inner) inner.style.width = `${S.tlZoom * 100}%`;
  renderTimeline();
  keepPlayheadVisible();
}
function timelineZoom(dir) {
  const cur = S.tlZoom || 1;
  if (dir > 0) setTimelineZoom(TL_ZOOM_STEPS.find((s) => s > cur + 0.001) || 12);
  else setTimelineZoom([...TL_ZOOM_STEPS].reverse().find((s) => s < cur - 0.001) || 1);
}
function keepPlayheadVisible() {
  const sc = $('#tl-scroll');
  const inner = $('#tl-inner');
  if (!sc || !inner || !S.project) return;
  const durOut = outputDuration(S.segs) || 1;
  const x = (srcToOut(S.segs, S.srcTime) / durOut) * inner.clientWidth;
  const pad = 60;
  if (x < sc.scrollLeft + pad) sc.scrollLeft = Math.max(0, x - pad * 2);
  else if (x > sc.scrollLeft + sc.clientWidth - pad) sc.scrollLeft = x - sc.clientWidth + pad * 2;
}

/* 成片时间位移 → 源时间（用于拖动缩放/动效块） */
function shiftSrcByOut(tSrc, dtOut) {
  const durOut = outputDuration(S.segs) || 1;
  const out = clamp(srcToOut(S.segs, tSrc) + dtOut, 0, durOut);
  return outToSrc(S.segs, out).src;
}

function bindTimeline() {
  const main = $('#tl-main');
  const durOut = () => outputDuration(S.segs) || 1;
  const outFromEvent = (clientX) => {
    const rect = main.getBoundingClientRect();
    const k = clamp((clientX - rect.left) / rect.width, 0, 1);
    return k * durOut();
  };
  const seekFromEvent = (e) => {
    pause();
    seekSrc(outToSrc(S.segs, outFromEvent(e.clientX)).src);
  };
  main.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.seg-block')) return;
    if (e.target.closest('.zoom-block')) return;
    main.setPointerCapture(e.pointerId);
    S.draggingSeek = true;
    seekFromEvent(e);
  });
  main.addEventListener('pointermove', (e) => { if (S.draggingSeek) seekFromEvent(e); });
  main.addEventListener('pointerup', () => { S.draggingSeek = false; });
  main.addEventListener('pointercancel', () => { S.draggingSeek = false; });

  // 整条时间轴（含标尺、空白处、轨道间隙、缩放轨、动效轨）点哪播放头到哪
  const innerEl = $('#tl-inner');
  let seekDrag = false;
  const seekFromInner = (e, clearSel) => {
    const rect = innerEl.getBoundingClientRect();
    const k = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const out = k * (outputDuration(S.segs) || 1);
    pause();
    seekSrc(outToSrc(S.segs, out).src);
    if (clearSel) { S.selection = null; renderTimeline(); }
  };
  innerEl.addEventListener('pointerdown', (e) => {
    // 播放头抓手、删除按钮、裁剪手柄、缩放/动效两端手柄、各类片段块 → 交给各自逻辑
    if (e.target.closest('.ph-grip, .ph-hit, .del, .seg-trim, .grip, .seg-block, .zoom-block, .fx-block, .ann-mark')) return;
    seekDrag = true;
    seekFromInner(e, true);
  });
  // 窗口级：拖动时连续跟随
  window.addEventListener('pointermove', (e) => { if (seekDrag) seekFromInner(e, false); });
  window.addEventListener('pointerup', () => { seekDrag = false; });
  window.addEventListener('pointercancel', () => { seekDrag = false; });

  // 标尺上拖动也能移动播放头
  const rulerEl = $('#tl-ruler');
  let scrub = false;
  rulerEl.addEventListener('pointerdown', (e) => { scrub = true; seekFromEvent(e); });
  rulerEl.addEventListener('pointermove', (e) => { if (scrub) seekFromEvent(e); });
  window.addEventListener('pointerup', () => { scrub = false; });

  // 滚轮横向滚动（不按 Ctrl 时）
  $('#tl-scroll').addEventListener('wheel', (e) => {
    if (e.ctrlKey) return;
    const sc = $('#tl-scroll');
    if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      sc.scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // 段落块：选中 / 拖动换位 / 两端裁剪 / 删除 / 单击定位
  const segsEl = $('#tl-segs');
  segsEl.addEventListener('contextmenu', (e) => {
    const block = e.target.closest('.seg-block');
    if (!block || !block.dataset.id) return;
    e.preventDefault();
    if (trackFlags().video.locked) { toast('视频轨已锁定，先在左侧解锁'); return; }
    const seg = S.project.segments.find((x) => x.id === block.dataset.id);
    if (!seg) return;
    S.selection = { type: 'seg', id: seg.id };
    renderTimeline();
    openTimelineMenu(e.clientX, e.clientY, seg);
  });
  segsEl.addEventListener('click', (e) => {
    const d = e.target.closest('.del');
    const block = e.target.closest('.seg-block');
    if (!d || !block) return;
    e.stopPropagation();
    removeSegment(block.dataset.id);
  });
  segsEl.addEventListener('pointerdown', (e) => {
    const block = e.target.closest('.seg-block');
    if (!block || !block.dataset.id) return;
    if (trackFlags().video.locked) { e.preventDefault(); return; }
    const seg = S.project.segments.find((s) => s.id === block.dataset.id);
    if (!seg) return;

    if (e.target.closest('.del')) {
      e.stopPropagation();
      removeSegment(seg.id);
      return;
    }
    S.selection = { type: 'seg', id: seg.id };
    renderTimeline();
    // 点段落 → 播放头立刻跟到点的位置（剪映行为）
    pause();
    seekSrc(outToSrc(S.segs, outFromEvent(e.clientX)).src);

    const isL = e.target.classList.contains('l');
    const isR = e.target.classList.contains('r');
    const rect = main.getBoundingClientRect();
    const startX = e.clientX;
    const orig = { in: seg.in, out: seg.out };
    let dragMode = null; // 'l' | 'r' | 'move'
    let dropEl = null;

    const move = (ev) => {
      const dx = ev.clientX - startX;
      if (!dragMode) {
        if (Math.abs(dx) < 4) return;
        dragMode = isL ? 'l' : isR ? 'r' : 'move';
        pushUndo(true);
        if (dragMode === 'move') block.classList.add('dragging');
      }
      if (dragMode === 'move') {
        // 位置指示线
        if (!dropEl) {
          dropEl = document.createElement('div');
          dropEl.className = 'seg-drop';
          segsEl.appendChild(dropEl);
        }
        const k = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
        dropEl.style.left = `${k * 100}%`;
        return;
      }
      const dtSrc = ((dx / rect.width) * durOut()) * (durOut() / Math.max(0.001, S.project.duration));
      if (dragMode === 'l') {
        seg.in = clamp(orig.in + dtSrc, 0, seg.out - 0.1);
      } else {
        seg.out = clamp(orig.out + dtSrc, seg.in + 0.1, S.project.duration);
      }
      rebuildSegs();
      renderTimeline();
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (dropEl) { dropEl.remove(); dropEl = null; }
      block.classList.remove('dragging');
      if (dragMode === 'move') {
        const k = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
        const tAt = k * durOut();
        // 目标下标：去掉自己后，累计时长 < tAt 的段落数
        let acc = 0, idx = 0;
        for (const s of S.project.segments) {
          if (s.id === seg.id) continue;
          const len = s.out - s.in;
          if (acc + len / 2 < tAt) idx++;
          acc += len;
        }
        moveSegment(S.project, seg.id, idx);
        rebuildSegs();
        renderTimeline();
        toast(`段落已移动到第 ${idx + 1} 位`);
      } else if (!dragMode) {
        // 视为点击定位
        pause();
        seekSrc(outToSrc(S.segs, outFromEvent(ev.clientX)).src);
      } else {
        renderTimeline();
      }
      dragMode = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  segsEl.addEventListener('dblclick', (e) => {
    const block = e.target.closest('.seg-block');
    if (!block || !block.dataset.id) return;
    const seg = S.project.segments.find((s) => s.id === block.dataset.id);
    if (!seg) return;
    pushUndo();
    const mid = (seg.in + seg.out) / 2;
    const i = S.project.segments.indexOf(seg);
    S.project.segments.splice(i, 1, { id: seg.id, in: seg.in, out: mid }, { id: uid(), in: mid, out: seg.out });
    rebuildSegs();
    renderTimeline();
    toast('段落已一分为二，可分别拖动换位');
  });

  // 缩放块：删除 / 拖动 / 拉伸
  const zt = $('#tl-zoom');
  zt.addEventListener('click', (e) => {
    const d = e.target.closest('.del');
    const block = e.target.closest('.zoom-block');
    if (!d || !block) return;
    e.stopPropagation();
    removeZoom(block.dataset.id);
  });
  zt.addEventListener('pointerdown', (e) => {
    const delBtn = e.target.closest('.del');
    if (trackFlags().zoom.locked) return;
    if (delBtn) {
      const block0 = delBtn.closest('.zoom-block');
      e.stopPropagation();
      removeZoom(block0 && block0.dataset.id);
      return;
    }
    const block = e.target.closest('.zoom-block');
    if (!block) return;
    const z = S.project.zooms.find((x) => x.id === block.dataset.id);
    if (!z) return;
    S.selection = { type: 'zoom', id: z.id };
    if (!e.target.classList.contains('l') && !e.target.classList.contains('r')) {
      pause();
      seekSrc(outToSrc(S.segs, outFromEvent(e.clientX)).src);
    }
    const rect = main.getBoundingClientRect();
    const startX = e.clientX;
    const orig = { start: z.start, end: z.end };
    const mode = e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : 'move';
    pushUndo(true);
    const move = (ev) => {
      const dtOut = ((ev.clientX - startX) / rect.width) * durOut();
      if (mode === 'move') {
        const len = orig.end - orig.start;
        const ns = clamp(shiftSrcByOut(orig.start, dtOut), 0, Math.max(0, S.project.duration - len));
        z.start = ns;
        z.end = ns + len;
      } else if (mode === 'l') {
        z.start = clamp(shiftSrcByOut(orig.start, dtOut), 0, z.end - 0.3);
      } else {
        z.end = clamp(shiftSrcByOut(orig.end, dtOut), z.start + 0.3, S.project.duration);
      }
      renderTimeline();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      renderTimeline();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // ---- 动效轨：点击动效的选中 / 移动 / 改时长 / 删除 ----
  const fxt = $('#tl-fx');
  if (fxt) {
    fxt.addEventListener('click', (e) => {
      const d = e.target.closest('.del');
      const block = e.target.closest('.fx-block');
      if (!d || !block) return;
      e.stopPropagation();
      removeClick(block.dataset.id);
    });
    fxt.addEventListener('pointerdown', (e) => {
      const delBtn = e.target.closest('.del');
      const block = e.target.closest('.fx-block');
      if (!block) return;
      if (trackFlags().fx.locked) return;
      if (delBtn) { e.stopPropagation(); removeClick(block.dataset.id); return; }
      const c = (S.project.clicks || []).find((x) => x.id === block.dataset.id);
      if (!c) return;
      S.selection = { type: 'click', id: c.id };
      if (!e.target.classList.contains('l') && !e.target.classList.contains('r')) {
        pause();
        seekSrc(outToSrc(S.segs, outFromEvent(e.clientX)).src);
      }
      const rect = main.getBoundingClientRect();
      const startX = e.clientX;
      const orig = { t: c.t, dur: c.dur || 0.52 };
      const mode = e.target.classList.contains('r') ? 'r' : 'move';
      pushUndo(true);
      const move = (ev) => {
        const dtOut = ((ev.clientX - startX) / rect.width) * (outputDuration(S.segs) || 1);
        if (mode === 'r') c.dur = clamp(orig.dur + dtOut, 0.15, 3);
        else c.t = clamp(shiftSrcByOut(orig.t, dtOut), 0, S.project.duration);
        renderTimeline();
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        renderTimeline();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      renderTimeline();
    });
    fxt.addEventListener('contextmenu', (e) => {
      const block = e.target.closest('.fx-block');
      if (!block) return;
      e.preventDefault();
      removeClick(block.dataset.id);
    });
  }

  $('#btn-split').onclick = () => splitAtPlayhead();
  $('#btn-del-seg').onclick = () => {
    const sel = S.selection && S.selection.type === 'seg' ? S.selection.id
      : (S.project.segments.find((s) => S.srcTime >= s.in && S.srcTime <= s.out) || {}).id;
    if (!sel) { toast('先选中一个段落'); return; }
    removeSegment(sel);
  };
  $('#btn-dup-seg').onclick = () => duplicateSegment();
  $('#tlz-in').onclick = () => timelineZoom(1);
  $('#tlz-out').onclick = () => timelineZoom(-1);
  $('#tlz-fit').onclick = () => {
    const sc = $('#tl-scroll');
    if (sc) sc.scrollLeft = 0;
    setTimelineZoom(1);
  };
  // Ctrl + 滚轮缩放时间轴
  $('#tl-scroll').addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    timelineZoom(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });

  $('#btn-add-fx').onclick = () => {
    if (!S.project) return;
    const p = S.project;
    pushUndo();
    const c = S.track ? S.track.at(S.srcTime) : { x: p.width / 2, y: p.height / 2 };
    p.clicks = p.clicks || [];
    p.clicks.push({ id: uid(), t: S.srcTime, x: c.x, y: c.y, dur: 0.52, enabled: true, auto: false });
    renderTimeline();
    toast('已添加点击动效');
  };

  $('#btn-add-zoom').onclick = () => {
    if (!S.project) return;
    pushUndo();
    const p = S.project;
    const c = S.track ? S.track.normAt(S.srcTime, p.width, p.height) : { x: 0.5, y: 0.5 };
    p.zooms.push({
      id: uid(),
      start: Math.max(0, S.srcTime - 0.2),
      end: Math.min(p.duration, S.srcTime + 1.9),
      zoom: p.zoomOpts.depth,
      x: c.x,
      y: c.y,
      follow: p.zoomOpts.follow,
      auto: false
    });
    renderTimeline(); updateZoomCount();
  };
  $('#btn-undo').onclick = undo;
}

/* ================= 撤销 ================= */
function pushUndo(silent = false) {
  if (!S.project) return;
  try {
    S.undo.push(JSON.stringify({
      zooms: S.project.zooms,
      clicks: S.project.clicks,
      segments: S.project.segments,
      annotations: S.project.annotations,
      cuts: S.project.cuts,
      trim: S.project.trim
    }));
    if (S.undo.length > 40) S.undo.shift();
  } catch (e) { /* ignore */ }
  if (!silent) { /* noop */ }
}
function undo() {
  const snap = S.undo.pop();
  if (!snap) { toast('没有可撤销的操作'); return; }
  const d = JSON.parse(snap);
  Object.assign(S.project, d);
  rebuildSegs();
  renderTimeline(); renderAnnList(); updateZoomCount();
  toast('已撤销');
}

/* ================= 声音处理 ================= */
async function runSilenceDetection() {
  const p = S.project;
  if (!p) return;
  toast('正在扫描音轨…');
  try {
    const ranges = await detectSilences(S.blobs.screen, { minDur: 0.38, thresholdDb: -42 });
    if (!ranges.length) { $('#silence-info').textContent = '未发现静音段'; toast('没有检测到静音段'); return; }
    pushUndo();
    const cuts = mergeRanges(ranges, 0.12);
    p.cuts = cuts;
    cutFromSegments(p, cuts);
    p.audio.silence = true;
    $('#t-silence').checked = true;
    rebuildSegs();
    renderTimeline();
    const saved = p.cuts.reduce((a, c) => a + (c.end - c.start), 0);
    $('#silence-info').textContent = `${p.cuts.length} 段 / 省 ${saved.toFixed(1)}s`;
    toast(`已裁剪 ${p.cuts.length} 段静音，成片缩短 ${saved.toFixed(1)} 秒`);
  } catch (e) {
    console.error(e);
    toast('扫描失败：' + e.message);
  }
}

function mergeRanges(ranges, gap = 0.1) {
  const sorted = ranges.slice().sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start - last.end < gap) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

async function runAISubtitles() {
  const p = S.project;
  if (!p) return;
  const cfg = S.settings.ai;
  if (!cfg.apiKey) {
    toast('请先在「设置」里填写语音识别 API Key');
    openSettings();
    return;
  }
  const info = $('#subs-info');
  info.textContent = '正在转写音频…';
  try {
    const wav = await blobToWav(S.blobs.screen);
    const cues = await transcribeAudio(wav, cfg);
    p.subs.cues = cues;
    p.subs.enabled = true;
    $('#t-subs').checked = true;
    info.textContent = `已生成 ${cues.length} 条字幕`;
    toast('字幕生成完成：' + cues.length + ' 条');
  } catch (e) {
    console.error(e);
    info.textContent = '转写失败：' + e.message;
    toast('转写失败：' + e.message);
  }
}

/* ================= 顶部按钮 ================= */
function bindTop() {
  $('#btn-settings').onclick = openSettings;
  $('#btn-help').onclick = openHelp;
  $('#btn-projects').onclick = openProjects;
  $('#btn-export').onclick = openExport;
  $('#btn-save-project').onclick = saveProject;
  $('#btn-close-project').onclick = () => {
    pause();
    S.project = null;
    switchView('record');
    $('#btn-export').disabled = true;
  };
  $('#modal-close').onclick = closeModal;
  $('#modal-mask').onclick = (e) => { if (e.target.id === 'modal-mask') closeModal(); };
}

/* ---------------- 帮助 ---------------- */
function openHelp() {
  const html = `
  <div class="help">
    <section class="help-sec">
      <h4><span class="hb">1</span>怎么开录</h4>
      <ul>
        <li>点「开始录制」→ 屏幕变暗，<b>拖一个框</b>只录这块区域；直接按 <kbd>Enter</kbd> 录整个屏幕，<kbd>Esc</kbd> 取消。</li>
        <li>框选时四条边有<b>流动虚线</b>，右下角显示尺寸，松手即锁区。</li>
        <li>开录后右下角出现<b>悬浮控制条</b>，随时点「停止」；它不会被录进画面。</li>
      </ul>
      <div class="keys">
        <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>F8</kbd> 开始录制（先框选）</span>
        <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>F9</kbd> 停止录制</span>
      </div>
    </section>

    <section class="help-sec">
      <h4><span class="hb">2</span>录制小贴士</h4>
      <ul>
        <li>讲课时鼠标在关键位置<b>停留一下再点击</b>，自动缩放会抓得更准。</li>
        <li>FocusShot 自己的窗口会自动收起，不会录进画面。</li>
        <li>不想现在录？点「导入已有视频」，直接进编辑器加特效。</li>
        <li>清晰度选 <b>1080P</b> 体积小，<b>2K</b> 更清晰；上限不超过屏幕本身分辨率。</li>
      </ul>
    </section>

    <section class="help-sec">
      <h4><span class="hb">3</span>时间轴剪辑（非线性编辑）</h4>
      <ul>
        <li><b>切分段落</b>：把播放头拖到要断的位置，按 <kbd>Ctrl</kbd>+<kbd>B</kbd> 或点「✂ 切分段落」，也可在段落上<b>双击</b>。</li>
        <li><b>移动段落</b>：直接拖动段落块左右移动，自动吸附换顺序（等同剪映的主轨磁吸）。</li>
        <li><b>改长度</b>：拖段落左右两端的白色手柄裁剪；拖动时选中段落显示白框。</li>
        <li><b>删除段落</b>：选中后按 <kbd>Delete</kbd>，或点段落右上角 <b>×</b>，或在段落上<b>右键 → 删除</b>。</li>
        <li><b>右键菜单</b>：在段落上按右键，可分割 / 复制 / 删除，以及设<b>速度</b>（0.5×–3×，时间轴长度随之变化，播放同步变速）和<b>音量</b>（原声 / 70% / 40% / 静音）。</li>
        <li><b>左轨道控制栏</b>：视频轨 <b>👁</b> 隐藏画面、<b>M</b> 整轨静音、<b>🔓</b> 锁定（锁定后不能拖动和切分）；缩放轨与动效轨各有显示 / 锁定开关，关掉即从画面移除该层效果。</li>
        <li><b>撤销</b>：<kbd>Ctrl</kbd>+<kbd>Z</kbd> 或点右上「撤销」。</li>
      </ul>
    </section>

    <section class="help-sec">
      <h4><span class="hb">4</span>动效层（可单独增删）</h4>
      <ul>
        <li>时间轴分三条轨：<b>段落</b>（主轨）、<b>缩放</b>、<b>动效</b>（点击/光标动画）。</li>
        <li>动效块可拖动改时间、拖右柄改时长、点 <b>×</b> 删除；点「＋ 点击动效」在播放头处新增。</li>
        <li>缩放块同理，点「＋ 当前时间加缩放」手动补一个缩放镜头。</li>
      </ul>
    </section>

    <section class="help-sec">
      <h4><span class="hb">5</span>时间轴缩放与预览</h4>
      <ul>
        <li>右上角 <b>− ／ ＋</b> 缩短或拉长时间轴（精修长视频时拉长），「适应」一键回到全局。</li>
        <li>也可以 <kbd>Ctrl</kbd>+<kbd>滚轮</kbd> 缩放；不按 Ctrl 滚动条左右移动。</li>
        <li><b>空格</b> 播放/暂停，点标尺或主轨任意位置定位播放头。</li>
      </ul>
    </section>

    <section class="help-sec">
      <h4><span class="hb">6</span>画面包装</h4>
      <ul>
        <li>摄像头气泡：右侧「摄像头气泡」里选<b>正圆 / 圆角方 / 竖版 9:16</b>，直接在预览上拖动到任意位置。</li>
        <li>光标：写进录像的系统光标会被平滑覆盖，点击处有扩散环。</li>
        <li>画布比例、渐变背景、圆角阴影、字幕、AI 降噪都在右侧面板。</li>
      </ul>
    </section>

    <section class="help-sec">
      <h4><span class="hb">7</span>导出</h4>
      <ul>
        <li>右上角「导出」→ 选<b>清晰度</b>：1080P / 2K / 4K，尺寸按画布比例自动算（16:9 → 1920×1080 / 2560×1440 / 3840×2160；9:16 则自动竖过来）。</li>
        <li><b>格式默认 MP4</b>（H.264 + AAC）；若内核不支持会退回 WebM 并提示。</li>
        <li>码率随清晰度联动：1080P 16Mbps / 2K 28Mbps / 4K 50Mbps，再乘「标准 / 高清 / 超清」系数。</li>
        <li>导出是实时渲染，耗时约等于成片时长；结束会弹保存对话框，文件名自带分辨率。</li>
      </ul>
    </section>
  </div>`;
  openModal({ title: '帮助 · 录制与剪辑', body: html, wide: true, foot: [mkBtn('知道了', 'primary', closeModal)] });
}

/* ---------------- 设置 ---------------- */
function loadSettings() {
  try {
    const raw = localStorage.getItem('focusshot.settings');
    if (raw) Object.assign(S.settings, JSON.parse(raw));
  } catch (e) { /* ignore */ }
}
function saveSettings() {
  localStorage.setItem('focusshot.settings', JSON.stringify(S.settings));
}

function openSettings() {
  const ai = S.settings.ai;
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <label class="row-line">语音识别 Base URL
      <input type="text" id="set-base" value="${ai.baseUrl}" placeholder="https://api.siliconflow.cn/v1" />
    </label>
    <label class="row-line">API Key
      <input type="password" id="set-key" value="${ai.apiKey}" placeholder="sk-..." />
    </label>
    <label class="row-line">模型名
      <input type="text" id="set-model" value="${ai.model}" placeholder="FunAudioLLM/SenseVoiceSmall" />
    </label>
    <p class="sub">兼容 OpenAI /audio/transcriptions 协议的服务都可用（硅基流动、OpenAI、本地 vLLM 等）。Key 只保存在本机 localStorage。</p>
    <div class="divider"></div>
    <div class="inline-row">
      <button class="btn ghost tiny" id="open-data-dir">打开数据目录</button>
      <button class="btn ghost tiny" id="open-export-dir">打开导出目录</button>
    </div>`;
  const ok = mkBtn('保存', 'primary', async () => {
    S.settings.ai = {
      baseUrl: wrap.querySelector('#set-base').value.trim().replace(/\/$/, ''),
      apiKey: wrap.querySelector('#set-key').value.trim(),
      model: wrap.querySelector('#set-model').value.trim()
    };
    saveSettings();
    closeModal();
    toast('设置已保存');
  });
  openModal({ title: '设置', body: wrap, foot: [mkBtn('关闭', 'ghost', closeModal), ok] });
  const info = window.__fsInfo;
  wrap.querySelector('#open-data-dir').onclick = () => info && api.openPath(info.dirs.base + '\\projects');
  wrap.querySelector('#open-export-dir').onclick = () => info && api.openPath(info.dirs.exports);
}

/* ---------------- 项目 ---------------- */
async function saveProject() {
  const p = S.project;
  if (!p) return;
  try {
    toast('正在保存项目…');
    const base = Date.now();
    if (!p.mediaPath || S.blobs.screenDirty) {
      const data = await S.blobs.screen.arrayBuffer();
      p.mediaPath = await api.writeFile({ folder: 'media', name: `screen_${base}.mp4`, data });
    }
    if (S.blobs.cam) {
      const cdata = await S.blobs.cam.arrayBuffer();
      p.camPath = await api.writeFile({ folder: 'media', name: `cam_${base}.mp4`, data: cdata });
    }
    p.savedAt = Date.now();
    p.name = p.name || '未命名项目';
    const json = JSON.stringify({ ...p, cursor: p.cursor, clicks: p.clicks });
    await api.writeFile({ folder: 'projects', name: `${(p.name || 'project').replace(/[\\/:*?"<>|]/g, '-')}.fsp.json`, data: new TextEncoder().encode(json) });
    toast('项目已保存');
  } catch (e) {
    console.error(e);
    toast('保存失败：' + e.message);
  }
}

async function openProjects() {
  const list = await api.listProjects();
  const wrap = document.createElement('div');
  if (!list.length) {
    wrap.innerHTML = '<p class="sub">还没有保存的项目。录制完点右上角「保存项目」即可。</p>';
  } else {
    list.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'proj-row';
      row.innerHTML = `<div><div class="pname">${it.name}</div>
        <div class="pmeta">${new Date(it.savedAt || 0).toLocaleString('zh-CN')} · ${fmtTime(it.duration || 0, false)}</div></div>`;
      row.onclick = () => loadProject(it);
      wrap.appendChild(row);
    });
  }
  openModal({ title: '项目', body: wrap, foot: [mkBtn('关闭', 'ghost', closeModal)] });
}

async function loadProject(it) {
  try {
    closeModal();
    const p = await api.readProject(it.path);
    // 兼容旧项目：补齐新增字段
    const def = createProject();
    p.webcam = Object.assign({}, def.webcam, p.webcam || {});
    p.zoomOpts = Object.assign({}, def.zoomOpts, p.zoomOpts || {});
    // 老项目沿用旧的快推拉（0.55s）会显得晃眼，统一升到更稳的节奏
    if (!(p.zoomOpts.dur >= 0.85)) p.zoomOpts.dur = def.zoomOpts.dur;
    if (!(p.zoomOpts.depth <= 1.9)) p.zoomOpts.depth = def.zoomOpts.depth;
    p.style = Object.assign({}, def.style, p.style || {});
    p.cursorStyle = Object.assign({}, def.cursorStyle, p.cursorStyle || {});
    p.subs = Object.assign({}, def.subs, p.subs || {});
    const screenBuf = await api.readFile(p.mediaPath);
    const screenBlob = new Blob([screenBuf], { type: 'video/mp4' });
    let camBlob = null;
    if (p.camPath) {
      try {
        const cbuf = await api.readFile(p.camPath);
        camBlob = new Blob([cbuf], { type: 'video/mp4' });
      } catch (e) { /* ignore */ }
    }
    S.project = p;
    S.blobs = { screen: screenBlob, cam: camBlob };
    S.undo = [];
    await setupVideos();
    setupAudioGraph();
    const canvas = $('#preview');
    S.renderer = new SceneRenderer(canvas);
    S.renderer.video = S.videos.screen;
    S.renderer.camVideo = S.videos.cam;
    S.track = new CursorTrack(p.cursor || [], { smooth: p.cursorStyle.smooth });
    S.renderer.track = S.track;
    rebuildSegs();
    resizePreview();
    syncUIFromProject();
    ensureThumbLadder();
    renderTimeline();
    switchView('editor');
    seekSrc(0);
    toast('项目已打开');
  } catch (e) {
    console.error(e);
    toast('打开失败：' + e.message);
  }
}

/* ---------------- 导出 ---------------- */
/** 按画布比例 + 清晰度档位算导出尺寸（短边 = 1080 / 1440 / 2160） */
function exportSizeFor(kind, aspect, srcW, srcH) {
  const base = kind === '2k' ? 1440 : kind === '4k' ? 2160 : 1080;
  let r = 16 / 9;
  if (aspect === '9:16') r = 9 / 16;
  else if (aspect === '1:1') r = 1;
  else if (aspect === '4:3') r = 4 / 3;
  else if (aspect === 'orig' && srcW && srcH) r = srcW / srcH;
  let w, h;
  if (r >= 1) { h = base; w = Math.round(base * r); }
  else { w = base; h = Math.round(base / r); }
  const even = (n) => Math.round(n / 2) * 2;
  return { w: even(w), h: even(h) };
}

function openExport() {
  if (!S.project) return;
  const p = S.project;
  const aspect = p.style.aspect;
  const labelOf = (kind) => {
    const s = exportSizeFor(kind, aspect, p.width, p.height);
    const tag = kind === '2k' ? '2K' : kind === '4k' ? '4K' : '1080P';
    return `${tag} · ${s.w}×${s.h}`;
  };
  const mp4ok = (() => { try { return MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E,mp4a.40.2') || MediaRecorder.isTypeSupported('video/mp4'); } catch (e) { return false; } })();
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="field"><label>清晰度</label>
      <div class="chips" id="ex-res">
        <button class="chip active" data-v="1080">${labelOf('1080')}</button>
        <button class="chip" data-v="2k">${labelOf('2k')}</button>
        <button class="chip" data-v="4k">${labelOf('4k')}</button>
      </div>
    </div>
    <div class="field"><label>格式</label>
      <div class="chips" id="ex-fmt">
        <button class="chip ${mp4ok ? 'active' : ''}" data-v="mp4" ${mp4ok ? '' : 'disabled title="当前内核不支持直接录 MP4"'}>MP4（默认）</button>
        <button class="chip ${mp4ok ? '' : 'active'}" data-v="webm">WebM</button>
      </div>
    </div>
    <div class="inline-row" style="gap:14px">
      <label class="row-line" style="flex:1">成片时长
        <input type="text" value="${fmtTime(outputDuration(S.segs), false)}" disabled />
      </label>
      <label class="row-line" style="flex:1">码率
        <input type="text" id="ex-bit" value="" disabled />
      </label>
    </div>
    <div class="field"><label>帧率</label>
      <div class="chips" id="ex-fps">
        <button class="chip" data-v="30">30 fps</button>
        <button class="chip active" data-v="60">60 fps</button>
      </div>
    </div>
    <div class="field"><label>画质</label>
      <div class="chips" id="ex-q">
        <button class="chip" data-v="0.65">标准</button>
        <button class="chip active" data-v="1">高清</button>
        <button class="chip" data-v="1.6">超清</button>
      </div>
    </div>
    <div class="field"><label>导出位置</label>
      <div class="inline-row" style="gap:8px">
        <input type="text" id="ex-dir" readonly style="flex:1;min-width:0" />
        <button class="btn ghost small" id="ex-dir-browse">浏览…</button>
        <button class="btn ghost small" id="ex-dir-reset" title="恢复默认导出目录">默认</button>
      </div>
    </div>
    <p class="sub">导出为实时渲染，时长约等于成片长度。完成后自动保存到所选文件夹，无需手动选择路径。</p>
    <div class="progress hidden" id="ex-progress"><i></i></div>
    <p class="sub" id="ex-status"></p>`;
  let fps = 60, res = '1080', fmt = mp4ok ? 'mp4' : 'webm', qf = 1;
  // 基础码率（Mbps）随清晰度走：1080P 16 / 2K 28 / 4K 50，再乘画质系数
  const baseMbps = () => (res === '4k' ? 50 : res === '2k' ? 28 : 16);
  const bitrateNow = () => Math.max(4, Math.round(baseMbps() * qf));
  const refreshBit = () => {
    const el = wrap.querySelector('#ex-bit');
    if (el) el.value = `${bitrateNow()} Mbps`;
  };
  const pick = (sel, attr, cb) => {
    wrap.querySelectorAll(`${sel} .chip`).forEach((c) => {
      c.onclick = () => {
        if (c.disabled) return;
        cb(c.dataset.v);
        wrap.querySelectorAll(`${sel} .chip`).forEach((x) => x.classList.toggle('active', x === c));
      };
    });
  };
  pick('#ex-res', 'v', (v) => { res = v; refreshBit(); });
  pick('#ex-fmt', 'v', (v) => { fmt = v; });
  pick('#ex-fps', 'v', (v) => { fps = Number(v); });
  pick('#ex-q', 'v', (v) => { qf = Number(v); refreshBit(); });
  refreshBit();

  let exportDir = S.settings.exportDir || '';
  const dirInput = wrap.querySelector('#ex-dir');
  const renderDir = () => { dirInput.value = exportDir || '默认：文档/FocusShot/exports'; };
  renderDir();
  wrap.querySelector('#ex-dir-browse').onclick = async () => {
    const dir = await api.chooseFolder();
    if (dir) { exportDir = dir; S.settings.exportDir = dir; saveSettings(); renderDir(); }
  };
  wrap.querySelector('#ex-dir-reset').onclick = () => {
    exportDir = ''; S.settings.exportDir = ''; saveSettings(); renderDir();
  };

  const startBtn = mkBtn('开始导出', 'primary', async () => {
    if (S.exporting) return;
    let exportDone = false;
    startBtn.disabled = true;
    const prog = wrap.querySelector('#ex-progress');
    const status = wrap.querySelector('#ex-status');
    prog.classList.remove('hidden');
    S.exporting = true;
    try {
      const size = exportSizeFor(res, aspect, p.width, p.height);
      const audioTrack = S.audio.dest ? S.audio.dest.stream.getAudioTracks()[0] : null;
      try { api.writeLog(`export:start size=${size.w}x${size.h} aspect=${aspect} src=${p.width}x${p.height} dur=${p.duration} segs=${S.segs.length} audio=${audioTrack ? 'live' : 'none'}`); } catch (e) {}
      const blob = await exportTimeline({
        project: p,
        segs: S.segs,
        videos: S.videos,
        track: S.track,
        size,
        fps,
        bitrateMbps: bitrateNow(),
        preferMime: fmt === 'mp4' ? 'video/mp4;codecs=avc1.42E01E,mp4a.40.2' : 'video/webm;codecs=vp9,opus',
        audioTrack,
        onProgress: (k) => {
          prog.querySelector('i').style.width = `${Math.round(k * 100)}%`;
          status.textContent = `正在渲染 ${Math.round(k * 100)}%（${size.w}×${size.h}）`;
        }
      });
      let ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
      const data = await blob.arrayBuffer();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const saved = await api.saveExport({
        defaultName: `${p.name || 'FocusShot'}_${size.w}x${size.h}_${stamp}.${ext}`,
        data,
        dir: exportDir || undefined
      });
      status.textContent = `已完成：${saved}`;
      toast(ext === 'mp4' ? '导出完成（MP4）' : '导出完成（WebM）');
      exportDone = true;
      startBtn.textContent = '已完成';
      startBtn.classList.add('done');
    } catch (e) {
      console.error(e);
      const detail = e && (e.stack || e.message) || String(e);
      try { api.writeLog(`export: ${detail}`); } catch (err) { /* 忽略 */ }
      status.textContent = '导出失败：' + (e && e.message || e);
      toast('导出失败：' + (e && e.message || e));
    } finally {
      S.exporting = false;
      if (exportDone) {
        startBtn.disabled = true;
      } else {
        startBtn.disabled = false;
      }
    }
  });

  openModal({ title: '导出视频', body: wrap, foot: [mkBtn('关闭', 'ghost', closeModal), startBtn] });
}

/* ================= 启动 ================= */
loadSettings();
init().then(async () => {
  window.__fsInfo = await api.info();
}).catch((e) => {
  console.error(e);
  toast('初始化失败：' + e.message);
});

// 全局快捷键停止录制
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && e.code === 'F9' && recorder.recording) stopRecording();
  // 删除选中的时间轴动效（缩放 / 点击）
  const tag = (e.target && e.target.tagName) || '';
  if (/INPUT|TEXTAREA|SELECT/.test(tag) || (e.target && e.target.isContentEditable)) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.selection && S.project) {
    e.preventDefault();
    if (S.selection.type === 'zoom') removeZoom(S.selection.id);
    else if (S.selection.type === 'click') removeClick(S.selection.id);
    else if (S.selection.type === 'seg') removeSegment(S.selection.id);
  }
  // S = 在播放头切分段落；Ctrl+B = 剪映式分割
  if (((e.key === 's' || e.key === 'S') && !e.ctrlKey && !e.metaKey) || (e.ctrlKey && (e.key === 'b' || e.key === 'B'))) {
    if (S.view === 'editor' && S.project) {
      e.preventDefault();
      splitAtPlayhead();
    }
  }
  // Ctrl+Z 撤销
  if (e.ctrlKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z') && S.view === 'editor') {
    e.preventDefault();
    undo();
  }
  // Ctrl+D 复制段落
  if (e.ctrlKey && (e.key === 'd' || e.key === 'D') && S.view === 'editor' && S.project) {
    e.preventDefault();
    duplicateSegment();
  }
});

// 调试钩子（便于自动化验证，不影响正常使用）
Object.assign(window.__focusshot, { openEditor, play, pause, seekSrc, renderTimeline, exportTimeline, recorder, startRecording, stopRecording, cancelRecording,
  splitAtPlayhead, removeSegment, removeZoom, removeClick, timelineZoom, setTimelineZoom, moveSegment, rebuildSegs });


