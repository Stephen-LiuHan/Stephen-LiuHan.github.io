// カードのドラッグ / スワイプ操作（Pointer Events でマウス・タッチ共通）

export function attachSwipe(el, { onSwipe, threshold = 90 }) {
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false;

  const setTilt = () => {
    el.style.transform = `translate(${dx}px, ${dy * 0.25}px) rotate(${dx / 18}deg)`;
    el.style.setProperty('--right', Math.max(0, Math.min(1, dx / threshold)));
    el.style.setProperty('--left', Math.max(0, Math.min(1, -dx / threshold)));
  };

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('iframe, button, a, input')) return;
    dragging = true;
    startX = e.clientX; startY = e.clientY; dx = dy = 0;
    el.setPointerCapture(e.pointerId);
    el.style.transition = 'none';
  });

  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dx = e.clientX - startX;
    dy = e.clientY - startY;
    setTilt();
  });

  const end = () => {
    if (!dragging) return;
    dragging = false;
    if (Math.abs(dx) > threshold) {
      onSwipe(dx > 0 ? 'right' : 'left');
    } else {
      el.style.transition = 'transform .2s ease';
      dx = dy = 0;
      setTilt();
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

export function fling(el, dir) {
  return new Promise((resolve) => {
    const x = dir === 'right' ? 1 : dir === 'left' ? -1 : 0;
    const y = dir === 'up' ? -1 : 0;
    el.style.transition = 'transform .28s ease-in, opacity .28s ease-in';
    el.style.transform = `translate(${x * 120}vw, ${y * 100}vh) rotate(${x * 25}deg)`;
    el.style.opacity = '0';
    setTimeout(resolve, 280);
  });
}
