/* ================= 录制器 ================= */
import { inferClicks } from './core.js';

const api = window.fsApi;

function pickMime(withAudio = true) {
  const cands = withAudio
    ? [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
      ]
    : ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  for (const c of cands) {
    try { if (MediaRecorder.isTypeSupported(c)) return c; } catch (e) { /* ignore */ }
  }
  return '';
}

export class Recorder {
  constructor() {
    this.sources = [];
    this.selected = null;
    this.mics = [];
    this.onCursorBatch = null;
    this.cursorSamples = [];
    this.recording = false;
    this.t0 = 0;
  }

  async loadSources() {
    this.sources = await api.listSources();
    return this.sources;
  }

  async loadMics() {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      this.mics = devs.filter((d) => d.kind === 'audioinput');
    } catch (e) {
      this.mics = [];
    }
    return this.mics;
  }

  /* ---------------- 录制 ---------------- */
  async start({ source, micId, sysAudio, webcam, fps = 60, res = 0, crop = null }) {
    if (!source) throw new Error('请先选择一个录制画面');
    await api.selectSource(source.id);

    const displayOpts = {
      // cursor: 'never' —— 录进画面的是我们自己绘制的平滑光标，系统光标必须排除，否则双光标会错位
      video: { frameRate: fps, width: { ideal: 3840 }, height: { ideal: 2160 }, cursor: 'never' },
      audio: !!sysAudio
    };
    let displayStream;
    try {
      displayStream = await navigator.mediaDevices.getDisplayMedia(displayOpts);
    } catch (err) {
      // 回退：老式 desktopCapturer 约束
      const constraints = {
        audio: sysAudio ? { mandatory: { chromeMediaSource: 'desktop' } } : false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: source.id,
            maxFrameRate: fps
          }
        }
      };
      displayStream = await navigator.mediaDevices.getUserMedia(constraints);
    }

    const videoTrack = displayStream.getVideoTracks()[0];
    try { await videoTrack.applyConstraints({ cursor: 'never' }); } catch (e) { /* 忽略 */ }
    const settings = videoTrack.getSettings();
    // Chromium/Electron 目前多数情况下会把系统光标烧进画面（cursor = 'always'）
    const cursorBaked = settings.cursor !== 'never';
    this._cursorBaked = cursorBaked;
    console.log('[FocusShot] 采集设置 cursor =', settings.cursor, '| 画面已含系统光标 =', cursorBaked);

    // 用真实的视频帧尺寸（track settings 偶尔与实际帧不一致，会导致录制出黑边）
    const probe = document.createElement('video');
    probe.srcObject = displayStream;
    probe.muted = true;
    probe.playsInline = true;
    await probe.play().catch(() => {});
    for (let i = 0; i < 90 && (!probe.videoWidth || !probe.videoHeight); i++) {
      await new Promise((r) => setTimeout(r, 16));
    }
    const videoW = probe.videoWidth || settings.width || 1920;
    const videoH = probe.videoHeight || settings.height || 1080;
    console.log('[FocusShot] 真实帧尺寸', videoW + 'x' + videoH, '| track 声明', settings.width + 'x' + settings.height);

    /* 计算输出画幅：框选区域裁剪 + 目标清晰度缩放（在采集端一次算好，后续合成不用再裁） */
    const c = (crop && crop.w > 0.001 && crop.w < 1.001) ? crop : null;
    const cropPx = c
      ? { x: videoW * c.x, y: videoH * c.y, w: videoW * c.w, h: videoH * c.h }
      : { x: 0, y: 0, w: videoW, h: videoH };
    let outH = Math.round(cropPx.h);
    let outW = Math.round(cropPx.w);
    if (res && res > 0 && outH > res) {
      const k = res / outH;
      outH = res;
      outW = Math.round(cropPx.w * k);
    }
    outW -= outW % 2; outH -= outH % 2;
    const needCanvas = !!c || Math.abs(outH - videoH) > 1 || Math.abs(outW - videoW) > 1;

    // 音频混合：系统声音 + 麦克风
    const audioCtx = new AudioContext({ sampleRate: 48000 });
    const dest = audioCtx.createMediaStreamDestination();
    let hasAudio = false;

    const sysTracks = displayStream.getAudioTracks();
    if (sysTracks.length) {
      const src = audioCtx.createMediaStreamSource(new MediaStream([sysTracks[0]]));
      const g = audioCtx.createGain();
      g.gain.value = 0.9;
      src.connect(g).connect(dest);
      hasAudio = true;
    }

    let micStream = null;
    if (micId !== 'none') {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: micId ? { exact: micId } : undefined,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 2
          }
        });
        const src = audioCtx.createMediaStreamSource(micStream);
        const g = audioCtx.createGain();
        g.gain.value = 1.0;
        src.connect(g).connect(dest);
        hasAudio = true;
      } catch (e) {
        console.warn('[FocusShot] 麦克风不可用:', e.message);
      }
    }
    await audioCtx.resume().catch(() => {});

    const mixTracks = hasAudio ? dest.stream.getAudioTracks() : [];

    /* 需要裁剪或缩放时，走 canvas 转码输出（保证 1080P / 2K / 4K 与框选区域精确生效） */
    let outTrack = videoTrack;
    let pumpStop = null;
    if (needCanvas) {
      const vEl = probe;
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      const cstream = canvas.captureStream(fps);
      let running = true;
      const draw = () => {
        if (!running) return;
        try { ctx.drawImage(vEl, cropPx.x, cropPx.y, cropPx.w, cropPx.h, 0, 0, outW, outH); } catch (e) { /* 首帧前可能为空 */ }
      };
      const loop = () => { if (!running) return; draw(); requestAnimationFrame(loop); };
      loop();
      pumpStop = () => {
        running = false;
        try { cstream.getTracks().forEach((t) => t.stop()); } catch (e) {}
        try { vEl.pause(); vEl.srcObject = null; } catch (e) {}
      };
      outTrack = cstream.getVideoTracks()[0];
      console.log('[FocusShot] 采集输出尺寸', outW + 'x' + outH, '源', videoW + 'x' + videoH);
    } else {
      try { probe.pause(); probe.srcObject = null; } catch (e) {}
    }

    const recordStream = new MediaStream([outTrack, ...mixTracks]);

    // 摄像头
    let camStream = null, camRecorder = null, camChunks = [];
    if (webcam) {
      try {
        camStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: 30 }
        });
        const camMime = pickMime(false);
        camRecorder = new MediaRecorder(camStream, {
          mimeType: camMime || undefined,
          videoBitsPerSecond: 4_000_000
        });
        camRecorder.ondataavailable = (e) => { if (e.data.size) camChunks.push(e.data); };
        camRecorder.start(1000);
      } catch (e) {
        console.warn('[FocusShot] 摄像头不可用:', e.message);
        camStream = null; camRecorder = null;
      }
    }

    const mime = pickMime(true);
    const chunks = [];
    const bitrate = outH <= 1080 ? 10_000_000 : outH <= 1440 ? 18_000_000 : 28_000_000;
    const recorder = new MediaRecorder(recordStream, {
      mimeType: mime || undefined,
      videoBitsPerSecond: bitrate,
      audioBitsPerSecond: 192_000
    });
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

    // 光标采样（统一换算到输出画幅坐标）
    this.cursorSamples = [];
    const bounds = source.displayBounds || { x: 0, y: 0, width: videoW, height: videoH };
    const kx = videoW / bounds.width;
    const ky = videoH / bounds.height;
    const sx = outW / cropPx.w;
    const sy = outH / cropPx.h;
    this.unsubCursor = api.onCursorSamples((batch) => {
      for (const s of batch) {
        this.cursorSamples.push({
          t: s.t,
          x: ((s.x - bounds.x) * kx - cropPx.x) * sx,
          y: ((s.y - bounds.y) * ky - cropPx.y) * sy
        });
      }
      if (this.onCursorBatch) this.onCursorBatch(this.cursorSamples.length);
    });
    await api.startCursor();

    this.t0 = performance.now();
    this.recording = true;
    recorder.start(1000);

    this._active = { recorder, chunks, camRecorder, camChunks, displayStream, micStream, camStream, audioCtx, videoW: outW, videoH: outH, mime, pumpStop };

    return { width: outW, height: outH, mime, cursorBaked };
  }

  elapsed() {
    return this.recording ? (performance.now() - this.t0) / 1000 : 0;
  }

  async stop() {
    const a = this._active;
    if (!a) return null;
    const duration = (performance.now() - this.t0) / 1000;
    this.recording = false;

    const finish = (rec, chunks) => new Promise((resolve) => {
      if (!rec || rec.state === 'inactive') return resolve(chunks);
      rec.onstop = () => resolve(chunks);
      try { rec.stop(); } catch (e) { resolve(chunks); }
    });

    const [screenChunks, camChunks] = await Promise.all([
      finish(a.recorder, a.chunks),
      finish(a.camRecorder, a.camChunks)
    ]);

    await api.stopCursor();
    if (this.unsubCursor) { this.unsubCursor(); this.unsubCursor = null; }

    if (a.pumpStop) { try { a.pumpStop(); } catch (e) {} }
    a.displayStream.getTracks().forEach((t) => t.stop());
    if (a.micStream) a.micStream.getTracks().forEach((t) => t.stop());
    if (a.camStream) a.camStream.getTracks().forEach((t) => t.stop());
    a.audioCtx.close().catch(() => {});

    const screenBlob = new Blob(screenChunks, { type: (a.mime || 'video/webm').split(';')[0] });
    const camBlob = camChunks.length
      ? new Blob(camChunks, { type: camChunks[0].type || 'video/webm' })
      : null;

    this._active = null;

    return {
      screenBlob,
      camBlob,
      cursor: this.cursorSamples,
      duration,
      width: a.videoW,
      height: a.videoH,
      mime: a.mime,
      cursorBaked: this._cursorBaked === true
    };
  }

  cancel() {
    const a = this._active;
    if (!a) return;
    this.recording = false;
    try { a.recorder.stop(); } catch (e) {}
    try { a.camRecorder && a.camRecorder.stop(); } catch (e) {}
    api.stopCursor();
    if (this.unsubCursor) { this.unsubCursor(); this.unsubCursor = null; }
    a.displayStream.getTracks().forEach((t) => t.stop());
    if (a.micStream) a.micStream.getTracks().forEach((t) => t.stop());
    if (a.camStream) a.camStream.getTracks().forEach((t) => t.stop());
    a.audioCtx.close().catch(() => {});
    this._active = null;
  }
}

/* 由光标数据推断点击标记（录制结束即可给出） */
export function clicksFromCursor(cursor, w, h) {
  return inferClicks({ cursor, width: w, height: h, duration: 0 });
}
