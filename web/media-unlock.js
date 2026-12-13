// iPhone Safari 按「元素」解锁：每个 <audio> 第一次 play 必须在用户手势里，之后程序才能放。
// 听讲 / 有声剧点「开始听」时先等详情接口回来才 play()，网络一慢就过了手势、被拒（NotAllowedError，要点第二次）。
// 所以第一次点屏幕时，把还没有 src 的元素用一小段静音放一下再停掉。正在解锁的元素带 data-priming，
// 各播放器的 play / ended 监听见到它就跳过（别装锁屏控件、别记成听完）。
export const IS_IOS = typeof navigator !== 'undefined'
  && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
export const SILENT_MP3 = 'data:audio/mpeg;base64,//sQxAADwAABpAAAACAAADSAAAAETEFNRTQuMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVUxBTUU0LjBVVVX/+xLEKYPAAAGkAAAAIAAANIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+xDEU4PAAAGkAAAAIAAANIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7EsR9A8AAAaQAAAAgAAA0gAAABFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7EMSnA8AAAaQAAAAgAAA0gAAABFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sSxNCDwAABpAAAACAAADSAAAAEVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//sQxNYDwAABpAAAACAAADSAAAAEVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU=';

// 这一下 play / ended 是不是解锁用的静音（已经换上真音频的不算）
export function isPriming(el) {
  return Boolean(el?.dataset?.priming && (!el.getAttribute('src') || el.src === SILENT_MP3));
}

export function unlockOnFirstGesture(elements, { ios = IS_IOS, doc = globalThis.document } = {}) {
  if (!ios || !doc) return () => {};
  const pending = new Set(elements);
  const types = ['touchend', 'click'];
  const off = () => { for (const type of types) doc.removeEventListener(type, unlock, true); };
  function unlock() {
    for (const el of [...pending]) {
      pending.delete(el);
      if (el.getAttribute('src')) continue; // 已经在用（手势里直接放的那次就解锁了），不碰
      el.dataset.priming = '1';
      el.muted = true;
      el.src = SILENT_MP3;
      const done = () => {
        if (el.src === SILENT_MP3) { el.pause(); el.removeAttribute('src'); el.load(); }
        else delete el.dataset.priming; // 已经换上真音频：它的 play / ended 照常算
        el.muted = false;
        setTimeout(() => { delete el.dataset.priming; }, 500);
      };
      try { Promise.resolve(el.play()).then(done, done); } catch { done(); }
    }
    if (!pending.size) off();
  }
  for (const type of types) doc.addEventListener(type, unlock, { capture: true, passive: true });
  return off;
}
