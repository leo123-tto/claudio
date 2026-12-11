// 每周听讲播放器与页内面板（两版共用；公用版只读收听，不展示试音、不上报进度、不暴露失败日志）。
// 独立 <audio> 元素，支持 iOS 锁屏 Media Session（含 seekto 与上一章/下一章跳章）；
// 播放时发 claudio:podcast-play 暂停 DJ，收起面板后主页顶部保留迷你播放条，主页大播放键不打断正在听的听讲。
import { attachScrubber } from './scrubber.js';

const STORAGE_KEY = 'claudio-podcast-progress';
const SNAPSHOT_KEY = 'claudio-podcast-last';
const RATES = [0.85, 1, 1.25, 1.5];
const SLEEP_CHOICES = [15, 30, 45];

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

  // 若服务端已经记录了新版本进度，直接认服务端（防止手机旧版本 localStorage 反向覆盖重配换算/重置结果）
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

  // 公用版或离线态：本地存的是旧版本音频，按新旧总时长比例换算（已听完的标已更新提示）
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

function skipIconSvg(dir) {
  if (dir === 'back') {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12a7.8 7.8 0 1 0 2.4-5.6"/><path d="M4.5 4.2v4.1h4.1"/><text x="12" y="15.3" text-anchor="middle" font-size="7.5" font-weight="600" fill="currentColor" stroke="none">15</text></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.5 12a7.8 7.8 0 1 1-2.4-5.6"/><path d="M19.5 4.2v4.1h-4.1"/><text x="12" y="15.3" text-anchor="middle" font-size="7.5" font-weight="600" fill="currentColor" stroke="none">30</text></svg>';
}

function isWideSplitViewport() {
  return Boolean(globalThis.matchMedia?.('(min-width: 820px) and (min-aspect-ratio: 5/4)').matches
    || globalThis.matchMedia?.('(min-width: 560px) and (min-aspect-ratio: 5/4) and (max-height: 440px)').matches);
}

export function initPodcasts({ readOnly = globalThis.claudioMode?.mode === 'public' } = {}) {
  const btn = document.getElementById('podcastBtn');
  if (!btn) return null;

  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');

  const audAudio = document.createElement('audio');
  audAudio.preload = 'none';
  audAudio.setAttribute('playsinline', '');
  audAudio.setAttribute('webkit-playsinline', '');

  let root = null;
  let miniBar = null;
  let homeProgressOwned = false;
  let savedHomeBar = null;
  let scrubber = null;
  let episodes = [];
  let upcoming = [];
  let audition = null;
  let lastFailure = null;
  let current = null;
  let coldSnapshot = readLastSnapshot();
  let activeAuditionId = '';
  let view = 'list'; // 'list' | 'detail' | 'glossary' | 'sources' | 'audition'
  let rightPane = 'chapters'; // 宽双栏下右栏：'chapters' | 'glossary' | 'sources'
  let hostNotesOpen = false;
  let playbackRate = 1;
  let lastSavedAt = 0;
  let hasAudioError = false;
  let statusMsg = '';

  // 听讲专属睡眠定时（定时分钟或播完本章自动暂停）
  let sleepEnd = 0;
  let sleepAfterChapter = -1;
  let sleepTimer = null;
  let sleepMenuEl = null;

  function isPlaying() {
    return Boolean(current && !audio.paused && !audio.ended);
  }

  function isPanelOpen() {
    return Boolean(root && !root.classList.contains('hidden'));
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

  function clearPodSleep() {
    sleepEnd = 0;
    sleepAfterChapter = -1;
    clearTimeout(sleepTimer);
    sleepTimer = null;
    paintSleepButton();
  }

  function armPodSleepMinutes(min) {
    clearPodSleep();
    sleepEnd = Date.now() + min * 60_000;
    sleepTimer = setTimeout(() => {
      clearPodSleep();
      if (isPlaying()) pauseCurrent();
      setStatus('定时已到，已暂停');
    }, min * 60_000);
    paintSleepButton();
  }

  function armPodSleepChapter() {
    clearPodSleep();
    if (!current?.chapters?.length) return;
    sleepAfterChapter = activeChapterIndex(current.chapters, currentPlaybackSec());
    paintSleepButton();
  }

  function checkPodSleepOnTick(curSec) {
    if (sleepEnd && Date.now() >= sleepEnd) {
      clearPodSleep();
      if (isPlaying()) pauseCurrent();
      setStatus('定时已到，已暂停');
      return true;
    }
    if (sleepAfterChapter >= 0 && current?.chapters?.length) {
      const nextCh = current.chapters[sleepAfterChapter + 1];
      if (nextCh && curSec >= Number(nextCh.startSec) - 0.25) {
        clearPodSleep();
        if (isPlaying()) pauseCurrent();
        setStatus('本章已播完，已暂停');
        return true;
      }
    }
    return false;
  }

  function paintSleepButton() {
    const btnSleep = root?.querySelector('#podSleepBtn');
    if (!btnSleep) return;
    if (sleepEnd > Date.now()) {
      const rem = Math.max(1, Math.ceil((sleepEnd - Date.now()) / 60_000));
      btnSleep.textContent = `${rem}分`;
      btnSleep.classList.add('active');
      btnSleep.setAttribute('aria-label', `睡眠定时，剩 ${rem} 分钟`);
    } else if (sleepAfterChapter >= 0) {
      btnSleep.textContent = '本章完';
      btnSleep.classList.add('active');
      btnSleep.setAttribute('aria-label', '播完本章暂停');
    } else {
      btnSleep.textContent = '定时';
      btnSleep.classList.remove('active');
      btnSleep.setAttribute('aria-label', '睡眠定时');
    }
  }

  function closeSleepMenu() {
    if (sleepMenuEl) {
      sleepMenuEl.remove();
      sleepMenuEl = null;
    }
  }

  function toggleSleepMenu(anchor) {
    if (sleepMenuEl) {
      closeSleepMenu();
      return;
    }
    const menu = document.createElement('div');
    menu.className = 'pod-sleep-menu';
    menu.setAttribute('role', 'menu');
    const addOpt = (label, onClick, active = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `pod-sleep-opt${active ? ' on' : ''}`;
      b.setAttribute('role', 'menuitem');
      b.textContent = label;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeSleepMenu();
        onClick();
      });
      menu.append(b);
    };
    for (const m of SLEEP_CHOICES) {
      addOpt(`${m} 分钟`, () => armPodSleepMinutes(m));
    }
    if (current?.chapters?.length > 1) {
      addOpt('播完本章', () => armPodSleepChapter(), sleepAfterChapter >= 0);
    }
    if (sleepEnd > Date.now() || sleepAfterChapter >= 0) {
      addOpt('取消定时', () => clearPodSleep());
    }
    anchor.parentElement?.append(menu);
    sleepMenuEl = menu;
  }

  function syncGlobalPlayState() {
    const epPlaying = isPlaying();
    const audPlaying = Boolean(activeAuditionId && !audAudio.paused && !audAudio.ended);
    btn.classList.toggle('podcast-live', epPlaying || audPlaying);
    document.body.classList.toggle('podcast-playing', epPlaying);
    const homePlayBtn = document.getElementById('playBtn');
    if (homePlayBtn) {
      if (epPlaying) {
        homePlayBtn.setAttribute('aria-label', '暂停听讲');
        homePlayBtn.title = '暂停听讲';
      } else if (homePlayBtn.title === '暂停听讲') {
        homePlayBtn.setAttribute('aria-label', '播放/暂停');
        homePlayBtn.title = document.body.classList.contains('playing') ? '暂停' : '播放';
      }
    }
    paintMiniBar();
  }

  function ensureMiniBar() {
    if (miniBar) return miniBar;
    const transport = document.querySelector('.transport');
    if (!transport) return null;
    const wrap = document.createElement('div');
    wrap.className = 'pod-mini hidden';
    wrap.id = 'podMiniBar';
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', '听讲播放条');
    wrap.innerHTML = `
      <div class="pod-mini-row">
        <button class="pod-mini-open" id="podMiniOpen" type="button">
          <strong class="pod-mini-title" id="podMiniTitle"></strong>
          <span class="pod-mini-sub" id="podMiniSub"></span>
        </button>
        <button class="pod-mini-pp" id="podMiniToggle" type="button" aria-label="播放听讲">
          <svg class="ico ico-play"><use href="#i-play"/></svg>
          <svg class="ico ico-pause"><use href="#i-pause"/></svg>
        </button>
      </div>
      <div class="pod-mini-hair"><i id="podMiniFill"></i></div>
    `;
    transport.prepend(wrap);

    wrap.querySelector('#podMiniOpen').addEventListener('click', () => {
      if (current) {
        open({ forceDetail: true });
      } else if (coldSnapshot?.id) {
        open({ targetEpisodeId: coldSnapshot.id, forceDetail: true });
      } else {
        open();
      }
    });
    wrap.querySelector('#podMiniToggle').addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (current) {
        if (isPlaying()) pauseCurrent();
        else playCurrent();
      } else if (coldSnapshot?.id) {
        selectEpisode(coldSnapshot.id, { autoOpenDetail: false, autoPlay: true }).catch(() => {
          open({ targetEpisodeId: coldSnapshot.id, forceDetail: true });
        });
      }
    });

    miniBar = wrap;
    return miniBar;
  }

  function formatHomeClock(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function hasActiveMiniEpisode() {
    const activeEp = current || (coldSnapshot && coldSnapshot.positionSec >= 15 ? coldSnapshot : null);
    const epFinished = Boolean(current ? (audio.ended || current.progress?.finished) : false);
    return Boolean(activeEp && (isPlaying() || !epFinished));
  }

  function ownsHomeProgress() {
    if (document.body.classList.contains('playing')) return false;
    if (currentDurationSec() <= 0) return false;
    return isPlaying() || (!isPanelOpen() && hasActiveMiniEpisode());
  }

  function syncHomeProgressBar() {
    const curEl = document.getElementById('curTime');
    const durEl = document.getElementById('durTime');
    const fillEl = document.getElementById('barFill');
    const barEl = document.getElementById('bar');
    if (!curEl || !durEl || !fillEl) return;

    if (ownsHomeProgress()) {
      if (!homeProgressOwned) {
        savedHomeBar = {
          cur: curEl.textContent,
          dur: durEl.textContent,
          fill: fillEl.style.width,
        };
        homeProgressOwned = true;
      }
      if (barEl?.classList.contains('scrubbing')) return;
      const dur = currentDurationSec();
      const cur = currentPlaybackSec();
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      curEl.textContent = formatHomeClock(cur);
      durEl.textContent = formatHomeClock(dur);
      fillEl.style.width = `${pct.toFixed(2)}%`;
      return;
    }

    if (homeProgressOwned) {
      homeProgressOwned = false;
      if (!document.body.classList.contains('playing') && savedHomeBar) {
        curEl.textContent = savedHomeBar.cur;
        durEl.textContent = savedHomeBar.dur;
        fillEl.style.width = savedHomeBar.fill;
      }
      savedHomeBar = null;
    }
  }

  function paintMiniBar() {
    const bar = ensureMiniBar();
    if (!bar) {
      syncHomeProgressBar();
      return;
    }
    const panelOpen = isPanelOpen();
    const activeEp = current || (coldSnapshot && coldSnapshot.positionSec >= 15 ? coldSnapshot : null);
    const epFinished = Boolean(current ? (audio.ended || current.progress?.finished) : false);
    const shouldShow = !panelOpen && Boolean(activeEp) && (isPlaying() || !epFinished);
    bar.classList.toggle('hidden', !shouldShow);
    syncHomeProgressBar();
    if (!shouldShow || !activeEp) return;

    const epPlaying = isPlaying();
    const dur = currentDurationSec();
    const cur = currentPlaybackSec();
    const rem = Math.max(0, dur - cur);
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    const chIdx = activeChapterIndex(activeEp.chapters, cur);
    const chTitle = chIdx >= 0 ? (activeEp.chapters[chIdx]?.title || '') : '';

    bar.classList.toggle('playing', epPlaying);
    const titleEl = bar.querySelector('#podMiniTitle');
    const subEl = bar.querySelector('#podMiniSub');
    const fillEl = bar.querySelector('#podMiniFill');
    const ppBtn = bar.querySelector('#podMiniToggle');
    if (titleEl) titleEl.textContent = activeEp.title || '听讲';
    if (subEl) {
      const parts = [chTitle, dur > 0 ? formatRemainingClock(rem) : ''].filter(Boolean);
      subEl.textContent = parts.join(' · ') || '听讲';
    }
    if (fillEl) fillEl.style.width = `${pct.toFixed(2)}%`;
    if (ppBtn) ppBtn.setAttribute('aria-label', epPlaying ? '暂停听讲' : '继续听讲');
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
    if (!current) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 5000) return;
    lastSavedAt = now;
    const dur = currentDurationSec();
    const rawPos = posOverride !== null ? Number(posOverride) : (Number(audio.currentTime) || 0);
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

  async function playCurrent({ fromStart = false } = {}) {
    if (!current) return;
    stopAudition({ reset: true });
    hasAudioError = false;
    window.dispatchEvent(new CustomEvent('claudio:podcast-play', { detail: { id: current.id } }));
    const dur = currentDurationSec();
    if (fromStart || audio.ended || current.progress?.finished || (dur > 5 && currentPlaybackSec() >= dur - 2)) {
      try { audio.currentTime = 0; } catch { /* ignore */ }
      if (current.progress) current.progress = { ...current.progress, positionSec: 0, finished: false };
      if (view === 'detail') render();
    }
    audio.playbackRate = playbackRate;
    try {
      await audio.play();
      setStatus('');
      installMediaSession();
      syncPositionState();
      paintPlayerState();
    } catch (error) {
      hasAudioError = true;
      setStatus(error?.message ? `播放失败：${error.message}` : '暂时播不了，请重试', { showRetry: true });
    }
  }

  function pauseCurrent({ silent = false } = {}) {
    if (!audio.paused) audio.pause();
    persistProgress({ force: true });
    if (!silent && navigator.mediaSession && current) {
      try { navigator.mediaSession.playbackState = 'paused'; } catch { /* ignore */ }
    }
    paintPlayerState();
  }

  function retryAudioLoad() {
    if (!current) return;
    hasAudioError = false;
    setStatus('');
    const resumeAt = currentPlaybackSec();
    const sep = current.audioUrl.includes('?') ? '&' : '?';
    audio.src = `${current.audioUrl}${sep}r=${Date.now()}`;
    audio.load();
    const onReady = () => {
      if (resumeAt > 0 && Number.isFinite(audio.duration) && resumeAt < audio.duration - 2) {
        try { audio.currentTime = resumeAt; } catch { /* ignore */ }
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
    try { await audAudio.play(); } catch { /* ignore */ }
    paintAuditionState();
    syncGlobalPlayState();
  }

  function seekTo(sec) {
    if (!current) return;
    const dur = currentDurationSec();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec);
    const wasFinished = Boolean(current.progress?.finished);
    try { audio.currentTime = clamped; } catch { /* wait metadata */ }
    if (wasFinished && dur > 10 && clamped < dur - 5) {
      current.progress = { ...current.progress, positionSec: clamped, finished: false };
      if (view === 'detail') render();
    }
    syncPositionState();
    paintProgressUI(clamped);
    paintMiniBar();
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
    const wrap = root?.querySelector('#podStatusWrap');
    if (!wrap) return;
    if (!statusMsg) {
      wrap.replaceChildren();
      wrap.classList.add('hidden');
      return;
    }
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

  function paintTrackAt(sec) {
    if (!root || !current) return;
    const dur = currentDurationSec();
    const pct = dur > 0 ? Math.min(100, Math.max(0, (sec / dur) * 100)) : 0;
    const fill = root.querySelector('#podBarFill');
    const knob = root.querySelector('#podBarKnob');
    if (fill) fill.style.width = `${pct.toFixed(2)}%`;
    if (knob) knob.style.left = `${pct.toFixed(2)}%`;
  }

  function paintProgressUI(overrideSec = null) {
    if (!current) {
      paintMiniBar();
      return;
    }
    const dur = currentDurationSec();
    const cur = overrideSec !== null ? overrideSec : currentPlaybackSec();
    if (root) {
      const rem = Math.max(0, dur - cur);
      if (!scrubber?.isScrubbing()) {
        paintTrackAt(cur);
      }
      const curEl = root.querySelector('#podCurTime');
      const remEl = root.querySelector('#podRemTime');
      if (curEl) curEl.textContent = formatClock(cur);
      if (remEl) remEl.textContent = dur > 0 ? `−${formatClock(rem)}` : '−00:00';

      const chIdx = activeChapterIndex(current.chapters, cur);
      const chTitle = chIdx >= 0 ? (current.chapters[chIdx]?.title || '') : '';
      scrubber?.syncAria(cur, dur, chTitle ? `${formatClock(cur)}，${chTitle}` : formatClock(cur));

      const isDone = Boolean(audio.ended || current.progress?.finished);
      root.querySelectorAll('.pod-chap').forEach((el, idx) => {
        el.classList.toggle('on', !isDone && idx === chIdx);
        el.classList.toggle('done', isDone || (chIdx > 0 && idx < chIdx));
      });
    }
    paintMiniBar();
  }

  function paintPlayerState() {
    syncGlobalPlayState();
    if (!root) return;
    const epPlaying = isPlaying();
    const playBtn = root.querySelector('#podPlayBtn');
    if (playBtn) {
      playBtn.classList.toggle('playing', epPlaying);
      playBtn.setAttribute('aria-label', epPlaying ? '暂停' : '播放');
    }
    const rateBtn = root.querySelector('#podRateBtn');
    if (rateBtn) {
      rateBtn.textContent = formatRateLabel(playbackRate);
      rateBtn.setAttribute('aria-label', `倍速 ${formatRateLabel(playbackRate)}，点一下切换`);
    }
    paintSleepButton();
    paintProgressUI();
  }

  function paintAuditionState() {
    if (!root) return;
    const playing = Boolean(activeAuditionId && !audAudio.paused && !audAudio.ended);
    const dur = Number(audAudio.duration) || 0;
    const cur = Number(audAudio.currentTime) || 0;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    root.querySelectorAll('.pod-aud-item').forEach((el) => {
      const id = el.dataset.audId;
      const isThis = id === activeAuditionId;
      el.classList.toggle('playing', isThis && playing);
      const fill = el.querySelector('.pod-aud-prog i');
      if (fill) fill.style.width = isThis ? `${pct.toFixed(1)}%` : '0%';
    });
  }

  function buildShell() {
    const el = document.createElement('div');
    el.className = 'pod-backdrop hidden';
    el.id = 'podcastBackdrop';
    el.innerHTML = `
      <section class="pod-shell" role="dialog" aria-modal="true" aria-label="听讲">
        <header class="pod-head">
          <div class="pod-head-left">
            <button class="pod-back hidden" id="podBack" type="button"><span class="pod-back-arrow" aria-hidden="true">‹</span><span id="podBackLabel">听讲</span></button>
            <h2 class="pod-head-title" id="podHeadTitle">听讲</h2>
          </div>
          <button class="pod-close" id="podClose" type="button" aria-label="关闭" title="关闭"><svg class="ico"><use href="#i-close"/></svg></button>
        </header>
        <div class="pod-body" id="podBody"></div>
      </section>
    `;
    document.body.append(el);
    el.addEventListener('click', (event) => {
      closeSleepMenu();
      if (event.target === el || event.target.closest('#podClose')) close();
    });
    el.querySelector('#podBack').addEventListener('click', () => {
      closeSleepMenu();
      if (view === 'glossary' || view === 'sources') {
        view = 'detail';
        render();
        return;
      }
      if (view === 'audition') stopAudition({ reset: true });
      view = 'list';
      render();
    });
    return el;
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
    audition = !readOnly && data.audition && Array.isArray(data.audition.items) && data.audition.items.length
      ? data.audition
      : null;
    lastFailure = !readOnly && data.lastFailure && typeof data.lastFailure === 'object'
      ? data.lastFailure
      : null;
  }

  async function selectEpisode(id, { autoOpenDetail = true, autoPlay = false, fromStart = false } = {}) {
    if (current && current.id === id) {
      if (autoOpenDetail) {
        view = 'detail';
        rightPane = 'chapters';
        render();
      }
      if (autoPlay) await playCurrent({ fromStart });
      return;
    }
    const wasPlaying = isPlaying();
    if (current) persistProgress({ force: true });
    if (wasPlaying) audio.pause();
    clearPodSleep();

    const res = await fetch(`/api/podcasts/${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) throw new Error('登录已失效，请刷新页面重新进入');
    if (!res.ok) throw new Error('打不开这一期听讲');
    const data = await res.json();
    const ep = data.episode;
    const merged = mergeProgress(ep.progress, readLocalProgress()[ep.id], ep);
    ep.progress = merged;
    current = ep;
    playbackRate = merged.playbackRate || 1;
    rightPane = 'chapters';
    hostNotesOpen = false;
    hasAudioError = false;
    statusMsg = '';

    audio.src = ep.audioUrl;
    audio.playbackRate = playbackRate;
    const startAt = (fromStart || merged.finished) ? 0 : Math.max(0, merged.positionSec || 0);
    const applyStart = () => {
      if (startAt > 0 && Number.isFinite(audio.duration) && startAt < audio.duration - 2) {
        try { audio.currentTime = startAt; } catch { /* ignore */ }
      }
      audio.playbackRate = playbackRate;
      paintProgressUI();
      syncPositionState();
    };
    if (audio.readyState >= 1) applyStart();
    else audio.addEventListener('loadedmetadata', applyStart, { once: true });

    if (!merged.finished && startAt >= 15) {
      writeLastSnapshot(ep, startAt, false);
      coldSnapshot = readLastSnapshot();
    }

    if (autoOpenDetail) view = 'detail';
    render();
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

  function buildUpcomingSection() {
    if (!upcoming.length) return null;
    const sec = document.createElement('section');
    sec.className = 'pod-block';

    const head = document.createElement('div');
    head.className = 'pod-sec';
    const left = document.createElement('span');
    left.textContent = '接下来';
    const right = document.createElement('span');
    right.className = 'pod-sec-note';
    right.textContent = '周四、周六晚更新';
    head.append(left, right);

    const list = document.createElement('ul');
    list.className = 'pod-next-list';
    for (const item of upcoming) {
      const li = document.createElement('li');
      li.className = 'pod-next-item';
      if (item.domain) {
        const d = document.createElement('span');
        d.className = 'pod-next-domain';
        d.textContent = item.domain;
        li.append(d);
      }
      const t = document.createElement('span');
      t.className = 'pod-next-title';
      t.textContent = item.title;
      li.append(t);
      list.append(li);
    }

    sec.append(head, list);
    return sec;
  }

  function heroProgressText(ep, playing) {
    const dur = Number(ep.durationSec) || 0;
    const pos = ep.id === current?.id ? currentPlaybackSec() : (Number(ep.progress?.positionSec) || 0);
    const rem = Math.max(0, dur - pos);
    const chIdx = activeChapterIndex(ep.chapters, pos);
    const chTitle = chIdx >= 0 ? ep.chapters[chIdx]?.title : '';
    if (playing) {
      return chTitle ? `正在听「${chTitle}」· 还剩 ${formatRemainingMinutes(rem)}` : `正在听 · 还剩 ${formatRemainingMinutes(rem)}`;
    }
    if (ep.progress?.updatedNotice) {
      return '音频已更新 · 建议从头听';
    }
    if (ep.progress?.finished) {
      return `已听完 · ${formatDurationLabel(dur)}`;
    }
    if (pos >= 15) {
      const base = chTitle
        ? `听到「${chTitle}」· 还剩 ${formatRemainingMinutes(rem)}`
        : `还剩 ${formatRemainingMinutes(rem)}`;
      return ep.progress?.rescaledNotice ? `${base} · 已按新版换算` : base;
    }
    return formatDurationLabel(dur);
  }

  function archiveStateText(ep) {
    const isCur = current?.id === ep.id;
    if (isCur && isPlaying()) return { text: '正在听', cls: 'playing' };
    if (ep.progress?.finished) return { text: '已听完', cls: 'done' };
    const pos = isCur ? currentPlaybackSec() : (Number(ep.progress?.positionSec) || 0);
    const dur = Number(ep.durationSec) || 0;
    if (pos >= 15 && dur > pos) {
      return { text: `剩 ${formatRemainingMinutes(dur - pos)}`, cls: 'num' };
    }
    return { text: '未听', cls: '' };
  }

  function renderErrorState(body, message, onRetry) {
    const box = document.createElement('div');
    box.className = 'pod-state-box';
    const p = document.createElement('p');
    p.className = 'pod-state-msg';
    p.textContent = message || '加载失败';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'pod-line-btn';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', onRetry);
    box.append(p, retryBtn);
    body.replaceChildren(box);
  }

  function renderList(body) {
    scrubber?.destroy();
    scrubber = null;
    body.className = 'pod-body is-list';
    root.querySelector('#podBack').classList.add('hidden');
    const titleNode = root.querySelector('#podHeadTitle');
    titleNode.textContent = '听讲';
    titleNode.classList.remove('hidden');

    const hasRight = Boolean(upcoming.length || audition?.items?.length);
    const wrap = document.createElement('div');
    wrap.className = `pod-list-wrap${hasRight && episodes.length ? ' has-right' : ''}`;

    const leftCol = document.createElement('div');
    leftCol.className = 'pod-list-left';

    if (!episodes.length) {
      const emptyWrap = document.createElement('div');
      emptyWrap.className = 'pod-empty-wrap';
      const emptyTitle = document.createElement('h3');
      emptyTitle.className = 'pod-empty-title';
      emptyTitle.textContent = '还没有听讲节目';
      emptyWrap.append(emptyTitle);
      const upSec = buildUpcomingSection();
      if (upSec) {
        emptyWrap.append(upSec);
      } else {
        const emptySub = document.createElement('p');
        emptySub.className = 'pod-empty-sub';
        emptySub.textContent = '周四、周六晚更新';
        emptyWrap.append(emptySub);
      }
      leftCol.append(emptyWrap);
    } else {
      // 首卡：先给「接着听」，零水印、零渐变、零胶囊堆砌
      const first = episodes[0];
      const firstIsCur = current?.id === first.id;
      const firstPlaying = firstIsCur && isPlaying();
      const firstOrder = episodeOrderNumber(first, 0, episodes.length);
      const firstPos = firstIsCur ? currentPlaybackSec() : (Number(first.progress?.positionSec) || 0);
      const hasProgress = firstPos >= 15 && !first.progress?.finished;

      const hero = document.createElement('article');
      hero.className = 'pod-hero';

      const openArea = document.createElement('div');
      openArea.className = 'pod-hero-open';
      openArea.setAttribute('role', 'button');
      openArea.setAttribute('tabindex', '0');

      const meta = document.createElement('div');
      meta.className = 'pod-meta';
      meta.textContent = [first.domain, `第 ${firstOrder} 期`, formatCnDate(first.date)].filter(Boolean).join(' · ');

      const h3 = document.createElement('h3');
      h3.className = 'pod-title';
      h3.textContent = first.title;

      const progressLine = document.createElement('p');
      progressLine.className = 'pod-hero-left';
      progressLine.textContent = heroProgressText(first, firstPlaying);

      openArea.append(meta, h3, progressLine);
      if (!hasProgress && !firstPlaying && !first.progress?.finished && first.summary) {
        const sum = document.createElement('p');
        sum.className = 'pod-hero-sum';
        sum.textContent = first.summary;
        openArea.append(sum);
      }

      const openHero = () => selectEpisode(first.id, { autoOpenDetail: true }).catch((err) => {
        renderErrorState(body, err?.message || '打不开这一期听讲', () => openHero());
      });
      openArea.addEventListener('click', openHero);
      openArea.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openHero(); }
      });

      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'pod-primary-btn';
      const ctaText = firstPlaying
        ? '暂停'
        : (first.progress?.finished ? '再听一遍' : (hasProgress ? '接着听' : '开始听'));
      cta.innerHTML = `<svg class="ico"><use href="#${firstPlaying ? 'i-pause' : 'i-play'}"/></svg>`;
      const span = document.createElement('span');
      span.textContent = ctaText;
      cta.append(span);
      cta.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (firstIsCur && isPlaying()) {
          pauseCurrent();
          renderList(body);
        } else {
          selectEpisode(first.id, {
            autoOpenDetail: true,
            autoPlay: true,
            fromStart: Boolean(first.progress?.finished),
          }).catch((err) => {
            renderErrorState(body, err?.message || '打不开这一期听讲', () => renderList(body));
          });
        }
      });

      hero.append(openArea, cta);
      leftCol.append(hero);

      // 往期列表
      if (episodes.length > 1) {
        const sec = document.createElement('section');
        sec.className = 'pod-block';
        const secHead = document.createElement('div');
        secHead.className = 'pod-sec';
        const secLbl = document.createElement('span');
        secLbl.textContent = '往期';
        secHead.append(secLbl);

        const ul = document.createElement('ul');
        ul.className = 'pod-archive';
        for (let i = 1; i < episodes.length; i += 1) {
          const ep = episodes[i];
          const li = document.createElement('li');
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'pod-archive-row';

          const info = document.createElement('div');
          info.className = 'pod-archive-main';
          const t = document.createElement('strong');
          t.className = 'pod-archive-title';
          t.textContent = ep.title;
          const m = document.createElement('small');
          m.className = 'pod-archive-meta';
          m.textContent = [ep.domain, formatCnDate(ep.date), formatDurationLabel(ep.durationSec)].filter(Boolean).join(' · ');
          info.append(t, m);

          const st = archiveStateText(ep);
          const em = document.createElement('em');
          em.className = `pod-archive-state${st.cls ? ` ${st.cls}` : ''}`;
          em.textContent = st.text;

          row.append(info, em);
          row.addEventListener('click', () => selectEpisode(ep.id, { autoOpenDetail: true }).catch(() => {}));
          li.append(row);
          ul.append(li);
        }
        sec.append(secHead, ul);
        leftCol.append(sec);
      }
    }

    wrap.append(leftCol);

    if (episodes.length && hasRight) {
      const rightCol = document.createElement('div');
      rightCol.className = 'pod-list-right';
      const upSec = buildUpcomingSection();
      if (upSec) rightCol.append(upSec);

      if (audition?.items?.length) {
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
          view = 'audition';
          render();
        });
        rightCol.append(bar);
      }

      if (!readOnly && lastFailure) {
        rightCol.append(buildFailureNote());
      }
      wrap.append(rightCol);
    } else if (!readOnly && lastFailure) {
      leftCol.append(buildFailureNote());
    }

    body.replaceChildren(wrap);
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

  function buildSourcesContent({ onJump } = {}) {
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
          onJump?.();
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
          onJump?.();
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

  function buildChaptersBlock({ onOpenGlossary, onOpenSources } = {}) {
    const frag = document.createDocumentFragment();
    const list = document.createElement('ol');
    list.className = 'pod-chapters';
    for (const ch of current?.chapters || []) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pod-chap';

      const time = document.createElement('time');
      time.className = 'pod-chap-time num';
      time.textContent = formatClock(ch.startSec);

      const textCol = document.createElement('div');
      textCol.className = 'pod-chap-body';
      const strong = document.createElement('strong');
      strong.textContent = ch.title;
      textCol.append(strong);
      if (ch.summary) {
        const small = document.createElement('small');
        small.textContent = ch.summary;
        textCol.append(small);
      }

      b.append(time, textCol);
      b.addEventListener('click', () => {
        seekTo(ch.startSec);
        playCurrent();
      });
      li.append(b);
      list.append(li);
    }
    frag.append(list);

    const glossaryCount = current?.glossary?.length || 0;
    const sourceCount = current?.sources?.length || 0;
    const quoteCount = current?.quotes?.length || 0;
    if (glossaryCount || sourceCount || quoteCount) {
      const foot = document.createElement('div');
      foot.className = 'pod-detail-links';
      if (glossaryCount) {
        const gb = document.createElement('button');
        gb.type = 'button';
        gb.className = 'pod-link-entry';
        gb.id = 'podOpenGlossary';
        gb.textContent = `名词 ${glossaryCount}`;
        gb.addEventListener('click', onOpenGlossary);
        foot.append(gb);
      } else {
        foot.append(document.createElement('span'));
      }
      if (sourceCount || quoteCount) {
        const sb = document.createElement('button');
        sb.type = 'button';
        sb.className = 'pod-link-entry right';
        sb.id = 'podOpenSources';
        const parts = [];
        if (sourceCount) parts.push(`出处 ${sourceCount}`);
        if (quoteCount) parts.push(`原文 ${quoteCount} 处`);
        sb.textContent = `${parts.join(' · ')} ›`;
        sb.addEventListener('click', onOpenSources);
        foot.append(sb);
      }
      frag.append(foot);
    }
    return frag;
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

  function buildDock() {
    const dock = document.createElement('div');
    dock.className = 'pod-dock';
    dock.id = 'podDock';

    const statusWrap = document.createElement('div');
    statusWrap.className = 'pod-status hidden';
    statusWrap.id = 'podStatusWrap';
    statusWrap.setAttribute('role', 'status');

    const scrub = document.createElement('div');
    scrub.className = 'pod-scrub';
    scrub.id = 'podBar';
    scrub.setAttribute('role', 'slider');
    scrub.setAttribute('aria-label', '播放进度');
    scrub.setAttribute('tabindex', '0');

    const bubble = document.createElement('div');
    bubble.className = 'pod-scrub-bubble hidden';
    bubble.id = 'podScrubBubble';
    bubble.setAttribute('aria-hidden', 'true');
    const bTime = document.createElement('b');
    bTime.className = 'num';
    bTime.id = 'podBubbleTime';
    const bChap = document.createElement('span');
    bChap.id = 'podBubbleChap';
    bubble.append(bTime, bChap);

    const track = document.createElement('div');
    track.className = 'pod-scrub-track';
    const fill = document.createElement('div');
    fill.className = 'pod-scrub-fill';
    fill.id = 'podBarFill';

    const ticks = document.createElement('div');
    ticks.className = 'pod-scrub-ticks';
    const totalSec = Number(current?.durationSec) || 0;
    if (totalSec > 0 && Array.isArray(current?.chapters)) {
      for (const ch of current.chapters) {
        const s = Number(ch.startSec) || 0;
        if (s <= 0 || s >= totalSec) continue;
        const tk = document.createElement('i');
        tk.style.left = `${((s / totalSec) * 100).toFixed(2)}%`;
        ticks.append(tk);
      }
    }

    const knob = document.createElement('span');
    knob.className = 'pod-scrub-knob';
    knob.id = 'podBarKnob';
    track.append(fill, ticks, knob);
    scrub.append(bubble, track);

    const times = document.createElement('div');
    times.className = 'pod-times num';
    const curT = document.createElement('span');
    curT.id = 'podCurTime';
    curT.textContent = '00:00';
    const remT = document.createElement('span');
    remT.id = 'podRemTime';
    remT.textContent = `−${formatClock(current?.durationSec || 0)}`;
    times.append(curT, remT);

    const ctl = document.createElement('div');
    ctl.className = 'pod-ctl';
    ctl.innerHTML = `
      <button class="pod-side-btn num" id="podRateBtn" type="button" aria-label="倍速">${formatRateLabel(playbackRate)}</button>
      <button class="pod-skip-btn" id="podBack15" type="button" aria-label="后退 15 秒">${skipIconSvg('back')}</button>
      <button class="pod-play-btn" id="podPlayBtn" type="button" aria-label="播放">
        <svg class="ico ico-play"><use href="#i-play"/></svg>
        <svg class="ico ico-pause"><use href="#i-pause"/></svg>
      </button>
      <button class="pod-skip-btn" id="podFwd30" type="button" aria-label="前进 30 秒">${skipIconSvg('fwd')}</button>
      <div class="pod-sleep-anchor">
        <button class="pod-side-btn right" id="podSleepBtn" type="button" aria-label="睡眠定时">定时</button>
      </div>
    `;

    dock.append(statusWrap, scrub, times, ctl);

    dock.querySelector('#podPlayBtn').addEventListener('click', () => {
      if (isPlaying()) pauseCurrent();
      else playCurrent();
    });
    dock.querySelector('#podBack15').addEventListener('click', () => seekBy(-15));
    dock.querySelector('#podFwd30').addEventListener('click', () => seekBy(30));
    dock.querySelector('#podRateBtn').addEventListener('click', cycleRate);
    dock.querySelector('#podSleepBtn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      toggleSleepMenu(ev.currentTarget);
    });

    const shell = root.querySelector('.pod-shell');
    const paintBubble = (step) => {
      const clampedLeft = Math.min(86, Math.max(14, step.frac * 100));
      bubble.style.left = `${clampedLeft.toFixed(2)}%`;
      bubble.classList.remove('hidden');
      bubble.classList.toggle('cancelled', Boolean(step.cancelled));
      if (step.cancelled) {
        const cur = currentPlaybackSec();
        bTime.textContent = formatClock(cur);
        bChap.textContent = '松手取消';
        paintTrackAt(cur);
      } else {
        bTime.textContent = formatClock(step.sec);
        const chIdx = activeChapterIndex(current?.chapters, step.sec);
        const chName = chIdx >= 0 ? (current.chapters[chIdx]?.title || '') : '';
        const fineTag = step.precision === 'quarter' ? '超精细' : step.precision === 'half' ? '精细' : '';
        bChap.textContent = [chName, fineTag].filter(Boolean).join(' · ');
        paintTrackAt(step.sec);
      }
    };

    scrubber?.destroy();
    scrubber = attachScrubber(scrub, {
      trackSelector: '.pod-scrub-track',
      getDuration: currentDurationSec,
      getCurrentTime: currentPlaybackSec,
      getChapters: () => current?.chapters || [],
      canSeek: () => Boolean(current && currentDurationSec() > 0),
      onScrubStart(step) {
        shell?.classList.add('is-scrubbing');
        scrub.classList.add('scrubbing');
        paintBubble(step);
      },
      onScrubMove(step) {
        paintBubble(step);
      },
      onScrubEnd({ committed }) {
        shell?.classList.remove('is-scrubbing');
        scrub.classList.remove('scrubbing');
        bubble.classList.add('hidden');
        if (!committed) paintProgressUI();
      },
      onCommit(sec) {
        seekTo(sec);
      },
    });

    return dock;
  }

  function renderDetail(body) {
    if (!current) { renderList(body); return; }
    body.className = 'pod-body is-detail';
    const backBtn = root.querySelector('#podBack');
    backBtn.classList.remove('hidden');
    root.querySelector('#podBackLabel').textContent = '听讲';
    root.querySelector('#podHeadTitle').classList.add('hidden');

    const epIdx = Math.max(0, episodes.findIndex((e) => e.id === current.id));
    const epOrder = episodeOrderNumber(current, epIdx, Math.max(1, episodes.length));

    const wrap = document.createElement('div');
    wrap.className = 'pod-detail';

    // 标题头块（单栏放在可滚主体顶部；双栏放在左栏顶部、播控坞沉在左栏底部）
    const headBlock = document.createElement('div');
    headBlock.className = 'pod-detail-head';

    if (episodes.length > 1) {
      const sw = document.createElement('div');
      sw.className = 'pod-switcher';
      for (const ep of episodes) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `pod-switch-item${ep.id === current.id ? ' on' : ''}`;
        b.textContent = ep.title;
        b.addEventListener('click', () => selectEpisode(ep.id, { autoOpenDetail: true }).catch(() => {}));
        sw.append(b);
      }
      headBlock.append(sw);
    }

    const meta = document.createElement('div');
    meta.className = 'pod-meta pod-detail-meta';
    meta.textContent = [current.domain, `第 ${epOrder} 期`, formatDurationLabel(current.durationSec)].filter(Boolean).join(' · ');

    const title = document.createElement('h2');
    title.className = 'pod-title pod-detail-title';
    title.id = 'podEpTitle';
    title.textContent = current.title;

    headBlock.append(meta, title);
    if (current.summary) {
      const sum = document.createElement('p');
      sum.className = 'pod-detail-sum';
      sum.textContent = current.summary;
      headBlock.append(sum);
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
      headBlock.append(notice);
    }

    const finishedCard = buildFinishedCard();
    const dock = buildDock();

    const openGlossary = () => {
      if (isWideSplitViewport()) {
        rightPane = 'glossary';
        renderRightPane(rightCol);
      } else {
        view = 'glossary';
        render();
      }
    };
    const openSources = () => {
      if (isWideSplitViewport()) {
        rightPane = 'sources';
        renderRightPane(rightCol);
      } else {
        view = 'sources';
        render();
      }
    };

    const leftCol = document.createElement('div');
    leftCol.className = 'pod-col-left';
    const leftTop = document.createElement('div');
    leftTop.className = 'pod-left-top';
    leftTop.append(headBlock);
    if (finishedCard) leftTop.append(finishedCard);
    leftCol.append(leftTop, dock);

    const rightCol = document.createElement('div');
    rightCol.className = 'pod-col-right';

    function renderRightPane(target) {
      if (rightPane === 'glossary') {
        const backRow = document.createElement('button');
        backRow.type = 'button';
        backRow.className = 'pod-pane-back';
        backRow.textContent = '‹ 章节';
        backRow.addEventListener('click', () => {
          rightPane = 'chapters';
          renderRightPane(target);
        });
        target.replaceChildren(backRow, buildGlossaryContent());
        return;
      }
      if (rightPane === 'sources') {
        const backRow = document.createElement('button');
        backRow.type = 'button';
        backRow.className = 'pod-pane-back';
        backRow.textContent = '‹ 章节';
        backRow.addEventListener('click', () => {
          rightPane = 'chapters';
          renderRightPane(target);
        });
        target.replaceChildren(backRow, buildSourcesContent());
        return;
      }
      target.replaceChildren(buildChaptersBlock({ onOpenGlossary: openGlossary, onOpenSources: openSources }));
      paintProgressUI();
    }

    renderRightPane(rightCol);

    // 单栏形态：内容区（标题 + 听完卡 + 章节 + 名词/出处入口）在上面独立滚动，播放坞固定在最底部。
    // 双栏形态：CSS 用 grid 将 leftCol（标题 + 底部播放坞）与 rightCol（章节/子页）左右分栏。
    const scrollArea = document.createElement('div');
    scrollArea.className = 'pod-detail-scroll';
    if (isWideSplitViewport()) {
      wrap.append(leftCol, rightCol);
    } else {
      scrollArea.append(headBlock);
      if (finishedCard) scrollArea.append(finishedCard);
      scrollArea.append(buildChaptersBlock({ onOpenGlossary: openGlossary, onOpenSources: openSources }));
      wrap.append(scrollArea, dock);
    }

    body.replaceChildren(wrap);
    if (statusMsg) setStatus(statusMsg, { showRetry: hasAudioError });
    paintPlayerState();
  }

  function renderSubpage(body, kind) {
    if (!current) { view = 'list'; renderList(body); return; }
    scrubber?.destroy();
    scrubber = null;
    body.className = 'pod-body is-subpage';
    root.querySelector('#podBack').classList.remove('hidden');
    root.querySelector('#podBackLabel').textContent = '返回';
    root.querySelector('#podHeadTitle').classList.add('hidden');

    const content = kind === 'glossary'
      ? buildGlossaryContent()
      : buildSourcesContent({ onJump: () => { view = 'detail'; render(); } });
    body.replaceChildren(content);
  }

  function renderAudition(body) {
    if (!audition?.items?.length) { view = 'list'; renderList(body); return; }
    scrubber?.destroy();
    scrubber = null;
    body.className = 'pod-body is-audition';
    root.querySelector('#podBack').classList.remove('hidden');
    root.querySelector('#podBackLabel').textContent = '听讲';
    root.querySelector('#podHeadTitle').classList.add('hidden');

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
    body.replaceChildren(wrap);
    paintAuditionState();
  }

  function render() {
    if (!root) return;
    const body = root.querySelector('#podBody');
    if (!readOnly && view === 'audition' && audition?.items?.length) renderAudition(body);
    else if (view === 'glossary' && current) renderSubpage(body, 'glossary');
    else if (view === 'sources' && current) renderSubpage(body, 'sources');
    else if (view === 'detail' && current) renderDetail(body);
    else renderList(body);
  }

  async function open({ forceDetail = false, targetEpisodeId = '' } = {}) {
    root ||= buildShell();
    root.classList.remove('hidden');
    paintMiniBar();
    const body = root.querySelector('#podBody');
    try {
      await loadList();
      if (targetEpisodeId) {
        await selectEpisode(targetEpisodeId, { autoOpenDetail: true });
        return;
      }
      // B2：只要本期没听完（无论是正在播放还是暂停状态），点「听讲」直接进播放页，不经过列表
      if (current && (isPlaying() || forceDetail || !current.progress?.finished)) {
        view = 'detail';
        render();
        return;
      }
      // 首次打开时，如果列表里有未听完的在听期数，直接进入它的播放页
      const inProgress = episodes
        .filter((e) => !e.progress?.finished && (e.progress?.positionSec || 0) >= 15)
        .sort((a, b) => (Date.parse(b.progress?.updatedAt || '') || 0) - (Date.parse(a.progress?.updatedAt || '') || 0))[0];
      if (inProgress && view !== 'audition') {
        await selectEpisode(inProgress.id, { autoOpenDetail: true });
        return;
      }
      if (view !== 'audition') view = 'list';
      render();
    } catch (error) {
      renderErrorState(body, error?.message || '加载失败，请稍后重试', () => open({ forceDetail, targetEpisodeId }));
    }
  }

  function close() {
    closeSleepMenu();
    root?.classList.add('hidden');
    paintMiniBar();
  }

  audio.addEventListener('timeupdate', () => {
    const cur = currentPlaybackSec();
    if (!scrubber?.isScrubbing()) paintProgressUI();
    if (isPlaying()) {
      if (checkPodSleepOnTick(cur)) return;
      persistProgress();
      syncPositionState();
    }
  });
  audio.addEventListener('loadedmetadata', () => {
    paintProgressUI();
    syncPositionState();
  });
  audio.addEventListener('durationchange', syncPositionState);
  audio.addEventListener('play', () => {
    hasAudioError = false;
    setStatus('');
    installMediaSession();
    paintPlayerState();
  });
  audio.addEventListener('pause', () => {
    paintPlayerState();
  });
  audio.addEventListener('ended', () => {
    clearPodSleep();
    persistProgress({ force: true, finished: true });
    paintPlayerState();
    if (view === 'detail' && isPanelOpen()) render();
  });
  audio.addEventListener('error', () => {
    hasAudioError = true;
    setStatus('音频加载出错', { showRetry: true });
    paintPlayerState();
  });

  audAudio.addEventListener('timeupdate', paintAuditionState);
  audAudio.addEventListener('play', () => { paintAuditionState(); syncGlobalPlayState(); });
  audAudio.addEventListener('pause', () => { paintAuditionState(); syncGlobalPlayState(); });
  audAudio.addEventListener('ended', () => { activeAuditionId = ''; paintAuditionState(); syncGlobalPlayState(); });

  window.addEventListener('claudio:dj-play', () => {
    if (!audio.paused) pauseCurrent({ silent: true });
    if (!audAudio.paused) stopAudition();
  });
  window.addEventListener('pagehide', () => persistProgress({ force: true, beacon: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistProgress({ force: true });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isPanelOpen()) close();
  });
  // 折叠屏开合切换单栏/双栏时重排详情布局（不断播）
  let lastWide = isWideSplitViewport();
  window.addEventListener('resize', () => {
    const nextWide = isWideSplitViewport();
    if (nextWide !== lastWide) {
      lastWide = nextWide;
      if (isPanelOpen() && (view === 'detail' || view === 'glossary' || view === 'sources')) {
        if (nextWide && (view === 'glossary' || view === 'sources')) {
          rightPane = view;
          view = 'detail';
        }
        render();
      }
    }
  });

  btn.addEventListener('click', () => open());
  paintMiniBar();

  return {
    open,
    close,
    selectEpisode,
    playCurrent,
    pauseCurrent,
    isPlaying,
    seekTo,
    getCurrentSec: currentPlaybackSec,
    getDurationSec: currentDurationSec,
    ownsHomeProgress,
    syncHomeBar: syncHomeProgressBar,
  };
}
