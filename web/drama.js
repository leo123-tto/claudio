// 有声剧一级页与播放引擎（个人版优先，同时兼容独立只听剧模式 standalone）。
// 独立 <audio> 播章节、独立 <audio> 播角色语音试听、封面就地播预告片（可展开弹层）；
// 嵌入模式复用统一播放器 .transport（通过 controller 转接）；与电台、每周听讲三方互斥出声。
import { isPriming, unlockOnFirstGesture } from './media-unlock.js?v=68';
import { attachScrubber, computeResumePosition } from './scrubber.js?v=68';

const STORAGE_KEY = 'claudio-drama-progress';
const SNAPSHOT_KEY = 'claudio-drama-last';
const RATES = [1, 1.25];
const MEDIA_SESSION_ACTIONS = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'];

export function shouldPersistDramaProgress({
  hasItem = false,
  hasPlayed = false,
  hasSeeked = false,
  finished = false,
} = {}) {
  if (!hasItem) return false;
  return Boolean(hasPlayed || hasSeeked || finished);
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatShortClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function formatDurationMinutes(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s <= 0) return '';
  if (s < 60) return '不到 1 分钟';
  return `${Math.max(1, Math.round(s / 60))} 分钟`;
}

export function formatRemainingMinutes(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s <= 0) return '已听完';
  if (s < 60) return '不到 1 分钟';
  return `${Math.max(1, Math.round(s / 60))} 分钟`;
}

export function formatRateLabel(rate) {
  const n = Number(rate) || 1;
  return n === 1 ? '1.0×' : `${n}×`;
}

export function activeSceneIndex(scenes, currentTime) {
  if (!Array.isArray(scenes) || !scenes.length) return -1;
  const t = Number(currentTime) || 0;
  let active = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    if (t >= (Number(scenes[i]?.startSec) || 0) - 0.3) active = i;
  }
  return active;
}

export function pickTrailerVariant(trailer, { width = 951, height = 585 } = {}) {
  if (!trailer) return '';
  const isPortrait = height > width * 1.05;
  if (isPortrait) return trailer.portraitUrl || trailer.landscapeUrl || '';
  return trailer.landscapeUrl || trailer.portraitUrl || '';
}

export function formatChapterListStatus(ch, { isCurrent = false, isPlaying = false, currentSec = 0 } = {}) {
  if (!ch || ch.status !== 'published') return { text: '制作中', cls: 'soon' };
  const dur = Number(ch.durationSec) || 0;
  const durLabel = formatDurationMinutes(dur);
  if (isCurrent && isPlaying) {
    const rem = Math.max(0, dur - currentSec);
    return {
      text: rem > 0 ? `正在听 · 剩 ${formatRemainingMinutes(rem)}` : `正在听 · ${durLabel}`,
      cls: 'now',
    };
  }
  if (ch.progress?.finished) {
    return { text: durLabel ? `已听完 · ${durLabel}` : '已听完', cls: 'done' };
  }
  const pos = isCurrent ? currentSec : (Number(ch.progress?.positionSec) || 0);
  if (pos >= 15 && dur > pos) {
    const ratio = pos / dur;
    const prefix = ratio >= 0.35 && ratio <= 0.65 ? '听到一半' : `剩 ${formatRemainingMinutes(dur - pos)}`;
    return { text: durLabel ? `${prefix} · ${durLabel}` : prefix, cls: 'now' };
  }
  return { text: durLabel || '可收听', cls: '' };
}

export function mergeDramaChapterProgress(serverProg, localProg, chapter = null) {
  const s = serverProg || {};
  const l = localProg || {};
  const ver = String(chapter?.audioVersion || '').trim();
  const dur = Number(chapter?.durationSec) || 0;

  if (ver && s.audioVersion === ver && l.audioVersion !== ver && s.updatedAt) {
    return {
      positionSec: Math.min(dur || Infinity, Math.max(0, Number(s.positionSec) || 0)),
      finished: Boolean(s.finished),
      durationSec: dur,
      audioVersion: ver,
      updatedAt: s.updatedAt || '',
    };
  }

  const st = Date.parse(s.updatedAt || '') || 0;
  const lt = Date.parse(l.updatedAt || '') || 0;
  const pick = lt > st ? l : s;
  let pos = Math.max(0, Number(pick.positionSec) || 0);
  if (dur > 0 && pos > dur) pos = dur;
  return {
    positionSec: pos,
    finished: Boolean(pick.finished),
    durationSec: dur,
    ...(ver ? { audioVersion: ver } : (pick.audioVersion ? { audioVersion: String(pick.audioVersion) } : {})),
    updatedAt: pick.updatedAt || '',
  };
}

// 规则 7：没开听过时展示剧目页（不显示统一播放器）；开听过则直接展示「正在听这一章」+ 统一播放器。
// 注意：服务端 buildResumeSummary 即使在 progress.json 为空时也会填默认第一章的 chapterId（供「开始听」用），
// 不能只凭 drama.resume.chapterId 判为已开听，必须看实际收听痕迹（进度 / 完播 / 更新时间 / 本机记录）。
export function hasDramaStarted(drama, currentChapter = null, localDrama = null) {
  if (currentChapter) return true;
  if (!drama) return false;
  if (drama.resume && (
    drama.resume.hasProgress
    || drama.resume.finished
    || (Number(drama.resume.positionSec) || 0) > 0
    || Boolean(String(drama.resume.updatedAt || '').trim())
  )) {
    return true;
  }
  const chapters = Array.isArray(drama.chapters) ? drama.chapters : [];
  if (chapters.some((c) => c.status === 'published' && (
    c.progress?.finished
    || (Number(c.progress?.positionSec) || 0) > 0
    || Boolean(String(c.progress?.updatedAt || '').trim())
  ))) {
    return true;
  }
  if (localDrama && typeof localDrama === 'object') {
    if (localDrama.lastChapterId) return true;
    const localMap = localDrama.chapters || {};
    if (Object.values(localMap).some((p) => (
      p?.finished
      || (Number(p?.positionSec) || 0) > 0
      || Boolean(String(p?.updatedAt || '').trim())
    ))) return true;
  }
  return false;
}

// 多部剧按宇宙分层（保持原排序）；同一宇宙包含多部剧或宇宙名独立于单剧名时展示宇宙标题。
export function groupDramasByUniverse(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const groups = [];
  const byId = new Map();
  for (const d of list) {
    if (!d?.id) continue;
    const uid = String(d.universe?.id || d.id).trim();
    const utitle = String(d.universe?.title || d.title || uid).trim();
    let g = byId.get(uid);
    if (!g) {
      g = { id: uid, title: utitle, dramas: [] };
      byId.set(uid, g);
      groups.push(g);
    }
    g.dramas.push(d);
  }
  const hasMultiInUniverse = groups.some((g) => g.dramas.length > 1);
  return groups.map((g) => ({
    ...g,
    showHeading: hasMultiInUniverse || (g.dramas.length === 1 && g.title !== g.dramas[0].title),
  }));
}

function storageKeyFor(base, scope = '') {
  const clean = String(scope || '').trim();
  return clean ? `${base}:${clean}` : base;
}

function readLocalAll(scope = '') {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKeyFor(STORAGE_KEY, scope)) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeLocalChapter(dramaId, chapterId, entry, rate, scope = '') {
  try {
    const all = readLocalAll(scope);
    const prev = all[dramaId] && typeof all[dramaId] === 'object' ? all[dramaId] : { chapters: {} };
    all[dramaId] = {
      ...prev,
      lastChapterId: chapterId,
      playbackRate: RATES.includes(Number(rate)) ? Number(rate) : (prev.playbackRate || 1),
      chapters: { ...(prev.chapters || {}), [chapterId]: entry },
      updatedAt: new Date().toISOString(),
    };
    localStorage.setItem(storageKeyFor(STORAGE_KEY, scope), JSON.stringify(all));
  } catch { /* ignore */ }
}

function readLastSnapshot(scope = '') {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKeyFor(SNAPSHOT_KEY, scope)) || 'null');
    return raw && typeof raw === 'object' && raw.dramaId && raw.chapterId ? raw : null;
  } catch {
    return null;
  }
}

function writeLastSnapshot(drama, chapter, posSec, finished, scope = '') {
  if (!drama?.id || !chapter?.id) return;
  try {
    const key = storageKeyFor(SNAPSHOT_KEY, scope);
    if (finished) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify({
      dramaId: drama.id,
      dramaTitle: drama.title || '',
      chapterId: chapter.id,
      chapterLabel: chapter.label || '',
      chapterTitle: chapter.title || '',
      durationSec: Number(chapter.durationSec) || 0,
      scenes: Array.isArray(chapter.scenes) ? chapter.scenes.map((s) => ({ title: s.title, startSec: s.startSec })) : [],
      positionSec: Math.max(0, Number(posSec) || 0),
      updatedAt: new Date().toISOString(),
    }));
  } catch { /* ignore */ }
}

function skipIconSvg(dir) {
  if (dir === 'back') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12a7.8 7.8 0 1 0 2.4-5.6"/><path d="M4.5 4.2v4.1h4.1"/><text x="12" y="15.3" text-anchor="middle" font-size="7.5" font-weight="600" fill="currentColor" stroke="none">15</text></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.5 12a7.8 7.8 0 1 1-2.4-5.6"/><path d="M19.5 4.2v4.1h-4.1"/><text x="12" y="15.3" text-anchor="middle" font-size="7.5" font-weight="600" fill="currentColor" stroke="none">30</text></svg>';
}

function backArrowSvg() {
  return '<svg class="ico drama-back-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
}

function isWideSplitViewport() {
  return Boolean(globalThis.matchMedia?.('(min-width: 720px) and (min-aspect-ratio: 5/4)').matches
    || globalThis.matchMedia?.('(min-width: 560px) and (min-aspect-ratio: 5/4) and (max-height: 440px)').matches);
}

export function initDrama({ standalone = false, scope = '' } = {}) {
  const btn = document.getElementById('dramaBtn');
  if (!standalone && !btn) return null;

  let storageScope = String(scope || '').trim();
  const getLocalAll = () => readLocalAll(storageScope);
  const saveLocalChapter = (dramaId, chapterId, entry, rate) => writeLocalChapter(dramaId, chapterId, entry, rate, storageScope);
  const getLastSnapshot = () => readLastSnapshot(storageScope);
  const saveLastSnapshot = (d, ch, posSec, finished) => writeLastSnapshot(d, ch, posSec, finished, storageScope);

  if (standalone) {
    document.body.classList.add('mode-drama-only');
  }

  const coldHost = standalone ? null : document.getElementById('dramaCold');
  const headHost = standalone ? null : document.getElementById('dramaHead');
  const bodyHost = standalone ? null : document.getElementById('dramaBody');

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');

  const voiceAudio = document.createElement('audio');
  voiceAudio.preload = 'none';
  voiceAudio.setAttribute('playsinline', '');
  voiceAudio.setAttribute('webkit-playsinline', '');
  unlockOnFirstGesture([audio]);

  let root = null; // standalone 主容器 或 嵌入模式的二级层（catalog / cast / person / trailerModal）
  let trailerModal = null;
  let trailerModalVideo = null;
  let activeInlineTrailer = null; // { plate, video, btn, label, expandBtn }
  let standaloneScrubber = null;

  let dramas = [];
  let drama = null;
  let catalogDrama = null;
  let chapter = null;
  let selectedCharId = '';
  let standaloneView = 'home'; // standalone: 'home' | 'player' | 'cast' | 'person'
  let subview = ''; // embedded: '' | 'dramas' | 'catalog' | 'person'
  let catalogSeg = 'eps'; // 'eps' | 'cast'
  let catalogEnteredFromSeries = false;
  let personOpenedFrom = 'catalog'; // 'catalog' | 'player'
  let playbackRate = 1;
  let lastSavedAt = 0;
  let progressHoldUntil = 0;
  let pausedAt = 0;
  let hasPlayedCurrent = false;
  let hasSeekedCurrent = false;
  let pendingStartAt = 0;
  let mediaSessionOwned = false;
  let volume = 1;
  let activeVoiceKey = '';
  let activePlateSrc = '';
  let hasAudioError = false;
  let statusMsg = '';
  let loadingError = '';
  let listLoaded = false;
  let coldSnapshot = standalone ? null : getLastSnapshot();
  let playGen = 0;
  let selectGen = 0;
  let trailerGen = 0;
  let voiceGen = 0;
  let activatePromise = null;
  const stateListeners = new Set();

  function readInitialVolume() {
    const volEl = document.getElementById('vol');
    if (!volEl) return 1;
    const n = Number(volEl.value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n / 100)) : 1;
  }

  function applyVolume(v) {
    const clamped = Math.max(0, Math.min(1, Number(v)));
    if (!Number.isFinite(clamped)) return;
    volume = clamped;
    audio.volume = clamped;
    voiceAudio.volume = clamped;
    if (activeInlineTrailer?.video) activeInlineTrailer.video.volume = clamped;
    if (trailerModalVideo) trailerModalVideo.volume = clamped;
  }
  applyVolume(readInitialVolume());

  function isPlaying() {
    return Boolean(chapter && !audio.paused && !audio.ended);
  }

  function isVoicePlaying() {
    return Boolean(activeVoiceKey && !voiceAudio.paused && !voiceAudio.ended);
  }

  function isTrailerPlaying() {
    const inlineOn = Boolean(activeInlineTrailer?.video && !activeInlineTrailer.video.paused && !activeInlineTrailer.video.ended);
    const modalOn = Boolean(trailerModalVideo && !trailerModalVideo.paused && !trailerModalVideo.ended);
    return inlineOn || modalOn;
  }

  function isDramaTab() {
    return standalone || document.body?.dataset?.tab === 'drama';
  }

  function isSubviewOpen() {
    return Boolean(!standalone && root && !root.classList.contains('hidden'));
  }

  function currentPlaybackSec() {
    if (!chapter) return Number(coldSnapshot?.positionSec) || 0;
    const rawCur = Number(audio.currentTime) || 0;
    if (audio.readyState >= 1 || rawCur > 0) return rawCur;
    if (chapter.progress && !chapter.progress.finished) return Number(chapter.progress.positionSec) || 0;
    return 0;
  }

  function currentDurationSec() {
    if (!chapter) return Number(coldSnapshot?.durationSec) || 0;
    return Number(audio.duration) || Number(chapter.durationSec) || 0;
  }

  function getControllerState() {
    const scenes = Array.isArray(chapter?.scenes) ? chapter.scenes : [];
    const cur = currentPlaybackSec();
    const dur = currentDurationSec();
    const scIdx = activeSceneIndex(scenes, cur);
    return {
      kind: 'drama',
      ready: Boolean(chapter),
      playing: isPlaying(),
      currentSec: cur,
      durationSec: dur,
      playbackRate,
      rateLabel: formatRateLabel(playbackRate),
      sections: scenes,
      activeSectionIndex: scIdx,
      hasNextSection: Boolean(chapter && scenes.length > 0 && scIdx >= 0 && scIdx < scenes.length - 1),
      nextLabel: '下一场',
      title: chapter?.title || drama?.title || '',
      kicker: chapter ? [drama?.title, chapter?.label].filter(Boolean).join(' · ') : '有声剧',
      statusMsg,
      hasAudioError,
      retry: hasAudioError ? retryAudioLoad : null,
    };
  }

  function notifyState() {
    const snap = getControllerState();
    for (const fn of stateListeners) {
      try { fn(snap); } catch { /* ignore */ }
    }
    try {
      window.dispatchEvent(new CustomEvent('claudio:player-state', { detail: { kind: 'drama', state: snap } }));
    } catch { /* ignore */ }
  }

  function claimMiniOwner() {
    if (standalone) return;
    globalThis.__claudioMiniOwner = 'drama';
    try { window.dispatchEvent(new CustomEvent('claudio:mini-owner', { detail: { owner: 'drama' } })); } catch { /* ignore */ }
  }

  function syncGlobalPlayState() {
    const chPlaying = isPlaying();
    const vPlaying = isVoicePlaying();
    const trPlaying = isTrailerPlaying();
    if (btn) btn.classList.toggle('drama-live', chPlaying || vPlaying || trPlaying);
    document.body.classList.toggle('drama-playing', chPlaying);
    notifyState();
  }

  function stopVoiceClip({ reset = false } = {}) {
    voiceGen += 1;
    if (!voiceAudio.paused) voiceAudio.pause();
    if (reset) activeVoiceKey = '';
    paintVoiceClipState();
    syncGlobalPlayState();
  }

  function trailerIdleLabel(targetDrama = drama) {
    const title = targetDrama?.trailer?.title || '预告片';
    const dur = targetDrama?.trailer?.durationSec ? ` ${formatShortClock(targetDrama.trailer.durationSec)}` : '';
    return `${title}${dur}`;
  }

  function stopInlineTrailer() {
    trailerGen += 1;
    if (!activeInlineTrailer) return;
    const { plate, video, btn: tBtn, label, expandBtn, targetDrama } = activeInlineTrailer;
    activeInlineTrailer = null;
    try { video.pause(); } catch { /* ignore */ }
    video.removeAttribute('src');
    try { video.load(); } catch { /* ignore */ }
    video.classList.add('hidden');
    expandBtn?.classList.add('hidden');
    plate.classList.remove('is-trailer-playing');
    if (tBtn) {
      tBtn.classList.remove('is-playing');
      tBtn.setAttribute('aria-pressed', 'false');
    }
    if (label) label.textContent = trailerIdleLabel(targetDrama || drama);
    syncGlobalPlayState();
  }

  function closeTrailerModal() {
    if (trailerModalVideo) {
      try { trailerModalVideo.pause(); } catch { /* ignore */ }
      trailerModalVideo.removeAttribute('src');
      try { trailerModalVideo.load(); } catch { /* ignore */ }
      trailerModalVideo = null;
    }
    if (trailerModal) {
      trailerModal.remove();
      trailerModal = null;
    }
    syncGlobalPlayState();
  }

  function stopAllTrailers() {
    stopInlineTrailer();
    closeTrailerModal();
  }

  function startInlineTrailer(plate, video, tBtn, label, expandBtn, targetDrama = drama) {
    if (!targetDrama?.trailer) return;
    const src = pickTrailerVariant(targetDrama.trailer, { width: window.innerWidth, height: window.innerHeight });
    if (!src) return;
    if (activeInlineTrailer && activeInlineTrailer.plate === plate) {
      stopInlineTrailer();
      return;
    }
    stopAllTrailers();
    if (isPlaying()) pauseCurrent({ silent: true });
    stopVoiceClip({ reset: true });
    window.dispatchEvent(new CustomEvent('claudio:drama-play', { detail: { kind: 'trailer', dramaId: targetDrama.id } }));

    const myGen = ++trailerGen;
    activeInlineTrailer = { plate, video, btn: tBtn, label, expandBtn, targetDrama };
    video.src = src;
    video.volume = volume;
    if (targetDrama.trailer.posterUrl) video.poster = targetDrama.trailer.posterUrl;
    video.classList.remove('hidden');
    expandBtn?.classList.remove('hidden');
    plate.classList.add('is-trailer-playing');
    tBtn.classList.add('is-playing');
    tBtn.setAttribute('aria-pressed', 'true');
    const totalSec = Number(targetDrama.trailer.durationSec) || 0;
    label.textContent = totalSec > 0 ? `停止预告 ${formatShortClock(totalSec)}` : '停止预告';

    const updateRemaining = () => {
      if (activeInlineTrailer?.video !== video) return;
      const dur = Number(video.duration) || totalSec;
      const rem = dur > 0 ? Math.max(0, dur - (Number(video.currentTime) || 0)) : 0;
      label.textContent = rem > 0 ? `停止预告 ${formatShortClock(rem)}` : '停止预告';
    };
    video.ontimeupdate = updateRemaining;
    video.onended = () => {
      if (activeInlineTrailer?.video === video) stopInlineTrailer();
    };
    video.onplay = () => {
      if (myGen !== trailerGen) { video.pause(); return; }
      syncGlobalPlayState();
    };
    video.onpause = () => syncGlobalPlayState();

    Promise.resolve(video.play()).then(() => {
      if (myGen !== trailerGen) {
        stopInlineTrailer();
        return;
      }
      syncGlobalPlayState();
    }).catch(() => {
      if (myGen !== trailerGen) return;
      stopInlineTrailer();
    });
  }

  function openTrailerModal({ startAt = 0, targetDrama = drama } = {}) {
    if (!targetDrama?.trailer) return;
    const src = pickTrailerVariant(targetDrama.trailer, { width: window.innerWidth, height: window.innerHeight });
    if (!src) return;
    stopAllTrailers();
    if (isPlaying()) pauseCurrent({ silent: true });
    stopVoiceClip({ reset: true });
    window.dispatchEvent(new CustomEvent('claudio:drama-play', { detail: { kind: 'trailer', dramaId: targetDrama.id } }));

    const modal = document.createElement('div');
    modal.className = 'drama-trailer-modal';
    modal.id = 'dramaTrailerModal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', `${targetDrama.title} ${targetDrama.trailer.title || '预告片'}`);

    const box = document.createElement('div');
    box.className = 'drama-trailer-box';

    const head = document.createElement('div');
    head.className = 'drama-trailer-head';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'back-btn drama-trailer-back';
    backBtn.setAttribute('aria-label', '返回有声剧');
    backBtn.innerHTML = `${backArrowSvg()}<span>有声剧</span>`;
    backBtn.addEventListener('click', closeTrailerModal);
    head.append(backBtn);

    const video = document.createElement('video');
    video.className = 'drama-trailer-video';
    video.src = src;
    video.volume = volume;
    if (targetDrama.trailer.posterUrl) video.poster = targetDrama.trailer.posterUrl;
    video.controls = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.setAttribute('controlsList', 'nodownload');
    video.disablePictureInPicture = true;
    video.addEventListener('contextmenu', (ev) => ev.preventDefault());
    if (startAt > 0) {
      video.addEventListener('loadedmetadata', () => {
        try { video.currentTime = startAt; } catch { /* ignore */ }
      }, { once: true });
    }
    video.addEventListener('play', () => {
      if (isPlaying()) pauseCurrent({ silent: true });
      stopVoiceClip({ reset: true });
      window.dispatchEvent(new CustomEvent('claudio:drama-play', { detail: { kind: 'trailer', dramaId: targetDrama.id } }));
      syncGlobalPlayState();
    });
    video.addEventListener('pause', syncGlobalPlayState);
    video.addEventListener('ended', syncGlobalPlayState);

    box.append(head, video);
    modal.append(box);
    modal.addEventListener('click', (ev) => {
      if (ev.target === modal) closeTrailerModal();
    });
    document.body.append(modal);
    trailerModal = modal;
    trailerModalVideo = video;
    video.play().catch(() => {});
  }

  function jumpScene(delta) {
    if (!chapter?.scenes?.length) return;
    const cur = currentPlaybackSec();
    const idx = activeSceneIndex(chapter.scenes, cur);
    if (delta < 0) {
      const curStart = Number(chapter.scenes[Math.max(0, idx)]?.startSec) || 0;
      if (cur - curStart > 3) {
        seekTo(curStart);
      } else {
        const prevIdx = Math.max(0, idx - 1);
        seekTo(Number(chapter.scenes[prevIdx]?.startSec) || 0);
      }
      return;
    }
    const nextIdx = idx + 1;
    if (nextIdx < chapter.scenes.length) {
      seekTo(Number(chapter.scenes[nextIdx]?.startSec) || 0);
    }
  }

  function installMediaSession() {
    if (!drama || !chapter || !navigator.mediaSession) return;
    mediaSessionOwned = true;
    try {
      if (globalThis.MediaMetadata) {
        const artworkUrl = drama.cover?.squareUrl
          ? new URL(drama.cover.squareUrl, location.origin).href
          : `${location.origin}/mascot.png`;
        const artworkType = drama.cover?.squareUrl ? (drama.cover.squareType || 'image/jpeg') : 'image/png';
        navigator.mediaSession.metadata = new MediaMetadata({
          title: `${chapter.label} ${chapter.title}`,
          artist: drama.title,
          album: drama.author || drama.title,
          artwork: [{ src: artworkUrl, sizes: '512x512', type: artworkType }],
        });
      }
      navigator.mediaSession.playbackState = isPlaying() ? 'playing' : 'paused';
      if (navigator.mediaSession.setActionHandler) {
        const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* ignore */ } };
        set('play', () => playCurrent());
        set('pause', () => pauseCurrent());
        set('seekbackward', (d) => seekBy(-(d?.seekOffset || 15)));
        set('seekforward', (d) => seekBy(d?.seekOffset || 30));
        set('seekto', (d) => {
          if (!Number.isFinite(d?.seekTime)) return;
          if (d.fastSeek && typeof audio.fastSeek === 'function') {
            try { audio.fastSeek(d.seekTime); } catch { /* ignore */ }
          }
          seekTo(d.seekTime);
        });
        set('previoustrack', () => jumpScene(-1));
        set('nexttrack', () => jumpScene(1));
      }
    } catch { /* ignore */ }
  }

  function clearMediaSession() {
    if (!navigator.mediaSession) return;
    try {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      if (navigator.mediaSession.setActionHandler) {
        for (const action of MEDIA_SESSION_ACTIONS) {
          try { navigator.mediaSession.setActionHandler(action, null); } catch { /* ignore */ }
        }
      }
      if (navigator.mediaSession.setPositionState) {
        try { navigator.mediaSession.setPositionState(null); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function syncPositionState() {
    if (!chapter || !navigator.mediaSession?.setPositionState) return;
    const duration = currentDurationSec();
    if (!Number.isFinite(duration) || duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(duration, Math.max(0, Number(audio.currentTime) || 0)),
      });
    } catch { /* ignore */ }
  }

  function persistProgress({ force = false, finished = false, beacon = false, posOverride = null } = {}) {
    if (!shouldPersistDramaProgress({
      hasItem: Boolean(drama && chapter),
      hasPlayed: hasPlayedCurrent,
      hasSeeked: hasSeekedCurrent,
      finished: Boolean(finished),
    })) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 5000) return;
    if (!force && now < progressHoldUntil) return;
    lastSavedAt = now;
    const dur = currentDurationSec();
    const rawPos = posOverride !== null ? Number(posOverride) : currentPlaybackSec();
    const pos = finished && dur > 0 ? Math.round(dur) : Math.round(Math.max(0, rawPos) * 10) / 10;
    const isFinished = Boolean(finished) || (dur > 10 && pos >= dur - 5);
    const entry = {
      positionSec: pos,
      finished: isFinished,
      playbackRate,
      durationSec: Math.round(dur * 10) / 10,
      ...(chapter.audioVersion ? { audioVersion: chapter.audioVersion } : {}),
      updatedAt: new Date().toISOString(),
    };
    chapter.progress = entry;
    const inDrama = drama.chapters?.find((c) => c.id === chapter.id);
    if (inDrama) inDrama.progress = entry;
    drama.playbackRate = playbackRate;
    saveLocalChapter(drama.id, chapter.id, entry, playbackRate);
    if (!standalone) {
      saveLastSnapshot(drama, chapter, pos, isFinished);
      coldSnapshot = isFinished ? null : getLastSnapshot();
    }

    const url = `/api/dramas/${encodeURIComponent(drama.id)}/chapters/${encodeURIComponent(chapter.id)}/progress`;
    const payload = JSON.stringify(entry);
    if (beacon && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        return;
      } catch { /* fallback fetch */ }
    }
    fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: payload }).catch(() => {});
  }

  async function adoptNewerServerProgress(chapterId, prevLocalAt = 0) {
    if (!drama?.id || !chapterId) { progressHoldUntil = 0; return; }
    const dramaId = drama.id;
    const localAt = prevLocalAt;
    progressHoldUntil = Date.now() + 4000;
    try {
      const res = await fetch(`/api/dramas/${encodeURIComponent(dramaId)}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return;
      const sp = (await res.json())?.drama?.chapters?.find((c) => c.id === chapterId)?.progress;
      if (!sp || chapter?.id !== chapterId || drama?.id !== dramaId || sp.finished) return;
      const serverAt = Date.parse(sp.updatedAt || '') || 0;
      const pos = Number(sp.positionSec) || 0;
      if (serverAt > localAt && Math.abs(pos - currentPlaybackSec()) > 5) {
        try { audio.currentTime = pos; } catch { /* ignore */ }
        chapter.progress = { ...chapter.progress, ...sp };
        syncPositionState();
        paintProgressUI();
      }
    } catch { /* 网络不通就按本机的接着放 */ } finally { progressHoldUntil = 0; }
  }

  async function playCurrent({ fromStart = false } = {}) {
    if (!chapter) {
      if (activatePromise) await activatePromise.catch(() => {});
      if (!chapter && coldSnapshot?.dramaId && coldSnapshot?.chapterId) {
        await loadDrama(coldSnapshot.dramaId)
          .then(() => selectChapter(coldSnapshot.chapterId, { autoPlay: true, fromStart }))
          .catch(() => {});
        return;
      }
      if (!chapter) {
        const fallback = pickResumeChapter();
        if (fallback) {
          await selectChapter(fallback.id, { autoPlay: true, fromStart }).catch(() => {});
        }
        return;
      }
    }
    const myGen = ++playGen;
    stopVoiceClip({ reset: true });
    stopAllTrailers();
    hasAudioError = false;
    claimMiniOwner();
    window.dispatchEvent(new CustomEvent('claudio:drama-play', { detail: { dramaId: drama?.id, chapterId: chapter.id } }));

    const idleMs = pausedAt > 0 ? Date.now() - pausedAt : 0;
    const prevLocalAt = Date.parse(chapter.progress?.updatedAt || '') || 0;
    if (idleMs > 60_000) progressHoldUntil = Date.now() + 5000;
    const dur = currentDurationSec();
    if (fromStart || audio.ended || chapter.progress?.finished || (dur > 5 && currentPlaybackSec() >= dur - 2)) {
      pendingStartAt = 0;
      try { audio.currentTime = 0; } catch { /* ignore */ }
      if (chapter.progress) chapter.progress = { ...chapter.progress, positionSec: 0, finished: false };
      renderCurrentSurface();
    } else if (pausedAt > 0) {
      const rewound = computeResumePosition(currentPlaybackSec(), pausedAt, { durationSec: dur });
      if (rewound < currentPlaybackSec() - 0.5) {
        try { audio.currentTime = rewound; } catch { /* ignore */ }
      }
    }
    pausedAt = 0;
    audio.playbackRate = playbackRate;
    try {
      await audio.play();
      if (myGen !== playGen) {
        if (!audio.paused) audio.pause();
        return;
      }
      setStatus('');
      installMediaSession();
      syncPositionState();
      paintPlayerState();
      if (idleMs > 60_000 && !fromStart) adoptNewerServerProgress(chapter.id, prevLocalAt);
      else progressHoldUntil = 0;
    } catch (error) {
      if (myGen !== playGen) return;
      progressHoldUntil = 0;
      hasAudioError = true;
      setStatus(error?.message ? `播放失败：${error.message}` : '暂时播不了，请重试', { showRetry: true });
    }
  }

  function pauseCurrent({ silent = false } = {}) {
    playGen += 1;
    if (!audio.paused) audio.pause();
    pausedAt = Date.now();
    persistProgress({ force: true });
    if (!silent && navigator.mediaSession && chapter && mediaSessionOwned) {
      try { navigator.mediaSession.playbackState = 'paused'; } catch { /* ignore */ }
    }
    paintPlayerState();
  }

  function retryAudioLoad() {
    if (!chapter) return;
    hasAudioError = false;
    setStatus('');
    const resumeAt = currentPlaybackSec();
    hasPlayedCurrent = false;
    pendingStartAt = resumeAt;
    const sep = chapter.audioUrl.includes('?') ? '&' : '?';
    audio.src = `${chapter.audioUrl}${sep}r=${Date.now()}`;
    audio.load();
    const onReady = () => {
      const target = pendingStartAt;
      if (target > 0 && Number.isFinite(audio.duration) && target < audio.duration - 2) {
        try { audio.currentTime = target; } catch { /* ignore */ }
      }
      playCurrent();
    };
    audio.addEventListener('loadedmetadata', onReady, { once: true });
  }

  async function toggleCharacterVoice(charId, voice) {
    if (!voice?.audioUrl) return;
    const key = `${charId}:${voice.id}`;
    const isSame = activeVoiceKey === key;
    if (isSame && !voiceAudio.paused && !voiceAudio.ended) {
      voiceAudio.pause();
      paintVoiceClipState();
      syncGlobalPlayState();
      return;
    }
    const myGen = ++voiceGen;
    if (isPlaying()) pauseCurrent({ silent: true });
    stopAllTrailers();
    window.dispatchEvent(new CustomEvent('claudio:drama-play', { detail: { kind: 'voice', key } }));
    if (!isSame) {
      activeVoiceKey = key;
      voiceAudio.src = voice.audioUrl;
    } else if (voiceAudio.ended) {
      voiceAudio.currentTime = 0;
    }
    voiceAudio.volume = volume;
    try {
      await voiceAudio.play();
      if (myGen !== voiceGen) { voiceAudio.pause(); return; }
    } catch { /* ignore */ }
    paintVoiceClipState();
    syncGlobalPlayState();
  }

  function seekTo(sec) {
    if (!chapter) return;
    const dur = currentDurationSec();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec);
    const wasFinished = Boolean(chapter.progress?.finished);
    hasSeekedCurrent = true;
    pendingStartAt = clamped;
    pausedAt = 0;
    try { audio.currentTime = clamped; } catch { /* wait metadata */ }
    if (wasFinished && dur > 10 && clamped < dur - 5) {
      chapter.progress = { ...chapter.progress, positionSec: clamped, finished: false };
      renderCurrentSurface();
    }
    syncPositionState();
    paintProgressUI(clamped);
    persistProgress({ force: true, posOverride: clamped, finished: dur > 10 && clamped >= dur - 5 });
  }

  function seekBy(deltaSec) {
    seekTo(currentPlaybackSec() + deltaSec);
  }

  function cycleRate() {
    const idx = RATES.indexOf(playbackRate);
    const next = RATES[(idx + 1) % RATES.length];
    playbackRate = next;
    audio.playbackRate = next;
    syncPositionState();
    persistProgress({ force: true });
    paintPlayerState();
  }

  function setStatus(msg, { showRetry = false } = {}) {
    statusMsg = msg || '';
    hasAudioError = Boolean(showRetry && msg);
    if (standalone) {
      const wrap = root?.querySelector('#dramaStatusWrap');
      if (wrap) {
        if (!statusMsg) {
          wrap.replaceChildren();
          wrap.classList.add('hidden');
        } else {
          wrap.classList.remove('hidden');
          const txt = document.createElement('span');
          txt.className = 'pod-status-text';
          txt.textContent = statusMsg;
          wrap.replaceChildren(txt);
          if (hasAudioError) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'pod-retry-inline';
            retry.textContent = '重试';
            retry.addEventListener('click', retryAudioLoad);
            wrap.append(retry);
          }
        }
      }
    }
    notifyState();
  }

  function syncScenePlate(scIdx) {
    if (!chapter) return;
    const sceneImg = scIdx >= 0 ? chapter.scenes?.[scIdx]?.imageUrl : '';
    const nextSrc = sceneImg || chapter.coverUrl || drama?.cover?.wideUrl || '';
    if (!nextSrc || nextSrc === activePlateSrc) return;
    activePlateSrc = nextSrc;
    const scope = standalone ? root : headHost;
    scope?.querySelectorAll('.drama-player-plate-img').forEach((img) => {
      if (img.getAttribute('src') === nextSrc) return;
      img.classList.add('is-fading');
      setTimeout(() => {
        img.src = nextSrc;
        img.classList.remove('is-fading');
      }, 180);
    });
  }

  function paintStandaloneTrackAt(sec) {
    if (!standalone || !root || !chapter) return;
    const dur = currentDurationSec();
    const pct = dur > 0 ? Math.min(100, Math.max(0, (sec / dur) * 100)) : 0;
    const fill = root.querySelector('#dramaBarFill');
    const knob = root.querySelector('#dramaBarKnob');
    if (fill) fill.style.width = `${pct.toFixed(2)}%`;
    if (knob) knob.style.left = `${pct.toFixed(2)}%`;
  }

  function paintProgressUI(overrideSec = null) {
    if (!chapter) {
      notifyState();
      return;
    }
    const dur = currentDurationSec();
    const cur = overrideSec !== null ? overrideSec : currentPlaybackSec();
    const scIdx = activeSceneIndex(chapter.scenes, cur);
    const isDone = Boolean(audio.ended || chapter.progress?.finished);

    const sceneScope = standalone ? root : bodyHost;
    sceneScope?.querySelectorAll('.drama-scene-btn').forEach((el, idx) => {
      const now = !isDone && idx === scIdx;
      const done = isDone || (scIdx > 0 && idx < scIdx);
      el.classList.toggle('is-now', now);
      el.classList.toggle('on', now);
      el.classList.toggle('is-done', done);
      el.classList.toggle('done', done);
    });
    syncScenePlate(scIdx);

    if (standalone && root && standaloneView === 'player') {
      const rem = Math.max(0, dur - cur);
      if (!standaloneScrubber?.isScrubbing()) paintStandaloneTrackAt(cur);
      const curEl = root.querySelector('#dramaCurTime');
      const remEl = root.querySelector('#dramaRemTime');
      if (curEl) curEl.textContent = formatClock(cur);
      if (remEl) remEl.textContent = dur > 0 ? `−${formatClock(rem)}` : '−00:00';
      const scTitle = scIdx >= 0 ? (chapter.scenes[scIdx]?.title || '') : '';
      standaloneScrubber?.syncAria(cur, dur, scTitle ? `${formatClock(cur)}，${scTitle}` : formatClock(cur));
    }

    notifyState();
  }

  function paintPlayerState() {
    if (standalone && root) {
      const playing = isPlaying();
      const playBtn = root.querySelector('#dramaPlayBtn');
      if (playBtn) {
        playBtn.classList.toggle('playing', playing);
        playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
      }
      const rateBtn = root.querySelector('#dramaRateBtn');
      if (rateBtn) {
        rateBtn.textContent = formatRateLabel(playbackRate);
        rateBtn.setAttribute('aria-label', `倍速 ${formatRateLabel(playbackRate)}，点一下切换`);
      }
      globalThis.claudioSleep?.sync?.();
    }
    paintProgressUI();
    syncGlobalPlayState();
  }

  function paintVoiceClipState() {
    if (!root) return;
    const playing = isVoicePlaying();
    const dur = Number(voiceAudio.duration) || 0;
    const cur = Number(voiceAudio.currentTime) || 0;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    root.querySelectorAll('.drama-voice-row').forEach((el) => {
      const isThis = el.dataset.voiceKey === activeVoiceKey;
      el.classList.toggle('playing', isThis && playing);
      const fill = el.querySelector('.drama-voice-prog i');
      if (fill) fill.style.width = isThis ? `${pct.toFixed(1)}%` : '0%';
    });
  }

  function ensureShell() {
    if (root) return root;
    const el = document.createElement('div');
    el.className = `drama-backdrop${standalone ? ' is-standalone' : ' is-subview'} hidden`;
    el.id = 'dramaBackdrop';
    el.innerHTML = `
      <section class="drama-shell" role="${standalone ? 'main' : 'dialog'}" ${standalone ? '' : 'aria-modal="true"'} aria-label="有声剧">
        <div class="drama-stage" id="dramaStage"></div>
      </section>
    `;
    document.body.append(el);
    el.addEventListener('click', (ev) => {
      if (!standalone && ev.target === el) closeSubview();
    });
    root = el;
    return root;
  }

  function closeSubview() {
    if (standalone) return;
    stopVoiceClip({ reset: true });
    if (activeInlineTrailer && root?.contains(activeInlineTrailer.plate)) stopInlineTrailer();
    subview = '';
    root?.classList.add('hidden');
  }

  async function loadList() {
    const res = await fetch('/api/dramas', { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 404) throw new Error('有声剧暂未开放');
    if (!res.ok) throw new Error('暂时拉不到有声剧目录');
    const data = await res.json();
    dramas = Array.isArray(data.dramas) ? data.dramas : [];
    listLoaded = true;
    loadingError = '';
  }

  async function fetchDramaDetail(targetId) {
    const res = await fetch(`/api/dramas/${encodeURIComponent(targetId)}`, { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) throw new Error('打不开这部有声剧');
    const data = await res.json();
    const d = data.drama;
    const localDrama = getLocalAll()[d.id] || {};
    const localChapters = localDrama.chapters || {};
    d.chapters = (d.chapters || []).map((ch) => (
      ch.status === 'published'
        ? { ...ch, progress: mergeDramaChapterProgress(ch.progress, localChapters[ch.id], ch) }
        : ch
    ));
    return { d, localDrama };
  }

  async function loadDrama(dramaId) {
    const targetId = dramaId || drama?.id || dramas[0]?.id;
    if (!targetId) {
      drama = null;
      catalogDrama = null;
      return null;
    }
    const prevId = drama?.id || '';
    const { d, localDrama } = await fetchDramaDetail(targetId);
    drama = d;
    if (!catalogDrama || catalogDrama.id === d.id) catalogDrama = d;
    if (RATES.includes(Number(d.playbackRate))) {
      playbackRate = Number(d.playbackRate);
    } else if (RATES.includes(Number(localDrama.playbackRate))) {
      playbackRate = Number(localDrama.playbackRate);
    }
    const firstDebuted = (d.characters || []).find((c) => c.debuted);
    if (!selectedCharId || !(d.characters || []).some((c) => c.id === selectedCharId && c.debuted)) {
      selectedCharId = firstDebuted?.id || '';
    }
    if (chapter && prevId === d.id) {
      const updated = d.chapters.find((c) => c.id === chapter.id && c.status === 'published');
      if (updated) chapter = updated;
    } else if (prevId && prevId !== d.id) {
      chapter = null;
      hasPlayedCurrent = false;
      hasSeekedCurrent = false;
      pendingStartAt = 0;
    }
    return d;
  }

  async function selectChapterFromDrama(targetDrama, chapterId, opts = {}) {
    if (!targetDrama) return;
    if (drama?.id !== targetDrama.id) {
      if (chapter) persistProgress({ force: true });
      if (isPlaying()) {
        playGen += 1;
        audio.pause();
      }
      drama = targetDrama;
      catalogDrama = targetDrama;
      chapter = null;
      hasPlayedCurrent = false;
      hasSeekedCurrent = false;
      pendingStartAt = 0;
      const localDrama = getLocalAll()[targetDrama.id] || {};
      if (RATES.includes(Number(targetDrama.playbackRate))) playbackRate = Number(targetDrama.playbackRate);
      else if (RATES.includes(Number(localDrama.playbackRate))) playbackRate = Number(localDrama.playbackRate);
    }
    await selectChapter(chapterId, opts);
  }

  function pickResumeChapter() {
    if (!drama?.chapters?.length) return null;
    const published = drama.chapters.filter((c) => c.status === 'published');
    if (!published.length) return null;
    if (chapter && published.some((c) => c.id === chapter.id)) return chapter;
    const localLast = getLocalAll()[drama.id]?.lastChapterId;
    const preferId = drama.resume?.chapterId || localLast || '';
    let target = published.find((c) => c.id === preferId)
      || published.find((c) => c.progress && !c.progress.finished && c.progress.positionSec >= 10)
      || published.find((c) => !c.progress?.finished)
      || published[0];
    if (target?.progress?.finished) {
      const nextUnfinished = published.find((c) => c.number > target.number && !c.progress?.finished);
      if (nextUnfinished) target = nextUnfinished;
    }
    return target;
  }

  async function selectChapter(chapterId, { autoOpenPlayer = true, autoPlay = false, fromStart = false } = {}) {
    if (!drama) return;
    const nextCh = (drama.chapters || []).find((c) => c.id === chapterId && c.status === 'published');
    if (!nextCh) return;

    if (chapter && chapter.id === nextCh.id) {
      if (standalone && autoOpenPlayer) standaloneView = 'player';
      if (!standalone) {
        document.body.classList.remove('drama-cold');
        if (autoOpenPlayer) closeSubview();
      }
      renderCurrentSurface();
      paintPlayerState();
      if (autoPlay) await playCurrent({ fromStart });
      return;
    }

    const mySelect = ++selectGen;
    const wasPlaying = isPlaying();
    if (chapter) persistProgress({ force: true });
    if (wasPlaying) {
      playGen += 1;
      audio.pause();
    }
    stopAllTrailers();

    chapter = nextCh;
    hasPlayedCurrent = false;
    hasSeekedCurrent = false;
    activePlateSrc = nextCh.coverUrl || drama.cover?.wideUrl || '';
    hasAudioError = false;
    statusMsg = '';
    pausedAt = 0;

    audio.src = nextCh.audioUrl;
    audio.playbackRate = playbackRate;
    const rawStartAt = (fromStart || nextCh.progress?.finished) ? 0 : Math.max(0, Number(nextCh.progress?.positionSec) || 0);
    const startAt = rawStartAt > 0
      ? computeResumePosition(rawStartAt, nextCh.progress?.updatedAt, { durationSec: Number(nextCh.durationSec) || 0 })
      : 0;
    pendingStartAt = startAt;

    const applyStart = () => {
      if (mySelect !== selectGen || chapter?.id !== nextCh.id) return;
      const target = pendingStartAt;
      if (target > 0 && Number.isFinite(audio.duration) && target < audio.duration - 2) {
        try { audio.currentTime = target; } catch { /* ignore */ }
      }
      audio.playbackRate = playbackRate;
      paintProgressUI();
      syncPositionState();
    };
    if (audio.readyState >= 1) applyStart();
    else audio.addEventListener('loadedmetadata', applyStart, { once: true });

    if (!standalone && !nextCh.progress?.finished && startAt >= 15) {
      saveLastSnapshot(drama, nextCh, startAt, false);
      coldSnapshot = getLastSnapshot();
    }

    if (standalone) {
      if (autoOpenPlayer) standaloneView = 'player';
    } else {
      document.body.classList.remove('drama-cold');
      if (autoOpenPlayer) closeSubview();
    }
    renderCurrentSurface();
    paintPlayerState();
    if (autoPlay) await playCurrent({ fromStart });
  }

  function makePhotoPlate({ imgUrl, objectPosition = '50% 38%', showTrailer = false, extraClass = '', targetDrama = drama } = {}) {
    const wrap = document.createElement('div');
    wrap.className = `drama-plate${extraClass ? ` ${extraClass}` : ''}`;
    const img = document.createElement('img');
    img.src = imgUrl;
    img.alt = '';
    img.draggable = false;
    img.style.objectPosition = objectPosition;
    img.className = extraClass.includes('player-plate') ? 'drama-player-plate-img' : '';
    wrap.append(img);

    if (showTrailer && targetDrama?.trailer) {
      const video = document.createElement('video');
      video.className = 'drama-inline-video hidden';
      video.volume = volume;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.setAttribute('controlsList', 'nodownload');
      video.disablePictureInPicture = true;
      video.addEventListener('contextmenu', (ev) => ev.preventDefault());

      const tb = document.createElement('button');
      tb.type = 'button';
      tb.className = 'drama-trailer-btn';
      tb.setAttribute('aria-pressed', 'false');
      tb.innerHTML = '<svg class="ico ico-play"><use href="#i-play"/></svg><svg class="ico ico-pause"><use href="#i-pause"/></svg>';
      const lbl = document.createElement('span');
      lbl.className = 'drama-trailer-label';
      lbl.textContent = trailerIdleLabel(targetDrama);
      tb.append(lbl);

      const expand = document.createElement('button');
      expand.type = 'button';
      expand.className = 'drama-trailer-expand hidden';
      expand.setAttribute('aria-label', '放大看预告片');
      expand.innerHTML = '<svg class="ico"><use href="#i-fullscreen"/></svg>';
      expand.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const at = Number(video.currentTime) || 0;
        openTrailerModal({ startAt: at, targetDrama });
      });

      tb.addEventListener('click', (ev) => {
        ev.stopPropagation();
        startInlineTrailer(wrap, video, tb, lbl, expand, targetDrama);
      });

      wrap.append(video, tb, expand);
    }
    return wrap;
  }

  function buildChapterList({ autoPlayOnClick = true, targetDrama = drama } = {}) {
    const ul = document.createElement('ul');
    ul.className = 'drama-chapter-list';
    const isSameDrama = Boolean(targetDrama && drama && targetDrama.id === drama.id);
    for (const ch of targetDrama?.chapters || []) {
      const li = document.createElement('li');
      const isCur = isSameDrama && chapter?.id === ch.id;
      const st = formatChapterListStatus(ch, {
        isCurrent: isCur,
        isPlaying: isCur && isPlaying(),
        currentSec: isCur ? currentPlaybackSec() : (Number(ch.progress?.positionSec) || 0),
      });
      li.className = st.cls ? `is-${st.cls}` : '';

      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'drama-chapter-row';
      row.disabled = ch.status !== 'published';

      const no = document.createElement('span');
      no.className = 'drama-ch-no';
      no.textContent = ch.numeral;
      const t = document.createElement('span');
      t.className = 'drama-ch-title';
      t.textContent = ch.title;
      const m = document.createElement('span');
      m.className = 'drama-ch-meta num';
      m.textContent = st.text;

      row.append(no, t, m);
      if (ch.status === 'published') {
        row.addEventListener('click', () => selectChapterFromDrama(targetDrama, ch.id, { autoOpenPlayer: true, autoPlay: autoPlayOnClick }));
      }
      li.append(row);
      ul.append(li);
    }
    return ul;
  }

  function buildSceneList({ showSubtitle = false } = {}) {
    const ol = document.createElement('ol');
    ol.className = 'sec-list drama-scenes';
    for (const sc of chapter?.scenes || []) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sec-row drama-scene-btn';

      const tc = document.createElement('span');
      tc.className = 'sec-time mono num';
      const dot = document.createElement('i');
      dot.className = 'sec-dot';
      dot.setAttribute('aria-hidden', 'true');
      tc.append(dot, document.createTextNode(formatClock(sc.startSec)));

      const body = document.createElement('span');
      body.className = 'sec-main';
      const title = document.createElement('span');
      title.className = 'sec-name';
      title.textContent = sc.title;
      body.append(title);
      if (showSubtitle && sc.subtitle) {
        const sub = document.createElement('small');
        sub.className = 'sec-sub';
        sub.textContent = sc.subtitle;
        body.append(sub);
      }

      b.append(tc, body);
      b.addEventListener('click', () => {
        seekTo(sc.startSec);
        playCurrent();
      });
      li.append(b);
      ol.append(li);
    }
    return ol;
  }

  function buildFinishedCard() {
    const isFinished = Boolean(chapter && (audio.ended || chapter.progress?.finished));
    if (!isFinished) return null;
    const card = document.createElement('section');
    card.className = 'drama-finished-card';
    card.id = 'dramaFinishedCard';

    const eye = document.createElement('p');
    eye.className = 'drama-eyebrow';
    eye.textContent = '本章已听完';
    card.append(eye);

    const nextCh = (drama?.chapters || []).find((c) => c.number === (chapter.number + 1));
    const actions = document.createElement('div');
    actions.className = 'drama-finished-actions';

    if (nextCh?.status === 'published') {
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'drama-cta-btn';
      nextBtn.innerHTML = `<svg class="ico"><use href="#i-play"/></svg><span>下一章 · ${nextCh.title}</span>`;
      nextBtn.addEventListener('click', () => selectChapter(nextCh.id, { autoOpenPlayer: true, autoPlay: true, fromStart: true }));
      actions.append(nextBtn);
    } else {
      const note = document.createElement('p');
      note.className = 'drama-finished-note';
      note.textContent = nextCh ? `下一章《${nextCh.title}》制作中` : '已听到最新一章';
      card.append(note);
    }

    const replayBtn = document.createElement('button');
    replayBtn.type = 'button';
    replayBtn.className = 'pod-line-btn';
    replayBtn.textContent = '从头再听';
    replayBtn.addEventListener('click', () => playCurrent({ fromStart: true }));
    actions.append(replayBtn);

    if (drama?.characters?.some((c) => c.debuted)) {
      const castBtn = document.createElement('button');
      castBtn.type = 'button';
      castBtn.className = 'drama-text-link';
      castBtn.textContent = '看看人物 ›';
      castBtn.addEventListener('click', () => openCatalog('cast', { direct: true }));
      actions.append(castBtn);
    }

    card.append(actions);
    return card;
  }

  function openCharacterFromPlayer(charId) {
    if (!drama) return;
    const found = (drama.characters || []).find((c) => c.id === charId && c.debuted);
    if (found) selectedCharId = found.id;
    if (standalone) {
      standaloneView = isWideSplitViewport() ? 'cast' : (found ? 'person' : 'cast');
      renderStandalone();
      return;
    }
    ensureShell();
    catalogDrama = drama;
    catalogEnteredFromSeries = false;
    personOpenedFrom = 'player';
    catalogSeg = 'cast';
    subview = isWideSplitViewport() ? 'catalog' : (found ? 'person' : 'catalog');
    root.classList.remove('hidden');
    renderSubview();
  }

  function buildPersonDetailContent(charObj, { wide = false, targetDrama = drama } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'drama-person-detail';

    const hero = document.createElement('div');
    hero.className = 'drama-person-hero';
    const ph = document.createElement('div');
    ph.className = 'drama-person-photo';
    const img = document.createElement('img');
    img.src = charObj.avatarUrl;
    img.alt = charObj.name;
    img.draggable = false;
    ph.append(img);

    const meta = document.createElement('div');
    meta.className = 'drama-person-meta';
    if (charObj.role) {
      const eye = document.createElement('p');
      eye.className = 'drama-eyebrow';
      eye.textContent = charObj.role;
      meta.append(eye);
    }
    const name = document.createElement('h2');
    name.className = 'drama-h1 drama-person-name';
    name.textContent = charObj.name;
    meta.append(name);
    hero.append(ph, meta);
    wrap.append(hero);

    const body = document.createElement('div');
    body.className = 'drama-person-body';

    for (const seg of Array.isArray(charObj.bioSegments) ? charObj.bioSegments : []) {
      const p = document.createElement('p');
      p.className = 'drama-bio';
      p.textContent = seg.text;
      body.append(p);
    }

    const voices = Array.isArray(charObj.voices) ? charObj.voices : [];
    if (voices.length) {
      const vSec = document.createElement('p');
      vSec.className = 'drama-sec-lbl';
      vSec.textContent = '声音';
      body.append(vSec);

      const ul = document.createElement('ul');
      ul.className = 'drama-voice-list';
      for (const v of voices) {
        const li = document.createElement('li');
        const key = `${charObj.id}:${v.id}`;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'drama-voice-row';
        row.dataset.voiceKey = key;

        const pb = document.createElement('span');
        pb.className = 'drama-voice-pb';
        pb.innerHTML = '<svg class="ico ico-play"><use href="#i-play"/></svg><svg class="ico ico-pause"><use href="#i-pause"/></svg>';

        const main = document.createElement('span');
        main.className = 'drama-voice-main';
        const lbl = document.createElement('span');
        lbl.className = 'drama-voice-label';
        lbl.textContent = v.label;
        const prog = document.createElement('span');
        prog.className = 'drama-voice-prog';
        prog.append(document.createElement('i'));
        main.append(lbl, prog);

        const dur = document.createElement('span');
        dur.className = 'drama-voice-dur num';
        dur.textContent = v.durationSec ? formatShortClock(v.durationSec) : '';

        row.append(pb, main, dur);
        row.addEventListener('click', () => toggleCharacterVoice(charObj.id, v));
        li.append(row);
        ul.append(li);
      }
      body.append(ul);
    }

    const appeared = Array.isArray(charObj.appearedChapters) ? charObj.appearedChapters : [];
    if (appeared.length) {
      const aSec = document.createElement('p');
      aSec.className = 'drama-sec-lbl';
      aSec.textContent = '出场';
      body.append(aSec);

      const line = document.createElement('div');
      line.className = 'drama-appeared';
      appeared.forEach((ch, idx) => {
        if (idx > 0) line.append(document.createTextNode('、'));
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'drama-appeared-link';
        b.textContent = `${ch.label} ${ch.title}`;
        b.addEventListener('click', () => {
          stopVoiceClip({ reset: true });
          selectChapterFromDrama(targetDrama, ch.id, { autoOpenPlayer: true, autoPlay: false });
        });
        line.append(b);
      });
      if (wide && charObj.hasMoreChapters) {
        const later = document.createElement('span');
        later.className = 'drama-appeared-later';
        later.textContent = ' · 后面的章节听到了再出现';
        line.append(later);
      }
      body.append(line);
    }

    wrap.append(body);
    return wrap;
  }

  function buildCastGrid({ onSelect, targetDrama = drama }) {
    const chars = targetDrama?.characters || [];
    const grid = document.createElement('div');
    grid.className = 'drama-char-grid';
    for (const c of chars) {
      const fig = document.createElement('button');
      fig.type = 'button';
      fig.className = `drama-char-card${c.debuted ? '' : ' later'}${c.debuted && c.id === selectedCharId ? ' sel' : ''}`;
      fig.disabled = !c.debuted;

      const ph = document.createElement('div');
      ph.className = 'drama-char-ph';
      const img = document.createElement('img');
      img.src = c.avatarUrl;
      img.alt = c.name;
      img.draggable = false;
      ph.append(img);

      const cap = document.createElement('div');
      cap.className = 'drama-char-cap';
      const nm = document.createElement('strong');
      nm.textContent = c.name;
      const role = document.createElement('small');
      role.textContent = c.debuted ? (c.shortRole || c.appearedChapters?.[0]?.label || '') : '未登场';
      cap.append(nm, role);

      fig.append(ph, cap);
      if (c.debuted) {
        fig.addEventListener('click', () => onSelect(c));
      }
      grid.append(fig);
    }
    return grid;
  }

  // ════ 嵌入模式一级页渲染（dramaCold 与 dramaMain）════
  function renderEmbeddedPrimary() {
    if (standalone || !coldHost || !headHost || !bodyHost) return;

    if (loadingError && !drama) {
      document.body.classList.add('drama-cold');
      headHost.replaceChildren();
      bodyHost.replaceChildren();
      const box = document.createElement('div');
      box.className = 'drama-state-box';
      const h2 = document.createElement('h2');
      h2.className = 'drama-h1';
      h2.textContent = '打不开有声剧';
      const p = document.createElement('p');
      p.className = 'drama-state-sub';
      p.textContent = loadingError;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'pod-line-btn';
      retry.textContent = '重试';
      retry.addEventListener('click', () => activate({ forceRefresh: true }));
      box.append(h2, p, retry);
      coldHost.replaceChildren(box);
      return;
    }

    if (!drama) {
      document.body.classList.add('drama-cold');
      headHost.replaceChildren();
      bodyHost.replaceChildren();
      const box = document.createElement('div');
      box.className = 'drama-state-box';
      const h2 = document.createElement('h2');
      h2.className = 'drama-h1';
      h2.textContent = listLoaded ? '暂无有声剧' : '正在准备有声剧…';
      box.append(h2);
      if (listLoaded) {
        const sub = document.createElement('p');
        sub.className = 'drama-state-sub';
        sub.textContent = '把剧目放到服务器 dramas 目录后即可收听';
        box.append(sub);
      }
      coldHost.replaceChildren(box);
      return;
    }

    const started = Boolean(chapter);
    if (!started) {
      // ── 剧目页（没开听过，不显示统一播放器）──
      document.body.classList.add('drama-cold');
      headHost.replaceChildren();
      bodyHost.replaceChildren();
      if (activeInlineTrailer && coldHost.contains(activeInlineTrailer.plate)) return;

      const inner = document.createElement('div');
      inner.className = 'drama-cold-inner';

      const head = document.createElement('div');
      head.className = 'drama-cold-head';

      const h1 = document.createElement('h1');
      h1.className = 'drama-h1 serif';
      h1.textContent = drama.title;
      head.append(h1);

      const debutedCount = (drama.characters || []).filter((c) => c.debuted).length;
      if (drama.author || debutedCount > 0) {
        const byRow = document.createElement('div');
        byRow.className = 'drama-by-row';
        if (drama.author) {
          const by = document.createElement('span');
          by.className = 'drama-by';
          by.textContent = drama.author;
          byRow.append(by);
        }
        if (debutedCount > 0) {
          const castBtn = document.createElement('button');
          castBtn.type = 'button';
          castBtn.className = 'drama-cast-link';
          castBtn.textContent = `人物 ${debutedCount} ›`;
          castBtn.addEventListener('click', () => openCatalog('cast', { direct: true }));
          byRow.append(castBtn);
        }
        head.append(byRow);
      }

      const firstCh = pickResumeChapter();
      if (firstCh) {
        const primary = document.createElement('div');
        primary.className = 'drama-primary';

        const cta = document.createElement('button');
        cta.type = 'button';
        cta.className = 'drama-cta-btn';
        cta.id = 'dramaPrimaryBtn';
        cta.innerHTML = '<svg class="ico"><use href="#i-play"/></svg><span>开始听</span>';
        cta.addEventListener('click', () => {
          selectChapter(firstCh.id, { autoOpenPlayer: true, autoPlay: true, fromStart: false });
        });

        const where = document.createElement('div');
        where.className = 'drama-where';
        const em = document.createElement('em');
        em.textContent = `${firstCh.label} ${firstCh.title}`;
        const durLine = document.createElement('span');
        durLine.className = 'drama-where-sub';
        durLine.textContent = formatDurationMinutes(firstCh.durationSec);
        where.append(em, durLine);

        primary.append(cta, where);
        head.append(primary);
      }

      const plate = makePhotoPlate({
        imgUrl: drama.cover.wideUrl,
        objectPosition: drama.cover.objectPosition,
        showTrailer: true,
        extraClass: 'drama-cold-plate',
      });

      const listWrap = document.createElement('div');
      listWrap.className = 'drama-cold-list';
      listWrap.append(buildChapterList({ autoPlayOnClick: true }));
      if (drama.footerNote) {
        const foot = document.createElement('p');
        foot.className = 'drama-foot';
        foot.textContent = drama.footerNote;
        listWrap.append(foot);
      }

      inner.append(head, plate, listWrap);
      coldHost.replaceChildren(inner);
      return;
    }

    // ── 正在听这一章（显示统一播放器）──
    document.body.classList.remove('drama-cold');
    coldHost.replaceChildren();

    const castChars = (chapter.cast || [])
      .map((cid) => (drama.characters || []).find((c) => c.id === cid && c.debuted))
      .filter(Boolean);

    const headRow = document.createElement('div');
    headRow.className = 'drama-head-row';

    const titleLink = document.createElement('button');
    titleLink.type = 'button';
    titleLink.className = 'drama-title-link';
    titleLink.id = 'dramaOpenCatalog';
    titleLink.textContent = `${drama.title} ›`;
    titleLink.addEventListener('click', () => openCatalog('eps', { direct: true }));
    headRow.append(titleLink);

    if (castChars.length) {
      const whoAvatars = document.createElement('button');
      whoAvatars.type = 'button';
      whoAvatars.className = 'drama-who-avatars';
      whoAvatars.setAttribute('aria-label', '本章人物');
      for (const c of castChars.slice(0, 5)) {
        const img = document.createElement('img');
        img.src = c.avatarUrl;
        img.alt = c.name;
        img.draggable = false;
        whoAvatars.append(img);
      }
      whoAvatars.addEventListener('click', () => openCharacterFromPlayer(castChars[0]?.id));
      headRow.append(whoAvatars);
    }

    const chHeading = document.createElement('h1');
    chHeading.className = 'drama-ch-heading serif';
    chHeading.textContent = `${chapter.label} ${chapter.title}`;

    const plateUrl = activePlateSrc || chapter.coverUrl || drama.cover.wideUrl;
    const platePos = chapter.coverPosition || drama.cover.objectPosition;
    const plate = makePhotoPlate({
      imgUrl: plateUrl,
      objectPosition: platePos,
      extraClass: 'drama-player-plate',
    });

    headHost.replaceChildren(headRow, chHeading, plate);

    const bodyKids = [];
    const finishedCard = buildFinishedCard();
    if (finishedCard) bodyKids.push(finishedCard);
    bodyKids.push(buildSceneList({ showSubtitle: isWideSplitViewport() }));

    if (castChars.length) {
      const castSec = document.createElement('div');
      castSec.className = 'drama-cast-named';
      const secLbl = document.createElement('p');
      secLbl.className = 'drama-sec-lbl';
      secLbl.textContent = '本章人物';
      const row = document.createElement('div');
      row.className = 'drama-who-named';
      for (const c of castChars) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'drama-who-chip';
        const img = document.createElement('img');
        img.src = c.avatarUrl;
        img.alt = '';
        img.draggable = false;
        const sp = document.createElement('span');
        sp.textContent = c.name;
        b.append(img, sp);
        b.addEventListener('click', () => openCharacterFromPlayer(c.id));
        row.append(b);
      }
      castSec.append(secLbl, row);
      bodyKids.push(castSec);
    }

    bodyHost.replaceChildren(...bodyKids);
    paintProgressUI();
  }

  function buildSeriesListContent({ onPick }) {
    const wrap = document.createElement('div');
    wrap.className = 'drama-series-wrap';
    const groups = groupDramasByUniverse(dramas);
    for (const g of groups) {
      const sec = document.createElement('section');
      sec.className = 'drama-series-group';
      if (g.showHeading) {
        const h2 = document.createElement('h2');
        h2.className = 'drama-universe-head';
        h2.textContent = g.title;
        sec.append(h2);
      }
      const ul = document.createElement('ul');
      ul.className = 'drama-series-list';
      for (const item of g.dramas) {
        const li = document.createElement('li');
        const isCurrent = drama?.id === item.id;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = `drama-series-row${isCurrent ? ' is-current' : ''}`;

        const dot = document.createElement('span');
        dot.className = `drama-series-dot${isCurrent ? ' on' : ''}`;
        dot.setAttribute('aria-hidden', 'true');

        const thumb = document.createElement('span');
        thumb.className = 'drama-series-thumb';
        const img = document.createElement('img');
        img.src = item.cover?.squareUrl || item.cover?.wideUrl || '';
        img.alt = '';
        img.draggable = false;
        thumb.append(img);

        const info = document.createElement('span');
        info.className = 'drama-series-info';
        const title = document.createElement('span');
        title.className = 'drama-series-title serif';
        title.textContent = item.title;
        const metaParts = [];
        if (item.author) metaParts.push(item.author);
        if (item.publishedCount > 0) {
          metaParts.push(item.chapterCount > item.publishedCount
            ? `已上架 ${item.publishedCount}/${item.chapterCount} 章`
            : `共 ${item.publishedCount} 章`);
        }
        const meta = document.createElement('span');
        meta.className = 'drama-series-meta';
        meta.textContent = metaParts.join(' · ');
        info.append(title, meta);

        const chev = document.createElement('span');
        chev.className = 'drama-series-chev';
        chev.setAttribute('aria-hidden', 'true');
        chev.textContent = '›';

        row.append(dot, thumb, info, chev);
        row.addEventListener('click', () => onPick(item));
        li.append(row);
        ul.append(li);
      }
      sec.append(ul);
      wrap.append(sec);
    }
    return wrap;
  }

  // ════ 嵌入模式二级层（多剧剧目列表 / 单剧目录 / 人物详情）════
  function renderSubview() {
    if (standalone || !root || !subview) return;
    const stage = root.querySelector('#dramaStage');
    if (!stage) return;

    const wide = isWideSplitViewport();
    const viewDrama = catalogDrama || drama;

    // 多部剧 / 宇宙层级：目录顶部先是剧目列表，再进单剧
    if (subview === 'dramas' && dramas.length > 1) {
      const page = document.createElement('div');
      page.className = 'drama-page drama-series-page';
      const top = document.createElement('header');
      top.className = 'drama-top';
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'back-btn drama-back';
      backBtn.setAttribute('aria-label', '返回有声剧');
      backBtn.innerHTML = `${backArrowSvg()}<span>有声剧</span>`;
      backBtn.addEventListener('click', closeSubview);
      top.append(backBtn);

      const scroll = document.createElement('div');
      scroll.className = 'drama-scroll';
      scroll.append(buildSeriesListContent({
        async onPick(item) {
          try {
            const { d } = await fetchDramaDetail(item.id);
            catalogDrama = d;
            const firstDebuted = (d.characters || []).find((c) => c.debuted);
            selectedCharId = firstDebuted?.id || '';
            catalogSeg = 'eps';
            catalogEnteredFromSeries = true;
            subview = 'catalog';
            renderSubview();
          } catch { /* ignore */ }
        },
      }));
      page.append(top, scroll);
      stage.replaceChildren(page);
      return;
    }

    if (!viewDrama) return;

    if (subview === 'person' && !wide) {
      const charObj = (viewDrama.characters || []).find((c) => c.id === selectedCharId && c.debuted);
      if (!charObj) {
        subview = 'catalog';
        catalogSeg = 'cast';
      } else {
        const page = document.createElement('div');
        page.className = 'drama-page drama-person-page';
        const top = document.createElement('header');
        top.className = 'drama-top';
        const backPerson = document.createElement('button');
        backPerson.type = 'button';
        backPerson.className = 'back-btn drama-back';
        backPerson.setAttribute('aria-label', '返回有声剧');
        backPerson.innerHTML = `${backArrowSvg()}<span>有声剧</span>`;
        backPerson.addEventListener('click', () => {
          stopVoiceClip({ reset: true });
          if (personOpenedFrom === 'player') {
            closeSubview();
            return;
          }
          subview = 'catalog';
          catalogSeg = 'cast';
          renderSubview();
        });
        top.append(backPerson);
        const scroll = document.createElement('div');
        scroll.className = 'drama-scroll';
        scroll.append(buildPersonDetailContent(charObj, { wide: false, targetDrama: viewDrama }));
        page.append(top, scroll);
        stage.replaceChildren(page);
        paintVoiceClipState();
        return;
      }
    }

    // 单剧目录二级页（剧集 / 人物）
    const page = document.createElement('div');
    page.className = 'drama-page drama-catalog-page';

    const top = document.createElement('header');
    top.className = 'drama-top';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'back-btn drama-back';
    const backToSeries = dramas.length > 1 && catalogEnteredFromSeries;
    backBtn.setAttribute('aria-label', backToSeries ? '返回剧目' : '返回有声剧');
    backBtn.innerHTML = `${backArrowSvg()}<span>${backToSeries ? '剧目' : '有声剧'}</span>`;
    backBtn.addEventListener('click', () => {
      stopVoiceClip({ reset: true });
      if (activeInlineTrailer && root?.contains(activeInlineTrailer.plate)) stopInlineTrailer();
      if (backToSeries) {
        subview = 'dramas';
        renderSubview();
      } else {
        closeSubview();
      }
    });
    top.append(backBtn);

    const scroll = document.createElement('div');
    scroll.className = 'drama-scroll drama-catalog-scroll';

    const h1 = document.createElement('h1');
    h1.className = 'drama-h1 serif';
    h1.textContent = viewDrama.title;
    scroll.append(h1);
    if (viewDrama.author) {
      const by = document.createElement('p');
      by.className = 'drama-by';
      by.textContent = viewDrama.author;
      scroll.append(by);
    }

    const seg = document.createElement('div');
    seg.className = 'seg drama-seg';
    seg.setAttribute('role', 'tablist');
    for (const [id, label] of [['eps', '剧集'], ['cast', '人物']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(catalogSeg === id));
      b.setAttribute('aria-checked', String(catalogSeg === id));
      b.textContent = label;
      b.addEventListener('click', () => {
        if (catalogSeg === id) return;
        stopVoiceClip({ reset: true });
        if (activeInlineTrailer && root?.contains(activeInlineTrailer.plate)) stopInlineTrailer();
        catalogSeg = id;
        renderSubview();
      });
      seg.append(b);
    }
    scroll.append(seg);

    if (catalogSeg === 'eps') {
      const plate = makePhotoPlate({
        imgUrl: viewDrama.cover.wideUrl,
        objectPosition: viewDrama.cover.objectPosition,
        showTrailer: true,
        extraClass: 'drama-catalog-plate',
        targetDrama: viewDrama,
      });
      scroll.append(plate, buildChapterList({ autoPlayOnClick: true, targetDrama: viewDrama }));
      if (viewDrama.footerNote) {
        const foot = document.createElement('p');
        foot.className = 'drama-foot';
        foot.textContent = viewDrama.footerNote;
        scroll.append(foot);
      }
    } else {
      const debuted = (viewDrama.characters || []).filter((c) => c.debuted);
      if (!selectedCharId || !debuted.some((c) => c.id === selectedCharId)) {
        selectedCharId = debuted[0]?.id || '';
      }
      const selected = debuted.find((c) => c.id === selectedCharId) || null;
      const castWrap = document.createElement('div');
      castWrap.className = wide ? 'drama-cast-split' : 'drama-cast-stack';
      const grid = buildCastGrid({
        targetDrama: viewDrama,
        onSelect(c) {
          if (selectedCharId !== c.id) stopVoiceClip({ reset: true });
          selectedCharId = c.id;
          personOpenedFrom = 'catalog';
          if (!wide) subview = 'person';
          renderSubview();
        },
      });
      castWrap.append(grid);
      if (wide && selected) {
        const detailCol = document.createElement('div');
        detailCol.className = 'drama-cast-detail-col';
        detailCol.append(buildPersonDetailContent(selected, { wide: true, targetDrama: viewDrama }));
        castWrap.append(detailCol);
      }
      scroll.append(castWrap);
    }

    page.append(top, scroll);
    stage.replaceChildren(page);
    paintVoiceClipState();
  }

  async function openCatalog(seg = 'eps', { direct = false } = {}) {
    if (standalone) {
      standaloneView = seg === 'cast' ? 'cast' : 'home';
      renderStandalone();
      return;
    }
    ensureShell();
    root.classList.remove('hidden');
    if (!listLoaded || !drama) {
      try {
        await loadList();
        if (dramas.length && !drama) await loadDrama(dramas[0].id);
      } catch { /* ignore */ }
    }
    if (!drama && !dramas.length) {
      closeSubview();
      return;
    }
    catalogDrama = drama;
    if (!direct && dramas.length > 1) {
      catalogEnteredFromSeries = true;
      subview = 'dramas';
    } else {
      catalogEnteredFromSeries = false;
      catalogSeg = seg === 'cast' ? 'cast' : 'eps';
      subview = 'catalog';
    }
    renderSubview();
    root.querySelector('.drama-back')?.focus?.();
  }

  // ════ 独立只听剧模式（standalone === true，不加载电台与 .transport）════
  function buildStandaloneDock() {
    const dock = document.createElement('div');
    dock.className = 'pod-dock drama-dock';
    dock.id = 'dramaDock';

    const statusWrap = document.createElement('div');
    statusWrap.className = 'pod-status hidden';
    statusWrap.id = 'dramaStatusWrap';
    statusWrap.setAttribute('role', 'status');

    const scrub = document.createElement('div');
    scrub.className = 'pod-scrub';
    scrub.id = 'dramaBar';
    scrub.setAttribute('role', 'slider');
    scrub.setAttribute('aria-label', '播放进度');
    scrub.setAttribute('tabindex', '0');

    const bubble = document.createElement('div');
    bubble.className = 'pod-scrub-bubble hidden';
    bubble.id = 'dramaScrubBubble';
    bubble.setAttribute('aria-hidden', 'true');
    const bTime = document.createElement('b');
    bTime.className = 'num';
    const bScene = document.createElement('span');
    bubble.append(bTime, bScene);

    const track = document.createElement('div');
    track.className = 'pod-scrub-track';
    const fill = document.createElement('div');
    fill.className = 'pod-scrub-fill';
    fill.id = 'dramaBarFill';

    const ticks = document.createElement('div');
    ticks.className = 'pod-scrub-ticks';
    const totalSec = Number(chapter?.durationSec) || 0;
    if (totalSec > 0 && Array.isArray(chapter?.scenes)) {
      for (const sc of chapter.scenes) {
        const s = Number(sc.startSec) || 0;
        if (s <= 0 || s >= totalSec) continue;
        const tk = document.createElement('i');
        tk.style.left = `${((s / totalSec) * 100).toFixed(2)}%`;
        ticks.append(tk);
      }
    }

    const knob = document.createElement('span');
    knob.className = 'pod-scrub-knob';
    knob.id = 'dramaBarKnob';
    track.append(fill, ticks, knob);
    scrub.append(bubble, track);

    const times = document.createElement('div');
    times.className = 'pod-times num';
    const curT = document.createElement('span');
    curT.id = 'dramaCurTime';
    curT.textContent = '00:00';
    const remT = document.createElement('span');
    remT.id = 'dramaRemTime';
    remT.textContent = `−${formatClock(chapter?.durationSec || 0)}`;
    times.append(curT, remT);

    const ctl = document.createElement('div');
    ctl.className = 'pod-ctl';
    ctl.innerHTML = `
      <button class="pod-side-btn num" id="dramaRateBtn" type="button" aria-label="倍速">${formatRateLabel(playbackRate)}</button>
      <button class="pod-skip-btn" id="dramaBack15" type="button" aria-label="后退 15 秒">${skipIconSvg('back')}</button>
      <button class="pod-play-btn" id="dramaPlayBtn" type="button" aria-label="播放">
        <svg class="ico ico-play"><use href="#i-play"/></svg>
        <svg class="ico ico-pause"><use href="#i-pause"/></svg>
      </button>
      <button class="pod-skip-btn" id="dramaFwd30" type="button" aria-label="前进 30 秒">${skipIconSvg('fwd')}</button>
      <div class="pod-sleep-anchor">
        <button class="pod-side-btn right" id="dramaSleepBtn" type="button" aria-label="定时停止">定时</button>
      </div>
    `;

    dock.append(statusWrap, scrub, times, ctl);

    dock.querySelector('#dramaPlayBtn').addEventListener('click', () => {
      if (isPlaying()) pauseCurrent();
      else playCurrent();
    });
    dock.querySelector('#dramaBack15').addEventListener('click', () => seekBy(-15));
    dock.querySelector('#dramaFwd30').addEventListener('click', () => seekBy(30));
    dock.querySelector('#dramaRateBtn').addEventListener('click', cycleRate);
    dock.querySelector('#dramaSleepBtn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      globalThis.claudioSleep?.open?.();
    });
    globalThis.claudioSleep?.sync?.();

    const shell = root?.querySelector('.drama-shell');
    const paintBubble = (step) => {
      const clampedLeft = Math.min(86, Math.max(14, step.frac * 100));
      bubble.style.left = `${clampedLeft.toFixed(2)}%`;
      bubble.classList.remove('hidden');
      bubble.classList.toggle('cancelled', Boolean(step.cancelled));
      if (step.cancelled) {
        const cur = currentPlaybackSec();
        bTime.textContent = formatClock(cur);
        bScene.textContent = '松手取消';
        paintStandaloneTrackAt(cur);
      } else {
        bTime.textContent = formatClock(step.sec);
        const scIdx = activeSceneIndex(chapter?.scenes, step.sec);
        const scName = scIdx >= 0 ? (chapter.scenes[scIdx]?.title || '') : '';
        const fineTag = step.precision === 'quarter' ? '超精细' : step.precision === 'half' ? '精细' : '';
        bScene.textContent = [scName, fineTag].filter(Boolean).join(' · ');
        paintStandaloneTrackAt(step.sec);
      }
    };

    standaloneScrubber?.destroy();
    standaloneScrubber = attachScrubber(scrub, {
      trackSelector: '.pod-scrub-track',
      getDuration: currentDurationSec,
      getCurrentTime: currentPlaybackSec,
      getChapters: () => chapter?.scenes || [],
      canSeek: () => Boolean(chapter && currentDurationSec() > 0),
      onScrubStart(step) {
        shell?.classList.add('is-scrubbing');
        scrub.classList.add('scrubbing');
        paintBubble(step);
      },
      onScrubMove: paintBubble,
      onScrubEnd({ committed }) {
        shell?.classList.remove('is-scrubbing');
        scrub.classList.remove('scrubbing');
        bubble.classList.add('hidden');
        if (!committed) paintProgressUI();
      },
      onCommit(sec) { seekTo(sec); },
    });

    return dock;
  }

  function renderStandalone() {
    if (!standalone || !root) return;
    const stage = root.querySelector('#dramaStage');
    if (!stage) return;
    standaloneScrubber?.destroy();
    standaloneScrubber = null;

    if (!drama) {
      const box = document.createElement('div');
      box.className = 'drama-state-box';
      const h2 = document.createElement('h2');
      h2.className = 'drama-h1';
      h2.textContent = loadingError ? '打不开有声剧' : '暂无有声剧';
      box.append(h2);
      if (loadingError) {
        const sub = document.createElement('p');
        sub.className = 'drama-state-sub';
        sub.textContent = loadingError;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'pod-line-btn';
        retry.textContent = '重试';
        retry.addEventListener('click', () => activate({ forceRefresh: true }));
        box.append(sub, retry);
      }
      stage.replaceChildren(box);
      return;
    }

    if (standaloneView === 'player' && chapter) {
      const wide = isWideSplitViewport();
      const castChars = (chapter.cast || [])
        .map((cid) => (drama.characters || []).find((c) => c.id === cid && c.debuted))
        .filter(Boolean);

      const page = document.createElement('div');
      page.className = `drama-page drama-player${wide ? ' drama-standalone-player-split' : ''}`;

      const colA = document.createElement('div');
      colA.className = 'drama-col drama-col-a';
      const top = document.createElement('header');
      top.className = 'drama-top drama-standalone-top';
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'back-btn drama-back';
      back.innerHTML = `${backArrowSvg()}<span>${drama.title}</span>`;
      back.addEventListener('click', () => { standaloneView = 'home'; renderStandalone(); });
      top.append(back);
      if (!wide && castChars.length) {
        const whoAvatars = document.createElement('button');
        whoAvatars.type = 'button';
        whoAvatars.className = 'drama-who-avatars';
        whoAvatars.setAttribute('aria-label', '本章人物');
        for (const c of castChars.slice(0, 5)) {
          const img = document.createElement('img');
          img.src = c.avatarUrl;
          img.alt = c.name;
          img.draggable = false;
          whoAvatars.append(img);
        }
        whoAvatars.addEventListener('click', () => openCharacterFromPlayer(castChars[0]?.id));
        top.append(whoAvatars);
      }

      const h1 = document.createElement('h1');
      h1.className = 'drama-ch-heading serif';
      h1.textContent = `${chapter.label} ${chapter.title}`;
      const plate = makePhotoPlate({
        imgUrl: activePlateSrc || chapter.coverUrl || drama.cover.wideUrl,
        objectPosition: chapter.coverPosition || drama.cover.objectPosition,
        extraClass: 'drama-player-plate',
      });
      const finishedCard = buildFinishedCard();
      const dock = buildStandaloneDock();
      const scroll = document.createElement('div');
      scroll.className = 'drama-scroll';
      if (finishedCard) scroll.append(finishedCard);
      scroll.append(buildSceneList({ showSubtitle: wide }));

      if (wide) {
        if (castChars.length) {
          const castSec = document.createElement('div');
          castSec.className = 'drama-cast-named';
          const secLbl = document.createElement('p');
          secLbl.className = 'drama-sec-lbl';
          secLbl.textContent = '本章人物';
          const row = document.createElement('div');
          row.className = 'drama-who-named';
          for (const c of castChars) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'drama-who-chip';
            const img = document.createElement('img');
            img.src = c.avatarUrl;
            img.alt = '';
            img.draggable = false;
            const sp = document.createElement('span');
            sp.textContent = c.name;
            b.append(img, sp);
            b.addEventListener('click', () => openCharacterFromPlayer(c.id));
            row.append(b);
          }
          castSec.append(secLbl, row);
          scroll.append(castSec);
        }
        const leftBody = document.createElement('div');
        leftBody.className = 'drama-standalone-left';
        leftBody.append(plate, h1);
        colA.append(top, leftBody, dock);
        const colB = document.createElement('div');
        colB.className = 'drama-col drama-col-b';
        colB.append(scroll);
        page.append(colA, colB);
      } else {
        const headerBlock = document.createElement('div');
        headerBlock.className = 'drama-standalone-player-head';
        headerBlock.append(h1, plate);
        colA.append(top, headerBlock, scroll, dock);
        page.append(colA);
      }

      stage.replaceChildren(page);
      if (statusMsg) setStatus(statusMsg, { showRetry: hasAudioError });
      paintPlayerState();
      return;
    }

    if (standaloneView === 'person' && !isWideSplitViewport()) {
      const charObj = (drama.characters || []).find((c) => c.id === selectedCharId && c.debuted);
      if (charObj) {
        const page = document.createElement('div');
        page.className = 'drama-page drama-person-page';
        const top = document.createElement('header');
        top.className = 'drama-top';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'back-btn drama-back';
        back.setAttribute('aria-label', '返回有声剧');
        back.innerHTML = `${backArrowSvg()}<span>有声剧</span>`;
        back.addEventListener('click', () => { stopVoiceClip({ reset: true }); standaloneView = 'cast'; renderStandalone(); });
        top.append(back);
        const scroll = document.createElement('div');
        scroll.className = 'drama-scroll';
        scroll.append(buildPersonDetailContent(charObj, { wide: false }));
        page.append(top, scroll);
        stage.replaceChildren(page);
        paintVoiceClipState();
        return;
      }
      standaloneView = 'cast';
    }

    if (standaloneView === 'dramas' && dramas.length > 1) {
      const page = document.createElement('div');
      page.className = 'drama-page drama-series-page';
      const scroll = document.createElement('div');
      scroll.className = 'drama-scroll';
      scroll.append(buildSeriesListContent({
        async onPick(item) {
          try {
            await loadDrama(item.id);
            standaloneView = 'home';
            renderStandalone();
          } catch { /* ignore */ }
        },
      }));
      page.append(scroll);
      stage.replaceChildren(page);
      return;
    }

    const page = document.createElement('div');
    page.className = 'drama-page drama-standalone-home';
    const top = document.createElement('header');
    top.className = 'drama-top drama-standalone-top';
    if (dramas.length > 1) {
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'back-btn drama-back';
      back.setAttribute('aria-label', '返回剧目');
      back.innerHTML = `${backArrowSvg()}<span>剧目</span>`;
      back.addEventListener('click', () => {
        stopVoiceClip({ reset: true });
        stopAllTrailers();
        standaloneView = 'dramas';
        renderStandalone();
      });
      top.append(back);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'drama-top-spacer';
      top.append(spacer);
    }
    const nav = document.createElement('nav');
    nav.className = 'drama-top-tabs';
    nav.setAttribute('aria-label', '有声剧板块');
    for (const [id, lbl] of [['home', '剧集'], ['cast', '人物']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'drama-top-tab';
      b.setAttribute('aria-current', standaloneView === id ? 'page' : 'false');
      b.textContent = lbl;
      b.addEventListener('click', () => {
        if (standaloneView === id) return;
        stopVoiceClip({ reset: true });
        stopAllTrailers();
        standaloneView = id;
        renderStandalone();
      });
      nav.append(b);
    }
    top.append(nav);
    page.append(top);

    const scroll = document.createElement('div');
    scroll.className = 'drama-scroll';

    if (standaloneView === 'cast') {
      const h1 = document.createElement('h1');
      h1.className = 'drama-h1 serif';
      h1.textContent = drama.title;
      scroll.append(h1);
      if (drama.author) {
        const by = document.createElement('p');
        by.className = 'drama-by';
        by.textContent = drama.author;
        scroll.append(by);
      }
      const debuted = (drama.characters || []).filter((c) => c.debuted);
      if (!selectedCharId || !debuted.some((c) => c.id === selectedCharId)) selectedCharId = debuted[0]?.id || '';
      const selected = debuted.find((c) => c.id === selectedCharId) || null;
      const wide = isWideSplitViewport();
      const grid = buildCastGrid({
        onSelect(c) {
          if (selectedCharId !== c.id) stopVoiceClip({ reset: true });
          selectedCharId = c.id;
          if (!wide) standaloneView = 'person';
          renderStandalone();
        },
      });
      if (wide && selected) {
        const split = document.createElement('div');
        split.className = 'drama-cast-split';
        const dCol = document.createElement('div');
        dCol.className = 'drama-cast-detail-col';
        dCol.append(buildPersonDetailContent(selected, { wide: true }));
        split.append(grid, dCol);
        scroll.append(split);
      } else {
        scroll.append(grid);
      }
      page.append(scroll);
      stage.replaceChildren(page);
      paintVoiceClipState();
      return;
    }

    const inner = document.createElement('div');
    inner.className = 'drama-cold-inner drama-standalone-grid';

    const head = document.createElement('div');
    head.className = 'drama-cold-head';
    if (drama.eyebrow) {
      const eye = document.createElement('p');
      eye.className = 'drama-eyebrow';
      eye.textContent = drama.eyebrow;
      head.append(eye);
    }
    const h1 = document.createElement('h1');
    h1.className = 'drama-h1 serif';
    h1.textContent = drama.title;
    head.append(h1);
    if (drama.author) {
      const by = document.createElement('p');
      by.className = 'drama-by';
      by.textContent = drama.author;
      head.append(by);
    }

    const firstCh = pickResumeChapter();
    if (firstCh) {
      const pos = Number(firstCh.progress?.positionSec) || 0;
      const dur = Number(firstCh.durationSec) || 0;
      const hasProg = !firstCh.progress?.finished && pos >= 10;
      const primary = document.createElement('div');
      primary.className = 'drama-primary';

      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'drama-cta-btn';
      cta.id = 'dramaPrimaryBtn';
      cta.innerHTML = `<svg class="ico"><use href="#i-play"/></svg><span>${hasProg ? '接着听' : '开始听'}</span>`;
      cta.addEventListener('click', () => {
        selectChapter(firstCh.id, { autoOpenPlayer: true, autoPlay: true, fromStart: false });
      });

      const where = document.createElement('div');
      where.className = 'drama-where';
      const em = document.createElement('em');
      em.textContent = `${firstCh.label} ${firstCh.title}`;
      const durLine = document.createElement('span');
      durLine.className = 'drama-where-sub';
      durLine.textContent = hasProg && dur > pos
        ? `还剩 ${formatRemainingMinutes(dur - pos)}`
        : formatDurationMinutes(dur);
      where.append(em, durLine);

      primary.append(cta, where);
      head.append(primary);
    }

    const plate = makePhotoPlate({
      imgUrl: drama.cover.wideUrl,
      objectPosition: drama.cover.objectPosition,
      showTrailer: true,
      extraClass: 'drama-cold-plate',
    });

    const listWrap = document.createElement('div');
    listWrap.className = 'drama-cold-list';
    listWrap.append(buildChapterList({ autoPlayOnClick: true }));
    if (drama.footerNote) {
      const foot = document.createElement('p');
      foot.className = 'drama-foot';
      foot.textContent = drama.footerNote;
      listWrap.append(foot);
    }

    inner.append(head, plate, listWrap);
    scroll.append(inner);
    page.append(scroll);
    stage.replaceChildren(page);
  }

  function renderCurrentSurface() {
    if (standalone) renderStandalone();
    else renderEmbeddedPrimary();
  }

  async function activate({ dramaId = '', chapterId = '', forceRefresh = false } = {}) {
    if (standalone) {
      ensureShell();
      root.classList.remove('hidden');
    } else {
      if (globalThis.claudioShell?.getTab?.() !== 'drama') {
        globalThis.claudioShell?.setTab?.('drama');
      }
      closeSubview();
    }

    if (drama && !dramaId && !chapterId && !forceRefresh) {
      if (!standalone && !chapter && hasDramaStarted(drama, chapter, getLocalAll()[drama.id])) {
        const target = pickResumeChapter();
        if (target) {
          await selectChapter(target.id, { autoOpenPlayer: true, autoPlay: false });
          return;
        }
      }
      renderCurrentSurface();
      paintPlayerState();
      return;
    }

    if (!dramaId && !chapterId && !forceRefresh && activatePromise) {
      return activatePromise;
    }

    if (!drama && !standalone) {
      document.body.classList.add('drama-cold');
      renderEmbeddedPrimary();
    }

    const job = (async () => {
      try {
        await loadList();
        if (!dramas.length) {
          drama = null;
          renderCurrentSurface();
          notifyState();
          return;
        }
        await loadDrama(dramaId || drama?.id || dramas[0].id);
        if (chapterId) {
          await selectChapter(chapterId, { autoOpenPlayer: true, autoPlay: false });
          return;
        }
        if (!standalone) {
          const localDrama = getLocalAll()[drama.id] || null;
          if (hasDramaStarted(drama, chapter, localDrama)) {
            const target = pickResumeChapter();
            if (target) {
              await selectChapter(target.id, { autoOpenPlayer: true, autoPlay: false });
              return;
            }
          }
          renderEmbeddedPrimary();
          notifyState();
        } else {
          if (isPlaying() && chapter) standaloneView = 'player';
          else standaloneView = 'home';
          renderStandalone();
        }
      } catch (error) {
        loadingError = error?.message || '请稍后重试';
        renderCurrentSurface();
        notifyState();
      }
    })();
    activatePromise = job;
    try { await job; } finally {
      if (activatePromise === job) activatePromise = null;
    }
  }

  function close({ silentTab = false } = {}) {
    if (standalone) return;
    closeTrailerModal();
    closeSubview();
    if (!silentTab) globalThis.claudioShell?.onPanelClose?.('drama');
  }

  audio.addEventListener('timeupdate', () => {
    paintProgressUI();
    if (isPlaying()) {
      if (globalThis.claudioSleep?.checkDue?.()) return;
      persistProgress();
      window.dispatchEvent(new CustomEvent('claudio:long-tick'));
      syncPositionState();
    }
  });
  audio.addEventListener('loadedmetadata', () => {
    paintProgressUI();
    syncPositionState();
  });
  audio.addEventListener('durationchange', () => {
    syncPositionState();
    notifyState();
  });
  audio.addEventListener('play', () => {
    if (isPriming(audio)) return;
    hasAudioError = false;
    setStatus('');
    installMediaSession();
    paintPlayerState();
  });
  audio.addEventListener('playing', () => {
    if (isPriming(audio)) return;
    hasPlayedCurrent = true;
  });
  audio.addEventListener('pause', () => {
    paintPlayerState();
  });
  audio.addEventListener('ended', () => {
    if (isPriming(audio)) return;
    globalThis.claudioSleep?.onSourceEnded?.('drama');
    persistProgress({ force: true, finished: true });
    renderCurrentSurface();
    paintPlayerState();
  });
  audio.addEventListener('error', () => {
    if (isPriming(audio)) return;
    hasAudioError = true;
    setStatus('音频加载出错', { showRetry: true });
    paintPlayerState();
  });

  voiceAudio.addEventListener('timeupdate', paintVoiceClipState);
  voiceAudio.addEventListener('play', () => { paintVoiceClipState(); syncGlobalPlayState(); });
  voiceAudio.addEventListener('pause', () => { paintVoiceClipState(); syncGlobalPlayState(); });
  voiceAudio.addEventListener('ended', () => { activeVoiceKey = ''; paintVoiceClipState(); syncGlobalPlayState(); });

  const stopForOtherAudio = () => {
    playGen += 1;
    if (!audio.paused) pauseCurrent({ silent: true });
    else syncGlobalPlayState();
    stopVoiceClip();
    stopAllTrailers();
    if (mediaSessionOwned) {
      mediaSessionOwned = false;
      clearMediaSession();
    }
  };
  window.addEventListener('claudio:dj-play', stopForOtherAudio);
  window.addEventListener('claudio:podcast-play', stopForOtherAudio);
  window.addEventListener('claudio:sound-elsewhere', stopForOtherAudio);
  window.addEventListener('pagehide', () => persistProgress({ force: true, beacon: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistProgress({ force: true });
  });
  window.addEventListener('claudio:tab-change', (event) => {
    if (standalone) return;
    if (event?.detail?.tab === 'drama') activate();
    else closeSubview();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || ev.key !== 'Escape') return;
    if (!standalone && globalThis.claudioShell?.hasHigherOverlay?.()) return;
    if (trailerModal) {
      ev.preventDefault();
      closeTrailerModal();
      return;
    }
    if (!standalone && isSubviewOpen()) {
      ev.preventDefault();
      if (subview === 'person') {
        stopVoiceClip({ reset: true });
        if (personOpenedFrom === 'player') {
          closeSubview();
          return;
        }
        subview = 'catalog';
        catalogSeg = 'cast';
        renderSubview();
        return;
      }
      if (subview === 'catalog' && dramas.length > 1 && catalogEnteredFromSeries) {
        stopVoiceClip({ reset: true });
        if (activeInlineTrailer && root?.contains(activeInlineTrailer.plate)) stopInlineTrailer();
        subview = 'dramas';
        renderSubview();
        return;
      }
      closeSubview();
      return;
    }
    if (standalone && standaloneView === 'person') {
      ev.preventDefault();
      stopVoiceClip({ reset: true });
      standaloneView = 'cast';
      renderStandalone();
    }
  });

  let lastWide = isWideSplitViewport();
  window.addEventListener('resize', () => {
    const nextWide = isWideSplitViewport();
    if (nextWide !== lastWide) {
      lastWide = nextWide;
      if (standalone) {
        if (nextWide && standaloneView === 'person') standaloneView = 'cast';
        renderStandalone();
      } else if (isSubviewOpen()) {
        if (nextWide && subview === 'person') { subview = 'catalog'; catalogSeg = 'cast'; }
        renderSubview();
      } else if (isDramaTab() && chapter) {
        // 只在已有章（非预告播放中）时重绘场次字幕显示，不重挂载冷态的预告片 <video>
        renderEmbeddedPrimary();
      }
    }
  });

  if (standalone) {
    activate();
  } else if (isDramaTab()) {
    activate();
  }

  const controller = {
    kind: 'drama',
    play: (opts) => playCurrent(opts),
    pause: (opts) => pauseCurrent(opts),
    toggle: () => (isPlaying() ? pauseCurrent() : playCurrent()),
    seek: (sec) => seekTo(sec),
    skipBy: (deltaSec) => seekBy(deltaSec),
    cycleSpeed: () => cycleRate(),
    nextSection: () => jumpScene(1),
    prevSection: () => jumpScene(-1),
    setVolume: (v) => applyVolume(v),
    getState: getControllerState,
    setStatus,
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
  };

  function reset({ clearLocal = false } = {}) {
    playGen += 1;
    selectGen += 1;
    if (!audio.paused) audio.pause();
    audio.removeAttribute('src');
    try { audio.load(); } catch { /* ignore */ }
    stopVoiceClip({ reset: true });
    stopAllTrailers();
    if (clearLocal) {
      try {
        localStorage.removeItem(storageKeyFor(STORAGE_KEY, storageScope));
        localStorage.removeItem(storageKeyFor(SNAPSHOT_KEY, storageScope));
      } catch { /* ignore */ }
    }
    dramas = [];
    drama = null;
    catalogDrama = null;
    chapter = null;
    selectedCharId = '';
    listLoaded = false;
    loadingError = '';
    hasPlayedCurrent = false;
    hasSeekedCurrent = false;
    pendingStartAt = 0;
    pausedAt = 0;
    coldSnapshot = standalone ? null : getLastSnapshot();
    if (mediaSessionOwned) {
      mediaSessionOwned = false;
      clearMediaSession();
    }
    syncGlobalPlayState();
  }

  function setScope(nextScope = '') {
    const clean = String(nextScope || '').trim();
    if (clean === storageScope) return;
    storageScope = clean;
    reset({ clearLocal: false });
  }

  return {
    open: activate,
    activate,
    close,
    openCatalog,
    selectChapter,
    playCurrent,
    pauseCurrent,
    isPlaying,
    isTrailerPlaying,
    stopTrailer: stopAllTrailers,
    seekTo,
    getCurrentSec: currentPlaybackSec,
    getDurationSec: currentDurationSec,
    setScope,
    reset,
    controller,
  };
}
