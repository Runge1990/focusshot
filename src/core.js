/* ================= 核心模型：时间映射 / 光标轨迹 / 镜头求解 ================= */

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
export const uid = () => Math.random().toString(36).slice(2, 9);

export function fmtTime(t, withMs = true) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const ms = Math.floor((t % 1) * 100);
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  return withMs ? `${pad(m)}:${pad(s)}.${pad(ms)}` : `${pad(m)}:${pad(s)}`;
}

/* ---------------- 画布尺寸 ---------------- */
export function canvasSizeFor(aspect, srcW = 1920, srcH = 1080) {
  switch (aspect) {
    case '4:3': return { w: 1440, h: 1080 };
    case '1:1': return { w: 1440, h: 1440 };
    case '9:16': return { w: 1080, h: 1920 };
    case 'orig': return { w: Math.round(srcW / 2) * 2, h: Math.round(srcH / 2) * 2 };
    case '16:9':
    default: return { w: 1920, h: 1080 };
  }
}

/* ---------------- 项目默认值 ---------------- */
export const BG_PRESETS = [
  { id: 'midnight', name: '午夜蓝', css: 'linear-gradient(135deg,#0f1630 0%,#243b7a 55%,#5b6cff 100%)' },
  { id: 'aurora', name: '极光', css: 'linear-gradient(135deg,#0b2a2a 0%,#12796b 50%,#48d6b0 100%)' },
  { id: 'sunset', name: '日落', css: 'linear-gradient(135deg,#2a1030 0%,#8a2d5e 50%,#ff9a76 100%)' },
  { id: 'graphite', name: '石墨', css: 'linear-gradient(135deg,#101216 0%,#23272f 100%)' },
  { id: 'cream', name: '奶油', css: 'linear-gradient(135deg,#f4ead9 0%,#e6d3bd 100%)' },
  { id: 'violet', name: '紫雾', css: 'linear-gradient(135deg,#1b1038 0%,#5b2fa8 60%,#b28cff 100%)' },
  { id: 'ocean', name: '湖水', css: 'linear-gradient(135deg,#06202e 0%,#0f5d86 55%,#3fc1dc 100%)' },
  { id: 'rose', name: '玫瑰', css: 'linear-gradient(135deg,#2a0f1c 0%,#8c2f52 55%,#ff8fa8 100%)' },
  { id: 'mono', name: '纯黑', css: '#000000' },
  { id: 'slate', name: '雾灰', css: '#1c2028' },
  { id: 'white', name: '纯白', css: '#ffffff' },
  { id: 'grid', name: '网格', css: 'linear-gradient(135deg,#0d1117 0%,#151b26 100%)' }
];

export function createProject(over = {}) {
  const p = {
    id: uid(),
    name: '未命名项目',
    createdAt: Date.now(),
    savedAt: null,
    duration: 0,
    width: 1920,
    height: 1080,
    srcAspect: 16 / 9,
    mediaPath: null,
    camPath: null,
    hasWebcam: false,
    cursor: [],
    clicks: [],
    trim: { in: 0, out: 0 },
    segments: [],
    trackFlags: {
      video: { hidden: false, locked: false, muted: false },
      zoom: { hidden: false, locked: false },
      fx: { hidden: false, locked: false }
    },
    cuts: [],
    zooms: [],
    annotations: [],
    style: {
      aspect: '16:9',
      bg: { kind: 'preset', value: BG_PRESETS[0].css, image: null },
      padding: 6,
      radius: 18,
      shadow: true,
      inset: false,
      chrome: false
    },
    cursorStyle: { style: 'arrow', size: 1.15, clickFx: 'ripple', idleHide: true, smooth: true },
    cursorBaked: false,
    webcam: {
      enabled: true,
      layout: 'br',
      shape: 'circle',
      size: 0.22,
      radius: 0.2,
      mirror: true,
      shrink: true,
      wx: 0.86,
      wy: 0.82
    },
    audio: { enhance: true, normalize: true, silence: true },
    subs: { enabled: false, cues: [], fontSize: 28, pos: 'bottom' },
    exportOpts: { fps: 60, quality: 'high' },
    zoomOpts: { auto: true, depth: 1.6, dur: 0.95, follow: true, motionBlur: true }
  };
  return Object.assign(p, over);
}

/* ---------------- 时间映射（段落 / 裁剪 / 剪切） ---------------- */
/**
 * 段落模型：p.segments = [{ id, in, out }]（in/out 为源时间）
 * 顺序即成片顺序，因此段落可以自由切分、拖动改顺序、删除。
 * 老项目若只有 trim+cuts，则自动折叠成段落（ensureSegments）。
 */
export function buildSegments(p) {
  if (p.segments && p.segments.length) {
    return p.segments
      .filter((s) => s.out - s.in > 0.001)
      .map((s) => ({
        id: s.id,
        start: s.in,
        end: s.out,
        speed: clamp(s.speed || 1, 0.25, 4),
        volume: s.volume == null ? 1 : clamp(s.volume, 0, 1),
        muted: !!s.muted
      }));
  }
  return buildLegacySegments(p);
}

function buildLegacySegments(p) {
  const tin = clamp(p.trim.in || 0, 0, p.duration);
  const tout = clamp(p.trim.out || p.duration, 0, p.duration);
  const cuts = (p.cuts || [])
    .filter((c) => c.end - c.start > 0.02)
    .map((c) => ({ start: clamp(c.start, tin, tout), end: clamp(c.end, tin, tout) }))
    .sort((a, b) => a.start - b.start);
  const segs = [];
  let cur = tin;
  for (const c of cuts) {
    if (c.start > cur + 0.02) segs.push({ start: cur, end: c.start });
    cur = Math.max(cur, c.end);
  }
  if (cur < tout - 0.001) segs.push({ start: cur, end: tout });
  return segs;
}

/** 把 trim/cuts 折叠成段落（幂等） */
export function ensureSegments(p) {
  if (!p.segments || !p.segments.length) {
    p.segments = buildLegacySegments(p).map((s) => ({ id: uid(), in: s.start, out: s.end }));
  }
  return p.segments;
}

/** 在源时间 t 处切分所在段落，返回新段落下标（被切分处右侧那段） */
export function splitSegmentAt(p, tSrc) {
  ensureSegments(p);
  const segs = p.segments;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (tSrc > s.in + 0.08 && tSrc < s.out - 0.08) {
      const right = { id: uid(), in: tSrc, out: s.out, speed: s.speed || 1, volume: s.volume == null ? 1 : s.volume, muted: !!s.muted };
      s.out = tSrc;
      segs.splice(i + 1, 0, right);
      return i + 1;
    }
  }
  return -1;
}

/** 从段落里抠掉源时间区间 [a,b]（静音剪切用） */
export function cutFromSegments(p, ranges) {
  ensureSegments(p);
  const out = [];
  for (const s of p.segments) {
    let pieces = [{ in: s.in, out: s.out, speed: s.speed || 1, volume: s.volume, muted: s.muted }];
    for (const r of ranges) {
      const next = [];
      for (const pc of pieces) {
        if (r.end <= pc.in || r.start >= pc.out) { next.push(pc); continue; }
        if (r.start > pc.in) next.push({ in: pc.in, out: r.start, speed: pc.speed, volume: pc.volume, muted: pc.muted });
        if (r.end < pc.out) next.push({ in: r.end, out: pc.out, speed: pc.speed, volume: pc.volume, muted: pc.muted });
      }
      pieces = next;
    }
    for (const pc of pieces) if (pc.out - pc.in > 0.05) out.push({ id: uid(), in: pc.in, out: pc.out, speed: pc.speed, volume: pc.volume, muted: pc.muted });
  }
  p.segments = out;
  return out;
}

export function moveSegment(p, id, toIndex) {
  ensureSegments(p);
  const from = p.segments.findIndex((s) => s.id === id);
  if (from < 0) return;
  const [item] = p.segments.splice(from, 1);
  p.segments.splice(clamp(toIndex, 0, p.segments.length), 0, item);
}


/** 段在成片里占多长（受倍速影响） */
export function segOutLen(s) {
  return (s.end - s.start) / (s.speed || 1);
}

export function outputDuration(segs) {
  return segs.reduce((a, s) => a + segOutLen(s), 0);
}

/** 输出时间 → 源时间（返回源时刻与所在保留段） */
export function outToSrc(segs, tOut) {
  let acc = 0;
  for (const s of segs) {
    const len = segOutLen(s);
    if (tOut <= acc + len || s === segs[segs.length - 1]) {
      const inside = clamp(tOut - acc, 0, len);
      const src = s.start + inside * (s.speed || 1);
      return { src, segStart: s.start, segEnd: s.end, outStart: acc, outEnd: acc + len, seg: s };
    }
    acc += len;
  }
  const last = segs[segs.length - 1] || { start: 0, end: 0 };
  return { src: last.end, segStart: last.start, segEnd: last.end, outStart: 0, outEnd: 0, seg: last };
}

export function srcToOut(segs, tSrc) {
  let acc = 0;
  for (const s of segs) {
    if (tSrc < s.start) return acc;
    if (tSrc <= s.end) return acc + (tSrc - s.start) / (s.speed || 1);
    acc += segOutLen(s);
  }
  return acc;
}

/** 某一源时刻落在哪个段（找不到返回 null） */
export function segAt(segs, tSrc) {
  for (const s of segs) if (tSrc >= s.start - 1e-6 && tSrc <= s.end + 1e-6) return s;
  return null;
}

/* ---------------- 光标轨迹 ---------------- */
export class CursorTrack {
  constructor(samples, { smooth = true } = {}) {
    this.pts = [];
    this.smooth = smooth;
    if (samples && samples.length) this._prepare(samples);
  }

  _prepare(samples) {
    const raw = samples
      .filter((s) => typeof s.t === 'number' && typeof s.x === 'number')
      .sort((a, b) => a.t - b.t);
    if (!raw.length) return;

    // ① 重采样成 8ms 等间隔（丢帧、抖动都拉平）
    const STEP = 0.008;
    const t0 = raw[0].t, t1 = raw[raw.length - 1].t;
    const n = Math.max(2, Math.round((t1 - t0) / STEP) + 1);
    let out = new Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const t = Math.min(t1, t0 + i * STEP);
      while (j < raw.length - 2 && raw[j + 1].t < t) j++;
      const a = raw[j], b = raw[Math.min(raw.length - 1, j + 1)];
      const k = b.t > a.t ? clamp((t - a.t) / (b.t - a.t), 0, 1) : 0;
      out[i] = { t, x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
    }

    this.raw = out.map((p) => ({ t: p.t, x: p.x, y: p.y }));

    if (this.smooth && n > 4) {
      // ② 抖动抑制：位移小于 0.9px 视为静止，锁住位置
      for (let i = 1; i < n; i++) {
        if (Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y) < 0.9) {
          out[i].x = out[i - 1].x;
          out[i].y = out[i - 1].y;
        }
      }
      // ③ 双向等相位低通（前向 + 后向各一遍，τ≈45ms）：得到「顺滑但不拖影」的轨迹
      const tau = 0.045;
      const a = 1 - Math.exp(-STEP / tau);
      const fwd = out.map((p) => ({ t: p.t, x: p.x, y: p.y }));
      for (let i = 1; i < n; i++) {
        fwd[i].x = fwd[i - 1].x + (out[i].x - fwd[i - 1].x) * a;
        fwd[i].y = fwd[i - 1].y + (out[i].y - fwd[i - 1].y) * a;
      }
      for (let i = n - 2; i >= 0; i--) {
        fwd[i].x = fwd[i + 1].x + (out[i].x - fwd[i + 1].x) * a;
        fwd[i].y = fwd[i + 1].y + (out[i].y - fwd[i + 1].y) * a;
      }
      out = fwd;
    }
    this.pts = out;
  }

  setSmooth(on) {
    if (on === this.smooth) return;
    this.smooth = on;
    // 由 app 重新构建更稳妥
  }

  at(t) {
    const pts = this.pts;
    if (!pts.length) return { x: 0.5, y: 0.5 };
    if (t <= pts[0].t) return { x: pts[0].x, y: pts[0].y };
    const last = pts[pts.length - 1];
    if (t >= last.t) return { x: last.x, y: last.y };
    // 二分
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = pts[lo], b = pts[hi];
    const k = (t - a.t) / Math.max(1e-6, b.t - a.t);
    return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
  }

  /** 归一化坐标（0~1），基于录制像素尺寸 */
  normAt(t, w, h) {
    const p = this.at(t);
    return { x: clamp(p.x / (w || 1), 0, 1), y: clamp(p.y / (h || 1), 0, 1) };
  }

  /** 未平滑的原始轨迹（录像里已烧进真实光标时用它，才能与真实光标严格重合） */
  rawAt(t) {
    const pts = this.raw && this.raw.length ? this.raw : this.pts;
    if (!pts.length) return { x: 0.5, y: 0.5 };
    if (t <= pts[0].t) return { x: pts[0].x, y: pts[0].y };
    const last = pts[pts.length - 1];
    if (t >= last.t) return { x: last.x, y: last.y };
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = pts[lo], b = pts[hi];
    const k = (t - a.t) / Math.max(1e-6, b.t - a.t);
    return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
  }

  /** 光标「姿态」：位置 + 透明度 + 点击压感（平滑跟随、静止淡出、点击回弹） */
  poseAt(t, clicks = [], opts = {}) {
    const idleFade = opts.idleFade != null ? opts.idleFade : 1.2;
    const p = opts.raw ? this.rawAt(t) : this.at(t);
    const speed = this.speedAt(t, 0.06);
    let alpha = 1;
    if (idleFade > 0 && !opts.raw) {
      const idle = t - this.lastMove(t);
      const idleAlpha = idle <= idleFade ? 1 : clamp(1 - (idle - idleFade) / 0.25, 0, 1);
      const moveAlpha = clamp(speed / 130, 0, 1); // 一动就淡入
      alpha = Math.max(idleAlpha, moveAlpha);
    }
    let press = 1;
    for (const c of clicks) {
      const age = t - c.t;
      if (age < -0.12 || age > 0.32) continue;
      const g = Math.exp(-Math.pow(age / 0.085, 2));
      press = Math.min(press, 1 - 0.15 * g);
    }
    return { x: p.x, y: p.y, alpha, press, speed };
  }

  speedAt(t, win = 0.08) {
    const a = this.at(t - win), b = this.at(t + win);
    return Math.hypot(b.x - a.x, b.y - a.y) / (2 * win);
  }

  /** 最后一次真实移动的时间（用于静止淡出） */
  lastMove(t) {
    const pts = this.pts;
    if (!pts.length) return t;
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid; else hi = mid;
    }
    const p = pts[lo];
    for (let i = lo; i > Math.max(0, lo - 400); i--) {
      const q = pts[i];
      if (Math.hypot(q.x - p.x, q.y - p.y) > 3) return q.t;
    }
    return pts[Math.max(0, lo - 400)].t;
  }
}

/* ---------------- 镜头求解 ---------------- */
export function cameraAt(project, tSrc, track) {
  const base = { zoom: 1, cx: 0.5, cy: 0.5 };
  const zooms = project.zooms || [];
  if (!zooms.length) return base;
  const ramp = Math.max(0.25, project.zoomOpts?.dur ?? 0.95);
  let best = null, bestK = 0;
  for (const z of zooms) {
    if (tSrc < z.start || tSrc > z.end) continue;
    const kIn = clamp((tSrc - z.start) / ramp, 0, 1);
    const kOut = clamp((z.end - tSrc) / ramp, 0, 1);
    const k = Math.min(kIn, kOut);
    if (k > bestK) { bestK = k; best = z; }
  }
  if (!best) return base;
  const k = easeInOutCubic(bestK);
  let tx = best.x, ty = best.y;
  if (best.follow && track) {
    const c = track.normAt(tSrc, project.width, project.height);
    tx = c.x; ty = c.y;
  }
  return {
    zoom: 1 + (best.zoom - 1) * k,
    cx: 0.5 + (tx - 0.5) * k,
    cy: 0.5 + (ty - 0.5) * k
  };
}

/* ---------------- 自动缩放点生成 ---------------- */
/**
 * 基于光标「停留 + 起手」特征生成缩放点：
 * 光标在 6px 内静止 >= 110ms 之后开始移动，判定为一次操作动作（点击/选择）。
 */
export function generateZooms(project, { depth = 1.6, minGap = 2.4, dur = 2.6 } = {}) {
  const pts = project.cursor || [];
  if (pts.length < 10) return [];
  const W = project.width || 1920, H = project.height || 1080;
  const diag = Math.hypot(W, H);
  const dwellPx = Math.max(4, diag * 0.0035);
  const actions = [];

  let i = 0;
  while (i < pts.length) {
    // 找一个静止段
    let j = i;
    while (j + 1 < pts.length && Math.hypot(pts[j + 1].x - pts[i].x, pts[j + 1].y - pts[i].y) < dwellPx) j++;
    const dwell = pts[j].t - pts[i].t;
    const px = pts[i].x, py = pts[i].y;
    if (dwell >= 0.11 && dwell <= 2.5) {
      actions.push({ t: pts[i].t + Math.min(dwell, 0.6) * 0.35, x: px, y: py, dwell });
      i = j + 1;
    } else {
      i = j + 1;
    }
  }
  if (!actions.length) return [];
  const usable = actions.filter((a) => a.t > 0.6);

  // 合并过近的动作
  const merged = [];
  for (const a of usable) {
    const prev = merged[merged.length - 1];
    if (prev && a.t - prev.t < minGap && Math.hypot(a.x - prev.x, a.y - prev.y) < diag * 0.18) {
      prev.t = (prev.t + a.t) / 2;
      prev.x = (prev.x + a.x) / 2;
      prev.y = (prev.y + a.y) / 2;
      continue;
    }
    merged.push({ ...a });
  }

  // 生成区间：窗口长度跟着推拉时长走，保证「推满 → 停住 → 缓拉」都有时间
  const ramp = clamp(project.zoomOpts?.dur ?? 0.95, 0.3, 2);
  const hold = 1.4;                     // 推满后停住看清楚的时长
  const lead = ramp * 0.8;              // 动作前就开始缓推
  const minLen = ramp * 1.6 + hold * 0.6;
  const out = [];
  for (let k = 0; k < merged.length; k++) {
    const a = merged[k];
    const start = Math.max(0, a.t - lead);
    const end = Math.min(project.duration, a.t + lead + hold);
    if (end - start < minLen) continue;
    const prev = out[out.length - 1];
    const nx = clamp(a.x / W, 0, 1);
    const ny = clamp(a.y / H, 0, 1);
    if (prev && start < prev.end + ramp * 1.25) {
      // 两次操作挨得太近：并成一段连续推镜，避免「拉远一点又推回去」的抽搐
      prev.end = Math.max(prev.end, end);
      prev.x = (prev.x + nx) / 2;
      prev.y = (prev.y + ny) / 2;
      continue;
    }
    out.push({
      id: uid(),
      start,
      end,
      zoom: depth,
      x: nx,
      y: ny,
      follow: true,
      auto: true
    });
  }
  return out;
}

/** 点击标记：由停留动作推断（无系统鼠标钩子时的最佳近似） */
export function inferClicks(project) {
  const pts = project.cursor || [];
  const W = project.width || 1920, H = project.height || 1080;
  const diag = Math.hypot(W, H);
  const dwellPx = Math.max(4, diag * 0.0035);
  const clicks = [];
  let i = 0;
  while (i < pts.length) {
    let j = i;
    while (j + 1 < pts.length && Math.hypot(pts[j + 1].x - pts[i].x, pts[j + 1].y - pts[i].y) < dwellPx) j++;
    const dwell = pts[j].t - pts[i].t;
    if (dwell >= 0.09 && dwell <= 1.8) {
      clicks.push({ id: uid(), t: pts[i].t + dwell, x: pts[i].x, y: pts[i].y, dur: 0.52, enabled: true, auto: true });
    }
    i = j + 1;
  }
  return clicks;
}

/* ---------------- SRT 解析 ---------------- */
export function parseSRT(text) {
  const cues = [];
  const blocks = text.replace(/\r/g, '').split(/\n{2,}/);
  const toSec = (s) => {
    const m = s.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
    if (!m) return null;
    return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
  };
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx < 0) continue;
    const [a, c] = lines[tIdx].split('-->');
    const start = toSec(a), end = toSec(c);
    if (start == null || end == null) continue;
    const text = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, '');
    if (text.trim()) cues.push({ start, end, text: text.trim() });
  }
  return cues.sort((x, y) => x.start - y.start);
}
