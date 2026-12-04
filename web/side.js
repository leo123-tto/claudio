// 个人版的「队列 / 最近听过」：宽屏是右侧常驻栏，窄屏是顶栏历史键打开的面板，两处同一份渲染。
// 最近听过只存在这台设备（localStorage）；队列取自播放引擎已经排好的歌。
import { paintHeart } from './ui.js';
import { renderStats } from './stats-view.js';
import { renderTasteCard, renderTasteEditor } from './taste-view.js';

const KEY = 'claudio-recent';
const LIMIT = 50;
const TABS = [['queue', '队列'], ['recent', '最近听过'], ['stats', '统计']];
const STATS_EVERY = 20_000;

const read = () => { try { const list = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(list) ? list : []; } catch { return []; } };
const write = (list) => { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* 存不下就只在这次打开里有 */ } };
const sized = (url) => (url && /music\.126\.net/.test(url) ? `${url.replace(/\?.*$/, '')}?param=96y96` : url || '');

export function initSide({ upcoming, replay, isFav, toggleFav, mascot = '/mascot.png' }) {
  const side = document.getElementById('side');
  const sheetList = document.getElementById('historyList');
  const sheetEmpty = document.getElementById('historyEmpty');
  const sheetBtn = document.getElementById('historyBtn');
  const sheetBackdrop = document.getElementById('historyBackdrop');
  let tab = 'queue';

  function noteSong(meta) {
    if (!meta?.title) return;
    const id = String(meta.id ?? '');
    const song = { id, title: meta.title, artist: meta.artist || '', cover: meta.cover || '', at: Date.now() };
    const rest = read().filter((s) => (id ? s.id !== id : !(s.title === song.title && s.artist === song.artist)));
    write([song, ...rest].slice(0, LIMIT));
    refresh();
  }

  function row(song, { playable, heart }) {
    const li = document.createElement('li');
    const img = document.createElement('img');
    img.alt = ''; img.loading = 'lazy';
    img.src = sized(song.cover) || mascot;
    img.onerror = () => { img.onerror = null; img.src = mascot; };
    const text = document.createElement(playable ? 'button' : 'div');
    text.className = 'history-play';
    if (playable) { text.type = 'button'; text.addEventListener('click', () => replay(song)); }
    const title = document.createElement('span');
    title.textContent = song.title;
    const artist = document.createElement('span');
    artist.className = 'dim';
    artist.textContent = song.artist;
    text.append(title, artist);
    li.append(img, text);
    if (heart) {
      const fav = document.createElement('button');
      fav.type = 'button';
      fav.className = 'icon-btn heart';
      fav.setAttribute('aria-label', '红心');
      fav.innerHTML = '<svg class="ico"><use href="#i-heart"/></svg>';
      paintHeart(fav, isFav(song));
      fav.addEventListener('click', () => { toggleFav(song); paintHeart(fav, isFav(song)); });
      li.append(fav);
    }
    return li;
  }

  // 统计页：两处各一块容器，打开时取一次，之后最多每 20 秒再取。底部口味卡和「调整口味」面板也在这里
  let statsData = null;
  let tasteData = null;
  let statsAt = 0;
  let editing = false;
  async function loadStats() {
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
    for (const node of [sideStats, sheetStats]) if (node) delete node.dataset.painted;
    if (on) { statsAt = Date.now(); } // 刚取过，面板里用这份
    paintStats(true);
    if (!on) loadStats();
    for (const node of [sideStats, sheetStats]) if (node && node.offsetParent) node.scrollTop = 0;
  }
  function paintStats(force = false) {
    if (tab !== 'stats') return;
    for (const node of [sideStats, sheetStats]) {
      if (!node || !node.offsetParent) continue;
      const view = editing ? 'taste' : 'stats';
      // 每 4 秒会走到这里：内容没变就不重画（免得滚动位置被重置、正在点的胶囊被打断）
      if (!force && node.dataset.painted === view && node.dataset.src === String(statsAt)) continue;
      node.dataset.painted = view; node.dataset.src = String(statsAt);
      if (editing) { renderTasteEditor(node, tasteData, { onBack: () => openEditor(false), onSet: setTaste }); continue; }
      renderStats(node, statsData || { ok: false });
      const extra = node.querySelector('.stat-extra');
      if (extra && tasteData) renderTasteCard(extra, tasteData, { onEdit: () => openEditor(true) });
    }
  }

  function fill(list, empty, which) {
    if (which === 'stats') { list.hidden = true; empty.classList.add('hidden'); return; }
    list.hidden = false;
    const songs = which === 'queue' ? upcoming() : read();
    list.replaceChildren(...songs.map((song) => row(song, { playable: which === 'recent', heart: true })));
    empty.textContent = which === 'queue' ? '后面还没排歌' : '还没听过歌';
    empty.classList.toggle('hidden', songs.length > 0);
  }

  function makeTabs(onPick) {
    const bar = document.createElement('div');
    bar.className = 'seg side-tabs';
    bar.setAttribute('role', 'radiogroup');
    for (const [key, label] of TABS) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.dataset.value = key; btn.textContent = label;
      btn.setAttribute('role', 'radio');
      btn.addEventListener('click', () => { tab = key; statsAt = 0; editing = false; onPick(); refresh(); });
      bar.append(btn);
    }
    return bar;
  }
  const paintTabs = (bar) => bar.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === tab)));

  // 右侧常驻栏
  const sideTabs = makeTabs(() => {});
  const sideList = document.createElement('ol');
  sideList.className = 'history side-list';
  const sideEmpty = document.createElement('p');
  sideEmpty.className = 'dim side-empty';
  const sideStats = document.createElement('div');
  sideStats.className = 'stats side-stats hidden';
  side?.append(sideTabs, sideList, sideEmpty, sideStats);

  // 窄屏面板：加一排同样的页签
  const sheetTabs = makeTabs(() => {});
  sheetTabs.classList.add('sheet-tabs');
  sheetList?.before(sheetTabs);
  const sheetStats = document.createElement('div');
  sheetStats.className = 'stats hidden';
  sheetList?.after(sheetStats);
  const sheetTitle = sheetBackdrop?.querySelector('.sheet-head h2');
  if (sheetTitle) sheetTitle.textContent = '播放列表';

  function refresh() {
    paintTabs(sideTabs); paintTabs(sheetTabs);
    const showStats = tab === 'stats';
    sideStats.classList.toggle('hidden', !showStats);
    sheetStats.classList.toggle('hidden', !showStats);
    if (side && side.offsetParent) fill(sideList, sideEmpty, tab);
    if (sheetBackdrop && !sheetBackdrop.classList.contains('hidden')) fill(sheetList, sheetEmpty, tab);
    if (showStats && ((side && side.offsetParent) || (sheetBackdrop && !sheetBackdrop.classList.contains('hidden')))) {
      if (statsData) paintStats();
      loadStats();
    }
  }

  // 面板开关（公用版自己的引擎处理，这里只管个人版）
  const closeSheet = () => sheetBackdrop.classList.add('hidden');
  // 宽横屏上抽屉不挡左半屏，时钟键再点一下收起
  sheetBtn?.addEventListener('click', () => {
    if (!sheetBackdrop.classList.contains('hidden')) { closeSheet(); return; }
    sheetBackdrop.classList.remove('hidden'); refresh();
  });
  sheetBackdrop?.addEventListener('click', (event) => {
    if (event.target === sheetBackdrop || event.target.closest('[data-close]')) closeSheet();
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !sheetBackdrop.classList.contains('hidden')) closeSheet(); });

  window.addEventListener('claudio:now', refresh);
  setInterval(refresh, 4000);
  // 只有真的进了三栏（右栏常驻）才收抽屉；开合 / 旋转在小断点之间切换时抽屉和页签原样留着
  const threeColumn = window.matchMedia('(min-width: 1440px) and (min-aspect-ratio: 5/4)');
  threeColumn.addEventListener?.('change', () => { if (threeColumn.matches) closeSheet(); refresh(); });
  refresh();
  return { noteSong, refresh };
}
