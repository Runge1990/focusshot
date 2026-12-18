/* 录制区域框选浮层逻辑 */
(function () {
  const api = window.fsApi;
  const shot = document.getElementById('shot');
  const dim = document.getElementById('dim');
  const selEl = document.getElementById('sel');
  const bar = document.getElementById('bar');
  const sizeEl = document.getElementById('size');
  const okBtn = document.getElementById('ok');
  const fullBtn = document.getElementById('full');
  const cancelBtn = document.getElementById('cancel');
  const hint = document.getElementById('hint');

  let bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  let drag = null;
  let rect = null; // {x,y,w,h} CSS px == DIP
  let done = false;

  api.onOverlayInit((data) => {
    if (data && data.bounds) bounds = data.bounds;
    if (data && data.snapshot) shot.src = data.snapshot;
  });

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function paint() {
    if (!rect) {
      selEl.style.display = 'none';
      dim.style.display = 'block';
      bar.style.display = 'none';
      okBtn.disabled = true;
      sizeEl.textContent = '—';
      return;
    }
    selEl.style.display = 'block';
    dim.style.display = 'none';
    bar.style.display = 'flex';
    selEl.style.left = rect.x + 'px';
    selEl.style.top = rect.y + 'px';
    selEl.style.width = rect.w + 'px';
    selEl.style.height = rect.h + 'px';
    sizeEl.textContent = `${Math.round(rect.w)} × ${Math.round(rect.h)}`;
    const badge = document.getElementById('badge');
    if (badge) badge.textContent = `${Math.round(rect.w)} × ${Math.round(rect.h)}`;
    okBtn.disabled = rect.w < 40 || rect.h < 40;
    bar.style.bottom = (rect.y + rect.h + 16 + 56 > window.innerHeight) ? '46px' : Math.max(12, rect.y + rect.h + 16) + 'px';
  }

  function finish(result) {
    if (done) return;
    done = true;
    api.overlayDone(result);
  }

  document.addEventListener('pointerdown', (e) => {
    const t = e.target;
    if (t && t.closest && (t.closest('#bar') || t.closest('#hint'))) return;
    drag = { sx: e.clientX, sy: e.clientY };
    rect = { x: e.clientX, y: e.clientY, w: 0, h: 0 };
    hint.style.display = 'none';
    paint();
    document.setPointerCapture?.(e.pointerId);
  });

  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const x = Math.min(drag.sx, e.clientX);
    const y = Math.min(drag.sy, e.clientY);
    const w = Math.abs(e.clientX - drag.sx);
    const h = Math.abs(e.clientY - drag.sy);
    rect = {
      x: clamp(x, 0, window.innerWidth),
      y: clamp(y, 0, window.innerHeight),
      w: Math.min(w, window.innerWidth - x),
      h: Math.min(h, window.innerHeight - y)
    };
    paint();
  });

  document.addEventListener('pointerup', () => {
    if (!drag) return;
    drag = null;
    if (rect && (rect.w < 40 || rect.h < 40)) { rect = null; hint.style.display = 'block'; paint(); }
  });

  okBtn.addEventListener('click', () => {
    if (!rect) return;
    finish({ rect: { ...rect }, displayBounds: bounds });
  });

  fullBtn.addEventListener('click', () => {
    finish({ rect: { x: 0, y: 0, w: bounds.width, h: bounds.height }, displayBounds: bounds });
  });

  cancelBtn.addEventListener('click', () => finish(null));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { finish(null); }
    else if (e.key === 'Enter') {
      finish({ rect: { x: 0, y: 0, w: bounds.width, h: bounds.height }, displayBounds: bounds });
    }
  });

  window.addEventListener('blur', () => { /* 失焦不自动取消，避免误触 */ });
  paint();
})();
