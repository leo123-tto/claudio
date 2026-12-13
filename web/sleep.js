// 统一睡眠定时（音乐 / 听讲 / 有声剧共用一个底部小抽屉，跟着「正在响的那一路」走）。
// 规则 5：到点停的是正在响的那一路；中途换了一路在响，定时跟过去（剩余时间不变；「放完这首 / 本期结束 / 本章结束」按新那一路的结束）。
// 电台保留最后 5 分钟银幕压暗放慢、到点整页淡到全黑与个人版 POST /api/sleep。

export const SLEEP_CHOICES = [15, 30, 45, 60];
export const SLEEP_STORE_KEY = 'claudio-sleep';

export function normalizeSource(src) {
  return src === 'talk' || src === 'drama' ? src : 'music';
}

export function resolveActiveSource({
  tab = 'music',
  musicPlaying = false,
  talkPlaying = false,
  dramaPlaying = false,
  lastSounding = '',
} = {}) {
  const playing = [];
  if (musicPlaying) playing.push('music');
  if (talkPlaying) playing.push('talk');
  if (dramaPlaying) playing.push('drama');
  if (playing.length === 1) return playing[0];
  if (playing.length > 1) {
    if (lastSounding && playing.includes(lastSounding)) return lastSounding;
    const normTab = normalizeSource(tab);
    if (playing.includes(normTab)) return normTab;
    return playing[0];
  }
  return normalizeSource(tab);
}

export function endOptionLabel(source) {
  const src = normalizeSource(source);
  if (src === 'talk') return '本期结束';
  if (src === 'drama') return '本章结束';
  return '放完这首';
}

export function buildSleepOptions(state = { mode: 'off', preset: null }, source = 'music') {
  const mode = state?.mode || 'off';
  const preset = Number(state?.preset) || null;
  const opts = SLEEP_CHOICES.map((minutes) => ({
    value: String(minutes),
    kind: 'timer',
    minutes,
    label: `${minutes} 分钟`,
    selected: mode === 'timer' && preset === minutes,
  }));
  opts.push({
    value: 'end',
    kind: 'end',
    label: endOptionLabel(source),
    selected: mode === 'end',
  });
  opts.push({
    value: 'off',
    kind: 'off',
    label: '关闭定时',
    selected: false,
  });
  return opts;
}

export function computeSleepBadge(state = { mode: 'off', endAt: 0 }, source = 'music', now = Date.now()) {
  if (state?.mode === 'timer' && Number(state.endAt) > now) {
    const msLeft = Number(state.endAt) - now;
    const rem = Math.max(1, Math.ceil(msLeft / 60_000));
    return {
      active: true,
      badge: String(rem),
      remainingMin: rem,
      msLeft,
      title: `睡眠定时 · 剩 ${rem} 分钟`,
      standaloneText: `${rem}分`,
    };
  }
  if (state?.mode === 'end') {
    const endLabel = endOptionLabel(source);
    return {
      active: true,
      badge: '●',
      remainingMin: null,
      msLeft: Infinity,
      title: `睡眠定时 · ${endLabel}`,
      standaloneText: endLabel === '本章结束' ? '本章完' : endLabel,
    };
  }
  return {
    active: false,
    badge: '',
    remainingMin: null,
    msLeft: null,
    title: '睡眠定时',
    standaloneText: '定时',
  };
}

export function parseStoredSleep(raw, now = Date.now()) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object') {
      const endAt = Number(parsed.endAt);
      if (Number.isFinite(endAt) && endAt > now + 1000) {
        const p = Number(parsed.preset);
        return {
          mode: 'timer',
          endAt,
          preset: SLEEP_CHOICES.includes(p) ? p : null,
        };
      }
      return null;
    }
  } catch { /* 兼容旧版只存数字时间戳 */ }
  const legacy = Number(str);
  if (Number.isFinite(legacy) && legacy > now + 1000) {
    return { mode: 'timer', endAt: legacy, preset: null };
  }
  return null;
}

export function serializeStoredSleep(state) {
  if (state?.mode === 'timer' && Number(state.endAt) > 0) {
    return JSON.stringify({
      endAt: Number(state.endAt),
      preset: SLEEP_CHOICES.includes(Number(state.preset)) ? Number(state.preset) : null,
    });
  }
  return null;
}

export function initSleep({
  mode = 'personal',
  doc = document,
  win = window,
  now = () => Date.now(),
  storage = null,
  getTab = null,
  getMusic = () => globalThis.claudioMusic || null,
  getPodcast = () => globalThis.claudioPodcast || null,
  getDrama = () => globalThis.claudioDrama || null,
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const sleepBtn = $('sleepBtn');
  const sleepBadge = $('sleepBadge');
  const backdrop = $('sleepBackdrop');
  const veil = $('sleepVeil');
  const optsRoot = $('sleepOpts');
  if (!backdrop || !optsRoot) return null;

  const store = storage || (() => {
    try { return win.localStorage; } catch { return null; }
  })();

  let state = { mode: 'off', endAt: 0, preset: null };
  let lastSounding = '';
  let lastSyncedSource = '';
  let lastDrawerSig = '';
  let drawerOpen = false;
  let expireTimer = null;
  let tickInterval = null;

  function currentTab() {
    if (typeof getTab === 'function') return normalizeSource(getTab());
    const tab = globalThis.claudioShell?.getTab?.() || doc.body?.dataset?.tab;
    if (tab) return normalizeSource(tab);
    return (doc.body?.classList?.contains('mode-drama-only') || doc.body?.classList?.contains('drama-only')) ? 'drama' : 'music';
  }

  function playingFlags() {
    const music = getMusic();
    const pod = getPodcast();
    const drama = getDrama();
    return {
      musicPlaying: Boolean(music?.isPlaying ? music.isPlaying() : doc.body?.classList?.contains('playing')),
      talkPlaying: Boolean(pod?.isPlaying ? pod.isPlaying() : doc.body?.classList?.contains('podcast-playing')),
      dramaPlaying: Boolean(drama?.isPlaying ? drama.isPlaying() : doc.body?.classList?.contains('drama-playing')),
    };
  }

  function activeSource() {
    return resolveActiveSource({ tab: currentTab(), ...playingFlags(), lastSounding });
  }

  function soundingSource() {
    const flags = playingFlags();
    if (!flags.musicPlaying && !flags.talkPlaying && !flags.dramaPlaying) return null;
    return resolveActiveSource({ tab: currentTab(), ...flags, lastSounding });
  }

  function saveState() {
    if (!store) return;
    try {
      const serialized = serializeStoredSleep(state);
      if (serialized) store.setItem(SLEEP_STORE_KEY, serialized);
      else store.removeItem(SLEEP_STORE_KEY);
    } catch { /* 无痕模式等不落盘 */ }
  }

  function paintControls() {
    const src = activeSource();
    const info = computeSleepBadge(state, src, now());
    if (sleepBtn) {
      sleepBtn.classList.toggle('sleep-on', info.active);
      sleepBtn.title = info.title;
      sleepBtn.setAttribute('aria-label', info.title);
    }
    if (sleepBadge) {
      sleepBadge.textContent = info.badge;
    }
    const standaloneBtn = doc.getElementById('dramaSleepBtn');
    if (standaloneBtn) {
      standaloneBtn.textContent = info.standaloneText;
      standaloneBtn.classList.toggle('active', info.active);
      standaloneBtn.setAttribute('aria-label', info.title);
    }
    return { src, info };
  }

  function syncEngines({ rearm = false } = {}) {
    const { src, info } = paintControls();
    lastSyncedSource = src;
    const music = getMusic();
    music?.setAfterTrack?.(state.mode === 'end' && src === 'music');
    if (state.mode === 'timer') {
      music?.setSleepCinema?.(info.msLeft ?? 0);
    } else if (state.mode === 'end') {
      music?.setSleepCinema?.(Infinity);
    } else if (!rearm) {
      music?.setSleepCinema?.(null);
    }
    if (drawerOpen) renderDrawer();
  }

  function announceStatus(src, text) {
    if (!text) return;
    if (src === 'talk') getPodcast()?.controller?.setStatus?.(text);
    else if (src === 'drama') getDrama()?.controller?.setStatus?.(text);
    else getMusic()?.setStatus?.(text);
  }

  function clear({ rearm = false, announce = false } = {}) {
    const wasActive = state.mode !== 'off';
    const src = activeSource();
    state = { mode: 'off', endAt: 0, preset: null };
    clearTimeout(expireTimer);
    expireTimer = null;
    clearInterval(tickInterval);
    tickInterval = null;
    saveState();
    syncEngines({ rearm });
    if (announce && wasActive) announceStatus(src, '已取消睡眠定时');
  }

  function armUntil(endAt, preset = null, { userAction = false } = {}) {
    clear({ rearm: true });
    state = { mode: 'timer', endAt, preset };
    saveState();
    const delay = Math.max(0, endAt - now());
    expireTimer = setTimeout(() => { checkDue(); }, delay);
    tickInterval = setInterval(() => {
      if (!checkDue()) syncEngines({ rearm: true });
    }, 30_000);
    syncEngines({ rearm: true });
    if (userAction && preset) {
      const src = activeSource();
      announceStatus(src, `${preset} 分钟后停`);
      if (mode === 'personal' && src === 'music' && !soundingSource()) {
        getMusic()?.ensureStartedForSleep?.();
      }
    }
  }

  function armMinutes(min) {
    const m = Number(min);
    if (!(m > 0)) return;
    armUntil(now() + m * 60_000, SLEEP_CHOICES.includes(m) ? m : null, { userAction: true });
  }

  function armEnd() {
    clear({ rearm: true });
    state = { mode: 'end', endAt: 0, preset: null };
    saveState();
    syncEngines({ rearm: true });
    const src = activeSource();
    if (src === 'talk') announceStatus('talk', '本期结束后暂停');
    else if (src === 'drama') announceStatus('drama', '本章结束后暂停');
    else announceStatus('music', '放完这首就停');
  }

  function checkDue() {
    if (state.mode !== 'timer' || now() < state.endAt) return false;
    const sounding = soundingSource();
    if (sounding === 'talk') {
      clear();
      getPodcast()?.controller?.pause?.();
      getPodcast()?.controller?.setStatus?.('定时已到，已暂停');
      if (mode === 'personal') getMusic()?.sleepDormant?.();
    } else if (sounding === 'drama') {
      clear();
      getDrama()?.controller?.pause?.();
      getDrama()?.controller?.setStatus?.('定时已到，已暂停');
      if (mode === 'personal') getMusic()?.sleepDormant?.();
    } else if (sounding === 'music') {
      const music = getMusic();
      if (music?.sleepStop) {
        music.sleepStop();
        if (state.mode !== 'off') clear();
      } else {
        clear();
      }
    } else {
      clear();
      if (mode === 'personal') getMusic()?.sleepDormant?.();
    }
    return true;
  }

  function onSourceEnded(source) {
    if (state.mode !== 'end') return false;
    const src = normalizeSource(source);
    if (src === 'music') {
      const music = getMusic();
      if (music?.sleepStop) music.sleepStop(300);
      if (state.mode !== 'off') clear();
      return true;
    }
    if (src === 'talk') {
      clear();
      getPodcast()?.controller?.setStatus?.('本期已播完，晚安');
      if (mode === 'personal') getMusic()?.sleepDormant?.();
      return true;
    }
    if (src === 'drama') {
      clear();
      getDrama()?.controller?.setStatus?.('本章已播完，晚安');
      if (mode === 'personal') getMusic()?.sleepDormant?.();
      return true;
    }
    return false;
  }

  function renderDrawer({ force = false } = {}) {
    const src = activeSource();
    const sig = `${state.mode}|${state.preset ?? ''}|${src}`;
    if (!force && sig === lastDrawerSig) return;
    lastDrawerSig = sig;
    const opts = buildSleepOptions(state, src);
    const nodes = opts.map((opt) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = `sleep-opt${opt.selected ? ' selected' : ''}${opt.kind === 'off' ? ' off' : ''}`;
      button.dataset.sleepValue = opt.value;
      button.setAttribute('aria-pressed', String(Boolean(opt.selected)));
      button.textContent = opt.label;
      button.addEventListener('click', () => {
        closeDrawer();
        if (opt.kind === 'timer') armMinutes(opt.minutes);
        else if (opt.kind === 'end') armEnd();
        else clear({ announce: true });
      });
      return button;
    });
    optsRoot.replaceChildren(...nodes);
  }

  function openDrawer() {
    drawerOpen = true;
    renderDrawer({ force: true });
    backdrop.classList.remove('hidden');
    backdrop.setAttribute('aria-hidden', 'false');
    getMusic()?.onSleepDrawerToggle?.(true);
    const selected = optsRoot.querySelector?.('.sleep-opt.selected') || optsRoot.querySelector?.('.sleep-opt');
    selected?.focus?.();
  }

  function closeDrawer() {
    if (!drawerOpen) return;
    drawerOpen = false;
    lastDrawerSig = '';
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
    getMusic()?.onSleepDrawerToggle?.(false);
  }

  function toggleDrawer() {
    if (drawerOpen) closeDrawer();
    else openDrawer();
  }

  sleepBtn?.addEventListener('click', (event) => {
    event?.stopPropagation?.();
    toggleDrawer();
  });
  veil?.addEventListener('click', () => closeDrawer());
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeDrawer();
  });

  const onKeyDown = (event) => {
    if (!drawerOpen || event.defaultPrevented || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation?.();
    closeDrawer();
  };
  doc.addEventListener('keydown', onKeyDown, true);

  const onDjPlay = () => { lastSounding = 'music'; syncEngines({ rearm: true }); };
  const onPodPlay = (event) => {
    if (String(event?.detail?.id || '').startsWith('audition:')) return;
    lastSounding = 'talk';
    syncEngines({ rearm: true });
  };
  const onDramaPlay = (event) => {
    const k = event?.detail?.kind;
    if (k === 'trailer' || k === 'voice') return;
    lastSounding = 'drama';
    syncEngines({ rearm: true });
  };
  const onTabChange = () => syncEngines({ rearm: true });
  const onPlayerState = () => {
    if (activeSource() !== lastSyncedSource) syncEngines({ rearm: true });
    else paintControls();
  };
  const onVisible = () => {
    if (doc.visibilityState === 'visible') {
      if (!checkDue()) syncEngines({ rearm: true });
    }
  };

  win?.addEventListener?.('claudio:dj-play', onDjPlay);
  win?.addEventListener?.('claudio:podcast-play', onPodPlay);
  win?.addEventListener?.('claudio:drama-play', onDramaPlay);
  win?.addEventListener?.('claudio:tab-change', onTabChange);
  win?.addEventListener?.('claudio:player-state', onPlayerState);
  doc.addEventListener?.('visibilitychange', onVisible);

  // 刷新恢复倒计时
  try {
    const saved = parseStoredSleep(store?.getItem?.(SLEEP_STORE_KEY), now());
    if (saved) armUntil(saved.endAt, saved.preset, { userAction: false });
    else {
      store?.removeItem?.(SLEEP_STORE_KEY);
      syncEngines({ rearm: true });
    }
  } catch {
    syncEngines({ rearm: true });
  }

  return {
    open: openDrawer,
    close: closeDrawer,
    toggle: toggleDrawer,
    isOpen: () => drawerOpen,
    armMinutes,
    armEnd,
    clear,
    checkDue,
    onSourceEnded,
    sync: () => syncEngines({ rearm: true }),
    getState: () => ({ ...state, activeSource: activeSource() }),
    remainingMin: () => (state.mode === 'timer' && state.endAt > now()
      ? Math.max(1, Math.ceil((state.endAt - now()) / 60_000))
      : null),
    isAfterTrack: () => state.mode === 'end' && activeSource() === 'music',
    destroy() {
      clearTimeout(expireTimer);
      clearInterval(tickInterval);
      doc.removeEventListener('keydown', onKeyDown, true);
      win?.removeEventListener?.('claudio:dj-play', onDjPlay);
      win?.removeEventListener?.('claudio:podcast-play', onPodPlay);
      win?.removeEventListener?.('claudio:drama-play', onDramaPlay);
      win?.removeEventListener?.('claudio:tab-change', onTabChange);
      win?.removeEventListener?.('claudio:player-state', onPlayerState);
      doc.removeEventListener?.('visibilitychange', onVisible);
    },
  };
}
