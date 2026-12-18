/* ================= 音频工具 / AI 字幕 / 静音检测 ================= */

/** 解码任意视频/音频 Blob 的音轨，重采样为 16k 单声道 WAV */
export async function blobToWav(blob) {
  const buf = await blob.arrayBuffer();
  const ctx = new AudioContext();
  let audio;
  try {
    audio = await ctx.decodeAudioData(buf.slice(0));
  } finally {
    ctx.close().catch(() => {});
  }
  const srcRate = audio.sampleRate;
  const target = 16000;
  const chCount = audio.numberOfChannels;
  const len = Math.floor(audio.duration * target);
  const out = new Float32Array(len);
  const chans = [];
  for (let c = 0; c < chCount; c++) chans.push(audio.getChannelData(c));
  const ratio = srcRate / target;
  for (let i = 0; i < len; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, audio.length - 1);
    const k = pos - i0;
    let s = 0;
    for (let c = 0; c < chCount; c++) {
      s += chans[c][i0] * (1 - k) + chans[c][i1] * k;
    }
    out[i] = s / chCount;
  }
  return encodeWav(out, target);
}

function encodeWav(samples, rate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/* ---------------- AI 字幕 ---------------- */
export async function transcribeAudio(wavBlob, cfg) {
  const url = `${cfg.baseUrl.replace(/\/$/, '')}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', wavBlob, 'audio.wav');
  form.append('model', cfg.model || 'whisper-1');
  form.append('response_format', 'verbose_json');
  form.append('language', 'zh');

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body: form
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`${res.status} ${t.slice(0, 160)}`);
  }
  const data = await res.json();

  if (Array.isArray(data.segments) && data.segments.length) {
    return data.segments.map((s) => ({
      start: s.start ?? 0,
      end: s.end ?? (s.start || 0) + 2,
      text: String(s.text || '').trim()
    })).filter((c) => c.text);
  }

  const text = (data.text || '').trim();
  if (!text) throw new Error('接口没有返回文本');
  // 无时间轴时按标点切句，按字数比例分配时间
  const parts = text.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean);
  const totalChars = parts.reduce((a, s) => a + s.length, 0) || 1;
  const totalDur = data.duration || (wavBlob.size / 32000);
  let cur = 0;
  return parts.map((p) => {
    const d = (p.length / totalChars) * totalDur;
    const cue = { start: cur, end: cur + d, text: p };
    cur += d;
    return cue;
  });
}

/* ---------------- 静音检测 ---------------- */
export async function detectSilences(blob, { thresholdDb = -42, minDur = 0.38 } = {}) {
  const buf = await blob.arrayBuffer();
  const ctx = new AudioContext();
  let audio;
  try {
    audio = await ctx.decodeAudioData(buf.slice(0));
  } finally {
    ctx.close().catch(() => {});
  }
  const rate = audio.sampleRate;
  const ch = audio.getChannelData(0);
  const win = Math.floor(rate * 0.05);
  const frames = Math.floor(ch.length / win);
  const rms = new Float32Array(frames);
  let peak = 0;
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let j = 0; j < win; j++) {
      const s = ch[i * win + j];
      sum += s * s;
    }
    const r = Math.sqrt(sum / win);
    rms[i] = r;
    if (r > peak) peak = r;
  }
  const fixed = Math.pow(10, thresholdDb / 20);
  const th = Math.max(fixed, peak * 0.035);
  const ranges = [];
  let start = -1;
  for (let i = 0; i < frames; i++) {
    const silent = rms[i] < th;
    if (silent && start < 0) start = i;
    if ((!silent || i === frames - 1) && start >= 0) {
      const s = start * 0.05;
      const e = i * 0.05;
      if (e - s >= minDur) ranges.push({ start: s, end: e });
      start = -1;
    }
  }
  // 保留头尾的一点呼吸空间
  return ranges.map((r) => ({
    start: Math.max(0, r.start + 0.06),
    end: Math.max(0, r.end - 0.06)
  })).filter((r) => r.end - r.start > 0.2);
}
