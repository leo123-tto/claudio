// 好友互荐和广场（两版共用的界面）：嵌入音乐目录「好友」一栏（好友 / 广场二级分段）、推荐给谁（第一个是广场）、「来自 XX」、广场新推荐提示条。
// 播放引擎换歌时发 claudio:now（detail = 正在放的歌，带 rec / plaza 就是推荐来的），这里跟着更新；
// 「最近听过 / 队列」里的 .rec-btn 也走这里。公用版推荐只送歌的 id（服务端从自己的记录里取歌的信息），个人版送整首歌的信息。
// 要插队来听时发 claudio:insert（{ kind: 'friend' | 'plaza', id }），广场有新推荐时发 claudio:plaza-prompt（念一句「要听吗」），
// 两件事由播放引擎（app.js / public.js）做。
import { showToast } from './toast.js?v=68';

const $ = (id) => document.getElementById(id);
const PLAZA = 'plaza';
const PLAZA_POLL_MS = 60_000;
const PLAZA_FRESH_MS = 20 * 60_000; // 多久以内的新推荐才弹提示（打开网页不补弹以前的）
let mode = 'public';
let plazaOn = false;
let plazaView = null;
let tab = 'friends';
let now = null;
let pickSong = null;
let pickTo = '';
let view = null;

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.message || '没成功，稍后再试');
  return data;
}

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (text, cls, fn) => {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', fn);
  return b;
};
function say(id, text, kind = '') {
  const node = $(id);
  if (!node) return;
  node.textContent = text;
  node.className = `result${kind ? ` ${kind}` : ''}`;
}

function openModal(id) { $(id)?.classList.remove('hidden'); }
function closeModal(id) { $(id)?.classList.add('hidden'); }
function closeMusicLib() { globalThis.claudioMusicLib?.close?.(); }

// ---- 正在放 ----
function paintNow() {
  if ($('recBtn')) $('recBtn').disabled = !now?.id;
  const from = now?.rec?.from || now?.plaza?.from;
  if ($('recFrom')) {
    $('recFrom').classList.toggle('hidden', !from);
    $('recFrom').textContent = from ? `来自 ${from}` : '';
  }
}

// ---- 好友与广场列表 ----
const SENT = { sent: '已送达', played: '已播', expired: '过期了', unplayable: '对方放不了' };
const RECEIVED = { new: '待插队', held: '等你点', played: '已播', expired: '过期了', unplayable: '放不了' };
const insert = (kind, id) => window.dispatchEvent(new CustomEvent('claudio:insert', { detail: { kind, id } }));

function songLine(rec, extra, { avatarName = '' } = {}) {
  const li = el('li');
  if (avatarName) {
    const av = el('span', 'rec-avatar', String(avatarName).trim().slice(0, 1) || '友');
    av.setAttribute('aria-hidden', 'true');
    li.append(av);
  }
  const text = el('div', 'rec-text');
  text.append(el('span', 'rec-song', `${rec.song.title}${rec.song.artist ? ` · ${rec.song.artist}` : ''}`));
  text.append(el('span', 'dim', extra));
  if (rec.note) text.append(el('span', 'rec-note', `「${rec.note}」`));
  li.append(text);
  return li;
}

function render() {
  const v = view;
  if (!v) return;
  $('friendNick').value = v.me.nick || '';
  $('friendNick').placeholder = v.me.name;
  for (const b of $('friendAccept').querySelectorAll('button')) b.setAttribute('aria-checked', String((b.dataset.value === 'on') === v.me.accept));
  for (const b of $('friendInsert').querySelectorAll('button')) b.setAttribute('aria-checked', String((b.dataset.value === 'on') === v.me.insert));
  $('friendCount').textContent = v.friends.length ? String(v.friends.length) : '';

  const list = $('friendList');
  list.textContent = '';
  for (const f of v.friends) {
    const li = el('li', 'row');
    li.append(el('span', '', f.accept ? f.name : `${f.name}（暂不接收）`));
    const acts = el('span', 'acts');
    acts.append(
      button('删除', 'btn-line', async () => { await act('remove', { id: f.id }); }),
      button('屏蔽', 'btn-line danger', async () => { await act('block', { id: f.id }); }),
    );
    li.append(acts);
    list.append(li);
  }
  $('friendEmpty').classList.toggle('hidden', v.friends.length > 0);

  const inbox = $('recInbox');
  inbox.textContent = '';
  for (const r of v.inbox) {
    const li = songLine(r, `${r.from.name} · ${RECEIVED[r.status] || ''}`, { avatarName: r.from.name });
    if (r.status === 'new' || r.status === 'held') li.append(button('听', 'btn-line rec-listen', () => { insert('friend', r.id); closeMusicLib(); }));
    else if (r.liked) li.append(el('span', 'liked', '♥'));
    else if (r.status !== 'unplayable') li.append(button('好听', 'btn-line', async () => { await act('like', { rec: r.id }); }));
    inbox.append(li);
  }
  $('recInboxGroup').classList.toggle('hidden', !v.inbox.length);

  const sent = $('recSent');
  sent.textContent = '';
  for (const r of v.sent) {
    const notes = { rejected: ' · 附言没通过', pending: ' · 附言检查中' };
    const li = songLine(r, `给 ${r.to.name} · ${SENT[r.status] || ''}${notes[r.noteState] || ''}`);
    if (r.liked) li.append(el('span', 'liked', '♥ 好听'));
    sent.append(li);
  }
  $('recSentGroup').classList.toggle('hidden', !v.sent.length);

  const blocked = $('blockedList');
  blocked.textContent = '';
  for (const b of v.me.blocked) {
    const li = el('li', 'row');
    li.append(el('span', '', b.name), button('解除', 'btn-line', async () => { await act('unblock', { id: b.id }); }));
    blocked.append(li);
  }
  $('blockedGroup').classList.toggle('hidden', !v.me.blocked.length);
}

async function load() {
  try {
    view = await api('/api/friends');
    render();
  } catch (error) { say('friendMsg', error.message, 'error'); }
}

// ---- 广场 ----
const ago = (at) => {
  const min = Math.max(0, Math.round((Date.now() - at) / 60_000));
  return min < 1 ? '刚刚' : min < 60 ? `${min} 分钟前` : min < 1440 ? `${Math.round(min / 60)} 小时前` : `${Math.round(min / 1440)} 天前`;
};
function renderPlaza() {
  const v = plazaView;
  if (!v) return;
  const list = $('plazaList');
  list.textContent = '';
  for (const p of v.posts) {
    const li = songLine(p, `${p.from.name} · ${ago(p.at)}`, { avatarName: p.from.name });
    li.append(button(p.heard ? '再听' : '听', 'btn-line rec-listen', () => { insert(PLAZA, p.id); closeMusicLib(); }));
    list.append(li);
  }
  $('plazaEmpty').classList.toggle('hidden', v.posts.length > 0);
  const mine = $('plazaMine');
  mine.textContent = '';
  for (const p of v.mine) {
    const notes = { rejected: ' · 附言没通过', pending: ' · 附言检查中' };
    const li = songLine(p, `${ago(p.at)}${p.listeners ? ` · ${p.listeners} 人听了` : ''}${notes[p.noteState] || ''}`);
    li.append(button('撤回', 'btn-line', async () => {
      try { await api('/api/plaza/remove', { id: p.id }); await loadPlaza(); } catch (error) { say('friendMsg', error.message, 'error'); }
    }));
    mine.append(li);
  }
  $('plazaMineGroup').classList.toggle('hidden', !v.mine.length);
}
async function loadPlaza() {
  try {
    plazaView = await api('/api/plaza');
    renderPlaza();
  } catch (error) { say('friendMsg', error.message, 'error'); }
}
function showTab(name) {
  tab = name === PLAZA && plazaOn ? PLAZA : 'friends';
  for (const b of $('friendsTabs').querySelectorAll('button')) {
    const on = b.dataset.value === tab;
    b.setAttribute('aria-selected', String(on));
    b.setAttribute('aria-checked', String(on));
  }
  $('friendsPane').classList.toggle('hidden', tab !== 'friends');
  $('plazaPane').classList.toggle('hidden', tab !== PLAZA);
  if (tab === PLAZA) loadPlaza(); else load();
}

// 每分钟看一眼广场：有别人新推荐的（20 分钟以内、没提示过）就弹一条「XX 推荐了《Y》 · 听」，再让引擎念一句「要听吗」。
// 按 id 记提示过的（附言判完才露出的那条也不会漏）；打开网页时只记下现在有的，不补弹以前的；同一时间只提示最新的一条。
const SEEN_KEY = 'claudio-plaza-seen-ids';
let plazaSeen = new Set();
function readSeen() { try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); } }
function writeSeen(ids) {
  plazaSeen = new Set([...ids].slice(-80));
  try { localStorage.setItem(SEEN_KEY, JSON.stringify([...plazaSeen])); } catch { /* 无痕窗口 */ }
}
async function pollPlaza(first = false) {
  let v;
  try { v = await api('/api/plaza'); } catch { return; }
  plazaView = v;
  const seen = new Set([...readSeen(), ...plazaSeen]);
  const fresh = v.posts.filter((p) => !seen.has(p.id));
  if (!fresh.length) return;
  writeSeen([...seen, ...fresh.map((p) => p.id)]);
  const newest = fresh[0];
  if (first || Date.now() - newest.at > PLAZA_FRESH_MS || newest.heard) return;
  showToast({ text: `${newest.from.name} 推荐了《${newest.song.title}》`, ms: 15_000, top: true, action: { label: '听', onClick: () => insert(PLAZA, newest.id) } });
  window.dispatchEvent(new CustomEvent('claudio:plaza-prompt', { detail: { id: newest.id } }));
}

async function act(name, body) {
  try {
    await api(`/api/friends/${name}`, body);
    say('friendMsg', '');
    await load();
  } catch (error) { say('friendMsg', error.message, 'error'); }
}

// ---- 推荐给谁 ----
function openRecommend(song) {
  if (!song?.id) return;
  pickSong = song;
  pickTo = '';
  $('recTitle').textContent = `推荐《${song.title}》`;
  $('recNote').value = '';
  say('recMsg', '');
  $('recSend').disabled = true;
  $('recPick').textContent = '';
  const fromLib = Boolean($('musicLibBackdrop') && !$('musicLibBackdrop').classList.contains('hidden'));
  globalThis.claudioShell?.syncBackLabel?.($('recBackdrop'), fromLib ? '目录' : '');
  openModal('recBackdrop');
  Promise.all([api('/api/friends'), plazaOn ? api('/api/plaza').catch(() => null) : null]).then(([v, pz]) => {
    view = v;
    const usable = v.friends.filter((f) => f.accept);
    const pick = (b, id, enabled) => {
      pickTo = id;
      for (const x of $('recPick').children) x.setAttribute('aria-checked', String(x === b));
      $('recSend').disabled = !enabled;
      say('recMsg', id === PLAZA ? (pz.dayLeft > 0 ? `所有人都看得到，今天还能推荐 ${pz.dayLeft} 首到广场` : '今天往广场推荐够了，明天再来。')
        : (v.dayLeft > 0 ? `今天还能推荐 ${v.dayLeft} 首给好友` : '今天的推荐用完了，明天再来。'));
    };
    if (pz) {
      const b = button('广场', 'pick plaza', () => pick(b, PLAZA, pz.dayLeft > 0));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      $('recPick').append(b);
    }
    for (const f of v.friends) {
      const b = button(f.name, 'pick', () => pick(b, f.id, v.dayLeft > 0));
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.disabled = !f.accept;
      if (!f.accept) b.title = '暂不接收推荐';
      $('recPick').append(b);
    }
    if (pz) say('recMsg', '');
    else if (!v.friends.length) say('recMsg', '还没有好友。在目录「好友」里互加好友码。');
    else if (!usable.length) say('recMsg', '好友都暂时不接收推荐。');
    else if (v.dayLeft <= 0) say('recMsg', '今天的推荐用完了，明天再来。');
    else say('recMsg', `今天还能推荐 ${v.dayLeft} 首`);
  }).catch((error) => say('recMsg', error.message, 'error'));
}

async function sendRecommend() {
  if (!pickSong || !pickTo) return;
  $('recSend').disabled = true;
  const note = $('recNote').value.trim();
  const body = mode === 'public'
    ? { to: pickTo, songId: pickSong.id, note }
    : { to: pickTo, song: { id: pickSong.id, title: pickSong.title, artist: pickSong.artist, cover: pickSong.cover || '', duration: pickSong.duration || 0 }, note };
  const toPlaza = pickTo === PLAZA;
  try {
    const out = toPlaza ? await api('/api/plaza/post', { ...body, to: undefined }) : await api('/api/friends/recommend', body);
    const pending = (out.rec || out.post)?.noteState === 'pending';
    say('recMsg', toPlaza ? (pending ? '推荐到广场了，附言检查过了大家才看得到。' : '推荐到广场了。')
      : (pending ? '推荐出去了，附言检查过了才给对方看。' : '推荐出去了。'), 'ok');
    setTimeout(() => closeModal('recBackdrop'), 1200);
  } catch (error) {
    say('recMsg', error.message, 'error');
    $('recSend').disabled = false;
  }
}

export function initFriends({ mode: m = 'public', plaza = false } = {}) {
  mode = m;
  plazaOn = plaza;
  document.body.classList.add('has-friends');
  $('friendsTabs').classList.toggle('hidden', !plazaOn);
  if (plazaOn) {
    for (const b of $('friendsTabs').querySelectorAll('button')) b.addEventListener('click', () => showTab(b.dataset.value));
    pollPlaza(true);
    setInterval(() => { if (document.visibilityState === 'visible' || document.body.classList.contains('playing')) pollPlaza(); }, PLAZA_POLL_MS);
  }
  now = globalThis.claudioNowSong || null;
  window.addEventListener('claudio:now', (event) => { now = event.detail || null; paintNow(); });
  paintNow();
  $('recBtn')?.addEventListener('click', () => openRecommend(now));

  const onShown = () => {
    say('friendMsg', '');
    if ($('friendCode')) $('friendCode').value = '';
    $('myCode')?.classList.add('hidden');
    showTab(tab);
  };
  const openFriends = ({ subtab = '' } = {}) => {
    if (subtab === PLAZA && plazaOn) tab = PLAZA;
    else if (subtab === 'friends') tab = 'friends';
    globalThis.claudioMusicLib?.open?.('friends');
  };
  globalThis.claudioFriends = {
    open: openFriends,
    close: closeMusicLib,
    onShown,
    refresh: () => showTab(tab),
    showSubtab: (name) => showTab(name),
  };

  // 若目录先加载并记住停在「好友」栏，初始化完立刻载入数据
  if ($('friendsRoot') && !$('friendsRoot').classList.contains('hidden')) {
    onShown();
  }

  // 「最近听过 / 队列」里每首后面的推荐键
  document.addEventListener('click', (event) => {
    const b = event.target.closest?.('.rec-btn');
    if (!b) return;
    try { openRecommend(JSON.parse(b.dataset.song)); } catch { /* 坏数据不理 */ }
  });

  $('recBackdrop')?.addEventListener('click', (event) => {
    if (event.target === $('recBackdrop') || event.target.closest('[data-close]')) {
      closeModal('recBackdrop');
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.key !== 'Escape') return;
    if ($('recBackdrop') && !$('recBackdrop').classList.contains('hidden')) {
      event.preventDefault();
      closeModal('recBackdrop');
    }
  });

  $('recSend').addEventListener('click', sendRecommend);
  $('myCodeBtn').addEventListener('click', async () => {
    try {
      const out = await api('/api/friends/code', {});
      $('myCode').textContent = out.code;
      $('myCode').classList.remove('hidden');
      say('friendMsg', '10 分钟内有效，谁输入都能加你');
    } catch (error) { say('friendMsg', error.message, 'error'); }
  });
  const add = async () => {
    const code = $('friendCode').value.replace(/\s+/g, '');
    if (!code) return;
    try {
      const out = await api('/api/friends/add', { code });
      $('friendCode').value = '';
      say('friendMsg', `和${out.friend.name}成了好友`, 'ok');
      await load();
    } catch (error) { say('friendMsg', error.message, 'error'); }
  };
  $('friendAdd').addEventListener('click', add);
  $('friendCode').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) add(); });
  $('friendNick').addEventListener('change', () => act('profile', { nick: $('friendNick').value.trim() }));
  for (const b of $('friendAccept').querySelectorAll('button')) {
    b.addEventListener('click', () => act('profile', { accept: b.dataset.value === 'on' }));
  }
  for (const b of $('friendInsert').querySelectorAll('button')) {
    b.addEventListener('click', () => act('profile', { insert: b.dataset.value === 'on' }));
  }
}
