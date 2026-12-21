/* ================= 导出（实时渲染 + MediaRecorder） ================= */
import { SceneRenderer } from './scene.js';
import { outToSrc, srcToOut, outputDuration, clamp } from './core.js';

function pickMime(prefer) {
  const mp4 = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4'];
  const webm = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const cands = prefer && String(prefer).includes('mp4') ? [...mp4, ...webm] : [...webm, ...mp4];
  for (const c of cands) {
    try { if (MediaRecorder.isTypeSupported(c)) return c; } catch (e) { /* ignore */ }
  }
  return '';
}

function seekTo(video, t) {
  return new Promise((resolve) => {
    if (!video) return resolve();
    if (Math.abs(video.currentTime - t) < 0.005) return resolve();
    const done = () => { video.removeEventListener('seeked', done); resolve(); };
    video.addEventListener('seeked', done);
    video.currentTime = t;
    setTimeout(done, 600);
  });
}

export function exportTimeline({ project, segs, videos, track, size, fps = 60, bitrateMbps = 16, preferMime = '', audioTrack = null, onProgress }) {
  return new Promise(async (resolve, reject) => {
    try {
      const canvas = document.createElement('canvas');
      // 离屏画布挂到隐藏 DOM 节点，避免被合成器节流导致导出掉帧
      canvas.style.cssText = `position:fixed;left:-99999px;top:0;pointer-events:none;opacity:0;width:${size.w}px;height:${size.h}px;`;
      document.body.appendChild(canvas);
      const detachCanvas = () => { try { canvas.remove(); } catch (e) {} };
      const renderer = new SceneRenderer(canvas);
      renderer.set(size);
      renderer.video = videos.screen;
      renderer.camVideo = videos.cam;
      renderer.track = track;

      const v = videos.screen;
      const cam = videos.cam;
      const total = outputDuration(segs);
      const first = segs[0] || { start: 0 };
      const last = segs[segs.length - 1] || { end: project.duration };

      v.pause();
      if (cam) cam.pause();
      v.playbackRate = 1;
      await seekTo(v, first.start);
      if (cam) await seekTo(cam, first.start);
      renderer.render(project, first.start, {});
      // 预热两帧，避免首帧空白
      await new Promise((r) => setTimeout(r, 60));

      // 源片真实时长（避免项目时长与实际解码时长不一致导致提前/延后收尾）
      const srcDur = Number.isFinite(v.duration) ? v.duration : project.duration;
      const realEnd = Math.min(last.end, srcDur);
      try {
        const api = window.fsApi;
        if (api && api.writeLog) api.writeLog(`export:src srcDur=${srcDur.toFixed(2)} projDur=${project.duration.toFixed(2)} segs=${segs.length} total=${outputDuration(segs).toFixed(2)}`);
      } catch (e) { /* 忽略日志失败 */ }

      const stream = canvas.captureStream(fps);
      if (audioTrack && audioTrack.readyState === 'live') {
        try { stream.addTrack(audioTrack.clone()); } catch (e) { /* ignore */ }
      }

      const mime = pickMime(preferMime);
      const rec = new MediaRecorder(stream, {
        mimeType: mime || undefined,
        videoBitsPerSecond: Math.round(bitrateMbps * 1_000_000),
        audioBitsPerSecond: 192_000
      });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onerror = (e) => reject(e.error || new Error('录制出错'));

      const finished = new Promise((res) => {
        rec.onstop = () => {
          const type = (mime || 'video/webm').split(';')[0];
          res(new Blob(chunks, { type }));
        };
      });

      let raf = 0;
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        cancelAnimationFrame(raf);
        try { rec.stop(); } catch (e) { /* ignore */ }
        v.pause();
        if (cam) cam.pause();
        stream.getTracks().forEach((t) => { if (t.kind === 'video') t.stop(); });
        detachCanvas();
      };

      rec.start(1000);
      await v.play().catch(() => {});
      if (cam) cam.play().catch(() => {});

      let camOffset = 0;
      const tick = () => {
        if (stopped) return;
        const t = v.currentTime;
        if (cam && Math.abs(cam.currentTime - (t + camOffset)) > 0.25) cam.currentTime = t + camOffset;
        renderer.render(project, t, {});
        const outT = srcToOut(segs, t);
        if (onProgress) onProgress(clamp(outT / Math.max(0.001, total), 0, 1));

        // 剪切跳段
        const cur = segs.find((s) => t >= s.start - 0.08 && t <= s.end + 0.08);
        if (cur && t >= cur.end - 0.03) {
          const idx = segs.indexOf(cur);
          const next = segs[idx + 1];
          if (next) {
            v.currentTime = next.start;
            if (cam) cam.currentTime = next.start + camOffset;
          } else {
            if (onProgress) onProgress(1);
            setTimeout(stop, 220);
            return;
          }
        }
        if (t >= realEnd - 0.02 || v.ended) {
          if (onProgress) onProgress(1);
          setTimeout(stop, 220);
          return;
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);

      const blob = await finished;
      detachCanvas();
      resolve(blob);
    } catch (e) {
      reject(e);
    }
  });
}

