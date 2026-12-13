// 音乐目录（个人版与公用版共用）：队列 · 最近听过 · 好友 · 统计。
// 宽屏 ≥1440 是右侧常驻栏 #side，窄屏 / 中屏是二级页 #musicLibBackdrop（顶栏「‹ 音乐」），两处同一套渲染与交互。
// 记住上次停在哪一栏（localStorage），「重放刚才那首」第二次起 2 步直达。
import { paintHeart } from './ui.js?v=68';
import { renderStats } from './stats-view.js?v=68';
import { renderTasteCard, renderTasteEditor } from './taste-view.js?v=68';

const RECENT_KEY = 'claudio-recent';
export const MUSIC_LIB_TAB_KEY = 'claudio-music-lib-tab';
const RECENT_LIMIT = 50;
const STATS_EVERY = 20_000;

export function availableMusicTabs({ mode = 'personal', friends = false, stats = mode === 'personal' } = {}) {
  const out = [['queue', '队列'], ['recent', '最近听过']];
  if (friends) out.push(['friends', '好友']);
  if (stats) out.push(['stats', '统计']);
  return out;
}

export function resolveMusicLibTab(saved, tabs) {
  const keys = (Array.isArray(tabs) ? tabs : []).map((t) => (Array.isArray(t) ? t[0] : String(t)));
  if (saved && keys.includes(saved)) return saved;
  return keys[0] || 'queue';
}

export function isSameSong(a, b) {
  if (!a || !b) return false;
  const aid = String(a.id ?? '').trim();
  const bid = String(b.id ?? '').trim();
  if (aid && bid) return aid === bid;
  const at = String(a.title || '').trim();
  const bt = String(b.title || '').trim();
  if (!at || !bt) return false;
  return at === bt && String(a.artist || '').trim() === String(b.artist || '').trim();
}

export function buildQueueEntries(currentSong, upcomingSongs) {
  const entries = [];
  const hasCur = Boolean(currentSong?.title);
  if (hasCur) {
    entries.push({ song: currentSong, isCurrent: true, queueIndex: -1 });
  }
  const list = Array.isArray(upcomingSongs) ? upcomingSongs : [];
  list.forEach((song, queueIndex) => {
    if (!song?.title) return;
    if (hasCur && queueIndex === 0 && isSameSong(song, currentSong)) return;
    entries.push({ song, isCurrent: false, queueIndex });
  });
  return entries;
}

const readLocalRecent = () => {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
};
const writeLocalRecent = (list) => {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* 存不下就只在这次打开里有 */ }
};
const readSavedTab = () => {
  try { return localStorage.getItem(MUSIC_LIB_TAB_KEY) || ''; } catch { return ''; }
};
const writeSavedTab = (value) => {
  try { localStorage.setItem(MUSIC_LIB_TAB_KEY, value); } catch { /* 无痕模式忽略 */ }
};
const sized = (url) => (url && /music\.126\.net/.test(url) ? `${url.replace(/\?.*$/, '')}?param=96y96` : url || '');

export function initSide({
  mode = 'personal',
  current = () => globalThis.claudioNowSong || null,
  upcoming = () => [],
  playCurrent = null,
  playQueued = null,
  replay = () => {},
  loadRecent = null,
  isFav = () => false,
  toggleFav = () => {},
  features = globalThis.claudioMode?.features || {},
  mascot = '/mascot.webp?v=1',
} = {}) {
  const side = document.getElementById('side');
  const backdrop = document.getElementById('musicLibBackdrop');
  const libTabsWrap = document.getElementById('musicLibTabsWrap');
  const libList = document.getElementById('musicLibList');
  const libEmpty = document.getElementById('musicLibEmpty');
  const libStats = document.getElementById('musicLibStats');
  const libFriendsSlot = document.getElementById('musicLibFriendsSlot');
  const libBack = document.getElementById('musicLibBack');
  const historyBtn = document.getElementById('historyBtn');
  const friendsRoot = document.getElementById('friendsRoot');

  const hasFriends = Boolean(features?.friends);
  const hasStats = mode === 'personal';
  const tabs = availableMusicTabs({ mode, friends: hasFriends, stats: hasStats });
  let tab = resolveMusicLibTab(readSavedTab(), tabs);

  document.body.classList.add('has-side');

  function noteSong(meta) {
    if (!meta?.title) return;
    if (!loadRecent) {
      const id = String(meta.id ?? '');
      const song = { id, title: meta.title, artist: meta.artist || '', cover: meta.cover || '', at: Date.now() };
      const rest = readLocalRecent().filter((s) => (id ? s.id !== id : !(s.title === song.title && s.artist === song.artist)));
      writeLocalRecent([song, ...rest].slice(0, RECENT_LIMIT));
    }
    refresh({ trigger: 'now' });
  }

  function isLibOpen() {
    return Boolean(backdrop && !backdrop.classList.contains('hidden'));
  }

  function isSideVisible() {
    return Boolean(
      side
      && side.offsetParent
      && getComputedStyle(side).visibility !== 'hidden'
      && (!document.body.dataset.tab || document.body.dataset.tab === 'music'),
    );
  }

  function closeLib({ restoreFocus = false } = {}) {
    if (!isLibOpen()) return;
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
    editing = false;
    syncFriendsMount({ reload: false });
    if (restoreFocus) historyBtn?.focus?.();
  }

  function openLib(targetTab = '') {
    if (targetTab && tabs.some(([k]) => k === targetTab)) {
      selectTab(targetTab, { silentRefresh: true });
    }
    if (isSideVisible()) {
      refresh({ trigger: 'open' });
      const active = sideTabs.querySelector('[aria-selected="true"]') || sideTabs.querySelector('button');
      active?.focus?.();
      side.classList.remove('side-focus');
      void side.offsetWidth;
      side.classList.add('side-focus');
      return;
    }
    if (!backdrop) return;
    globalThis.claudioShell?.syncBackLabel?.(backdrop, '音乐');
    backdrop.classList.remove('hidden');
    backdrop.setAttribute('aria-hidden', 'false');
    refresh({ trigger: 'open' });
    const target = libTabs.querySelector('[aria-selected="true"]') || libBack;
    target?.focus?.();
  }

  function toggleLib() {
    if (document.body.dataset.tab && document.body.dataset.tab !== 'music') return;
    if (isSideVisible()) {
      openLib();
      return;
    }
    if (isLibOpen()) closeLib({ restoreFocus: true });
    else openLib();
  }

  function selectTab(nextKey, { silentRefresh = false } = {}) {
    if (!tabs.some(([k]) => k === nextKey)) return;
    const changed = tab !== nextKey;
    tab = nextKey;
    writeSavedTab(tab);
    if (changed) {
      statsAt = 0;
      editing = false;
      lastSideSig = '';
      lastLibSig = '';
    }
    if (!silentRefresh) refresh({ trigger: 'tab' });
  }

  function row(song, { isCurrent = false, onPlay, heart = true }) {
    const li = document.createElement('li');
    if (isCurrent) li.className = 'is-now';

    const dot = document.createElement('span');
    dot.className = 'song-dot';
    dot.setAttribute('aria-hidden', 'true');

    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = sized(song.cover) || mascot;
    img.onerror = () => { img.onerror = null; img.src = mascot; };

    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'history-play';
    play.addEventListener('click', () => {
      if (isLibOpen()) closeLib();
      onPlay?.();
    });
    const title = document.createElement('span');
    title.className = 'song-title';
    title.textContent = song.title;
    const artist = document.createElement('span');
    artist.className = 'dim song-artist';
    artist.textContent = song.artist || '';
    play.append(title, artist);

    li.append(dot, img, play);

    if (heart) {
      const fav = document.createElement('button');
      fav.type = 'button';
      fav.className = 'icon-btn heart';
      fav.setAttribute('aria-label', '红心');
      fav.innerHTML = '<svg class="ico"><use href="#i-heart"/></svg>';
      paintHeart(fav, Boolean(isFav(song)));
      fav.addEventListener('click', () => {
        Promise.resolve(toggleFav(song)).then(() => paintHeart(fav, Boolean(isFav(song))));
      });
      li.append(fav);
    }

    if (song.id) {
      const rec = document.createElement('button');
      rec.type = 'button';
      rec.className = 'icon-btn rec-btn';
      rec.setAttribute('aria-label', '推荐给好友');
      rec.innerHTML = '<svg class="ico"><use href="#i-share"/></svg>';
      rec.dataset.song = JSON.stringify({
        id: song.id,
        title: song.title,
        artist: song.artist || '',
        cover: song.cover || '',
      });
      li.append(rec);
    }

    return li;
  }

  // ---- 统计与口味（个人版） ----
  let statsData = null;
  let tasteData = null;
  let statsAt = 0;
  let editing = false;

  async function loadStats() {
    if (!hasStats) return;
    if (Date.now() - statsAt < STATS_EVERY || editing) return;
    statsAt = Date.now();
    const get = async (url) => { try { return await (await fetch(url, { cache: 'no-store' })).json(); } catch { return { ok: false }; } };
    [statsData, tasteData] = await Promise.all([get('/api/stats'), get('/api/taste/tags')]);
    paintStats(true);
  }
  async function setTaste(tag, state) {
    try {
      const res = await fetch('/api/taste/tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tag, state }) });
      return res.ok;
    } catch { return false; }
  }
  function openEditor(on) {
    editing = on;
    statsAt = 0;
    for (const node of [sideStats, libStats]) if (node) delete node.dataset.painted;
    if (on) statsAt = Date.now();
    paintStats(true);
    if (!on) loadStats();
    for (const node of [sideStats, libStats]) if (node && node.offsetParent) node.scrollTop = 0;
  }
  function paintStats(force = false) {
    if (!hasStats || tab !== 'stats') return;
    for (const node of [sideStats, libStats]) {
      if (!node || !node.offsetParent) continue;
      const view = editing ? 'taste' : 'stats';
      if (!force && node.dataset.painted === view && node.dataset.src === String(statsAt)) continue;
      node.dataset.painted = view;
      node.dataset.src = String(statsAt);
      if (editing) { renderTasteEditor(node, tasteData, { onBack: () => openEditor(false), onSet: setTaste }); continue; }
      renderStats(node, statsData || { ok: false });
      const extra = node.querySelector('.stat-extra');
      if (extra && tasteData) renderTasteCard(extra, tasteData, { onEdit: () => openEditor(true) });
    }
  }

  // ---- 公用版远程最近听过 ----
  let remoteRecent = null;
  let recentGen = 0;
  async function fetchRemoteRecent() {
    if (!loadRecent) return;
    const myGen = ++recentGen;
    try {
      const songs = await loadRecent();
      if (myGen !== recentGen) return;
      remoteRecent = Array.isArray(songs) ? songs : [];
      lastSideSig = '';
      lastLibSig = '';
      paintLists({ force: true });
    } catch { /* 错误提示交由 loadRecent */ }
  }

  // ---- 好友与广场（单份 DOM 按宽度在 #side 与 #musicLibBackdrop 之间无缝迁移） ----
  let friendsLoadedOnce = false;
  function syncFriendsMount({ reload = false } = {}) {
    const showFriends = hasFriends && tab === 'friends';
    const open = isLibOpen();
    const sideOn = isSideVisible();
    const target = showFriends ? (open ? libFriendsSlot : (sideOn ? sideFriendsSlot : null)) : null;

    sideFriendsSlot?.classList.toggle('hidden', target !== sideFriendsSlot);
    libFriendsSlot?.classList.toggle('hidden', target !== libFriendsSlot);
    if (friendsRoot) {
      if (target) {
        if (friendsRoot.parentElement !== target) target.append(friendsRoot);
        friendsRoot.classList.remove('hidden');
        if (reload || !friendsLoadedOnce) {
          friendsLoadedOnce = true;
          globalThis.claudioFriends?.onShown?.();
        }
      } else {
        friendsRoot.classList.add('hidden');
      }
    }
  }

  // ---- 列表渲染 ----
  let lastSideSig = '';
  let lastLibSig = '';

  function entriesFor(which) {
    const cur = current?.() || null;
    if (which === 'queue') {
      return buildQueueEntries(cur, upcoming?.() || []);
    }
    const list = loadRecent ? (remoteRecent || []) : readLocalRecent();
    return list.map((song) => ({
      song,
      isCurrent: Boolean(cur && isSameSong(song, cur)),
      queueIndex: -1,
    }));
  }

  function sigOf(which, entries) {
    return `${which}|${entries.map((e) => `${e.isCurrent ? '1' : '0'}:${e.song.id ?? ''}:${e.song.title}:${isFav(e.song) ? '1' : '0'}`).join(';')}`;
  }

  function fillList(listEl, emptyEl, which, prevSig, force) {
    if (!listEl || !emptyEl) return prevSig;
    if (which !== 'queue' && which !== 'recent') {
      listEl.classList.add('hidden');
      emptyEl.classList.add('hidden');
      return '';
    }
    listEl.classList.remove('hidden');
    const entries = entriesFor(which);
    const sig = sigOf(which, entries);
    if (!force && sig === prevSig) return prevSig;

    const rows = entries.map(({ song, isCurrent, queueIndex }) => row(song, {
      isCurrent,
      heart: true,
      onPlay: () => {
        if (isCurrent) {
          playCurrent?.();
        } else if (which === 'queue') {
          if (playQueued) playQueued(song, queueIndex);
          else replay(song);
        } else {
          replay(song);
        }
      },
    }));
    listEl.replaceChildren(...rows);
    emptyEl.textContent = which === 'queue' ? '后面还没排歌' : '还没听过歌';
    emptyEl.classList.toggle('hidden', entries.length > 0);
    return sig;
  }

  function paintLists({ force = false } = {}) {
    if (isSideVisible()) {
      lastSideSig = fillList(sideList, sideEmpty, tab, lastSideSig, force);
    }
    if (isLibOpen()) {
      lastLibSig = fillList(libList, libEmpty, tab, lastLibSig, force);
    }
  }

  // ---- 分段栏（两处共用同一份状态） ----
  function makeTabs() {
    const bar = document.createElement('div');
    bar.className = 'seg side-tabs';
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '音乐目录');
    for (const [key, label] of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.value = key;
      btn.textContent = label;
      btn.setAttribute('role', 'tab');
      btn.addEventListener('click', () => selectTab(key));
      bar.append(btn);
    }
    return bar;
  }
  function paintTabs(bar) {
    if (!bar) return;
    bar.querySelectorAll('button').forEach((b) => {
      const on = b.dataset.value === tab;
      b.setAttribute('aria-selected', String(on));
      b.setAttribute('aria-checked', String(on));
    });
  }

  // 右侧常驻栏 #side
  const sideTabs = makeTabs();
  const sideList = document.createElement('ol');
  sideList.className = 'history side-list';
  const sideEmpty = document.createElement('p');
  sideEmpty.className = 'dim side-empty hidden';
  const sideStats = document.createElement('div');
  sideStats.className = 'stats side-stats hidden';
  const sideFriendsSlot = document.createElement('div');
  sideFriendsSlot.className = 'lib-friends-slot side-friends-slot hidden';
  side?.replaceChildren(sideTabs, sideList, sideEmpty, sideStats, sideFriendsSlot);

  // 窄屏 / 中屏二级页 #musicLibBackdrop
  const libTabs = makeTabs();
  libTabs.classList.add('lib-tabs');
  libTabsWrap?.replaceChildren(libTabs);

  function refresh({ trigger = 'poll', force = false } = {}) {
    paintTabs(sideTabs);
    paintTabs(libTabs);

    const visible = isSideVisible() || isLibOpen();
    const showStats = hasStats && tab === 'stats';
    sideStats.classList.toggle('hidden', !showStats);
    libStats?.classList.toggle('hidden', !showStats);

    const reloadFriends = visible && tab === 'friends' && (trigger === 'open' || trigger === 'tab' || trigger === 'force');
    syncFriendsMount({ reload: reloadFriends });

    paintLists({ force: force || trigger === 'open' || trigger === 'tab' || trigger === 'now' });

    if (visible && loadRecent && tab === 'recent' && (trigger === 'open' || trigger === 'tab' || trigger === 'now' || trigger === 'force' || remoteRecent === null)) {
      fetchRemoteRecent();
    }

    if (showStats && visible) {
      if (statsData) paintStats(force);
      loadStats();
    }
  }

  backdrop?.addEventListener('click', (event) => {
    if (event.target === backdrop || event.target.closest('[data-close]')) {
      closeLib({ restoreFocus: true });
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.key !== 'Escape' || !isLibOpen()) return;
    if (globalThis.claudioShell?.hasHigherOverlay?.()) return;
    if (tab === 'stats' && editing) {
      event.preventDefault();
      openEditor(false);
      return;
    }
    event.preventDefault();
    closeLib({ restoreFocus: true });
  });

  window.addEventListener('claudio:open-friends', (event) => {
    const sub = event?.detail?.subtab;
    if (sub) globalThis.claudioFriends?.showSubtab?.(sub);
    openLib('friends');
  });
  window.addEventListener('claudio:open-history', () => openLib());
  window.addEventListener('claudio:now', () => refresh({ trigger: 'now' }));
  window.addEventListener('claudio:tab-change', (event) => {
    if (event?.detail?.tab !== 'music') closeLib();
    else refresh({ trigger: 'tab' });
  });

  const threeColumn = window.matchMedia('(min-width: 1440px) and (min-aspect-ratio: 5/4)');
  threeColumn.addEventListener?.('change', () => {
    if (threeColumn.matches) closeLib();
    refresh({ trigger: 'resize', force: true });
  });

  setInterval(() => refresh({ trigger: 'poll' }), 4000);

  const apiObj = {
    noteSong,
    refresh: (opts) => refresh(opts && typeof opts === 'object' ? opts : { trigger: 'force', force: true }),
    open: openLib,
    close: closeLib,
    toggle: toggleLib,
    getTab: () => tab,
  };
  globalThis.claudioMusicLib = apiObj;

  refresh({ trigger: 'init', force: true });
  return apiObj;
}
