'use strict';
/**
 * Runge Focusshot — 主进程
 * 纯 JS（无原生模块）：屏幕源枚举、系统光标采样、文件读写、系统音频回环。
 */
const { app, BrowserWindow, ipcMain, desktopCapturer, screen, dialog, shell, session, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { execFile, spawn } = require('child_process');

let win = null;
let overlayWin = null;
let hudWin = null;
let overlayResolve = null;
let pendingSourceId = null;

/* ---------------- 目录 ---------------- */
function ensureDirs() {
  const base = path.join(app.getPath('documents'), 'FocusShot');
  const media = path.join(base, 'media');
  const projects = path.join(base, 'projects');
  const exports_ = path.join(base, 'exports');
  for (const d of [base, media, projects, exports_]) fs.mkdirSync(d, { recursive: true });
  return { base, media, projects, exports: exports_ };
}
const DIRS = { get base() { return path.join(app.getPath('documents'), 'FocusShot'); } };

/* ---------------- 安卓手机投屏录屏（内置便携 ADB / scrcpy） ---------------- */
const engineDir = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'tools', 'scrcpy')
  : path.join(__dirname, 'tools', 'scrcpy');
const adbPath = path.join(engineDir, 'adb.exe');
const scrcpyPath = path.join(engineDir, 'scrcpy.exe');

let mirrorChild = null;
let mirrorRecordPath = null;

// 子进程无论被停止、关窗口还是断线退出，统一通知渲染层导入成片
function onMirrorChildClosed() {
  const recordPath = mirrorRecordPath;
  mirrorChild = null;
  mirrorRecordPath = null;
  const exists = recordPath && fs.existsSync(recordPath);
  if (win && !win.isDestroyed()) {
    win.webContents.send('phone:mirror-ended', { recordPath: exists ? recordPath : null });
  }
}

function runAdb(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!fs.existsSync(adbPath)) return resolve({ code: -1, stdout: '', stderr: '未内置 adb.exe' });
    execFile(adbPath, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 * 4 }, (err, stdout, stderr) => {
      resolve({ code: err && err.code != null ? err.code : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function parseAdbDevices(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^List of devices/.test(line)) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    if (!serial) continue;
    const state = parts[1] || 'unknown';
    const meta = {};
    for (const tok of parts.slice(2)) {
      const idx = tok.indexOf(':');
      if (idx > 0) meta[tok.slice(0, idx)] = tok.slice(idx + 1);
    }
    out.push({
      serial,
      state,
      model: meta.model || meta.product || serial,
      product: meta.product || '',
      device: meta.device || '',
      authorized: state === 'device'
    });
  }
  return out;
}

ipcMain.handle('phone:info', async () => ({
  available: fs.existsSync(scrcpyPath) && fs.existsSync(adbPath),
  engineDir,
  adbPath,
  scrcpyPath
}));

ipcMain.handle('phone:list', async () => {
  await runAdb(['start-server'], 10000).catch(() => {});
  const r = await runAdb(['devices', '-l'], 15000);
  return { devices: parseAdbDevices(r.stdout), adbError: r.stderr || '' };
});

ipcMain.handle('phone:mirror', async (e, payload) => {
  if (mirrorChild) throw new Error('已有投屏任务在进行，请先停止');
  if (!fs.existsSync(scrcpyPath)) throw new Error('未内置 scrcpy 引擎，无法投屏');
  const d = ensureDirs();
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  // 用 MKV 容器录制：流为连续追加，进程被中断也能保留可解码帧，避免 MP4 缺 moov 导致整片损坏
  const recordPath = path.join(d.media, `phone_${ts}.mkv`);

  const args = [
    '--serial', payload.serial,
    `--record=${recordPath}`,
    '--record-format=mkv',
    `--video-bit-rate=${payload.bitrate || 8000000}`,
    `--max-fps=${payload.fps || 30}`,
    '--stay-awake',
    '--window-title=Runge Focusshot 投屏'
  ];
  if (Number(payload.maxSize) > 0) args.push(`--max-size=${payload.maxSize}`);

  const child = spawn(scrcpyPath, args, {
    cwd: engineDir,
    windowsHide: false,
    detached: false,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  mirrorChild = child;
  mirrorRecordPath = recordPath;
  let stderrBuf = '';
  child.stderr.on('data', (b) => {
    stderrBuf += b.toString();
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });
  child.stdout.on('data', () => {});
  child.on('close', onMirrorChildClosed);

  // 短暂等待，捕捉启动即失败（未授权 / 未连接）
  const closed = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 2500);
    child.on('error', (err) => { clearTimeout(t); stderrBuf += `\n${err.message}`; resolve(true); });
  });
  if (closed) {
    throw new Error('投屏启动失败：' + (stderrBuf.trim() || '设备未连接或未开启 USB 调试'));
  }
  return { pid: child.pid, recordPath };
});

ipcMain.handle('phone:stop', async () => {
  const child = mirrorChild;
  const recordPath = mirrorRecordPath;
  if (!child) return { recordPath: mirrorRecordPath };
  const waitClose = (ms) => new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    child.on('close', () => { clearTimeout(t); resolve(true); });
  });
  // 1) 先尝试 stdin 退出指令
  try { if (child.stdin && child.stdin.writable) child.stdin.write('q'); } catch (e) { /* 忽略 */ }
  let graceful = await waitClose(1500);
  // 2) 未退出则优雅关闭窗口（WM_CLOSE），让 scrcpy 写完容器索引
  if (!graceful && child.pid) {
    await execFileAsync('taskkill', ['/PID', String(child.pid)]);
    graceful = await waitClose(2000);
  }
  // 3) 兜底强杀
  if (!graceful) { try { child.kill(); } catch (e) { /* 忽略 */ } }
  return { recordPath };
});

/* ---------------- 光标采样 ---------------- */
let cursorTimer = null;
let cursorFlushTimer = null;
let cursorBuffer = [];
let cursorT0 = 0;

function stopCursor() {
  if (cursorTimer) { clearInterval(cursorTimer); cursorTimer = null; }
  if (cursorFlushTimer) { clearInterval(cursorFlushTimer); cursorFlushTimer = null; }
  cursorBuffer = [];
}

function startCursor() {
  stopCursor();
  cursorT0 = Date.now();
  cursorBuffer = [];
  // 125Hz 采样系统光标（Electron 主进程可直接读取全局坐标，无需原生钩子）
  cursorTimer = setInterval(() => {
    let p;
    try { p = screen.getCursorScreenPoint(); } catch (e) { return; }
    cursorBuffer.push({ t: (Date.now() - cursorT0) / 1000, x: p.x, y: p.y });
  }, 8);
  // 每 40ms 批量下发，避免 IPC 抖动
  cursorFlushTimer = setInterval(() => {
    if (!win || win.isDestroyed() || cursorBuffer.length === 0) return;
    const batch = cursorBuffer;
    cursorBuffer = [];
    win.webContents.send('cursor:samples', batch);
  }, 40);
}

/* ---------------- 窗口 ---------------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1456,
    height: 936,
    minWidth: 1120,
    minHeight: 700,
    backgroundColor: '#0a0b0e',
    title: 'Runge Focusshot',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false
    }
  });

  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.webContents.on('console-message', (event, level, message) => {
    let msg = message;
    if (typeof message !== 'string') {
      try {
        if (message && message.stack) msg = `${message.message || message.name} | ${message.stack}`;
        else msg = JSON.stringify(message);
      } catch (e) { msg = String(message); }
    }
    logTrace(`renderer-console[${level}]: ${msg}`);
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; stopCursor(); });

  // 权限：本地录屏应用，直接放行媒体与录屏请求
  try {
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
      const allow = ['media', 'display-capture', 'audioCapture', 'videoCapture', 'clipboard-read', 'clipboard-sanitized-write'];
      callback(allow.includes(permission));
    });
    session.defaultSession.setPermissionCheckHandler(() => true);
  } catch (e) {
    console.warn('[FocusShot] 权限处理器设置失败:', e.message);
  }

  // 系统声音回环（Windows 下 audio: 'loopback' 直接拿到扬声器输出）
  try {
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
        const picked = sources.find((s) => s.id === pendingSourceId) || sources[0];
        callback({ video: picked, audio: 'loopback' });
      } catch (err) {
        callback({});
      }
    }, { useSystemPicker: false });
  } catch (e) {
    console.warn('[FocusShot] setDisplayMediaRequestHandler 不可用:', e.message);
  }
}

app.whenReady().then(() => {
  ensureDirs();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { stopCursor(); if (mirrorChild) { try { mirrorChild.kill(); } catch (e) {} } if (process.platform !== 'darwin') app.quit(); });

/* ---------------- 录制区域选择浮层 ---------------- */
function openOverlay({ bounds, snapshot }) {
  return new Promise((resolve) => {
    if (overlayWin) { resolve(null); return; }
    overlayResolve = resolve;
    overlayWin = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      enableLargerThanScreen: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // Windows 会把窗口钳到工作区（任务栏以内），强行再设一次回到整屏
    try { overlayWin.setBounds(bounds, false); } catch (e) {}
    overlayWin.loadFile(path.join(__dirname, 'src', 'overlay.html'));
    overlayWin.webContents.once('did-finish-load', () => {
      overlayWin.webContents.send('overlay:init', { snapshot, bounds });
    });
    overlayWin.on('closed', () => {
      overlayWin = null;
      if (overlayResolve) { overlayResolve(null); overlayResolve = null; }
    });
  });
}

ipcMain.handle('overlay:open', async (e, payload) => openOverlay(payload));

ipcMain.on('overlay:done', (e, result) => {
  if (overlayResolve) { overlayResolve(result); overlayResolve = null; }
  if (overlayWin) { const w = overlayWin; overlayWin = null; w.close(); }
});

/* ---------------- 录制悬浮控制条 ---------------- */
function showHud() {
  if (hudWin) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const b = display.workArea;
  const w = 268, h = 62;
  hudWin = new BrowserWindow({
    x: Math.round(b.x + (b.width - w) / 2),
    y: b.y + b.height - h - 18,
    width: w,
    height: h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  hudWin.setAlwaysOnTop(true, 'screen-saver');
  hudWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  try { hudWin.setContentProtection(true); } catch (e) { /* 旧系统不支持则不排除 */ }
  hudWin.loadFile(path.join(__dirname, 'src', 'hud.html'));
  hudWin.on('closed', () => { hudWin = null; });
}

function hideHud() {
  if (hudWin) { hudWin.close(); hudWin = null; }
}

ipcMain.handle('hud:show', async (e, payload) => {
  showHud();
  if (hudWin && payload && payload.startedAt != null) {
    hudWin.webContents.once('did-finish-load', () => {
      if (hudWin) hudWin.webContents.send('hud:start', payload);
    });
  }
  return true;
});
ipcMain.handle('hud:hide', async () => { hideHud(); return true; });

ipcMain.on('hud:action', (e, action) => {
  if (win && !win.isDestroyed()) win.webContents.send('rec:action', action);
});

/* ---------------- 主窗口显隐 / 全局快捷键 ---------------- */
ipcMain.handle('win:hide', async () => { if (win) win.hide(); return true; });
ipcMain.handle('win:show', async () => {
  if (win) { win.show(); win.focus(); }
  return true;
});

app.whenReady().then(() => {
  const reg = (acc, type) => {
    try {
      globalShortcut.register(acc, () => {
        if (win && !win.isDestroyed()) win.webContents.send('hotkey', type);
      });
    } catch (e) { /* 忽略热键占用 */ }
  };
  reg('Control+Shift+F8', 'start');
  reg('Control+Shift+F9', 'stop');
});

app.on('will-quit', () => { globalShortcut.unregisterAll(); });

/* ---------------- IPC ---------------- */
ipcMain.handle('app:info', async () => {
  const d = ensureDirs();
  return {
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    dirs: d
  };
});

// 框选浮层用的整屏快照
ipcMain.handle('source:snapshot', async (e, payload) => {
  const displays = screen.getAllDisplays();
  const want = payload && payload.displayId ? String(payload.displayId) : null;
  const disp = (want && displays.find((d) => String(d.id) === want)) || screen.getPrimaryDisplay();
  const b = disp.bounds;
  const w = Math.min(1920, Math.max(960, Math.round(b.width)));
  const h = Math.round(w * (b.height / b.width));
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: w, height: h },
    fetchWindowIcons: false
  });
  const src = sources.find((s) => String(s.display_id) === String(disp.id)) || sources[0];
  return {
    dataUrl: src && !src.thumbnail.isEmpty() ? src.thumbnail.toDataURL() : null,
    bounds: b,
    displayId: String(disp.id),
    scaleFactor: disp.scaleFactor
  };
});

ipcMain.handle('sources:list', async () => {  const displays = screen.getAllDisplays();
  let sources = [];
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 640, height: 360 },
      fetchWindowIcons: true
    });
  } catch (e) {
    logTrace(`sources:list 枚举失败: ${e && e.message}`);
    throw e;
  }
  const mapped = sources.map((s) => {
    const isScreen = s.id.startsWith('screen');
    const disp = isScreen && s.display_id
      ? displays.find((d) => String(d.id) === String(s.display_id))
      : null;
    return {
      id: s.id,
      name: s.name,
      type: isScreen ? 'screen' : 'window',
      thumbnail: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
      appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
      displayId: s.display_id || null,
      displayBounds: disp ? disp.bounds : null,
      scaleFactor: disp ? disp.scaleFactor : 1
    };
  });
  const summary = mapped.map((m) => `${m.type}:${m.name}`).join(' | ');
  logTrace(`sources:list 共 ${mapped.length} 个 [${summary}]`);
  return mapped;
});

ipcMain.handle('capture:select', async (e, sourceId) => {
  pendingSourceId = sourceId;
  return true;
});

ipcMain.handle('cursor:start', async () => { startCursor(); return { t0: cursorT0 }; });
ipcMain.handle('cursor:stop', async () => { stopCursor(); return true; });

ipcMain.handle('file:write', async (e, { folder, name, data }) => {
  const d = ensureDirs();
  const dir = d[folder] || d.media;
  const safe = String(name).replace(/[\\/:*?"<>|]/g, '-');
  const target = path.join(dir, safe);
  await fsp.writeFile(target, Buffer.from(data));
  return target;
});

ipcMain.handle('file:read', async (e, filePath) => {
  const buf = await fsp.readFile(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
});

ipcMain.handle('file:delete', async (e, filePath) => {
  try { await fsp.unlink(filePath); return true; } catch (err) { return false; }
});

ipcMain.handle('project:list', async () => {
  const d = ensureDirs();
  const files = await fsp.readdir(d.projects).catch(() => []);
  const out = [];
  for (const f of files) {
    if (!f.endsWith('.fsp.json')) continue;
    try {
      const raw = await fsp.readFile(path.join(d.projects, f), 'utf8');
      const p = JSON.parse(raw);
      out.push({
        file: f,
        path: path.join(d.projects, f),
        name: p.name,
        savedAt: p.savedAt,
        duration: p.duration
      });
    } catch (err) { /* 跳过损坏项目 */ }
  }
  out.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  return out;
});

ipcMain.handle('project:read', async (e, filePath) => {
  const raw = await fsp.readFile(filePath, 'utf8');
  return JSON.parse(raw);
});

function logTrace(line) {
  try {
    const stamp = new Date().toISOString();
    const msg = `[${stamp}] ${String(line)}\n`;
    const bases = [
      path.join(app.getPath('documents'), 'FocusShot'),
      app.getPath('userData'),
      app.getPath('exe').replace(/[^\\\/]+$/, '')
    ];
    for (const b of bases) {
      try { fs.mkdirSync(b, { recursive: true }); fs.appendFileSync(path.join(b, 'error.log'), msg, 'utf8'); } catch (e) { /* 该目录不可写则跳过 */ }
    }
  } catch (e) { /* 日志失败不影响主流程 */ }
}

ipcMain.handle('app:writeLog', async (e, line) => {
  logTrace(line);
});

ipcMain.handle('dialog:chooseFolder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '选择导出文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
  return res.filePaths[0];
});

ipcMain.handle('dialog:saveExport', async (e, { defaultName, data, dir }) => {
  const d = ensureDirs();
  const targetDir = dir && fs.existsSync(dir) ? dir : d.exports;
  fs.mkdirSync(targetDir, { recursive: true });
  let name = defaultName || `FocusShot_${Date.now()}.mp4`;
  let filePath = path.join(targetDir, name);
  const ext = path.extname(name) || '.mp4';
  const base = path.basename(name, ext);
  let i = 2;
  while (fs.existsSync(filePath)) { filePath = path.join(targetDir, `${base}-${i}${ext}`); i++; }
  if (data) await fsp.writeFile(filePath, Buffer.from(data));
  return filePath;
});

ipcMain.handle('shell:openPath', async (e, p) => {
  if (installPathOk(p)) shell.openPath(p);
  return true;
});

function installPathOk(p) {
  try { return fs.existsSync(path.dirname(p)); } catch (err) { return false; }
}

ipcMain.handle('window:minimize', () => win && win.minimize());
ipcMain.handle('window:maximize', () => {
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.handle('window:close', () => win && win.close());
