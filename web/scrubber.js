// 可复用的触摸 / 鼠标进度条控制器（听讲与听歌主页共用）：
// - 条上任意位置按下开始，按下不跳，横向位移 >= 6px 才进拖动，拖动期间只预览、松手才跳（只存一次进度）
// - 竖划起手（|dy| > |dx|）立即放手交还给页面滚动，配合 CSS touch-action: pan-y 防止误触跳转
// - 精细调：拖动后手指竖向偏离进度条越远，移动越慢（0.5× / 0.25×）；偏出容错区（>= 240px）或系统打断则取消不跳
// - 章节吸附（±1.5 秒）与无障碍键盘控制（左右键 ±5 秒，Shift ±15 秒，Home / End）

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// 隔了一段时间再回来续播，自动往回退 10 秒让耳朵接上语境；刚暂停再播则留在原位（听讲与有声剧共用）。
export function computeResumePosition(positionSec, updatedAt, {
  now = Date.now(),
  thresholdMs = 180_000,
  rewindSec = 10,
  minPosSec = 15,
  durationSec = 0,
} = {}) {
  const pos = Math.max(0, Number(positionSec) || 0);
  if (pos < minPosSec) return pos;
  const clamped = durationSec > 0 ? Math.min(pos, Math.max(0, durationSec - 2)) : pos;
  const ts = typeof updatedAt === 'number' ? updatedAt : Date.parse(String(updatedAt || ''));
  const stale = !Number.isFinite(ts) || ts <= 0 || (now - ts) >= thresholdMs;
  if (!stale) return clamped;
  return Math.max(0, Math.round((clamped - rewindSec) * 10) / 10);
}

export function computeScrubSpeed(absDy, { fineScrub = true, cancelDistancePx = 240 } = {}) {
  if (absDy >= cancelDistancePx) {
    return { speed: 0, precision: 'cancel', cancelled: true };
  }
  if (!fineScrub) {
    return { speed: 1, precision: 'normal', cancelled: false };
  }
  if (absDy >= 110) {
    return { speed: 0.25, precision: 'quarter', cancelled: false };
  }
  if (absDy >= 48) {
    return { speed: 0.5, precision: 'half', cancelled: false };
  }
  return { speed: 1, precision: 'normal', cancelled: false };
}

export function snapToChapter(sec, chapters, { snapSec = 1.5, allowSnap = true } = {}) {
  if (!allowSnap || !Array.isArray(chapters) || !chapters.length || !(snapSec > 0)) {
    return { sec, snapped: false, chapter: null };
  }
  let best = null;
  let bestDist = Infinity;
  for (const ch of chapters) {
    const start = Number(ch?.startSec);
    if (!Number.isFinite(start) || start <= 0) continue;
    const dist = Math.abs(sec - start);
    if (dist <= snapSec && dist < bestDist) {
      bestDist = dist;
      best = ch;
    }
  }
  if (!best) return { sec, snapped: false, chapter: null };
  return { sec: Number(best.startSec), snapped: true, chapter: best };
}

export function computeScrubStep({
  rawSec,
  clientX,
  lastX,
  startY,
  clientY,
  trackLeft,
  trackWidth,
  duration,
  fineActive = false,
  fineScrub = true,
  cancelDistancePx = 240,
  chapters = [],
  snapSec = 1.5,
}) {
  const dur = Math.max(0, Number(duration) || 0);
  const width = Math.max(1, Number(trackWidth) || 1);
  const absDy = Math.abs((Number(clientY) || 0) - (Number(startY) || 0));
  const band = computeScrubSpeed(absDy, { fineScrub, cancelDistancePx });

  if (band.cancelled) {
    const safeSec = clamp(Number(rawSec) || 0, 0, dur);
    return {
      rawSec: safeSec,
      sec: safeSec,
      frac: dur > 0 ? safeSec / dur : 0,
      fineActive,
      speed: 0,
      precision: 'cancel',
      cancelled: true,
      snapped: false,
      chapter: null,
    };
  }

  const nextFineActive = Boolean(fineActive || (fineScrub && band.speed < 1));
  let nextRawSec;
  if (!nextFineActive) {
    const frac = clamp(((Number(clientX) || 0) - trackLeft) / width, 0, 1);
    nextRawSec = frac * dur;
  } else {
    const deltaX = (Number(clientX) || 0) - (Number(lastX) || 0);
    const deltaSec = (deltaX / width) * dur * band.speed;
    nextRawSec = clamp((Number(rawSec) || 0) + deltaSec, 0, dur);
  }

  const snappedRes = snapToChapter(nextRawSec, chapters, {
    snapSec,
    allowSnap: band.speed >= 0.5,
  });
  const finalSec = clamp(snappedRes.sec, 0, dur);
  return {
    rawSec: nextRawSec,
    sec: finalSec,
    frac: dur > 0 ? finalSec / dur : 0,
    fineActive: nextFineActive,
    speed: band.speed,
    precision: band.precision,
    cancelled: false,
    snapped: snappedRes.snapped,
    chapter: snappedRes.chapter,
  };
}

export function attachScrubber(barEl, {
  getDuration,
  getCurrentTime,
  getChapters = () => [],
  canSeek = () => true,
  trackSelector = '',
  tapThresholdPx = 6,
  fineScrub = true,
  cancelDistancePx = 240,
  snapSec = 1.5,
  keyStepSec = 5,
  onScrubStart = () => {},
  onScrubMove = () => {},
  onScrubEnd = () => {},
  onCommit = () => {},
} = {}) {
  if (!barEl) {
    return { isScrubbing: () => false, syncAria: () => {}, destroy: () => {} };
  }

  let state = 'idle'; // 'idle' | 'pending' | 'scrubbing'
  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let downSec = 0;
  let rawSec = 0;
  let previewSec = 0;
  let fineActive = false;
  let cancelled = false;
  let captured = false;
  let rect = null;
  let duration = 0;

  function measureTrack() {
    const target = (trackSelector && barEl.querySelector(trackSelector)) || barEl;
    return target.getBoundingClientRect();
  }

  function detachWindow() {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
  }

  function releaseCapture() {
    if (captured && activePointerId !== null) {
      try { barEl.releasePointerCapture?.(activePointerId); } catch { /* ignore */ }
    }
    captured = false;
  }

  function reset() {
    releaseCapture();
    detachWindow();
    state = 'idle';
    activePointerId = null;
    fineActive = false;
    cancelled = false;
    rect = null;
  }

  function onPointerDown(ev) {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (state !== 'idle') return;
    if (!canSeek()) return;
    const dur = Number(getDuration?.()) || 0;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const r = measureTrack();
    if (!r.width) return;

    rect = r;
    duration = dur;
    activePointerId = ev.pointerId;
    startX = ev.clientX;
    startY = ev.clientY;
    lastX = ev.clientX;
    downSec = clamp((ev.clientX - r.left) / r.width, 0, 1) * dur;
    rawSec = downSec;
    previewSec = downSec;
    fineActive = false;
    cancelled = false;
    state = 'pending';

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  }

  function onPointerMove(ev) {
    if (ev.pointerId !== activePointerId) return;
    if (state === 'pending') {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (Math.hypot(dx, dy) < tapThresholdPx) return;
      // 竖向起手：直接让位给页面滚动，绝不误触跳进度
      if (Math.abs(dy) > Math.abs(dx)) {
        reset();
        return;
      }
      state = 'scrubbing';
      rect = measureTrack();
      try {
        barEl.setPointerCapture?.(ev.pointerId);
        captured = true;
      } catch { /* ignore */ }
      const step = computeScrubStep({
        rawSec,
        clientX: ev.clientX,
        lastX,
        startY,
        clientY: ev.clientY,
        trackLeft: rect.left,
        trackWidth: rect.width,
        duration,
        fineActive,
        fineScrub,
        cancelDistancePx,
        chapters: getChapters?.() || [],
        snapSec,
      });
      rawSec = step.rawSec;
      previewSec = step.sec;
      fineActive = step.fineActive;
      cancelled = step.cancelled;
      lastX = ev.clientX;
      onScrubStart(step);
      onScrubMove(step);
      return;
    }

    if (state === 'scrubbing') {
      const step = computeScrubStep({
        rawSec,
        clientX: ev.clientX,
        lastX,
        startY,
        clientY: ev.clientY,
        trackLeft: rect.left,
        trackWidth: rect.width,
        duration,
        fineActive,
        fineScrub,
        cancelDistancePx,
        chapters: getChapters?.() || [],
        snapSec,
      });
      rawSec = step.rawSec;
      previewSec = step.sec;
      fineActive = step.fineActive;
      cancelled = step.cancelled;
      lastX = ev.clientX;
      onScrubMove(step);
    }
  }

  function onPointerUp(ev) {
    if (ev.pointerId !== activePointerId) return;
    const prevState = state;
    const wasCancelled = cancelled;
    const targetSec = prevState === 'pending' ? downSec : previewSec;
    const dur = duration;
    reset();

    if (prevState === 'pending') {
      onCommit(targetSec);
      return;
    }
    if (prevState === 'scrubbing') {
      const cur = Number(getCurrentTime?.()) || 0;
      if (wasCancelled) {
        onScrubEnd({ committed: false, sec: cur, frac: dur > 0 ? cur / dur : 0 });
      } else {
        onScrubEnd({ committed: true, sec: targetSec, frac: dur > 0 ? targetSec / dur : 0 });
        onCommit(targetSec);
      }
    }
  }

  function onPointerCancel(ev) {
    if (ev.pointerId !== activePointerId) return;
    const wasScrubbing = state === 'scrubbing';
    const dur = duration;
    reset();
    if (wasScrubbing) {
      const cur = Number(getCurrentTime?.()) || 0;
      onScrubEnd({ committed: false, sec: cur, frac: dur > 0 ? cur / dur : 0 });
    }
  }

  function onKeyDown(ev) {
    if (!canSeek()) return;
    const dur = Number(getDuration?.()) || 0;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const cur = Number(getCurrentTime?.()) || 0;
    const step = ev.shiftKey ? keyStepSec * 3 : keyStepSec;
    let next = null;
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') next = Math.max(0, cur - step);
    else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') next = Math.min(dur, cur + step);
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = dur;
    if (next === null) return;
    ev.preventDefault();
    onCommit(next);
  }

  barEl.addEventListener('pointerdown', onPointerDown);
  barEl.addEventListener('keydown', onKeyDown);

  function syncAria(sec, dur, valueText = '') {
    const maxVal = Math.max(0, Math.round(Number(dur) || 0));
    const nowVal = clamp(Math.round(Number(sec) || 0), 0, maxVal);
    barEl.setAttribute('aria-valuemin', '0');
    barEl.setAttribute('aria-valuemax', String(maxVal));
    barEl.setAttribute('aria-valuenow', String(nowVal));
    if (valueText) barEl.setAttribute('aria-valuetext', valueText);
  }

  return {
    isScrubbing: () => state === 'scrubbing',
    syncAria,
    destroy() {
      reset();
      barEl.removeEventListener('pointerdown', onPointerDown);
      barEl.removeEventListener('keydown', onKeyDown);
    },
  };
}
