/* 录制悬浮控制条 */
(function () {
  const api = window.fsApi;
  const timeEl = document.getElementById('time');
  const tipEl = document.getElementById('tip');
  const stopBtn = document.getElementById('stop');
  const cancelBtn = document.getElementById('cancel');

  let startedAt = Date.now();
  let timer = null;

  const pad = (n) => String(n).padStart(2, '0');
  function fmt(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
  }
  function tick() { timeEl.textContent = fmt(Date.now() - startedAt); }

  api.onHudStart((data) => {
    if (data && data.startedAt) startedAt = data.startedAt;
    tick();
  });

  timer = setInterval(tick, 250);
  tick();

  stopBtn.addEventListener('click', () => { api.hudAction('stop'); });
  cancelBtn.addEventListener('click', () => { api.hudAction('cancel'); });

  window.addEventListener('beforeunload', () => clearInterval(timer));
})();
