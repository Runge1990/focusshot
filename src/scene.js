/* ================= 画面合成器（Canvas 2D） ================= */
import { clamp, lerp, cameraAt, easeInOutCubic, easeOutCubic } from './core.js';

const TAU = Math.PI * 2;

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

function parseCssGradient(css, W, H) {
  const m = css.match(/linear-gradient\(\s*([-\d.]+)deg\s*,(.+)\)/i);
  if (!m) return css; // 纯色
  const angle = parseFloat(m[1]);
  const stops = m[2].split(/,(?![^(]*\))/).map((s) => {
    const t = s.trim();
    const cm = t.match(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))\s*([\d.]+)?%?/i);
    if (!cm) return null;
    return { color: cm[1], pos: cm[2] != null ? parseFloat(cm[2]) / 100 : null };
  }).filter(Boolean);
  if (!stops.length) return css;
  stops.forEach((s, i) => { if (s.pos == null) s.pos = stops.length === 1 ? 0 : i / (stops.length - 1); });
  const a = (angle * Math.PI) / 180;
  const dx = Math.sin(a), dy = -Math.cos(a);
  const len = Math.abs(W * dx) + Math.abs(H * dy);
  const cx = W / 2, cy = H / 2;
  const g = null;
  return { dx, dy, len, cx, cy, stops };
}

export class SceneRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.layer = document.createElement('canvas');
    this.layerCtx = this.layer.getContext('2d');
    this.tmp = document.createElement('canvas');
    this.tmpCtx = this.tmp.getContext('2d');
    this.video = null;
    this.camVideo = null;
    this.bgImage = null;
    this.track = null;
    this.clicks = [];
    this.prevTransform = null;
    this.size = { w: 1920, h: 1080 };
    this.motionBlurAllowed = true;
    this._lastFrameCost = 16;
  }

  set(size) {
    this.size = size;
    if (this.canvas.width !== size.w || this.canvas.height !== size.h) {
      this.canvas.width = size.w;
      this.canvas.height = size.h;
    }
    if (this.layer.width !== size.w || this.layer.height !== size.h) {
      this.layer.width = size.w;
      this.layer.height = size.h;
    }
  }

  /* ------------------ 主绘制 ------------------ */
  render(project, t, opts = {}) {
    const W = this.size.w, H = this.size.h;
    const ctx = this.ctx;
    const now = performance.now();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    this.drawBackground(ctx, project, W, H);

    const scale = W / 1920;
    const pad = (project.style.padding / 100) * Math.min(W, H);
    const radius = project.style.radius * scale;
    const frame = { x: pad, y: pad, w: W - pad * 2, h: H - pad * 2 };

    // 投影
    if (project.style.shadow) {
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.55)';
      ctx.shadowBlur = 90 * scale;
      ctx.shadowOffsetY = 32 * scale;
      ctx.fillStyle = '#000';
      roundRectPath(ctx, frame.x, frame.y, frame.w, frame.h, radius);
      ctx.fill();
      ctx.restore();
    }

    const barH = project.style.chrome ? Math.max(30, frame.h * 0.048) : 0;

    ctx.save();
    roundRectPath(ctx, frame.x, frame.y, frame.w, frame.h, radius);
    ctx.clip();

    if (barH > 0) this.drawChrome(ctx, frame, barH, scale);

    const content = { x: frame.x, y: frame.y + barH, w: frame.w, h: frame.h - barH };

    ctx.fillStyle = '#05070b';
    ctx.fillRect(content.x, content.y, content.w, content.h);

    const tracks = project.trackFlags || {};
    const videoHidden = !!(tracks.video && tracks.video.hidden);
    const tr = videoHidden ? { left: 0, top: 0, w: project.width, h: project.height, s: 1 } : this.drawScreen(ctx, project, content, t, opts);
    this.drawAnnotations(ctx, project, content, t, scale, tr);
    if (!videoHidden) this.drawCursor(ctx, project, content, t, scale, tr);
    ctx.restore();

    if (project.style.inset) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.16)';
      ctx.lineWidth = Math.max(1, 1.4 * scale);
      roundRectPath(ctx, frame.x + 1, frame.y + 1, frame.w - 2, frame.h - 2, radius);
      ctx.stroke();
      ctx.restore();
    }

    this.drawWebcam(ctx, project, frame, content, t, scale);
    if (project.subs.enabled) this.drawSubtitles(ctx, project, content, t, scale);

    ctx.restore();

    if (!opts.measure) this._lastFrameCost = performance.now() - now;
  }

  /* ------------------ 背景 ------------------ */
  drawBackground(ctx, project, W, H) {
    const bg = (project.style && project.style.bg) || { kind: 'preset', value: '#0d1117' };
    if (bg.kind === 'image' && this.bgImage && this.bgImage.complete && this.bgImage.naturalWidth) {
      const img = this.bgImage;
      const s = Math.max(W / img.naturalWidth, H / img.naturalHeight);
      const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      return;
    }
    const value = bg.value || '';
    if (bg.kind === 'color' || /^#|^rgb/.test(value)) {
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, W, H);
      return;
    }
    const g = parseCssGradient(value, W, H);
    if (typeof g === 'string') { ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); return; }
    const grad = ctx.createLinearGradient(
      g.cx - (g.dx * g.len) / 2, g.cy - (g.dy * g.len) / 2,
      g.cx + (g.dx * g.len) / 2, g.cy + (g.dy * g.len) / 2
    );
    for (const s of g.stops) grad.addColorStop(clamp(s.pos, 0, 1), s.color);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
  }

  /* ------------------ 窗口标题栏 ------------------ */
  drawChrome(ctx, frame, barH, scale) {
    const g = ctx.createLinearGradient(0, frame.y, 0, frame.y + barH);
    g.addColorStop(0, '#242833');
    g.addColorStop(1, '#1b1e26');
    ctx.fillStyle = g;
    ctx.fillRect(frame.x, frame.y, frame.w, barH);
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(frame.x, frame.y + barH - .5);
    ctx.lineTo(frame.x + frame.w, frame.y + barH - .5);
    ctx.stroke();
    const r = Math.max(3.2, 5 * scale);
    const colors = ['#ff5f57', '#febc2e', '#28c840'];
    colors.forEach((c, i) => {
      ctx.beginPath();
      ctx.arc(frame.x + barH * 0.62 + i * r * 3.4, frame.y + barH / 2, r, 0, TAU);
      ctx.fillStyle = c;
      ctx.fill();
    });
  }

  /* ------------------ 屏幕内容 ------------------ */
  drawScreen(ctx, project, content, t, opts) {
    const v = this.video;
    const scale = this.size.w / 1920;
    if (!v || !v.videoWidth) {
      ctx.fillStyle = '#0b0e14';
      ctx.fillRect(content.x, content.y, content.w, content.h);
      ctx.fillStyle = 'rgba(255,255,255,.35)';
      ctx.font = `${28 * scale}px "HarmonyOS Sans SC", "Microsoft YaHei", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('等待画面…', content.x + content.w / 2, content.y + content.h / 2);
      return null;
    }

    const srcW = v.videoWidth, srcH = v.videoHeight;
    const frameAspect = content.w / content.h;
    const srcAspect = srcW / srcH;
    const zoomOff = !!(project.trackFlags && project.trackFlags.zoom && project.trackFlags.zoom.hidden);
    const cam = zoomOff ? { zoom: 1, x: 0.5, y: 0.5 } : cameraAt(project, t, this.track);

    let z = Math.max(1, cam.zoom) * Math.max(1, srcAspect / frameAspect);
    let camW = srcW / z;
    let camH = camW / frameAspect;
    if (camH > srcH) { camH = srcH; camW = camH * frameAspect; z = srcW / camW; }

    const halfW = camW / 2, halfH = camH / 2;
    const cx = clamp(cam.cx * srcW, halfW, Math.max(halfW, srcW - halfW));
    const cy = clamp(cam.cy * srcH, halfH, Math.max(halfH, srcH - halfH));
    const left = cx - halfW, top = cy - halfH;
    const s = content.w / camW;
    const dx = content.x - left * s;
    const dy = content.y - top * s;
    const dw = srcW * s, dh = srcH * s;

    // 运动模糊：快速推拉时叠加少量位移重影
    const wantBlur = project.zoomOpts.motionBlur && this.motionBlurAllowed && this.prevTransform;
    if (wantBlur) {
      const px = (this.prevTransform.left - left) * s;
      const py = (this.prevTransform.top - top) * s;
      const mag = Math.hypot(px, py);
      if (mag > 3) {
        const k = Math.min(1, mag / 40);
        ctx.save();
        ctx.globalAlpha = 0.14 * k;
        for (let i = 1; i <= 2; i++) {
          ctx.drawImage(v, dx - px * (i * 0.18), dy - py * (i * 0.18), dw, dh);
        }
        ctx.restore();
      }
    }

    ctx.drawImage(v, dx, dy, dw, dh);
    this.prevTransform = { left, top, s, z };
    return { left, top, s, content, srcW, srcH };
  }

  /* ------------------ 标注 ------------------ */
  drawAnnotations(ctx, project, content, t, scale, tr) {
    const list = (project.annotations || []).filter((a) => t >= a.start && t <= a.end);
    if (!list.length) return;
    for (const a of list) {
      const fade = Math.min(
        clamp((t - a.start) / 0.18, 0, 1),
        clamp((a.end - t) / 0.18, 0, 1)
      );
      ctx.save();
      ctx.globalAlpha = fade;
      const x = content.x + a.x * content.w;
      const y = content.y + a.y * content.h;
      const w = a.w * content.w;
      const h = a.h * content.h;

      if (a.type === 'spotlight') {
        const lc = this.layerCtx;
        this.layer.width = this.size.w; this.layer.height = this.size.h;
        lc.clearRect(0, 0, this.size.w, this.size.h);
        lc.fillStyle = 'rgba(2,3,6,0.62)';
        lc.fillRect(content.x, content.y, content.w, content.h);
        lc.globalCompositeOperation = 'destination-out';
        const g = lc.createRadialGradient(x + w / 2, y + h / 2, 0, x + w / 2, y + h / 2, Math.max(w, h) * 0.72);
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(0.65, 'rgba(0,0,0,0.95)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        lc.fillStyle = g;
        lc.beginPath();
        lc.ellipse(x + w / 2, y + h / 2, w * 0.62, h * 0.62, 0, 0, TAU);
        lc.fill();
        lc.globalCompositeOperation = 'source-over';
        ctx.drawImage(this.layer, content.x, content.y, content.w, content.h, content.x, content.y, content.w, content.h);
      } else if (a.type === 'blur') {
        const tw = 22, th = Math.max(4, Math.round(tw * (h / Math.max(1, w))));
        this.tmp.width = tw; this.tmp.height = th;
        this.tmpCtx.imageSmoothingEnabled = true;
        this.tmpCtx.drawImage(this.canvas, x, y, w, h, 0, 0, tw, th);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this.tmp, 0, 0, tw, th, x, y, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.strokeStyle = 'rgba(255,255,255,.35)';
        ctx.lineWidth = Math.max(1, 1.6 * scale);
        roundRectPath(ctx, x, y, w, h, 8 * scale);
        ctx.stroke();
      } else if (a.type === 'arrow') {
        const x1 = x, y1 = y, x2 = x + w, y2 = y + h;
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const head = Math.max(12, 26 * scale);
        ctx.strokeStyle = a.color || '#ffd166';
        ctx.fillStyle = a.color || '#ffd166';
        ctx.lineWidth = Math.max(3, 6 * scale);
        ctx.lineCap = 'round';
        ctx.shadowColor = 'rgba(0,0,0,.45)';
        ctx.shadowBlur = 12 * scale;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2 - Math.cos(ang) * head * 0.7, y2 - Math.sin(ang) * head * 0.7);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - Math.cos(ang - 0.42) * head, y2 - Math.sin(ang - 0.42) * head);
        ctx.lineTo(x2 - Math.cos(ang + 0.42) * head, y2 - Math.sin(ang + 0.42) * head);
        ctx.closePath();
        ctx.fill();
      } else if (a.type === 'text') {
        const fs = Math.max(14, (a.fontSize || 0.05) * content.h);
        ctx.font = `600 ${fs}px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif`;
        ctx.textBaseline = 'top';
        const lines = String(a.text || '文字').split('\n');
        const padX = fs * 0.55, padY = fs * 0.32;
        const widths = lines.map((l) => ctx.measureText(l).width);
        const bw = Math.max(...widths) + padX * 2;
        const bh = lines.length * fs * 1.32 + padY * 2;
        ctx.fillStyle = a.background !== false ? 'rgba(10,12,18,0.82)' : 'transparent';
        roundRectPath(ctx, x, y, bw, bh, fs * 0.32);
        if (a.background !== false) ctx.fill();
        ctx.fillStyle = a.color || '#ffffff';
        lines.forEach((l, i) => ctx.fillText(l, x + padX, y + padY + i * fs * 1.32));
      }
      ctx.restore();
    }
  }

  /* ------------------ 光标规则 ------------------
   * 1) 位置走平滑轨迹，尺寸恒定不随镜头缩放放大
   * 2) 静止 1.2s 后淡出，一移动立即淡入
   * 3) 点击：光标轻微下压回弹 + 扩散圆环（圆环与光标同源，不会错位）
   */
  drawCursor(ctx, project, content, t, scale, tr) {
    const cs = project.cursorStyle;
    if (cs.style === 'none' || !this.track || !this.track.pts.length || !tr) return;

    const fxOff = !!(project.trackFlags && project.trackFlags.fx && project.trackFlags.fx.hidden);
    const clicks = fxOff ? [] : (project.clicks || this.clicks || []);
    const baked = !!project.cursorBaked; // 录像里已含系统光标：用原始轨迹绘制，避免两个光标漂移
    const pose = this.track.poseAt
      ? this.track.poseAt(t, clicks, { idleFade: baked ? 0 : (cs.idleHide ? 1.2 : 0), raw: baked })
      : { x: this.track.at(t).x, y: this.track.at(t).y, alpha: 1, press: 1 };

    const x = content.x + (pose.x - tr.left) * tr.s;
    const y = content.y + (pose.y - tr.top) * tr.s;
    const M = 90 * scale;
    if (x < content.x - M || x > content.x + content.w + M || y < content.y - M || y > content.y + content.h + M) return;

    const base0 = 30 * (cs.size || 1.15) * scale;
    // 系统光标已烧进画面时，把我们的箭头画得比它大一点，正好盖住
    const base = baked ? Math.max(base0, 40 * scale) : base0;
    const size = base * (pose.press || 1);
    const alpha = clamp(pose.alpha == null ? 1 : pose.alpha, 0, 1);
    if (alpha <= 0.01) return;
    const k = size / 30;

    ctx.save();
    ctx.globalAlpha = alpha;

    if (cs.style === 'dot') {
      const r = size * 0.34;
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 10 * scale;
      ctx.shadowOffsetY = 2 * scale;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.beginPath();
      ctx.arc(x, y, r * 0.52, 0, TAU);
      ctx.fillStyle = 'rgba(28,32,42,0.92)';
      ctx.fill();
    } else if (cs.style === 'halo') {
      const rr = size * 0.95;
      const g = ctx.createRadialGradient(x, y, rr * 0.15, x, y, rr);
      g.addColorStop(0, 'rgba(255,221,87,0.32)');
      g.addColorStop(0.55, 'rgba(255,200,60,0.16)');
      g.addColorStop(1, 'rgba(255,200,60,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, rr, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,214,90,0.9)';
      ctx.lineWidth = 2 * scale;
      ctx.beginPath();
      ctx.arc(x, y, rr * 0.46, 0, TAU);
      ctx.stroke();
    }

    // 箭头（macOS 风格，圆润收边）
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(k, k);
    ctx.beginPath();
    ctx.moveTo(0.6, 0.6);
    ctx.lineTo(0.6, 20.2);
    ctx.quadraticCurveTo(0.6, 22.2, 2.2, 20.8);
    ctx.lineTo(6.1, 16.6);
    ctx.lineTo(9.0, 23.4);
    ctx.quadraticCurveTo(9.6, 25.0, 11.2, 24.4);
    ctx.lineTo(13.4, 23.5);
    ctx.quadraticCurveTo(14.9, 22.9, 14.2, 21.3);
    ctx.lineTo(11.3, 14.6);
    ctx.lineTo(15.6, 14.4);
    ctx.quadraticCurveTo(17.8, 14.3, 16.2, 12.6);
    ctx.closePath();
    ctx.shadowColor = 'rgba(0,0,0,0.38)';
    ctx.shadowBlur = 7;
    ctx.shadowOffsetY = 1.8;
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1.45;
    ctx.strokeStyle = 'rgba(24,27,35,0.82)';
    ctx.stroke();
    ctx.restore();
    ctx.restore();

    // 点击扩散环（位置取平滑轨迹，保证与光标严格同心）
    if (cs.clickFx !== 'none' && clicks.length) {
      for (const c of clicks) {
        if (c.enabled === false) continue;
        const life = c.dur || 0.52;
        const age = t - c.t;
        if (age < 0 || age > life) continue;
        const prog = age / life;
        const cp = baked ? this.track.rawAt(c.t) : this.track.at(c.t);
        const cxp = content.x + (cp.x - tr.left) * tr.s;
        const cyp = content.y + (cp.y - tr.top) * tr.s;
        if (cxp < content.x - M || cxp > content.x + content.w + M) continue;
        if (cyp < content.y - M || cyp > content.y + content.h + M) continue;
        const e = easeOutCubic(prog);
        ctx.save();
        if (cs.clickFx === 'spot') {
          const r = lerp(base * 0.5, base * 2.2, e);
          const g = ctx.createRadialGradient(cxp, cyp, 0, cxp, cyp, r);
          g.addColorStop(0, `rgba(255,238,168,${0.55 * (1 - prog)})`);
          g.addColorStop(1, 'rgba(255,238,168,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(cxp, cyp, r, 0, TAU);
          ctx.fill();
        } else {
          const r = lerp(base * 0.42, base * 2.35, e);
          ctx.lineWidth = Math.max(1.2, 3.2 * scale * (1 - prog * 0.75));
          ctx.strokeStyle = `rgba(255,255,255,${0.9 * (1 - prog)})`;
          ctx.beginPath();
          ctx.arc(cxp, cyp, r, 0, TAU);
          ctx.stroke();
          if (prog < 0.35) {
            const k2 = prog / 0.35;
            ctx.lineWidth = Math.max(1, 2 * scale * (1 - k2));
            ctx.strokeStyle = `rgba(255,255,255,${0.5 * (1 - k2)})`;
            ctx.beginPath();
            ctx.arc(cxp, cyp, r * 0.62, 0, TAU);
            ctx.stroke();
          }
          // 点击瞬间的软光圈
          if (prog < 0.25) {
            const g = ctx.createRadialGradient(cxp, cyp, 0, cxp, cyp, base * 0.9);
            const o = 0.35 * (1 - prog / 0.25);
            g.addColorStop(0, `rgba(120,170,255,${o})`);
            g.addColorStop(1, 'rgba(120,170,255,0)');
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(cxp, cyp, base * 0.9, 0, TAU);
            ctx.fill();
          }
        }
        ctx.restore();
      }
    }
  }

  /* ------------------ 摄像头气泡 ------------------ */
  /** 计算气泡在画布上的矩形（画布像素），供绘制与拖拽命中共用 */
  getWebcamRect(project) {
    const { w: W, h: H } = this.size;
    const scale = W / 1920;
    const pad = (project.style.padding / 100) * Math.min(W, H);
    const frame = { x: pad, y: pad, w: W - pad * 2, h: H - pad * 2 };
    const cfg = project.webcam;
    const rawShape = cfg.shape || 'circle';
    const shape = rawShape === 'square' || rawShape === 'rounded' ? 'rounded' : rawShape;
    const v = this.camVideo;
    const vAspect = v && v.videoWidth ? v.videoWidth / v.videoHeight : 16 / 9;
    let bw, bh;
    if (shape === 'portrait') {
      bh = frame.h * cfg.size * 1.6;
      bw = bh * (9 / 16);
    } else if (shape === 'landscape') {
      bw = frame.w * cfg.size;
      bh = bw / vAspect;
    } else {
      bw = frame.w * cfg.size;
      bh = bw;
    }
    if (cfg.shrink && this.prevTransform) {
      const z = this.prevTransform.z || 1;
      const k = 1 / (1 + Math.max(0, z - 1) * 0.28);
      bw *= k; bh *= k;
    }
    const margin = 10 * scale;
    let cx = cfg.wx != null ? cfg.wx : 0.86;
    let cy = cfg.wy != null ? cfg.wy : 0.82;
    let x = frame.x + cx * frame.w - bw / 2;
    let y = frame.y + cy * frame.h - bh / 2;
    x = clamp(x, frame.x + margin, Math.max(frame.x + margin, frame.x + frame.w - bw - margin));
    y = clamp(y, frame.y + margin, Math.max(frame.y + margin, frame.y + frame.h - bh - margin));
    const r = shape === 'circle'
      ? Math.min(bw, bh) / 2
      : Math.min(bw, bh) * Math.min(0.45, cfg.radius != null ? cfg.radius : 0.2);
    return { x, y, w: bw, h: bh, r, frame };
  }

  drawWebcam(ctx, project, frame, content, t, scale) {
    if (!project.webcam.enabled || !project.hasWebcam || !this.camVideo) return;
    const v = this.camVideo;
    if (!v.videoWidth) return;
    const cfg = project.webcam;
    const rect = this.getWebcamRect(project);
    const { x, y, w: bw, h: bh, r } = rect;

    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 40 * scale;
    ctx.shadowOffsetY = 12 * scale;
    roundRectPath(ctx, x, y, bw, bh, r);
    ctx.fillStyle = '#000';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.save();
    roundRectPath(ctx, x, y, bw, bh, r);
    ctx.clip();
    const srcW = v.videoWidth, srcH = v.videoHeight;
    const s = Math.max(bw / srcW, bh / srcH);
    const dw = srcW * s, dh = srcH * s;
    if (cfg.mirror) {
      ctx.translate(x + bw, y);
      ctx.scale(-1, 1);
      ctx.drawImage(v, (bw - dw) / 2, (bh - dh) / 2, dw, dh);
    } else {
      ctx.drawImage(v, x + (bw - dw) / 2, y + (bh - dh) / 2, dw, dh);
    }
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = Math.max(1, 2 * scale);
    roundRectPath(ctx, x, y, bw, bh, r);
    ctx.stroke();
    ctx.restore();
  }

  /* ------------------ 字幕 ------------------ */
  drawSubtitles(ctx, project, content, t, scale) {
    const cues = project.subs.cues || [];
    const cue = cues.find((c) => t >= c.start - 0.05 && t <= c.end + 0.25);
    if (!cue) return;
    const fs = Math.max(14, project.subs.fontSize * (this.size.w / 1920));
    ctx.save();
    ctx.font = `600 ${fs}px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const maxW = content.w * 0.84;
    const words = [...cue.text];
    const lines = [];
    let line = '';
    for (const ch of words) {
      if (ctx.measureText(line + ch).width > maxW) { lines.push(line); line = ch; }
      else line += ch;
    }
    if (line) lines.push(line);
    const lh = fs * 1.4;
    const totalH = lines.length * lh;
    const baseY = project.subs.pos === 'center'
      ? content.y + content.h / 2
      : content.y + content.h - totalH - content.h * 0.06;
    const bw = Math.min(maxW, Math.max(...lines.map((l) => ctx.measureText(l).width)) + fs * 0.9);
    const bh = totalH + fs * 0.5;
    ctx.fillStyle = 'rgba(6,8,12,0.72)';
    roundRectPath(ctx, content.x + (content.w - bw) / 2, baseY - fs * 0.25, bw, bh, fs * 0.3);
    ctx.fill();
    ctx.fillStyle = '#fff';
    lines.forEach((l, i) => {
      ctx.fillText(l, content.x + content.w / 2, baseY + lh * (i + 0.5));
    });
    ctx.restore();
  }
}

