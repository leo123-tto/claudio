// 每周听讲一级页与播放引擎（两版共用；公用版只读收听，不展示试音、不上报进度、不暴露失败日志）。
// 独立 <audio> 元素，支持 iOS 锁屏 Media Session（含 seekto 与上一章/下一章跳章）；
// 播放控件通过 controller 接入统一播放器 .transport；播放时发 claudio:podcast-play 与电台/有声剧三方互斥。
import { isPriming, unlockOnFirstGesture } from './media-unlock.js?v=68';
import { computeResumePosition } from './scrubber.js?v=68';

const STORAGE_KEY = 'claudio-podcast-progress';
const SNAPSHOT_KEY = 'claudio-podcast-last';
const RATES = [0.85, 1, 1.25, 1.5];
const MEDIA_SESSION_ACTIONS = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'];

export function shouldPersistProgress({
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

export function formatDurationLabel(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  return `${m} 分钟`;
}

export function formatCnDate(isoDate, nowYear = new Date().getFullYear()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
  if (!m) return String(isoDate || '').trim();
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y !== nowYear) return `${y} 年 ${mo} 月 ${d} 日`;
  return `${mo} 月 ${d} 日`;
}

export function formatRemainingClock(sec) {
  const s = Math.max(0, Math.ceil(Number(sec) || 0));
  if (s <= 0) return '已听完';
  if (s < 60) return `剩 ${s} 秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r > 0 ? `剩 ${m} 分 ${r} 秒` : `剩 ${m} 分钟`;
}

export function formatRemainingMinutes(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s <= 0) return '已听完';
  if (s < 60) return '不到 1 分钟';
  return `${Math.max(1, Math.round(s / 60))} 分钟`;
}

export function formatRateLabel(rate) {
  const n = Number(rate) || 1;
  if (n === 1) return '1.0×';
  return `${n}×`;
}

export function activeChapterIndex(chapters, currentTime) {
  if (!Array.isArray(chapters) || !chapters.length) return -1;
  const t = Number(currentTime) || 0;
  let active = 0;
  for (let i = 0; i < chapters.length; i += 1) {
    if (t >= (Number(chapters[i]?.startSec) || 0) - 0.3) active = i;
  }
  return active;
}

export function formatSourceCitationParts(src) {
  const authors = String(src?.authors || '').trim();
  const journal = String(src?.journal || '').trim();
  const vol = String(src?.volume || '').trim();
  const issue = String(src?.issue || '').trim();
  const pages = String(src?.pages || '').trim();
  const citation = String(src?.citation || '').trim();
  const year = Number(src?.year) > 1900 ? String(src.year) : '';
  const volPages = [vol ? (issue ? `${vol}(${issue})` : vol) : '', pages].filter(Boolean).join(', ');
  return { authors, journal, volPages, citation, year };
}

// 规则 6：听讲页永远是「一期 + 播放器」：有听到一半的就是那期；都听完了或全未听过就是最新一期。
export function pickDefaultPodcastEpisode(episodes, currentId = '') {
  if (!Array.isArray(episodes) || !episodes.length) return null;
  if (currentId) {
    const existing = episodes.find((e) => e.id === currentId);
    if (existing) return existing;
  }
  const inProgress = episodes
    .filter((e) => !e.progress?.finished && (Number(e.progress?.positionSec) || 0) >= 15)
    .sort((a, b) => (Date.parse(b.progress?.updatedAt || '') || 0) - (Date.parse(a.progress?.updatedAt || '') || 0))[0];
  return inProgress || episodes[0];
}

// 规则 6：有比当前这期更新且没听过的期数时，在「第 N 期 · 全部」旁亮「● 新一期」。
export function hasNewerUnheardEpisode(episodes, currentId) {
  if (!Array.isArray(episodes) || !episodes.length || !currentId) return false;
  const curIdx = episodes.findIndex((e) => e.id === currentId);
  if (curIdx <= 0) return false;
  return episodes
    .slice(0, curIdx)
    .some((ep) => !ep.progress?.finished && (Number(ep.progress?.positionSec) || 0) < 15);
}

const WEEKDAY_MAP = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 按排期文案（默认「周日、周二、周五晚更新」）推算最近一个将要到来的「周X晚」，按北京时间计算；自定义排期原样返回。
export function nextPodcastSlotLabel(scheduleNote = '', now = new Date()) {
  const text = String(scheduleNote || '').trim();
  if (!text) return '周日晚';
  const days = [];
  for (const m of text.matchAll(/周([日天一二三四五六])/g)) {
    const d = WEEKDAY_MAP[m[1]];
    if (d !== undefined && !days.includes(d)) days.push(d);
  }
  if (!days.length) return text;
  const suffix = /早/.test(text) ? '早' : '晚';
  const cutoffHour = suffix === '早' ? 10 : 21;
  const dt = now instanceof Date ? now : new Date(now);
  const bj = new Date(dt.getTime() + 8 * 3600_000);
  const bjDay = bj.getUTCDay();
  const bjHour = bj.getUTCHours();
  for (let offset = 0; offset <= 7; offset += 1) {
    const cand = (bjDay + offset) % 7;
    if (!days.includes(cand)) continue;
    if (offset === 0 && bjHour >= cutoffHour) continue;
    return `${WEEKDAY_NAMES[cand]}${suffix}`;
  }
  return `${WEEKDAY_NAMES[days[0]]}${suffix}`;
}

// 听讲目录「下一期」预告卡顶部小字：把领域名放进小字里（「下一期 · 周日晚 · 管理」），标题下方不单独挂标签
export function formatUpcomingKicker(scheduleNote = '', domain = '', now = new Date()) {
  const parts = ['下一期', nextPodcastSlotLabel(scheduleNote, now)];
  const d = String(domain || '').trim();
  if (d) parts.push(d);
  return parts.join(' · ');
}

function formatShortRemMin(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return '不到 1 分';
  return `${Math.max(1, Math.round(s / 60))} 分`;
}

// 听讲目录列表的副文案：新一期带时长、正在听写「正在听 · 剩 N 分」、其余写已听完或时长。
export function formatEpisodeListMeta(ep, {
  isCurrent = false,
  isPlaying = false,
  isNewerUnheard = false,
  currentSec = 0,
} = {}) {
  const dur = Number(ep?.durationSec) || 0;
  const pos = Math.max(0, Number(currentSec) || 0);
  if (isNewerUnheard) {
    return dur > 0 ? `新一期 · ${formatDurationLabel(dur)}` : '新一期';
  }
  if (isCurrent && (isPlaying || (!ep?.progress?.finished && pos >= 15))) {
    return dur > pos ? `正在听 · 剩 ${formatShortRemMin(dur - pos)}` : '正在听';
  }
  if (ep?.progress?.finished) {
    return dur > 0 ? `已听完 · ${formatDurationLabel(dur)}` : '已听完';
  }
  if (pos >= 15 && dur > pos) {
    return `剩 ${formatShortRemMin(dur - pos)} · ${formatDurationLabel(dur)}`;
  }
  return formatDurationLabel(dur);
}

function readLocalProgress() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeLocalProgress(id, entry) {
  try {
    const all = readLocalProgress();
    all[id] = entry;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* 存储满时忽略 */ }
}

function readLastSnapshot() {
  try {
    const raw = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || 'null');
    return raw && typeof raw === 'object' && raw.id ? raw : null;
  } catch {
    return null;
  }
}

function writeLastSnapshot(ep, posSec, finished) {
  if (!ep?.id) return;
  try {
    if (finished) {
      localStorage.removeItem(SNAPSHOT_KEY);
      return;
    }
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
      id: ep.id,
      title: ep.title || '',
      durationSec: Number(ep.durationSec) || 0,
      chapters: Array.isArray(ep.chapters) ? ep.chapters.map((c) => ({ title: c.title, startSec: c.startSec })) : [],
      positionSec: Math.max(0, Number(posSec) || 0),
      audioVersion: ep.revoicedAt || ep.createdAt || '',
      updatedAt: new Date().toISOString(),
    }));
  } catch { /* ignore */ }
}

export function mergeProgress(serverProg, localProg, epMeta = null) {
  const s = serverProg || {};
  const l = localProg || {};
  const epVer = String(epMeta?.revoicedAt || epMeta?.createdAt || '').trim();
  const epDur = Number(epMeta?.durationSec) || 0;

  if (epVer && s.audioVersion && s.audioVersion === epVer && l.audioVersion !== epVer) {
    return {
      positionSec: Number(s.positionSec) || 0,
      finished: Boolean(s.finished),
      playbackRate: RATES.includes(Number(s.playbackRate)) ? Number(s.playbackRate) : 1,
      audioVersion: epVer,
      ...(s.rescaledNotice ? { rescaledNotice: true } : {}),
      ...(s.updatedNotice ? { updatedNotice: true } : {}),
      updatedAt: s.updatedAt || '',
    };
  }

  if (epVer && l.audioVersion && l.audioVersion !== epVer && !s.updatedAt) {
    const oldDur = Number(l.durationSec) || 0;
    const oldPos = Number(l.positionSec) || 0;
    if (!l.finished && oldPos > 0 && oldDur > 0 && epDur > 0 && Math.abs(oldDur - epDur) > 2) {
      const scaled = Math.min(Math.max(0, epDur - 5), Math.round(((oldPos / oldDur) * epDur) * 10) / 10);
      return {
        positionSec: scaled,
        finished: false,
        playbackRate: RATES.includes(Number(l.playbackRate)) ? Number(l.playbackRate) : 1,
        audioVersion: epVer,
        rescaledNotice: true,
        updatedAt: l.updatedAt || '',
      };
    }
    if (l.finished && epDur > 0 && oldDur > 0 && Math.abs(oldDur - epDur) > 2) {
      return {
        positionSec: 0,
        finished: false,
        playbackRate: RATES.includes(Number(l.playbackRate)) ? Number(l.playbackRate) : 1,
        audioVersion: epVer,
        updatedNotice: true,
        updatedAt: l.updatedAt || '',
      };
    }
  }

  const st = Date.parse(s.updatedAt || '') || 0;
  const lt = Date.parse(l.updatedAt || '') || 0;
  const pick = lt > st ? l : s;
  let pos = Number(pick.positionSec) || 0;
  if (epDur > 0 && pos > epDur) pos = epDur;
  return {
    positionSec: pos,
    finished: Boolean(pick.finished),
    playbackRate: RATES.includes(Number(pick.playbackRate)) ? Number(pick.playbackRate) : 1,
    ...(pick.audioVersion ? { audioVersion: String(pick.audioVersion) } : (epVer ? { audioVersion: epVer } : {})),
    ...(pick.rescaledNotice ? { rescaledNotice: true } : {}),
    ...(pick.updatedNotice ? { updatedNotice: true } : {}),
    updatedAt: pick.updatedAt || '',
  };
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); }
  catch { return ''; }
}

function episodeOrderNumber(ep, index, total) {
  const m = String(ep?.id || '').match(/(\d+)$/);
  if (m) return Number(m[1]);
  return Math.max(1, total - index);
}

export function initPodcasts({ readOnly = globalThis.claudioMode?.mode === 'public' } = {}) {
  const btn = document.getElementById('podcastBtn');
  if (!btn) return null;

  const talkHead = document.getElementById('talkHead');
  const talkBody = document.getElementById('talkBody');

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');

  const audAudio = document.createElement('audio');
  audAudio.preload = 'none';
  audAudio.setAttribute('playsinline', '');
  audAudio.setAttribute('webkit-playsinline', '');
  unlockOnFirstGesture([audio]);

  let subRoot = null;
  let subview = ''; // '' | 'list' | 'glossary' | 'sources' | 'audition'
  let episodes = [];
  let upcoming = [];
  let scheduleNote = '周日、周二、周五晚更新';
  let audition = null;
  let lastFailure = null;
  let current = null;
  let coldSnapshot = readLastSnapshot();
  let activeAuditionId = '';
  let hostNotesOpen = false;
  let playbackRate = 1;
  let lastSavedAt = 0;
  let progressHoldUntil = 0;
  let pausedAt = 0;
  let hasPlayedCurrent = false;
  let hasSeekedCurrent = false;
  let pendingStartAt = 0;
  let mediaSessionOwned = false;
  let volume = 1;
  let hasAudioError = false;
  let statusMsg = '';
  let loadingError = '';
  let listLoaded = false;
  let activatePromise = null;
  let playGen = 0;
  let selectGen = 0;
  const sentBeacons = new Map();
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
    audAudio.volume = clamped;
  }
  applyVolume(readInitialVolume());

  function emitPublicBeacon(epId, event) {
    if (!readOnly || !epId) return;
    let set = sentBeacons.get(epId);
    if (!set) { set = new Set(); sentBeacons.set(epId, set); }
    if (set.has(event)) return;
    set.add(event);
    fetch(`/api/podcasts/${encodeURIComponent(epId)}/beacon`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event }),
      keepalive: true,
    }).catch(() => {});
  }

  function isPlaying() {
    return Boolean(current && !audio.paused && !audio.ended);
  }

  function isSubviewOpen() {
    return Boolean(subRoot && !subRoot.classList.contains('hidden'));
  }

  function isTalkTab() {
    return document.body?.dataset?.tab === 'talk';
  }

  function currentPlaybackSec() {
    if (!current) return Number(coldSnapshot?.positionSec) || 0;
    const rawCur = Number(audio.currentTime) || 0;
    if (audio.readyState >= 1 || rawCur > 0) return rawCur;
    if (current.progress && !current.progress.finished) return Number(current.progress.positionSec) || 0;
    return 0;
  }

  function currentDurationSec() {
    if (!current) return Number(coldSnapshot?.durationSec) || 0;
    return Number(audio.duration) || Number(current.durationSec) || 0;
  }

  function getControllerState() {
    const chapters = Array.isArray(current?.chapters) ? current.chapters : [];
    const cur = currentPlaybackSec();
    const dur = currentDurationSec();
    const chIdx = activeChapterIndex(chapters, cur);
    const chTitle = chIdx >= 0 ? (chapters[chIdx]?.title || '') : '';
    return {
      kind: 'talk',
      ready: Boolean(current),
      playing: isPlaying(),
      currentSec: cur,
      durationSec: dur,
      playbackRate,
      rateLabel: formatRateLabel(playbackRate),
      sections: chapters,
      activeSectionIndex: chIdx,
      hasNextSection: Boolean(current && chapters.length > 0 && chIdx >= 0 && chIdx < chapters.length - 1),
      nextLabel: '下一章',
      title: current?.title || '',
      kicker: chTitle ? `听讲 · ${chTitle}` : '听讲',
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
      window.dispatchEvent(new CustomEvent('claudio:player-state', { detail: { kind: 'talk', state: snap } }));
    } catch { /* ignore */ }
  }

  function claimMiniOwner() {
    globalThis.__claudioMiniOwner = 'podcast';
    try { window.dispatchEvent(new CustomEvent('claudio:mini-owner', { detail: { owner: 'podcast' } })); } catch { /* ignore */ }
  }

  function syncGlobalPlayState() {
    const epPlaying = isPlaying();
    const audPlaying = Boolean(activeAuditionId && !audAudio.paused && !audAudio.ended);
    btn.classList.toggle('podcast-live', epPlaying || audPlaying);
    document.body.classList.toggle('podcast-playing', epPlaying);
    notifyState();
  }

  function stopAudition({ reset = false } = {}) {
    if (!audAudio.paused) audAudio.pause();
    if (reset) activeAuditionId = '';
    paintAuditionState();
    syncGlobalPlayState();
  }

  function jumpChapter(delta) {
    if (!current?.chapters?.length) return;
    const cur = currentPlaybackSec();
    const idx = activeChapterIndex(current.chapters, cur);
    if (delta < 0) {
      const curStart = Number(current.chapters[Math.max(0, idx)]?.startSec) || 0;
      if (cur - curStart > 3) {
        seekTo(curStart);
      } else {
        const prevIdx = Math.max(0, idx - 1);
        seekTo(Number(current.chapters[prevIdx]?.startSec) || 0);
      }
      return;
    }
    const nextIdx = idx + 1;
    if (nextIdx < current.chapters.length) {
      seekTo(Number(current.chapters[nextIdx]?.startSec) || 0);
    }
  }

  function installMediaSession() {
    if (!current || !navigator.mediaSession) return;
    mediaSessionOwned = true;
    try {
      if (globalThis.MediaMetadata) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: current.title || '听讲',
          artist: current.domain ? `Claudio · 听讲 · ${current.domain}` : 'Claudio · 听讲',
          album: current.date ? formatCnDate(current.date) : '听讲',
          artwork: [{ src: `${location.origin}/mascot.png`, sizes: '512x512', type: 'image/png' }],
        });
      }
      navigator.mediaSession.playbackState = isPlaying() ? 'playing' : 'paused';
      if (navigator.mediaSession.setActionHandler) {
        const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* 旧 WebKit */ } };
        set('play', () => playCurrent());
        set('pause', () => pauseCurrent());
        set('seekbackward', (d) => seekBy(-(d?.seekOffset || 15)));
        set('seekforward', (d) => seekBy(d?.seekOffset || 30));
        set('seekto', (d) => {
          if (!Number.isFinite(d?.seekTime)) return;
          if (d.fastSeek && typeof audio.fastSeek === 'function') {
            try { audio.fastSeek(d.seekTime); } catch { /* fallback seekTo */ }
          }
          seekTo(d.seekTime);
        });
        set('previoustrack', () => jumpChapter(-1));
        set('nexttrack', () => jumpChapter(1));
      }
    } catch { /* 不影响播放 */ }
  }

  function clearMediaSession() {
    if (!navigator.mediaSession) return;
    try {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      if (navigator.mediaSession.setActionHandler) {
        for (const action of MEDIA_SESSION_ACTIONS) {
          try { navigator.mediaSession.setActionHandler(action, null); } catch { /* 旧 WebKit */ }
        }
      }
      if (navigator.mediaSession.setPositionState) {
        try { navigator.mediaSession.setPositionState(null); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function syncPositionState() {
    if (!current || !navigator.mediaSession?.setPositionState) return;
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
    if (!shouldPersistProgress({
      hasItem: Boolean(current),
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
    const audioVersion = current.revoicedAt || current.createdAt || '';
    const entry = {
      positionSec: pos,
      finished: isFinished,
      playbackRate,
      durationSec: Math.round(dur),
      ...(audioVersion ? { audioVersion } : {}),
      updatedAt: new Date().toISOString(),
    };
    current.progress = entry;
    const inList = episodes.find((e) => e.id === current.id);
    if (inList) inList.progress = entry;
    writeLocalProgress(current.id, entry);
    writeLastSnapshot(current, pos, isFinished);
    coldSnapshot = isFinished ? null : readLastSnapshot();
    if (readOnly) return;

    const url = `/api/podcasts/${encodeURIComponent(current.id)}/progress`;
    const payload = JSON.stringify(entry);
    if (beacon && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        return;
      } catch { /* fallback fetch */ }
    }
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }).catch(() => {});
  }

  async function adoptNewerServerProgress(id, prevLocalAt = 0) {
    if (readOnly || !id) { progressHoldUntil = 0; return; }
    const localAt = prevLocalAt;
    progressHoldUntil = Date.now() + 4000;
    try {
      const res = await fetch(`/api/podcasts/${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return;
      const sp = (await res.json())?.episode?.progress;
      if (!sp || current?.id !== id || sp.finished) return;
      const serverAt = Date.parse(sp.updatedAt || '') || 0;
      const pos = Number(sp.positionSec) || 0;
      if (serverAt > localAt && Math.abs(pos - currentPlaybackSec()) > 5) {
        try { audio.currentTime = pos; } catch { /* ignore */ }
        current.progress = { ...current.progress, ...sp };
        syncPositionState();
        paintChapterHighlight();
        notifyState();
      }
    } catch { /* 网络不通就按本机的接着放 */ } finally { progressHoldUntil = 0; }
  }

  async function playCurrent({ fromStart = false } = {}) {
    if (!current) {
      if (activatePromise) await activatePromise.catch(() => {});
      if (!current && coldSnapshot?.id) {
        await selectEpisode(coldSnapshot.id, { autoPlay: true, fromStart }).catch(() => {});
        return;
      }
      if (!current) return;
    }
    const myGen = ++playGen;
    stopAudition({ reset: true });
    hasAudioError = false;
    claimMiniOwner();
    window.dispatchEvent(new CustomEvent('claudio:podcast-play', { detail: { id: current.id } }));

    const idleMs = pausedAt > 0 ? Date.now() - pausedAt : 0;
    const prevLocalAt = Date.parse(current.progress?.updatedAt || '') || 0;
    if (idleMs > 60_000) progressHoldUntil = Date.now() + 5000;
    const dur = currentDurationSec();
    if (fromStart || audio.ended || current.progress?.finished || (dur > 5 && currentPlaybackSec() >= dur - 2)) {
      pendingStartAt = 0;
      try { audio.currentTime = 0; } catch { /* ignore */ }
      if (current.progress) current.progress = { ...current.progress, positionSec: 0, finished: false };
      renderPrimary();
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
      if (idleMs > 60_000 && !fromStart) adoptNewerServerProgress(current.id, prevLocalAt);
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
    if (!silent && navigator.mediaSession && current && mediaSessionOwned) {
      try { navigator.mediaSession.playbackState = 'paused'; } catch { /* ignore */ }
    }
    paintPlayerState();
  }

  function retryAudioLoad() {
    if (!current) return;
    hasAudioError = false;
    setStatus('');
    const resumeAt = currentPlaybackSec();
    hasPlayedCurrent = false;
    pendingStartAt = resumeAt;
    const sep = current.audioUrl.includes('?') ? '&' : '?';
    audio.src = `${current.audioUrl}${sep}r=${Date.now()}`;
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

  async function toggleAuditionItem(item) {
    if (!item?.audioUrl) return;
    const isSame = activeAuditionId === item.id;
    if (isSame && !audAudio.paused && !audAudio.ended) {
      audAudio.pause();
      paintAuditionState();
      syncGlobalPlayState();
      return;
    }
    if (!audio.paused) pauseCurrent({ silent: true });
    window.dispatchEvent(new CustomEvent('claudio:podcast-play', { detail: { id: `audition:${item.id}` } }));
    if (!isSame) {
      activeAuditionId = item.id;
      audAudio.src = item.audioUrl;
    } else if (audAudio.ended) {
      audAudio.currentTime = 0;
    }
    audAudio.volume = volume;
    try { await audAudio.play(); } catch { /* ignore */ }
    paintAuditionState();
    syncGlobalPlayState();
  }

  function seekTo(sec) {
    if (!current) return;
    const dur = currentDurationSec();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec);
    const wasFinished = Boolean(current.progress?.finished);
    hasSeekedCurrent = true;
    pendingStartAt = clamped;
    try { audio.currentTime = clamped; } catch { /* wait metadata */ }
    pausedAt = 0;
    if (wasFinished && dur > 10 && clamped < dur - 5) {
      current.progress = { ...current.progress, positionSec: clamped, finished: false };
      renderPrimary();
    }
    syncPositionState();
    paintChapterHighlight(clamped);
    persistProgress({ force: true, posOverride: clamped, finished: dur > 10 && clamped >= dur - 5 });
    notifyState();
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
    notifyState();
  }

  function paintChapterHighlight(overrideSec = null) {
    if (!current || !talkBody) return;
    const cur = overrideSec !== null ? overrideSec : currentPlaybackSec();
    const chIdx = activeChapterIndex(current.chapters, cur);
    const isDone = Boolean(audio.ended || current.progress?.finished);
    talkBody.querySelectorAll('.pod-chap').forEach((el, idx) => {
      el.classList.toggle('on', !isDone && idx === chIdx);
      el.classList.toggle('done', isDone || (chIdx > 0 && idx < chIdx));
    });
  }

  function paintPlayerState() {
    paintChapterHighlight();
    syncGlobalPlayState();
  }

  function paintAuditionState() {
    if (!subRoot) return;
    const playing = Boolean(activeAuditionId && !audAudio.paused && !audAudio.ended);
    const dur = Number(audAudio.duration) || 0;
    const cur = Number(audAudio.currentTime) || 0;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    subRoot.querySelectorAll('.pod-aud-item').forEach((el) => {
      const id = el.dataset.audId;
      const isThis = id === activeAuditionId;
      el.classList.toggle('playing', isThis && playing);
      const fill = el.querySelector('.pod-aud-prog i');
      if (fill) fill.style.width = isThis ? `${pct.toFixed(1)}%` : '0%';
    });
  }

  function ensureSubShell() {
    if (subRoot) return subRoot;
    const el = document.createElement('div');
    el.className = 'pod-backdrop is-subview hidden';
    el.id = 'podcastBackdrop';
    el.innerHTML = `
      <section class="pod-shell" role="dialog" aria-modal="true" aria-label="听讲">
        <header class="pod-head">
          <button class="back-btn" id="podBack" type="button" aria-label="返回听讲"><svg class="ico"><use href="#i-back"/></svg><span id="podBackLabel">听讲</span></button>
        </header>
        <div class="pod-body" id="podBody"></div>
      </section>
    `;
    document.body.append(el);
    el.addEventListener('click', (event) => {
      if (event.target === el) closeSubview();
    });
    el.querySelector('#podBack').addEventListener('click', () => {
      if (subview === 'audition') {
        stopAudition({ reset: true });
        subview = 'list';
        renderSubview();
        return;
      }
      closeSubview();
    });
    subRoot = el;
    return subRoot;
  }

  function closeSubview() {
    if (!audAudio.paused) stopAudition({ reset: true });
    subview = '';
    subRoot?.classList.add('hidden');
  }

  async function loadList() {
    const res = await fetch('/api/podcasts', { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) throw new Error('登录已失效，请刷新页面重新进入');
    if (!res.ok) throw new Error('暂时拉不到听讲列表');
    const data = await res.json();
    const localMap = readLocalProgress();
    episodes = (data.episodes || []).map((ep) => ({
      ...ep,
      progress: mergeProgress(ep.progress, localMap[ep.id], ep),
    }));
    upcoming = Array.isArray(data.upcoming) ? data.upcoming : [];
    if (typeof data.scheduleNote === 'string' && data.scheduleNote.trim()) {
      scheduleNote = data.scheduleNote.trim();
    }
    audition = !readOnly && data.audition && Array.isArray(data.audition.items) && data.audition.items.length
      ? data.audition
      : null;
    lastFailure = !readOnly && data.lastFailure && typeof data.lastFailure === 'object'
      ? data.lastFailure
      : null;
    listLoaded = true;
    loadingError = '';
  }

  async function selectEpisode(id, { autoPlay = false, fromStart = false } = {}) {
    if (current && current.id === id) {
      document.body.classList.remove('talk-empty');
      renderPrimary();
      paintPlayerState();
      if (autoPlay) await playCurrent({ fromStart });
      return;
    }
    const mySelect = ++selectGen;
    const wasPlaying = isPlaying();
    if (current) persistProgress({ force: true });
    if (wasPlaying) {
      playGen += 1;
      audio.pause();
    }

    const res = await fetch(`/api/podcasts/${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) throw new Error('登录已失效，请刷新页面重新进入');
    if (!res.ok) throw new Error('打不开这一期听讲');
    const data = await res.json();
    if (mySelect !== selectGen) return;

    const ep = data.episode;
    const merged = mergeProgress(ep.progress, readLocalProgress()[ep.id], ep);
    ep.progress = merged;
    current = ep;
    hasPlayedCurrent = false;
    hasSeekedCurrent = false;
    playbackRate = merged.playbackRate || 1;
    hostNotesOpen = false;
    hasAudioError = false;
    statusMsg = '';

    audio.src = ep.audioUrl;
    audio.playbackRate = playbackRate;
    pausedAt = 0;
    const rawStartAt = (fromStart || merged.finished) ? 0 : Math.max(0, merged.positionSec || 0);
    const startAt = rawStartAt > 0
      ? computeResumePosition(rawStartAt, merged.updatedAt, { durationSec: Number(ep.durationSec) || 0 })
      : 0;
    pendingStartAt = startAt;
    const applyStart = () => {
      if (current?.id !== ep.id) return;
      const target = pendingStartAt;
      if (target > 0 && Number.isFinite(audio.duration) && target < audio.duration - 2) {
        try { audio.currentTime = target; } catch { /* ignore */ }
      }
      audio.playbackRate = playbackRate;
      paintChapterHighlight();
      syncPositionState();
      notifyState();
    };
    if (audio.readyState >= 1) applyStart();
    else audio.addEventListener('loadedmetadata', applyStart, { once: true });

    if (!merged.finished && startAt >= 15) {
      writeLastSnapshot(ep, startAt, false);
      coldSnapshot = readLastSnapshot();
    }

    document.body.classList.remove('talk-empty');
    renderPrimary();
    paintPlayerState();
    if (autoPlay) await playCurrent({ fromStart });
  }

  function buildFailureNote() {
    const note = document.createElement('p');
    note.className = 'pod-fail-note';
    const detail = [
      lastFailure.date ? formatCnDate(lastFailure.date) : '',
      lastFailure.title || '',
    ].filter(Boolean).join(' · ');
    note.textContent = detail ? `上次更新没成功（${detail}）` : '上次更新没成功';
    return note;
  }

  function buildUpcomingCard() {
    if (!upcoming.length) return null;
    const item = upcoming[0];
    const card = document.createElement('section');
    card.className = 'pod-upcoming-card';
    const kicker = document.createElement('div');
    kicker.className = 'pod-upcoming-kicker';
    kicker.textContent = formatUpcomingKicker(scheduleNote, item.domain);
    card.append(kicker);
    const title = document.createElement('div');
    title.className = 'pod-next-title serif';
    title.textContent = item.title;
    card.append(title);
    return card;
  }

  function buildFinishedCard() {
    const isFinished = Boolean(current && (audio.ended || current.progress?.finished));
    if (!isFinished) return null;
    const card = document.createElement('section');
    card.className = 'pod-finished-card';
    card.id = 'podFinishedCard';

    const lbl = document.createElement('div');
    lbl.className = 'pod-meta';
    lbl.textContent = '本期已听完';
    card.append(lbl);

    if (current.carry?.oneLine) {
      const one = document.createElement('p');
      one.className = 'pod-carry-one';
      one.textContent = current.carry.oneLine;
      card.append(one);
    }
    if (current.carry?.roadQuestion) {
      const road = document.createElement('p');
      road.className = 'pod-carry-road';
      road.textContent = current.carry.roadQuestion;
      card.append(road);
    }

    const replayBtn = document.createElement('button');
    replayBtn.type = 'button';
    replayBtn.className = 'pod-line-btn';
    replayBtn.id = 'podReplayBtn';
    replayBtn.textContent = '从头再听';
    replayBtn.addEventListener('click', () => playCurrent({ fromStart: true }));
    card.append(replayBtn);
    return card;
  }

  function renderPrimary() {
    if (!talkHead || !talkBody) return;

    if (loadingError && !current) {
      document.body.classList.add('talk-empty');
      talkHead.replaceChildren();
      const box = document.createElement('div');
      box.className = 'pod-state-box';
      const p = document.createElement('p');
      p.className = 'pod-state-msg';
      p.textContent = loadingError;
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'pod-line-btn';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', () => activate({ forceRefresh: true }));
      box.append(p, retryBtn);
      talkBody.replaceChildren(box);
      return;
    }

    if (!current) {
      document.body.classList.add('talk-empty');
      talkHead.replaceChildren();
      const wrap = document.createElement('div');
      wrap.className = 'pod-empty-wrap';
      const h3 = document.createElement('h3');
      h3.className = 'pod-empty-title';
      h3.textContent = listLoaded ? '还没有听讲节目' : '正在准备听讲…';
      wrap.append(h3);
      if (listLoaded) {
        const up = buildUpcomingCard();
        if (up) wrap.append(up);
        else {
          const sub = document.createElement('p');
          sub.className = 'pod-empty-sub';
          sub.textContent = scheduleNote;
          wrap.append(sub);
        }
      }
      talkBody.replaceChildren(wrap);
      return;
    }

    document.body.classList.remove('talk-empty');
    const epIdx = Math.max(0, episodes.findIndex((e) => e.id === current.id));
    const epOrder = episodeOrderNumber(current, epIdx, Math.max(1, episodes.length));
    const showNew = hasNewerUnheardEpisode(episodes, current.id);

    // ── #talkHead：第 N 期 · 全部 [● 新一期] › + 标题 + 名词/出处入口 ──
    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'talk-ep-switch';
    switchBtn.id = 'podOpenList';
    switchBtn.append(document.createTextNode(`第 ${epOrder} 期 · 全部`));
    if (showNew) {
      const badge = document.createElement('span');
      badge.className = 'talk-new-pill';
      const dot = document.createElement('i');
      dot.className = 'talk-new-dot';
      dot.setAttribute('aria-hidden', 'true');
      badge.append(dot, document.createTextNode('新一期'));
      switchBtn.append(badge);
    }
    const chev = document.createElement('span');
    chev.className = 'talk-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = '›';
    switchBtn.append(chev);
    switchBtn.addEventListener('click', () => openList());

    const title = document.createElement('h1');
    title.className = 'talk-title serif';
    title.id = 'podEpTitle';
    title.textContent = current.title;

    const headChildren = [switchBtn, title];

    const glossaryCount = current.glossary?.length || 0;
    const sourceCount = current.sources?.length || 0;
    const quoteCount = current.quotes?.length || 0;
    if (glossaryCount || sourceCount || quoteCount) {
      const linksRow = document.createElement('div');
      linksRow.className = 'talk-links';
      if (glossaryCount) {
        const gb = document.createElement('button');
        gb.type = 'button';
        gb.className = 'talk-link';
        gb.id = 'podOpenGlossary';
        gb.textContent = `名词 ${glossaryCount} ›`;
        gb.addEventListener('click', () => openSubview('glossary'));
        linksRow.append(gb);
      }
      if (sourceCount || quoteCount) {
        const sb = document.createElement('button');
        sb.type = 'button';
        sb.className = 'talk-link';
        sb.id = 'podOpenSources';
        const parts = [];
        if (sourceCount) parts.push(`出处 ${sourceCount}`);
        if (quoteCount) parts.push(`原文 ${quoteCount} 处`);
        sb.textContent = `${parts.join(' · ')} ›`;
        sb.addEventListener('click', () => openSubview('sources'));
        linksRow.append(sb);
      }
      headChildren.push(linksRow);
    }

    if (current.summary) {
      const sum = document.createElement('p');
      sum.className = 'pod-detail-sum';
      sum.textContent = current.summary;
      headChildren.push(sum);
    }

    if (current.progress?.rescaledNotice || current.progress?.updatedNotice) {
      const notice = document.createElement('div');
      notice.className = 'pod-update-notice';
      const txt = document.createElement('span');
      txt.textContent = current.progress.updatedNotice
        ? '音频已更新，建议从头听'
        : '音频已更新，已换算到相近位置';
      const restart = document.createElement('button');
      restart.type = 'button';
      restart.className = 'pod-text-action';
      restart.textContent = '从头听';
      restart.addEventListener('click', () => playCurrent({ fromStart: true }));
      notice.append(txt, restart);
      headChildren.push(notice);
    }

    talkHead.replaceChildren(...headChildren);

    // ── #talkBody：完播回味卡（若已完播）+ 章节列表 ──
    const bodyChildren = [];
    const finishedCard = buildFinishedCard();
    if (finishedCard) bodyChildren.push(finishedCard);

    const list = document.createElement('ol');
    list.className = 'sec-list pod-chapters';
    for (const ch of current.chapters || []) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sec-row pod-chap';

      const time = document.createElement('span');
      time.className = 'sec-time mono num';
      const dot = document.createElement('i');
      dot.className = 'sec-dot';
      dot.setAttribute('aria-hidden', 'true');
      time.append(dot, document.createTextNode(formatClock(ch.startSec)));

      const main = document.createElement('span');
      main.className = 'sec-main';
      const name = document.createElement('span');
      name.className = 'sec-name';
      name.textContent = ch.title;
      main.append(name);
      if (ch.summary) {
        const small = document.createElement('small');
        small.className = 'sec-sub';
        small.textContent = ch.summary;
        main.append(small);
      }

      b.append(time, main);
      b.addEventListener('click', () => {
        seekTo(ch.startSec);
        playCurrent();
      });
      li.append(b);
      list.append(li);
    }
    bodyChildren.push(list);
    talkBody.replaceChildren(...bodyChildren);
    paintChapterHighlight();
  }

  function buildListSubviewContent() {
    const wrap = document.createElement('div');
    wrap.className = 'pod-sub-wrap';

    const up = buildUpcomingCard();
    if (up) wrap.append(up);

    if (!episodes.length) {
      const empty = document.createElement('p');
      empty.className = 'pod-empty-sub';
      empty.textContent = '还没有听讲节目';
      wrap.append(empty);
    } else {
      const curIdx = current ? episodes.findIndex((e) => e.id === current.id) : -1;
      const ul = document.createElement('ul');
      ul.className = 'pod-ep-list';

      episodes.forEach((ep, idx) => {
        const li = document.createElement('li');
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'pod-ep-row';

        const isCur = current?.id === ep.id;
        const pos = isCur ? currentPlaybackSec() : (Number(ep.progress?.positionSec) || 0);
        const dur = Number(ep.durationSec) || 0;
        const isNewerUnheard = curIdx > 0 && idx < curIdx && !ep.progress?.finished && pos < 15;
        row.classList.toggle('is-current', isCur);
        row.classList.toggle('is-new', isNewerUnheard);

        const dot = document.createElement('span');
        dot.className = `pod-ep-dot${isNewerUnheard ? ' on' : ''}`;
        dot.setAttribute('aria-hidden', 'true');

        const info = document.createElement('span');
        info.className = 'pod-ep-info';
        const t = document.createElement('span');
        t.className = 'pod-ep-title serif';
        t.textContent = ep.title;

        const meta = document.createElement('span');
        meta.className = 'pod-ep-meta';
        meta.textContent = formatEpisodeListMeta(ep, {
          isCurrent: isCur,
          isPlaying: isCur && isPlaying(),
          isNewerUnheard,
          currentSec: pos,
        });

        info.append(t, meta);
        row.append(dot, info);

        // 规则 6：目录 / 期列表里点一期只是把它换上来，不自动开播
        row.addEventListener('click', () => {
          selectEpisode(ep.id, { autoPlay: false })
            .then(() => closeSubview())
            .catch((err) => {
              loadingError = err?.message || '打不开这一期听讲';
              closeSubview();
              renderPrimary();
            });
        });

        li.append(row);
        ul.append(li);
      });
      wrap.append(ul);
    }

    if (!readOnly && audition?.items?.length) {
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'pod-audition-link';
      const lbl = document.createElement('span');
      lbl.textContent = audition.title || '第二主播试音';
      const cnt = document.createElement('span');
      cnt.className = 'pod-audition-count';
      cnt.textContent = `${audition.items.length} 个候选 ›`;
      bar.append(lbl, cnt);
      bar.addEventListener('click', () => {
        subview = 'audition';
        renderSubview();
      });
      wrap.append(bar);
    }

    if (!readOnly && lastFailure) {
      wrap.append(buildFailureNote());
    }

    return wrap;
  }

  function buildGlossaryContent() {
    const wrap = document.createElement('div');
    wrap.className = 'pod-sub-wrap';

    const label = document.createElement('div');
    label.className = 'pod-meta';
    label.textContent = `名词 · ${(current?.glossary || []).length}`;
    wrap.append(label);

    const list = document.createElement('ul');
    list.className = 'pod-glossary-list';
    for (const item of current?.glossary || []) {
      const li = document.createElement('li');
      li.className = 'pod-glossary-item';
      const head = document.createElement('div');
      head.className = 'pod-term-head';
      const nm = document.createElement('strong');
      nm.className = 'pod-term-name';
      nm.textContent = item.term;
      head.append(nm);
      if (item.en) {
        const en = document.createElement('span');
        en.className = 'pod-term-en';
        en.textContent = item.en;
        head.append(en);
      }
      const def = document.createElement('p');
      def.className = 'pod-term-def';
      def.textContent = item.definition;
      li.append(head, def);
      list.append(li);
    }
    wrap.append(list);
    return wrap;
  }

  function buildSourcesContent() {
    const wrap = document.createElement('div');
    wrap.className = 'pod-sub-wrap';

    const topMeta = document.createElement('div');
    topMeta.className = 'pod-meta';
    topMeta.textContent = '出处';
    wrap.append(topMeta);

    const sources = Array.isArray(current?.sources) ? current.sources : [];
    for (const src of sources) {
      const block = document.createElement('article');
      block.className = 'pod-paper';

      const h3 = document.createElement('h3');
      h3.className = 'pod-paper-title';
      h3.textContent = src.title;
      block.append(h3);

      const parts = formatSourceCitationParts(src);
      if (parts.authors || parts.journal || parts.citation || parts.year) {
        const by = document.createElement('div');
        by.className = 'pod-paper-by';
        const segs = [];
        if (parts.authors) segs.push(document.createTextNode(parts.authors));
        if (parts.citation) {
          segs.push(document.createTextNode(parts.citation));
        } else if (parts.journal) {
          const frag = document.createDocumentFragment();
          const em = document.createElement('i');
          em.textContent = parts.journal;
          frag.append(em);
          if (parts.volPages) frag.append(document.createTextNode(` ${parts.volPages}`));
          segs.push(frag);
        }
        if (parts.year) segs.push(document.createTextNode(parts.year));
        segs.forEach((node, idx) => {
          if (idx > 0) by.append(document.createTextNode(' · '));
          by.append(node);
        });
        block.append(by);
      }

      const scopeLabel = src.readScope === 'metadata_only'
        ? '仅题录'
        : src.kind === 'background'
          ? '背景史料'
          : src.readScope === 'fulltext'
            ? '全文精读'
            : src.readScope === 'abstract_only'
              ? '仅核摘要'
              : '';
      const host = hostOf(src.url);
      if (scopeLabel || host) {
        const a = document.createElement('a');
        a.className = 'pod-paper-scope';
        a.href = src.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = [scopeLabel, host ? `${host} ↗` : '原文 ↗'].filter(Boolean).join(' · ');
        block.append(a);
      }
      wrap.append(block);
    }

    const quotes = Array.isArray(current?.quotes) ? current.quotes : [];
    if (quotes.length) {
      const qSec = document.createElement('div');
      qSec.className = 'pod-sec';
      const qLbl = document.createElement('span');
      qLbl.textContent = `本期念到的原文 ${quotes.length} 处`;
      qSec.append(qLbl);
      wrap.append(qSec);

      const qList = document.createElement('ul');
      qList.className = 'pod-quote-list';
      for (const q of quotes) {
        const li = document.createElement('li');
        const btnQ = document.createElement('button');
        btnQ.type = 'button';
        btnQ.className = 'pod-quote-row';
        btnQ.dataset.startSec = String(q.startSec);

        const time = document.createElement('time');
        time.className = 'pod-quote-time num';
        time.textContent = formatClock(q.startSec);

        const bodyDiv = document.createElement('div');
        bodyDiv.className = 'pod-quote-body';
        const zhP = document.createElement('p');
        zhP.className = 'pod-quote-zh';
        zhP.textContent = q.zh;
        bodyDiv.append(zhP);
        if (q.quote) {
          const enP = document.createElement('p');
          enP.className = 'pod-quote-en';
          enP.textContent = q.quote;
          bodyDiv.append(enP);
        }

        btnQ.append(time, bodyDiv);
        btnQ.addEventListener('click', () => {
          seekTo(q.startSec);
          playCurrent();
          closeSubview();
        });
        li.append(btnQ);
        qList.append(li);
      }
      wrap.append(qList);
    }

    const ownNotes = (Array.isArray(current?.hostNotes) ? current.hostNotes : [])
      .filter((n) => n.kind === 'inference' || n.kind === 'metaphor');
    if (ownNotes.length) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'pod-sec pod-sec-toggle';
      toggle.setAttribute('aria-expanded', String(hostNotesOpen));
      const l = document.createElement('span');
      l.textContent = `主讲自己的话 ${ownNotes.length} 处`;
      const r = document.createElement('span');
      r.className = 'pod-sec-arrow';
      r.textContent = hostNotesOpen ? '⌄' : '›';
      toggle.append(l, r);

      const list = document.createElement('ul');
      list.className = `pod-host-notes${hostNotesOpen ? '' : ' hidden'}`;
      for (const note of ownNotes) {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pod-host-row';
        const t = document.createElement('time');
        t.className = 'num';
        t.textContent = formatClock(note.startSec);
        const textBox = document.createElement('div');
        const tag = document.createElement('span');
        tag.className = 'pod-host-kind';
        tag.textContent = note.kind === 'metaphor' ? '比方' : '推论';
        const p = document.createElement('p');
        p.textContent = note.text;
        textBox.append(tag, p);
        b.append(t, textBox);
        b.addEventListener('click', () => {
          seekTo(note.startSec);
          playCurrent();
          closeSubview();
        });
        li.append(b);
        list.append(li);
      }

      toggle.addEventListener('click', () => {
        hostNotesOpen = !hostNotesOpen;
        toggle.setAttribute('aria-expanded', String(hostNotesOpen));
        r.textContent = hostNotesOpen ? '⌄' : '›';
        list.classList.toggle('hidden', !hostNotesOpen);
      });

      wrap.append(toggle, list);
    }

    return wrap;
  }

  function buildAuditionContent() {
    const wrap = document.createElement('div');
    wrap.className = 'pod-aud-wrap';

    const intro = document.createElement('div');
    intro.className = 'pod-aud-intro';
    const h3 = document.createElement('h3');
    h3.className = 'pod-title';
    h3.textContent = audition.title || '第二主播试音';
    intro.append(h3);
    if (audition.subtitle) {
      const sub = document.createElement('p');
      sub.className = 'pod-aud-sub';
      sub.textContent = audition.subtitle;
      intro.append(sub);
    }
    if (audition.scriptExcerpt) {
      const ex = document.createElement('blockquote');
      ex.className = 'pod-aud-excerpt';
      ex.textContent = audition.scriptExcerpt;
      intro.append(ex);
    }
    wrap.append(intro);

    const ul = document.createElement('ul');
    ul.className = 'pod-aud-list';
    for (const item of audition.items) {
      const li = document.createElement('li');
      li.className = 'pod-aud-item';
      li.dataset.audId = item.id;

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'pod-aud-play';
      playBtn.setAttribute('aria-label', `试听 ${item.name}`);
      playBtn.innerHTML = '<svg class="ico ico-play"><use href="#i-play"/></svg><svg class="ico ico-pause"><use href="#i-pause"/></svg>';
      playBtn.addEventListener('click', () => toggleAuditionItem(item));

      const main = document.createElement('div');
      main.className = 'pod-aud-main';
      const nm = document.createElement('strong');
      nm.className = 'pod-aud-name';
      nm.textContent = item.name;
      main.append(nm);
      if (item.note || item.style) {
        const nt = document.createElement('small');
        nt.className = 'pod-aud-note';
        nt.textContent = [item.style, item.note].filter(Boolean).join(' · ');
        main.append(nt);
      }
      const prog = document.createElement('div');
      prog.className = 'pod-aud-prog';
      prog.append(document.createElement('i'));
      main.append(prog);

      const dur = document.createElement('span');
      dur.className = 'pod-aud-dur num';
      dur.textContent = formatClock(item.durationSec || 30);

      li.append(playBtn, main, dur);
      ul.append(li);
    }
    wrap.append(ul);
    return wrap;
  }

  function renderSubview() {
    if (!subRoot || !subview) return;
    const body = subRoot.querySelector('#podBody');
    const backLbl = subRoot.querySelector('#podBackLabel');
    const backBtn = subRoot.querySelector('#podBack');

    if (subview === 'audition' && !readOnly && audition?.items?.length) {
      backLbl.textContent = '目录';
      backBtn.setAttribute('aria-label', '返回目录');
      body.className = 'pod-body is-audition';
      body.replaceChildren(buildAuditionContent());
      paintAuditionState();
      return;
    }

    backLbl.textContent = '听讲';
    backBtn.setAttribute('aria-label', '返回听讲');
    if (subview === 'glossary' && current) {
      body.className = 'pod-body is-subpage';
      body.replaceChildren(buildGlossaryContent());
    } else if (subview === 'sources' && current) {
      body.className = 'pod-body is-subpage';
      body.replaceChildren(buildSourcesContent());
    } else {
      subview = 'list';
      body.className = 'pod-body is-list';
      body.replaceChildren(buildListSubviewContent());
    }
  }

  function openSubview(kind) {
    ensureSubShell();
    subview = kind;
    subRoot.classList.remove('hidden');
    renderSubview();
  }

  async function openList() {
    ensureSubShell();
    subview = 'list';
    subRoot.classList.remove('hidden');
    if (!listLoaded) {
      try { await loadList(); } catch { /* render whatever we have */ }
      renderSubview();
    } else {
      renderSubview();
      const prevSig = `${episodes.map((e) => e.id).join(',')}|${upcoming.map((u) => u.title).join(',')}`;
      loadList().then(() => {
        const nextSig = `${episodes.map((e) => e.id).join(',')}|${upcoming.map((u) => u.title).join(',')}`;
        if (isSubviewOpen() && subview === 'list' && nextSig !== prevSig) renderSubview();
      }).catch(() => {});
    }
    subRoot.querySelector('#podBack')?.focus?.();
  }

  async function activate({ targetEpisodeId = '', forceRefresh = false } = {}) {
    if (globalThis.claudioShell?.getTab?.() !== 'talk') {
      globalThis.claudioShell?.setTab?.('talk');
    }
    closeSubview();

    if (current && !targetEpisodeId && !forceRefresh) {
      renderPrimary();
      paintPlayerState();
      // 后台静默刷新列表以发现新一期（只在列表或新一期提示变化时重绘，不打断滚动和播放）
      const prevSig = `${episodes.map((e) => e.id).join(',')}|${hasNewerUnheardEpisode(episodes, current.id)}`;
      loadList().then(() => {
        const nextSig = `${episodes.map((e) => e.id).join(',')}|${hasNewerUnheardEpisode(episodes, current?.id || '')}`;
        if (isTalkTab() && nextSig !== prevSig) renderPrimary();
      }).catch(() => {});
      return;
    }

    if (!targetEpisodeId && !forceRefresh && activatePromise) {
      return activatePromise;
    }

    if (!current) renderPrimary();
    const job = (async () => {
      try {
        await loadList();
        if (targetEpisodeId) {
          await selectEpisode(targetEpisodeId, { autoPlay: false });
          return;
        }
        const picked = pickDefaultPodcastEpisode(episodes, current?.id || '');
        if (picked) {
          await selectEpisode(picked.id, { autoPlay: false });
        } else {
          current = null;
          renderPrimary();
          notifyState();
        }
      } catch (error) {
        loadingError = error?.message || '加载失败，请稍后重试';
        renderPrimary();
        notifyState();
      }
    })();
    activatePromise = job;
    try { await job; } finally {
      if (activatePromise === job) activatePromise = null;
    }
  }

  function close({ silentTab = false } = {}) {
    closeSubview();
    if (!silentTab) globalThis.claudioShell?.onPanelClose?.('talk');
  }

  audio.addEventListener('timeupdate', () => {
    const cur = currentPlaybackSec();
    paintChapterHighlight(cur);
    notifyState();
    if (isPlaying()) {
      if (globalThis.claudioSleep?.checkDue?.()) return;
      persistProgress();
      window.dispatchEvent(new CustomEvent('claudio:long-tick'));
      syncPositionState();
      if (readOnly && current?.id) {
        const dur = currentDurationSec();
        if (dur > 10) {
          const frac = cur / dur;
          if (frac >= 0.5) emitPublicBeacon(current.id, '50%');
          if (frac >= 0.9) emitPublicBeacon(current.id, '90%');
        }
      }
    }
  });
  audio.addEventListener('loadedmetadata', () => {
    paintChapterHighlight();
    syncPositionState();
    notifyState();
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
    if (readOnly && current?.id) emitPublicBeacon(current.id, 'play_start');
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
    if (readOnly && current?.id) emitPublicBeacon(current.id, '90%');
    globalThis.claudioSleep?.onSourceEnded?.('talk');
    persistProgress({ force: true, finished: true });
    renderPrimary();
    paintPlayerState();
  });
  audio.addEventListener('error', () => {
    if (isPriming(audio)) return;
    hasAudioError = true;
    setStatus('音频加载出错', { showRetry: true });
    paintPlayerState();
  });

  audAudio.addEventListener('timeupdate', paintAuditionState);
  audAudio.addEventListener('play', () => { paintAuditionState(); syncGlobalPlayState(); });
  audAudio.addEventListener('pause', () => { paintAuditionState(); syncGlobalPlayState(); });
  audAudio.addEventListener('ended', () => { activeAuditionId = ''; paintAuditionState(); syncGlobalPlayState(); });

  const stopForOtherAudio = () => {
    playGen += 1;
    if (!audio.paused) pauseCurrent({ silent: true });
    else syncGlobalPlayState();
    if (!audAudio.paused) stopAudition();
    if (mediaSessionOwned) {
      mediaSessionOwned = false;
      clearMediaSession();
    }
  };
  window.addEventListener('claudio:dj-play', stopForOtherAudio);
  window.addEventListener('claudio:drama-play', stopForOtherAudio);
  window.addEventListener('claudio:sound-elsewhere', stopForOtherAudio);
  window.addEventListener('pagehide', () => persistProgress({ force: true, beacon: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistProgress({ force: true });
  });
  window.addEventListener('claudio:tab-change', (event) => {
    if (event?.detail?.tab === 'talk') activate();
    else closeSubview();
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.key !== 'Escape' || !isSubviewOpen()) return;
    if (globalThis.claudioShell?.hasHigherOverlay?.()) return;
    event.preventDefault();
    if (subview === 'audition') {
      stopAudition({ reset: true });
      subview = 'list';
      renderSubview();
      return;
    }
    closeSubview();
  });

  // 如果 shell 在 podcasts 加载之前已经切到 talk，立刻激活
  if (isTalkTab()) activate();

  const controller = {
    kind: 'talk',
    play: (opts) => playCurrent(opts),
    pause: (opts) => pauseCurrent(opts),
    toggle: () => (isPlaying() ? pauseCurrent() : playCurrent()),
    seek: (sec) => seekTo(sec),
    skipBy: (deltaSec) => seekBy(deltaSec),
    cycleSpeed: () => cycleRate(),
    nextSection: () => jumpChapter(1),
    prevSection: () => jumpChapter(-1),
    setVolume: (v) => applyVolume(v),
    getState: getControllerState,
    setStatus,
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
  };

  return {
    open: activate,
    activate,
    close,
    openList,
    openGlossary: () => openSubview('glossary'),
    openSources: () => openSubview('sources'),
    selectEpisode,
    playCurrent,
    pauseCurrent,
    isPlaying,
    seekTo,
    getCurrentSec: currentPlaybackSec,
    getDurationSec: currentDurationSec,
    controller,
  };
}
