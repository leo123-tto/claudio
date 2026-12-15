// 公用版播放引擎：一个 <audio> 顺序放（口播和歌共用），队列空了就让 DJ 接着排。
// 界面和个人版同一份（index.html / styles.css / ui.js）；这里只管公用版的播放、门口、绑定、配额、最近听过。
import { parseLrc, createLyricView, startLyricClock, LYRIC_LEAD } from './lyrics.js?v=68';
import { createCovers, createChatStrip, wireImmersive, MASCOT, fmtTime, paintProgress, paintHeart, onEnter, createSayCard } from './ui.js?v=68';
import { attachScrubber } from './scrubber.js?v=68';
import { createQualityMenu, isLevel, minLevel, rank, stepDown } from './quality-menu.js?v=68';
import { initSide } from './side.js?v=68';
import { isPriming, unlockOnFirstGesture } from './media-unlock.js?v=68';
import { mergeFreshAccount, createHomePatchQueue } from './settings-model.js?v=68';

const $ = (id) => document.getElementById(id);
const audio = document.createElement('audio');
audio.preload = 'auto';
document.body.append(audio);
unlockOnFirstGesture([audio]);
let me = null;
let queue = [];
let current = null;
let publicSide = null;
let fetching = false;
let heartbeatTimer = null;
let qrTimer = null;
// 音质：这台设备在音质菜单里选的档（localStorage，没选过按默认，见 defaultLevel）；卡顿自动降档另记一个上限（sessionStorage，
// 同一个标签页刷新还算，旧版的 dj_smooth 当 320k）。实际要的 = 两个里低的那个
let autoCap = (() => {
  try { return sessionStorage.getItem('dj_auto_q') || (sessionStorage.getItem('dj_smooth') === '1' ? 'exhigh' : ''); } catch { return ''; }
})();
let srcChangedAt = 0;
let seekedAt = 0;
let stalls = 0;
let inStall = false;
let stallTimer = null;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || '请求没成功'), { status: res.status, code: data.error });
  return data;
}

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* 无痕窗口存不了就算了 */ } },
};

// 没选过就是默认：绑定的会员无损 CD，其余（含以前在账号面板选过「流畅」的）320k
const defaultLevel = () => (me?.bound && me?.vip && me?.quality !== 'smooth' ? 'lossless' : 'exhigh');
const chosenLevel = () => (isLevel(store.get('dj_quality')) ? store.get('dj_quality') : defaultLevel());
const autoLevel = () => (isLevel(autoCap) && rank(autoCap) < rank(chosenLevel()) ? autoCap : '');
const wanted = () => minLevel(chosenLevel(), autoLevel() || chosenLevel());
// /media 是退路（经家里上行）：最高到 CD
const proxyLevel = () => minLevel(wanted(), 'lossless');

function show(view) {
  if (view === 'gate') stopAllAudioForGate();
  for (const id of ['loading', 'gate', 'app']) $(id).classList.toggle('hidden', id !== view);
}

function setNotice(text) { $('notice').textContent = text || ''; }

// 头像那里个人版是「Claudio 记得的事」，公用版没有
document.querySelector('.avatar')?.removeAttribute('title');
$('moodInput').placeholder = '想听点什么';

// 快捷点歌破冰胶囊（未聊过天时展示，点一下直接发给 Vera）
const STARTER_PROMPTS = ['下班放空听点轻的', '适合专注干活的纯音乐', '随便聊两句', '推荐首冷门好歌'];
let chattedThisSession = false;
let playedThisSession = 0;

function renderStarterChips() {
  const host = $('starterChips');
  if (!host || !me) return;
  const canAsk = me.canAsk ?? me.bound;
  const exhausted = !me.bound && me.borrowLimit > 0 && me.borrowRemaining === 0;
  const showChips = Boolean(canAsk && !exhausted && !me.hasChatted && !chattedThisSession);
  host.classList.toggle('hidden', !showChips);
  if (!showChips || host.childElementCount) return;
  for (const label of STARTER_PROMPTS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'starter-chip';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      chattedThisSession = true;
      host.classList.add('hidden');
      enterChat();
      ask(label);
    });
    host.append(btn);
  }
}

function renderMe() {
  $('quotaTag').textContent = me ? `今天还剩 ${me.remaining}` : '';
  $('meName').textContent = me.name || 'Claudio';
  const borrowSuffix = !me.bound && me.canAsk && me.borrowLimit > 0 && typeof me.borrowRemaining === 'number'
    ? `（今日借用点歌剩 ${me.borrowRemaining}/${me.borrowLimit} 次）`
    : '';
  $('ncmState').textContent = me.bound
    ? (me.nickname || '已绑定') + (me.vip ? ' · 会员' : '')
    : (me.canAsk ? `未绑定${borrowSuffix}` : '未绑定，只放免费歌');
  $('ncmBtn').textContent = me.bound ? '解绑' : '扫码绑定';
  $('devState').textContent = `${me.devices} / ${me.maxDevices}`;
  $('pairBtn').disabled = me.devices >= me.maxDevices;
  // 能不能点歌看 canAsk（绑了，或者有运营者配置的默认音源）；老服务没这个字段时退回看 bound
  const canAsk = me.canAsk ?? me.bound;
  $('moodInput').placeholder = canAsk ? '想听点什么' : '绑定网易云后可以点歌';
  const bindSpan = $('bindTip')?.querySelector('span');
  if (me.bound) {
    $('bindTip').classList.add('hidden');
  } else if (!canAsk) {
    if (bindSpan) bindSpan.textContent = '绑定网易云：点歌、用你自己的会员音质';
    $('bindTip').classList.remove('hidden');
  } else {
    // 分层温柔引导：未绑定成员听满 3 首或借用点歌用到 5 次（或已用完）时再弹出轻量绑定提示条
    const played = Math.max(Number(me.playedCount) || 0, playedThisSession);
    const used = Number(me.borrowUsed) || 0;
    const limit = Number(me.borrowLimit) || 0;
    const rem = typeof me.borrowRemaining === 'number' ? me.borrowRemaining : null;
    const exhausted = limit > 0 && rem === 0;
    const shouldPrompt = played >= 3 || used >= 5 || exhausted;
    if (bindSpan) {
      if (exhausted) {
        bindSpan.textContent = `今日借用点歌（${limit} 次）已用完 · 扫码绑定自己的网易云，解锁红心、每日推荐与每日 ${me.dailyTotal || 50} 次点歌`;
      } else if (rem !== null && rem <= 3) {
        bindSpan.textContent = `今日借用点歌还剩 ${rem} 次 · 扫码绑定自己的网易云：解锁红心、每日推荐、每日 ${me.dailyTotal || 50} 次完整点歌`;
      } else {
        bindSpan.textContent = `扫码绑定你自己的网易云：解锁你的红心与每日推荐、每日 ${me.dailyTotal || 50} 次完整点歌、自己会员的无损音质`;
      }
    }
    $('bindTip').classList.toggle('hidden', !shouldPrompt);
  }
  renderStarterChips();
  // 笔记本里的条数（个人版的记忆面板也走同一个说法）；老服务没这个字段时退回老 prefs
  $('memState').textContent = typeof me.notesCount === 'number'
    ? (me.notesCount ? `她记着你 ${me.notesCount} 件事` : '还没记什么')
    : (me.prefs?.length ? me.prefs.join('、') : '还没记什么');
  for (const b of $('talkSeg').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === (me.talk || 'normal')));
  // 本地语气扩展：服务端数据目录里有那份文件才出现，名字也由文件定
  $('adultGroup').classList.toggle('hidden', !me.adultLabel);
  $('adultTitle').textContent = me.adultLabel || '';
  for (const b of $('adultSeg').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === (me.adult ? 'on' : 'off')));
}

function applyClaimGate(claim) {
  const status = claim?.status || 'none';
  const text = { pending: '已提交，等待审核', rejected: '未通过', expired: claim?.message, blocked: claim?.message }[status];
  if (text) $('gateMsg').textContent = text;
  $('gateApply').classList.toggle('hidden', status === 'pending' || status === 'rejected');
}

// 申请人回来：凭申请时存在这个浏览器里的凭据（httpOnly，脚本看不到）问审核结果；批准了服务端直接绑好这台
async function checkClaim() {
  const claim = await api('/api/claim', { method: 'POST' }).catch(() => ({ status: 'none' }));
  if (claim.status === 'entered') return true;
  applyClaimGate(claim);
  return false;
}

function syncDramaAccess() {
  if (!me) return false;
  if (me.dramaOnly) {
    // 若当前会话原本是普通电台模式（含之前未开有声剧、尚未加载 claudioDrama 的成员）、运行中被管理员切为只听剧，停声并整页重进以彻底卸掉电台外壳
    if ((publicSide || globalThis.claudioDrama || !$('app')?.classList.contains('hidden')) && !document.body.classList.contains('mode-drama-only')) {
      stopAllAudioForGate();
      location.reload();
      return true;
    }
    for (const id of ['loading', 'gate', 'app']) $(id).classList.add('hidden');
    if (!globalThis.claudioSleep) {
      import('./sleep.js?v=68').then(({ initSleep }) => {
        globalThis.claudioSleep = initSleep({ mode: 'public' });
      }).catch(() => {});
    }
    const scope = me.dramaScope || '';
    if (!globalThis.claudioDrama) {
      import('./drama.js?v=68').then(({ initDrama }) => {
        globalThis.claudioDrama = initDrama({ standalone: true, scope });
      }).catch(() => {});
    } else {
      globalThis.claudioDrama.setScope?.(scope);
      globalThis.claudioDrama.open();
    }
    return true;
  }
  if (me.drama) {
    $('dramaBtn')?.classList.remove('hidden');
    const scope = me.dramaScope || '';
    if (!globalThis.claudioDrama) {
      import('./drama.js?v=68').then(({ initDrama }) => {
        globalThis.claudioDrama = initDrama({ standalone: false, scope });
        applyVolume();
      }).catch(() => {});
    } else {
      globalThis.claudioDrama.setScope?.(scope);
    }
  } else {
    $('dramaBtn')?.classList.add('hidden');
    globalThis.claudioDrama?.pauseCurrent?.({ silent: true });
    globalThis.claudioDrama?.stopTrailer?.();
    globalThis.claudioDrama?.close?.({ silentTab: true });
    document.body.classList.remove('drama-cold');
    if (globalThis.claudioShell?.getTab?.() === 'drama' || document.body?.dataset?.tab === 'drama') {
      globalThis.claudioShell?.setTab?.('music');
    }
  }
  return false;
}

async function enterApp() {
  // 只听剧成员：直接落到有声剧独立界面，不展示电台、听讲，也不触碰网易云
  if (syncDramaAccess()) return;
  renderMe();
  show('app');
  if (!publicSide) {
    publicSide = initSide({
      mode: 'public',
      current: () => current,
      upcoming: () => queue.filter((s) => s?.title),
      playCurrent: playCurrentSong,
      playQueued: playFromQueue,
      replay: playFromHistory,
      loadRecent: async () => {
        try { return (await api('/api/history')).songs || []; }
        catch (error) { setNotice(error.message); return []; }
      },
      isFav: (song) => Boolean(song?.liked),
      toggleFav: async (song) => {
        await toggleFav(song);
        if (current?.id === song?.id) { current.liked = song.liked; renderFav(); }
      },
      features: modeCfg().features || {},
      mascot: MASCOT,
    });
  } else {
    publicSide.refresh();
  }
  try { window.dispatchEvent(new CustomEvent('claudio:authed')); } catch { /* ignore */ }
  // 已登录再后台懒加载银幕歌词模块（52 KB），未登录门口零负担
  ensureCinema().catch(() => {});
}

async function load(bootData = null) {
  const hash = location.pathname === '/join' ? location.hash.slice(1) : '';
  // 配对链接 /pair#123456：已经登录的这台不再占一个设备名额
  const pairCode = location.pathname === '/pair' ? location.hash.slice(1).replace(/\D/g, '') : '';
  if (!bootData) show('loading');
  if (location.pathname === '/pair') {
    history.replaceState(null, '', '/');
    const already = bootData?.auth === 'ok' ? true : await api('/api/me').then(() => true, () => false);
    if (!already && pairCode.length === 6) {
      try {
        await api('/api/pair/redeem', { method: 'POST', body: { code: pairCode } });
        bootData = null;
      } catch (error) {
        show('gate');
        $('gateMsg').textContent = error.message;
        return;
      }
    }
  }
  // 邀请链接只能用一次：在微信里打开会把微信内置浏览器绑成这台设备，先提醒一下
  let wechatOk = false;
  try { wechatOk = sessionStorage.getItem('dj_wechat_ok') === '1'; } catch { /* 读不到当没确认 */ }
  if (hash && /MicroMessenger/i.test(navigator.userAgent) && !wechatOk) {
    show('gate');
    $('pairForm').classList.add('hidden');
    $('gateMsg').textContent = '邀请链接只能用一次。想在 Safari / Chrome 里听，点右上角「在浏览器打开」；就在微信里听，点下面。';
    $('wechatGo').classList.remove('hidden');
    $('wechatGo').onclick = () => {
      try { sessionStorage.setItem('dj_wechat_ok', '1'); } catch { /* 存不了也照走 */ }
      $('wechatGo').classList.add('hidden');
      $('pairForm').classList.remove('hidden');
      load();
    };
    return;
  }
  if (hash) {
    history.replaceState(null, '', '/');
    try {
      await api('/api/join', { method: 'POST', body: { token: hash } });
      bootData = null;
    } catch (error) {
      show('gate');
      $('gateMsg').textContent = error.message;
      return;
    }
  }
  if (bootData) {
    if (bootData.auth === 'ok' && bootData.me) {
      me = bootData.me;
      await enterApp();
      return;
    }
    if (bootData.auth === 'error') {
      $('gateMsg').textContent = bootData.message || '';
      show('gate');
      return;
    }
    $('gateMsg').textContent = '';
    // 上线前申请的旧浏览器里 dj_claim 存在 Path=/api/claim，到不了 /api/boot（会回 none）：回落问一次 /api/claim，确保老申请人仍能自动进门
    if (bootData.claim && !['skipped', 'none'].includes(bootData.claim.status)) {
      applyClaimGate(bootData.claim);
    } else if (await checkClaim()) {
      return load();
    }
    show('gate');
    return;
  }
  try {
    me = await api('/api/me');
  } catch (error) {
    // 没加入、或旧设备失效（cookie 过期 / 被移除，回 invalid 等）都安静地等输入，不报「链接或配对码不对」；
    // 账号停用 / 到期、后台连不上这类才说。错的配对码和无效邀请链接在上面各自的地方报。
    const quiet = error.status === 401 && !['disabled', 'expired'].includes(error.code);
    $('gateMsg').textContent = quiet ? '' : error.message;
    // 申请过的：先问完审核结果再露出门口，免得闪一下空门口
    if (quiet && await checkClaim()) return load();
    show('gate');
    return;
  }
  await enterApp();
}

$('pairForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = $('pairCode').value.replace(/\D/g, '');
  if (code.length !== 6) { $('gateMsg').textContent = '配对码是 6 位数字'; return; }
  try {
    await api('/api/pair/redeem', { method: 'POST', body: { code } });
    $('gateMsg').textContent = '';
    load();
  } catch (error) { $('gateMsg').textContent = error.message; }
});

// ---- 正在放：封面、背景、音质 ----
const covers = createCovers({ imgs: [...document.querySelectorAll('.cover-img')], bdA: $('bdA'), bdB: $('bdB') });
const sized = (url, size) => (url ? `${url}?param=${size}y${size}` : '');

// 音质菜单：选了记在这台设备上，清掉卡顿降档，正在放的立刻换；后面的开播前按新档重取
const quality = createQualityMenu({
  chip: $('nowQuality'),
  specs: { lossless: 'CD' },
  state: () => ({
    chosen: chosenLevel(),
    auto: autoLevel(),
    proxied: current?.proxied ? '这首走家里网络中转，最高到无损 CD' : '',
    song: current,
  }),
  levels: async (song) => (await api(`/api/song/${encodeURIComponent(song.id)}/levels`)).levels,
  async pick(level) {
    store.set('dj_quality', level);
    autoCap = '';
    stalls = 0;
    try { sessionStorage.removeItem('dj_auto_q'); sessionStorage.removeItem('dj_smooth'); } catch { /* 无痕窗口 */ }
    setNotice('');
    await swapCurrent();
  },
});

// 状态条是个人版的（正在播放 / 正在念口播）；公用版只标音质
$('nowState').classList.add('hidden');
function setNowPlaying(song, title = '') {
  $('nowTitle').textContent = song?.title || title;
  $('nowMeta').textContent = song?.artist || '';
  quality.paint(song?.quality, Boolean(song?.id));
  covers.paintThumbs(sized(song?.cover, 600));
  covers.setBackdrop(sized(song?.cover, 600));
  document.title = song?.title ? `${song.title} · Claudio` : 'Claudio';
  globalThis.claudioNowSong = song?.id ? song : null;
  try { window.dispatchEvent(new CustomEvent('claudio:now', { detail: song?.id ? song : null })); } catch { /* 好友互荐（friends.js）出错不影响放歌 */ }
}

setNowPlaying(null, '按下播放，或者说说想听什么');

// ---- 舞台：歌词 / DJ 的话，同一时间亮一个（和个人版同样的 .line 结构）----
$('stream').innerHTML = '<div class="line song" id="lyricLine"><div class="lyric" id="lyricBox"></div></div>'
  + '<div class="line" id="djLine"><span class="who">Claudio</span><div class="bubble" id="djSay"></div></div>';
let lyricView = null;
let djTimer = null;
const lyricClock = startLyricClock({
  getTime: () => audio.currentTime || 0,
  isActive: () => Boolean(lyricView && mode === 'song' && current && !audio.paused),
  onTick: (t) => { lyricView?.setTime(t); cinema.setTime(t); },
});
// 沉浸歌词的「银幕」样式（和个人版同一份）：按需懒加载，不阻塞未登录门口和首屏
let cinemaPromise = null;
let cinemaInst = null;
let pendingCinemaSong = null;
let pendingCinemaSleep = null;
function ensureCinema() {
  if (!cinemaPromise) {
    cinemaPromise = import('./lyric-cinema.js?v=68').then((mod) => {
      cinemaInst = mod.createCinema({
        button: $('lyricStyleBtn'),
        pane: document.querySelector('.stage'),
        buttons: [$('lyricStylePane')],
        moodButtons: [$('lyricMoodBtn'), $('lyricMoodPane')],
        onStyle: () => requestAnimationFrame(() => lyricView?.recenter()),
      });
      if (pendingCinemaSong) cinemaInst.setSong(pendingCinemaSong);
      if (pendingCinemaSleep !== null) cinemaInst.setSleep(pendingCinemaSleep);
      return mod;
    }).catch((err) => {
      cinemaPromise = null;
      throw err;
    });
  }
  return cinemaPromise;
}
const cinema = {
  setSong(song) {
    pendingCinemaSong = song;
    if (cinemaInst) cinemaInst.setSong(song);
    else if (song) ensureCinema().catch(() => {});
  },
  setTime(t) { cinemaInst?.setTime(t); },
  setSleep(msLeft) {
    pendingCinemaSleep = msLeft;
    cinemaInst?.setSleep(msLeft);
  },
  goodnight(ms) { cinemaInst?.goodnight(ms); },
};
function showStage(which) {
  const lyric = which === 'lyric';
  for (const [id, on] of [['lyricLine', lyric], ['djLine', which === 'dj']]) {
    const line = $(id);
    if (on && !line.classList.contains('active')) {
      line.classList.remove('enter');
      void line.offsetWidth;
      line.classList.add('enter');
    }
    line.classList.toggle('active', on);
  }
  if (lyric) { lyricView?.recenter(); lyricClock.refresh(); }
}
// DJ 说一句：念口播时一直亮着，聊天回话亮几秒再回歌词
// 她提起了一件旧事：小角标，点开是那条记忆和你的原话。
function renderDjMemory(ref) {
  const host = $('djLine');
  host.querySelector('.say-memory')?.remove();
  if (!ref) return;
  const wrap = document.createElement('div');
  wrap.className = 'say-memory';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'say-memory-btn';
  btn.textContent = '她想起了你说的那件事';
  const detail = document.createElement('div');
  detail.className = 'say-memory-detail hidden';
  const date = new Date(ref.at);
  detail.textContent = [ref.text, ref.quote ? `你的原话：${ref.quote}` : '',
    Number.isNaN(date.getTime()) ? '' : `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, '0')}.${String(date.getDate()).padStart(2, '0')}`]
    .filter(Boolean).join('\n');
  btn.addEventListener('click', (event) => { event.stopPropagation(); detail.classList.toggle('hidden'); });
  wrap.append(btn, detail);
  host.appendChild(wrap);
}

const paintSayCard = createSayCard();
function showDj(text, hold = 0, ref = null) {
  clearTimeout(djTimer);
  if (!text) return;
  $('djSay').textContent = text;
  if (text !== '…') paintSayCard(text);
  renderDjMemory(ref);
  showStage('dj');
  if (hold) djTimer = setTimeout(() => { if (mode === 'song' && current) showStage('lyric'); }, hold);
}
function bindLyrics(song) {
  lyricView?.destroy();
  lyricView = null;
  cinema.setSong(song?.id ? { id: song.id, title: song.title, artist: song.artist, cover: sized(song.cover, 600) || '' } : null);
  $('lyricBox').className = 'lyric';
  $('lyricBox').textContent = [song.title, song.artist].filter(Boolean).join(' · ');
  ensureCinema().then(({ fetchLyricFull }) => fetchLyricFull(song.id)).then(({ lrc }) => {
    const lines = parseLrc(lrc);
    if (current !== song || !lines) return;
    lyricView = createLyricView($('lyricBox'));
    lyricView.render(lines);
    lyricView.setTime((audio.currentTime || 0) + LYRIC_LEAD);
    lyricView.recenter();
    lyricClock.refresh();
  }).catch(() => {});
}

// ---- 对话条、沉浸歌词（和个人版同一份）----
const isMusicTab = () => !document.body?.dataset?.tab || document.body.dataset.tab === 'music';
const SHEETS = ['accountBackdrop', 'qrBackdrop'];
const sheetOpen = () => SHEETS.some((id) => !$(id).classList.contains('hidden'))
  || Boolean($('sleepBackdrop') && !$('sleepBackdrop').classList.contains('hidden'))
  || Boolean($('musicLibBackdrop') && !$('musicLibBackdrop').classList.contains('hidden'))
  || Boolean($('recBackdrop') && !$('recBackdrop').classList.contains('hidden'))
  || Boolean($('podcastBackdrop') && !$('podcastBackdrop').classList.contains('hidden'))
  || Boolean($('dramaBackdrop') && !$('dramaBackdrop').classList.contains('hidden'));
const chatStrip = createChatStrip({ chat: $('chat'), log: $('chatLog'), toggle: $('chatToggle'), onChange: () => immersive.idleHider.refresh() });
const immersive = wireImmersive({
  button: $('fullscreenBtn'),
  isInteractionActive: () => !isMusicTab() || sheetOpen() || chatStrip.isOpen(),
  onError: () => setNotice('全屏没切过去，再点一次'),
  beforeToggle: () => chatStrip.setOpen(false),
  onChange: () => {
    lyricView?.recenter();
    requestAnimationFrame(() => lyricView?.recenter());
  },
});

// ---- 播放 ----
function startHeartbeat(takeover = false) {
  const beat = async (take) => {
    try {
      await api('/api/play/heartbeat', { method: 'POST', body: { takeover: take } });
      setNotice('');
    } catch (error) {
      if (error.status === 409 || error.status === 503) {
        wantPlay = false;
        audio.pause();
        stopHeartbeat();
        setNotice(error.message);
        if (error.status === 409) $('playBtn').dataset.takeover = '1';
      } else if (error.status === 401) {
        stopAllAudioForGate();
        load();
      }
    }
  };
  stopHeartbeat();
  beat(takeover);
  heartbeatTimer = setInterval(() => beat(false), 30_000);
  if (modeCfg().features?.friends) { clearInterval(incomingTimer); incomingTimer = setInterval(pollIncoming, 60_000); }
}

let incomingTimer = null;
function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  clearInterval(incomingTimer);
  heartbeatTimer = null;
}

// 自动接着放（text 为空）没要到歌时自己过一会儿再要，不停在「正在找下一首」；用户按了暂停、额度用完就不再要。
const RETRY_MS = [5000, 15000, 30000, 60000];
let retries = 0;
let retryTimer = null;
let wantPlay = false;
let yieldGen = 0;
let startingSong = false;
function retryLater() {
  clearTimeout(retryTimer);
  const wait = RETRY_MS[Math.min(retries, RETRY_MS.length - 1)];
  retries += 1;
  retryTimer = setTimeout(() => {
    if (!wantPlay || queue.length) return;
    if (current) ask(''); else playNext();
  }, wait);
  return Math.round(wait / 1000);
}

// 流式对话接口：点歌/聊天带 Accept: text/event-stream，先收到 say 立刻出字并提前预取口播，done 拿到完整曲目
async function postChat(body, { stream = false, onSay = null } = {}) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(stream ? { Accept: 'text/event-stream, application/json' } : {}),
    },
    body: JSON.stringify(body),
  });
  const ct = String(res.headers.get('content-type') || '');
  if (!res.ok || !ct.includes('text/event-stream') || !res.body) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.message || '请求没成功'), { status: res.status, code: data.error });
    return data;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let donePayload = null;
  let errPayload = null;
  const parseBlock = (block) => {
    let ev = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let data = null;
    try { data = JSON.parse(dataLines.join('\n')); } catch { return; }
    if (ev === 'say') onSay?.(data);
    else if (ev === 'done') donePayload = data;
    else if (ev === 'error') errPayload = data;
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop() || '';
      for (const part of parts) parseBlock(part);
    }
    if (buf.trim()) parseBlock(buf);
  } finally {
    reader.releaseLock();
  }
  if (errPayload) {
    throw Object.assign(new Error(errPayload.message || '请求没成功'), { status: errPayload.status || 500, code: errPayload.error });
  }
  if (!donePayload) throw Object.assign(new Error('回复中断了，稍后再试'), { status: 502, code: 'stream_incomplete' });
  return donePayload;
}

const isMusicDriveOn = () => document.body.classList.contains('drive-on')
  && document.body.dataset.driveTarget !== 'talk'
  && document.body.dataset.driveTarget !== 'drama';

async function ask(text = '') {
  if (fetching) return;
  clearTimeout(retryTimer);
  fetching = true;
  const myYield = yieldGen;
  $('moodInput').disabled = true;
  let earlyVoiceHolder = null;
  let earlyVoicePromise = null;
  if (text) { chatStrip.add('user', text); showDj('…'); $('djSay').classList.add('typing'); }
  try {
    const level = wanted();
    const out = await postChat(
      { text, drive: isMusicDriveOn(), quality: level, ahead: Boolean(current),
        ...(text && chatEnabled() ? { chatMode: true } : {}) },
      {
        stream: Boolean(text),
        onSay: (draft) => {
          if (!draft?.say) return;
          $('djSay').classList.remove('typing');
          showDj(draft.say);
          chatStrip.add('dj', draft.say, { draft: true });
          if (draft.voice) {
            earlyVoiceHolder = { voice: draft.voice };
            earlyVoicePromise = prefetchVoice(earlyVoiceHolder);
          }
        },
      },
    );
    for (const song of out.songs || []) song.asked = level;
    if (typeof out.remaining === 'number') me.remaining = out.remaining;
    if (typeof out.borrowUsed === 'number') me.borrowUsed = out.borrowUsed;
    if (typeof out.borrowRemaining === 'number' || out.borrowRemaining === null) me.borrowRemaining = out.borrowRemaining;
    if (typeof out.borrowLimit === 'number') me.borrowLimit = out.borrowLimit;
    if (text) { chattedThisSession = true; me.hasChatted = true; }
    renderMe();
    if (out.needBind) {
      if (out.notice) setNotice(out.notice);
      if (text) showStage(current ? 'lyric' : 'none');
      return startQr();
    }
    if (text && out.say) chatStrip.add('dj', out.say);
    setNotice(out.notice || '');
    if (text && out.songs.length && out.when === 'next' && current) {
      // 聊天模式里她自己推的：排在这首后面，回话现在就念
      retries = 0;
      queue = [...out.songs, ...queue];
      publicSide?.refresh?.();
      if (out.say) showDj(out.say, 8000);
      if (myYield === yieldGen) speakReply(out);
    } else if (out.songs.length) {
      if (text && chatState.active) setBed(false); // 听众要的歌：念完按正常音量放
      retries = 0;
      if (out.voice || out.say) Object.assign(out.songs[0], { voice: out.voice || '', say: out.say || '',
        ...(out.memoryRef ? { memoryRef: out.memoryRef } : {}) });
      // 点歌或空档时最多等 4 秒口播（如果流式阶段已预取同一个 voice 直接复用）；正在放时预取的那批还早，后台慢慢取
      const isStaticVoice = (v) => String(v || '').startsWith('/voice-pack/');
      let voiceReady;
      if (earlyVoiceHolder && out.songs[0].voice && earlyVoiceHolder.voice === out.songs[0].voice && earlyVoicePromise) {
        voiceReady = earlyVoicePromise.then(() => {
          if (earlyVoiceHolder.voiceUrl) out.songs[0].voiceUrl = earlyVoiceHolder.voiceUrl;
          if (earlyVoiceHolder.say && !out.songs[0].say) out.songs[0].say = earlyVoiceHolder.say;
        });
      } else {
        voiceReady = prefetchVoice(out.songs[0]);
      }
      for (const song of out.songs.slice(1)) prefetchVoice(song); // 后面几首的报幕是后台现写的，慢慢取
      if (myYield === yieldGen && (text || (!current && wantPlay)) && out.songs[0].voice && !isStaticVoice(out.songs[0].voice)) {
        await Promise.race([voiceReady, new Promise((r) => setTimeout(r, 4000))]);
      } else if (isStaticVoice(out.songs[0].voice)) {
        await voiceReady;
      }
      queue = text ? out.songs : [...queue, ...out.songs];
      publicSide?.refresh?.();
      if (myYield === yieldGen && (text || (!current && wantPlay))) {
        wantPlay = true;
        playNext();
      }
    } else if (text) {
      if (out.say) { showDj(out.say, 8000, out.memoryRef || null); if (myYield === yieldGen && chatState.active) speakReply(out); }
      else if (chatState.active && out.intent === 'chat' && !out.notice) { showStage(current ? 'lyric' : 'none'); nod(); }
      else {
        showStage(current ? 'lyric' : 'none');
        if (!out.notice) setNotice('这次没找到能放的歌，换个说法试试');
      }
    } else if (myYield === yieldGen && wantPlay) {
      const wait = retryLater();
      if (!current) setNotice(`${(out.notice || '这次没要到能放的歌').replace(/[。？！.?!]+$/, '')}，${wait} 秒后再试`);
    }
  } catch (error) {
    if (text) showStage(current ? 'lyric' : 'none');
    if (error.status === 401) {
      stopAllAudioForGate();
      return load();
    }
    if (!text && error.code !== 'quota') {
      if (myYield === yieldGen && wantPlay) {
        const wait = retryLater();
        // 正在放的时候预取失败不打扰，悄悄重试
        if (!current) setNotice(`${error.message.replace(/[。？！.?!]+$/, '')}，${wait} 秒后再试`);
      }
    } else setNotice(error.message);
  } finally {
    $('djSay').classList.remove('typing');
    fetching = false;
    $('moodInput').disabled = false;
  }
}

// 响度统一：网易云的 gain 是把这首拉到 -18 LUFS 要加的分贝。目标按 -14 LUFS 放，只往下压（最大就是 1），
// 太吵的母带压下来，偏轻的歌原样放。只往下压，所以直接用 audio.volume（音量滑块乘在上面），不接 Web Audio：
// 歌直接从音乐 CDN 取，有的 CDN 不给跨域头，接进 Web Audio 会变哑。iOS 不给改音量（响度不统一，音量用实体键）。
function loudnessVolume(gain) {
  if (typeof gain !== 'number') return 1;
  return Math.max(0.2, Math.min(1, 10 ** ((gain + 4) / 20)));
}

let loudness = 1;
let fadeLevel = 1; // 插队时的淡出淡入（见 insertNow），iPhone 改不了音量就一直是 1
const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
document.body.classList.toggle('ios', IOS);
function applyVolume() {
  const master = IOS ? 1 : Math.max(0, Math.min(1, Number($('vol').value) / 100));
  audio.volume = loudness * master * bedLevel * fadeLevel;
  talk.volume = master;
  globalThis.claudioPodcast?.controller?.setVolume?.(master);
  globalThis.claudioDrama?.controller?.setVolume?.(master);
}
function applyLoudness(gain) { loudness = loudnessVolume(gain); applyVolume(); }
$('vol').value = Number(store.get('dj_vol') ?? 100);
$('vol').addEventListener('input', () => { store.set('dj_vol', $('vol').value); applyVolume(); });

// ---- 聊天模式（事项 24）----
// 聊着天时歌压到 CHAT_BED，45 秒没人说话回到正常音量。回话另开一路 <audio> 念（电脑、安卓）；
// iPhone 不让网页改音量、第二路也不一定让出声：念回话时先停歌，念完从原处接着放。
// 动态读 claudioMode，因为 public.js 与 /api/boot 并行加载时模块求值时尚未就绪
const modeCfg = () => globalThis.claudioMode || {};
const chatModeOn = () => Boolean(modeCfg().features?.chatMode);
const chatBed = () => Math.min(1, Math.max(0, Number(modeCfg().chat?.bed ?? 0.25)));
const chatIdleMs = () => Math.max(5000, Number(modeCfg().chat?.idleMs ?? 45000));
const talk = new Audio();
const chatState = { active: false, bed: false, timer: null };
let bedLevel = 1, bedRamp = null;
applyVolume();
let speaking = false, replySeq = 0;
let held = null, inlineUrl = '';
function chatEnabled() { return chatModeOn() && store.get('dj_chat') !== 'off'; }
function paintChatSeg() {
  for (const b of $('chatSeg').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === (chatEnabled() ? 'on' : 'off')));
}
function paintChatMode() {
  $('chatMode').classList.toggle('hidden', !chatState.active);
  $('chatMode').classList.toggle('dim', !chatState.bed);
  $('driveListen').classList.toggle('hidden', !chatState.active);
}
function rampBed(target) {
  clearInterval(bedRamp);
  const from = bedLevel, start = performance.now(), ms = target < from ? 1200 : 2000;
  bedRamp = setInterval(() => {
    const k = Math.min(1, (performance.now() - start) / ms);
    bedLevel = from + (target - from) * k;
    applyVolume();
    if (k >= 1) clearInterval(bedRamp);
  }, 40);
}
function setBed(on) {
  chatState.bed = on;
  clearTimeout(chatState.timer); chatState.timer = null;
  if (on) {
    chatState.timer = setTimeout(() => {
      if (fetching || speaking) { setBed(true); return; } // 还在等她回话、她还在念
      setBed(false);
    }, chatIdleMs());
  }
  rampBed(on ? chatBed() : 1);
  paintChatMode();
}
function touchChat() { if (chatState.active) setBed(true); }
function enterChat() {
  if (!chatEnabled()) return;
  if (!chatState.active) { chatState.active = true; chatStrip.setOpen(true); }
  setBed(true);
}
function exitChat() {
  setBed(false);
  chatState.active = false;
  replySeq += 1;
  talk.pause();
  if (mode === 'chatvoice') finishInline();
  speaking = false;
  paintChatMode();
  chatStrip.setOpen(false);
}
function nod() {
  const avatar = document.querySelector('.stage-head .avatar');
  if (!avatar) return;
  avatar.classList.remove('nod'); void avatar.offsetWidth; avatar.classList.add('nod');
}
function revokeBlob(url) {
  if (String(url || '').startsWith('blob:')) URL.revokeObjectURL(url);
}
// 回话的语音：老板那边 5090 空着才念（204 就只出字），最多等 20 秒；等的时候又说了一句，旧的就不念了
async function speakReply(out) {
  if (!out.voice) return;
  stopPlazaAsk();
  const seq = ++replySeq;
  const holder = { voice: out.voice };
  await Promise.race([prefetchVoice(holder), new Promise((r) => setTimeout(r, 20_000))]);
  if (!holder.voiceUrl) return;
  if (seq !== replySeq || !chatState.active || mode === 'voice') { revokeBlob(holder.voiceUrl); return; }
  if (IOS) { speakInline(holder.voiceUrl); return; }
  talk.pause();
  const expectedSrc = new URL(holder.voiceUrl, location.href).href;
  talk.src = holder.voiceUrl;
  speaking = true;
  const done = () => { if (talk.src !== expectedSrc) return; speaking = false; revokeBlob(holder.voiceUrl); touchChat(); };
  talk.onended = done; talk.onerror = done;
  talk.play().catch(done);
}
// iPhone：同一个 <audio> 先念回话，念完把歌接回原处（直链支持跳转；跳不了就从头放这首）
function speakInline(url) {
  held = current && mode === 'song' ? { song: current, src: audio.currentSrc || audio.src, at: audio.currentTime, playing: !audio.paused } : null;
  mode = 'chatvoice'; speaking = true; inlineUrl = url;
  srcChangedAt = Date.now();
  audio.src = url;
  applyLoudness(null);
  audio.play().catch(() => finishInline());
}
function finishInline() {
  if (mode !== 'chatvoice') return;
  mode = 'song'; speaking = false;
  if (inlineUrl) revokeBlob(inlineUrl);
  inlineUrl = '';
  const h = held; held = null;
  touchChat();
  if (!h || current !== h.song) return;
  setSrc(h.src, h.at);
  applyLoudness(h.song.gain);
  showStage('lyric');
  if (h.playing && wantPlay) audio.play().catch(() => {});
}
$('chatModeExit').addEventListener('click', (event) => { event.stopPropagation(); exitChat(); });
$('driveListen').addEventListener('click', exitChat);
$('moodInput').addEventListener('input', touchChat);

// 口播：服务端给了 voice 就先在后台取成 blob（老板那边不闲会回 204，就没有）；静态预合成短句（/voice-pack/...）直接复用浏览器强缓存，0 等待。
// 后台现写的报幕，字在响应头 X-Say 里，取到就换掉模板句（没语音也有字）。口播和歌用同一个 <audio>（iOS 上第二个音频元素不一定让自动出声）。
let mode = 'song';
let voiceTimer = null;
let stopPlazaAsk = () => {}; // 广场提示正念着时，收掉它（见 claudio:plaza-prompt）
async function prefetchVoice(song) {
  if (!song?.voice || song.voiceUrl) return;
  if (String(song.voice).startsWith('/voice-pack/')) {
    song.voiceUrl = song.voice;
    return;
  }
  try {
    const res = await fetch(`/api/voice/${encodeURIComponent(song.voice)}`, { credentials: 'same-origin', signal: AbortSignal.timeout(90_000) });
    const say = res.headers.get('X-Say');
    if (say) song.say = decodeURIComponent(say);
    if (res.status === 200) song.voiceUrl = URL.createObjectURL(await res.blob());
  } catch { /* 不念就不念 */ }
}

function resetProgress() {
  if (!isMusicTab()) return;
  $('barFill').style.width = '0';
  $('curTime').textContent = '0:00';
  $('durTime').textContent = current?.duration ? fmtTime(current.duration / 1000) : '0:00';
}

async function playNext() {
  clearTimeout(voiceTimer);
  stopPlazaAsk(); // 广场提示正念着：换歌 / 报幕前先收掉
  if (mode === 'chatvoice') { mode = 'song'; held = null; speaking = false; touchChat(); }
  if (current?.voiceUrl) revokeBlob(current.voiceUrl);
  current = queue.shift() || null;
  if (!current) {
    setNowPlaying(null, '正在找下一首…');
    showStage('none');
    return ask('');
  }
  setNowPlaying(current);
  resetProgress();
  renderFav();
  bindLyrics(current);
  if (wantPlay) {
    try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
  }
  if (current.voiceUrl && !speaking) {
    mode = 'voice';
    startingSong = true;
    showDj(current.say || '', 0, current.memoryRef || null);
    audio.src = current.voiceUrl;
    applyLoudness(null);
    // 念不完就切（按了暂停就不切）
    voiceTimer = setTimeout(() => { if (wantPlay) voiceEnded(); }, 15000);
    try {
      await audio.play();
    } catch (error) {
      startingSong = false;
      if (wantPlay) await startSong(error);
    } finally {
      startingSong = false;
    }
  } else {
    if (current.say) showDj(current.say, 6000, current.memoryRef || null); else showStage('lyric');
    await startSong();
  }
  if (wantPlay && queue.length === 0) ask('');
}

function voiceEnded() { startSong(); }

async function startSong(blocked) {
  clearTimeout(voiceTimer);
  if (!current || !wantPlay) return;
  if (mode === 'voice') showStage('lyric');
  mode = 'song';
  const song = current;
  startingSong = true;
  try {
    // 早先按别的档取的（换过音质、卡顿降过档）：按现在的档重取再放
    if (song.asked !== wanted()) await refetch(song).catch(() => {});
    if (current !== song || !wantPlay) return;
    // 插队放完接回被打断的那首：从打断处接着放
    setSrc(srcOf(song), song.resumeAt || 0);
    applyLoudness(song.gain);
    song.ladder = null;
    try {
      if (blocked?.name === 'NotAllowedError') throw blocked;
      await audio.play();
    } catch (error) {
      // 浏览器要先有一次点击才肯出声（autoplay 规矩），不是坏了
      if (error?.name === 'NotAllowedError') {
        wantPlay = false;
        setPlaying(false);
        setNotice('浏览器要先点一下才能出声，点 ▶ 开始');
      }
    }
  } finally {
    startingSong = false;
  }
}

let sleepAfterTrack = false;

function isPublicRadioActive() {
  return Boolean(!audio.paused || (wantPlay && (!current || startingSong || mode === 'voice')));
}

function setPlaying(on) {
  document.body.classList.toggle('playing', on);
  if ($('connState')) $('connState').textContent = on ? 'ON AIR' : 'OFF AIR';
  if (isMusicTab() && $('playBtn')) {
    $('playBtn').title = on ? '暂停' : '播放';
    $('playBtn').setAttribute('aria-label', on ? '暂停' : '播放');
  }
  lyricClock.refresh();
  globalThis.claudioSleep?.sync?.();
  globalThis.claudioDrive?.refresh?.();
}
setPlaying(false);

audio.addEventListener('playing', () => {
  if (isPriming(audio)) return;
  setPlaying(true);
  try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* 测试环境无 CustomEvent */ }
  if (!heartbeatTimer) startHeartbeat($('playBtn').dataset.takeover === '1');
  delete $('playBtn').dataset.takeover;
  if (mode === 'song' && current && !current.reported) {
    current.reported = true;
    playedThisSession += 1;
    if (me) {
      me.playedCount = Math.max(Number(me.playedCount) || 0, playedThisSession);
      renderMe();
    }
    api('/api/play/started', { method: 'POST', body: { id: current.id, title: current.title, artist: current.artist, cover: current.cover, ...(current.rec ? { rec: current.rec.id } : {}) } })
      .then(() => publicSide?.refresh?.({ trigger: 'now' }))
      .catch(() => {});
  }
});
// 暂停或给听讲 / 有声剧让路：作废在途回话语音、取消首轮找歌自动起播、释放同时在播名额
function pausePublicRadio({ yielded = false } = {}) {
  const wasWaiting = wantPlay && !current;
  if (yielded) yieldGen += 1;
  wantPlay = false;
  replySeq += 1;
  clearTimeout(retryTimer);
  clearTimeout(voiceTimer);
  stopPlazaAsk();
  if (!talk.paused) { talk.pause(); speaking = false; }
  if (!audio.paused) {
    audio.pause();
    stopHeartbeat();
    api('/api/play/stop', { method: 'POST' }).catch(() => {});
  } else {
    stopHeartbeat();
  }
  if (mode === 'chatvoice') finishInline();
  setPlaying(false);
  if (wasWaiting && !current) setNowPlaying(null, '按下播放，或者说说想听什么');
}
function stopAllAudioForGate() {
  pausePublicRadio({ yielded: true });
  try { window.dispatchEvent(new CustomEvent('claudio:sound-elsewhere')); } catch { /* ignore */ }
  try { globalThis.claudioPodcast?.pauseCurrent?.({ silent: true }); } catch { /* ignore */ }
  try { globalThis.claudioDrama?.pauseCurrent?.({ silent: true }); } catch { /* ignore */ }
  try { globalThis.claudioDrama?.stopTrailer?.(); } catch { /* ignore */ }
  globalThis.claudioPodcast?.close?.({ silentTab: true });
  globalThis.claudioDrama?.close?.({ silentTab: true });
  globalThis.claudioDrive?.set?.(false, { remember: false });
  globalThis.claudioSleep?.clear?.();
}
const pausePublicForLongAudio = () => pausePublicRadio({ yielded: true });
window.addEventListener('claudio:podcast-play', pausePublicForLongAudio);
window.addEventListener('claudio:drama-play', pausePublicForLongAudio);
audio.addEventListener('pause', () => {
  if (isPriming(audio)) return;
  if (!isPublicRadioActive()) setPlaying(false);
});
audio.addEventListener('ended', () => {
  if (isPriming(audio)) return;
  if (mode === 'voice') return voiceEnded();
  if (mode === 'chatvoice') return finishInline();
  if (sleepAfterTrack) {
    globalThis.claudioSleep?.onSourceEnded?.('music');
    return;
  }
  playNext();
});
audio.addEventListener('playing', () => {
  if (isPriming(audio)) return;
  if (mode === 'song' && fadeIn) { const ms = fadeIn; fadeIn = 0; rampFade(1, ms); }
});

// ---- 插队（好友推荐、广场）----
// 好友推荐自动插队：放着歌时每分钟问一次，有就排到下一首（这首放完照常接上，报幕说谁推荐的）。
// 点一下插队（广场、好友推荐列表里的「听」）：这首 1.2 秒淡出、插队那首 2 秒淡入；放完从打断处接回这首，再接原来的队列。
// iPhone 网页改不了音量，只能直接切（接回照样有）。
let fadeRamp = null;
let fadeIn = 0;
function rampFade(target, ms, done) {
  clearInterval(fadeRamp);
  if (IOS) { fadeLevel = 1; applyVolume(); done?.(); return; }
  const from = fadeLevel, start = performance.now();
  fadeRamp = setInterval(() => {
    const k = Math.min(1, (performance.now() - start) / ms);
    fadeLevel = from + (target - from) * k;
    applyVolume();
    if (k >= 1) { clearInterval(fadeRamp); done?.(); }
  }, 40);
}
async function insertNow(song) {
  song.asked ??= wanted();
  stopPlazaAsk();
  // 被打断的那首记下进度，排在插队这首后面
  const resume = current && mode === 'song' && audio.currentTime > 3 && (!audio.duration || audio.duration - audio.currentTime > 15)
    ? { ...current, resumeAt: audio.currentTime, voice: '', voiceUrl: '', say: '' } : null;
  queue = [song, ...(resume ? [resume] : []), ...queue.filter((s) => s.id !== song.id)];
  publicSide?.refresh?.();
  const sounding = !audio.paused && mode === 'song';
  wantPlay = true;
  const go = () => { fadeIn = sounding && !IOS ? 2000 : 0; if (fadeIn) { fadeLevel = 0; applyVolume(); } playNext(); };
  if (sounding) rampFade(0, 1200, go); else go();
}
const asked = () => ({ quality: wanted(), drive: isMusicDriveOn() });
async function pollIncoming() {
  if (!wantPlay || !current || queue.some((s) => s.rec)) return;
  try {
    const out = await api('/api/friends/incoming', { method: 'POST', body: asked() });
    if (!out.song || queue.some((s) => s.id === out.song.id)) return;
    out.song.asked = wanted();
    prefetchVoice(out.song);
    queue = [out.song, ...queue];
    publicSide?.refresh?.();
  } catch { /* 下一分钟再问 */ }
}
window.addEventListener('claudio:insert', async (event) => {
  const { kind, id } = event.detail || {};
  try {
    const out = kind === 'plaza'
      ? await api('/api/plaza/take', { method: 'POST', body: { id, ...asked() } })
      : await api('/api/friends/take', { method: 'POST', body: { rec: id, ...asked() } });
    await insertNow(out.song);
  } catch (error) { setNotice(error.message); }
});
// 广场有新推荐：念一句「要听吗」，歌压低到三成，念完回来。iPhone 念就得停歌（违背「不打断这首」），只弹字。
let askBlob = null;
window.addEventListener('claudio:plaza-prompt', async () => {
  if (IOS || mode !== 'song' || audio.paused || speaking || document.body.classList.contains('drive-on')) return;
  try {
    if (!askBlob) {
      const res = await fetch('/api/plaza/ask', { credentials: 'same-origin' });
      if (res.status !== 200) return;
      askBlob = URL.createObjectURL(await res.blob());
    }
  } catch { return; }
  if (!wantPlay || mode !== 'song' || audio.paused || speaking || document.body.classList.contains('drive-on')) return;
  talk.pause();
  talk.src = askBlob;
  speaking = true;
  rampBed(0.3);
  let timer = null;
  const done = () => {
    clearTimeout(timer);
    if (talk.src !== askBlob) return;
    speaking = false; talk.onended = null; talk.onerror = null; stopPlazaAsk = () => {};
    rampBed(chatState.bed ? chatBed() : 1);
  };
  stopPlazaAsk = () => { talk.pause(); done(); };
  timer = setTimeout(stopPlazaAsk, 8000); // 卡住了（ended / error 都不来）也别让歌一直压着
  talk.onended = done; talk.onerror = done;
  talk.play().catch(done);
});
audio.addEventListener('timeupdate', () => {
  if (isPriming(audio)) return;
  if (globalThis.claudioSleep?.checkDue?.()) return;
  if (!isMusicTab() || mode !== 'song' || pubScrubber?.isScrubbing()) return;
  paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, audio.currentTime, audio.duration);
  pubScrubber?.syncAria(audio.currentTime, audio.duration, fmtTime(audio.currentTime));
});
audio.addEventListener('seeked', () => {
  if (isPriming(audio)) return;
  lyricView?.setTime(audio.currentTime + LYRIC_LEAD); lyricView?.recenter(); cinema.setTime(audio.currentTime + LYRIC_LEAD);
});
let pubScrubber = null;
const paintPubBubble = ({ sec, frac, cancelled }) => {
  const b = $('barBubble');
  if (!b) return;
  b.textContent = cancelled ? '松手取消' : fmtTime(sec);
  b.style.left = `${Math.min(92, Math.max(8, frac * 100)).toFixed(2)}%`;
  b.classList.toggle('cancelled', Boolean(cancelled));
  b.classList.remove('hidden');
  $('barFill').style.width = `${(frac * 100).toFixed(2)}%`;
};
function refreshPublicMusicBar() {
  if (!isMusicTab()) return;
  if (mode === 'song' && Number.isFinite(audio.duration) && audio.duration > 0) {
    paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, audio.currentTime, audio.duration);
    pubScrubber?.syncAria(audio.currentTime, audio.duration, fmtTime(audio.currentTime));
  } else {
    resetProgress();
    pubScrubber?.syncAria(0, 0, '0:00');
  }
}
globalThis.claudioMusicBar = { refresh: refreshPublicMusicBar };

// 暴露给驾驶模式（drive.js）和统一睡眠定时（sleep.js）的公用版音乐控制口
globalThis.claudioMusic = {
  kind: 'music',
  mode: 'public',
  isPlaying: () => isPublicRadioActive(),
  play: () => playCurrentSong(),
  pause: () => pausePublicRadio(),
  toggle: () => {
    if (isPublicRadioActive()) pausePublicRadio();
    else playCurrentSong();
  },
  next: () => {
    wantPlay = true;
    try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
    playNext();
  },
  favorite: async () => {
    if (!current) return;
    await toggleFav(current);
    renderFav({ pulse: true });
  },
  getState: () => ({
    kind: 'music',
    playing: isPublicRadioActive(),
    title: current?.title || $('nowTitle')?.textContent || '',
    kicker: current?.artist || String($('nowMeta')?.textContent || '').split(' · ')[0].trim(),
    liked: Boolean(current?.liked),
  }),
  setAfterTrack(on) { sleepAfterTrack = Boolean(on); },
  setSleepCinema(msLeft) { cinema.setSleep(msLeft); },
  sleepStop(ms = 4000) {
    cinema.goodnight(Math.max(ms, 4000));
    sleepAfterTrack = false;
    globalThis.claudioSleep?.clear?.();
    yieldGen += 1;
    wantPlay = false;
    replySeq += 1;
    clearTimeout(retryTimer);
    clearTimeout(voiceTimer);
    stopPlazaAsk();
    if (!talk.paused) { talk.pause(); speaking = false; }
    const finish = () => {
      if (!audio.paused) audio.pause();
      if (mode === 'chatvoice') finishInline();
      fadeLevel = 1;
      applyVolume();
      stopHeartbeat();
      setPlaying(false);
      api('/api/play/stop', { method: 'POST' }).catch(() => {});
      setNotice('晚安');
    };
    if (!audio.paused) rampFade(0, Math.min(ms, 3000), finish);
    else finish();
  },
  setStatus(text) { setNotice(text); },
  onSleepDrawerToggle() { immersive.idleHider.refresh(); },
};
globalThis.claudioSleep?.sync?.();
globalThis.claudioDrive?.refresh?.();
window.addEventListener('claudio:tab-change', (event) => {
  if (event?.detail?.tab === 'music') {
    refreshPublicMusicBar();
    requestAnimationFrame(() => lyricView?.recenter());
  }
});
pubScrubber = attachScrubber($('bar'), {
  getDuration: () => audio.duration,
  getCurrentTime: () => audio.currentTime,
  canSeek: () => isMusicTab() && mode === 'song' && Number.isFinite(audio.duration) && audio.duration > 0,
  onScrubStart(step) {
    $('bar').classList.add('scrubbing');
    paintPubBubble(step);
  },
  onScrubMove(step) {
    paintPubBubble(step);
  },
  onScrubEnd() {
    $('bar').classList.remove('scrubbing');
    $('barBubble')?.classList.add('hidden');
    if (isMusicTab() && mode === 'song' && Number.isFinite(audio.duration) && audio.duration > 0) {
      paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, audio.currentTime, audio.duration);
    }
  },
  onCommit(sec) {
    if (!isMusicTab() || mode !== 'song' || !audio.duration || !Number.isFinite(audio.duration)) return;
    audio.currentTime = sec;
    paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, sec, audio.duration);
    pubScrubber.syncAria(sec, audio.duration, fmtTime(sec));
  },
});

// 放不了时按顺序退：① 重取直链再放（多半是过期了）② 走家里的同源代理（最高 CD）③ 代理要 320k（这台浏览器多半放不了 FLAC）
// 没有直链的歌没有 ①。都不行换下一首
function fallbacks(song) {
  const ladder = song.direct ? ['direct', 'proxy'] : ['proxy'];
  if (rank(proxyLevel()) > rank('exhigh')) ladder.push('low');
  return ladder;
}
audio.addEventListener('error', async () => {
  if (isPriming(audio)) return;
  if (mode === 'chatvoice') return finishInline();
  if (!current) return;
  if (mode === 'voice') return startSong();
  const song = current;
  const at = audio.currentTime || 0;
  song.ladder ??= fallbacks(song);
  const step = song.ladder.shift();
  if (step === 'direct') {
    try { await refetch(song, { fresh: true }); } catch { /* 下一次 error 走代理 */ }
    if (current !== song) return;
    setSrc(song.direct || `/media/${song.id}?fresh=1`, at);
    return audio.play().catch(() => {});
  }
  if (step === 'proxy' || step === 'low') {
    const q = step === 'low' ? 'exhigh' : proxyLevel();
    // 先按 /media 那一档取一次（顺带拿到实际音质），/media 接着用同一条链接
    let fresh = true;
    try { await refetch(song, { q, proxy: true, fresh: true }); fresh = false; } catch { /* 取不到就让 /media 自己重取 */ }
    if (current !== song) return;
    song.proxied = true;
    setSrc(`/media/${song.id}?q=${q}${fresh ? '&fresh=1' : ''}`, at);
    if (fresh) quality.paint(null, true);
    return audio.play().catch(() => {});
  }
  playNext();
});

function setSrc(url, at = 0) {
  srcChangedAt = Date.now();
  audio.src = url;
  if (at > 1) audio.addEventListener('loadedmetadata', () => { audio.currentTime = at; }, { once: true });
}

// 重取这首的直链（fresh：直链过期；q：要哪一档，默认现在要的；proxy：退到 /media 用的那一档），音质标签按实际拿到的改
async function refetch(song, { fresh = false, q = wanted(), proxy = false } = {}) {
  const params = new URLSearchParams({ q, ...(fresh ? { fresh: '1' } : {}), ...(proxy ? { proxy: '1' } : {}) });
  const info = await api(`/api/song/${encodeURIComponent(song.id)}?${params}`);
  Object.assign(song, { direct: info.direct || '', url: info.url || song.url, level: info.level || '', bitrate: info.bitrate || 0, gain: info.gain ?? null, quality: info.quality || null });
  if (!proxy) Object.assign(song, { asked: q, proxied: false });
  if (current === song) quality.paint(song.quality, true);
}

// ---- 卡顿自动降档 ----
// 放歌时缓冲（waiting，或 stalled 时手上已经没数据）超过 2 次，或者一次缓冲超过 5 秒：比这首实际要的档降一档，这次打开网页后面都按它；
// 降完重新数，还卡再降。刚换歌 / 拖进度的那一下不算；按了暂停不算。在音质菜单里重新选一档就清掉。
function onStall() {
  if (mode !== 'song' || !current?.reported || audio.paused || inStall) return;
  if (Date.now() - Math.max(srcChangedAt, seekedAt) < 1500) return;
  inStall = true;
  stalls += 1;
  if (stalls > 2) return downgrade();
  clearTimeout(stallTimer);
  stallTimer = setTimeout(() => { if (inStall) downgrade(); }, 5000);
}
audio.addEventListener('waiting', () => { if (!isPriming(audio)) onStall(); });
audio.addEventListener('stalled', () => { if (!isPriming(audio) && audio.readyState < 3) onStall(); });
audio.addEventListener('playing', () => { if (!isPriming(audio)) { inStall = false; clearTimeout(stallTimer); } });
audio.addEventListener('seeking', () => { if (!isPriming(audio)) seekedAt = Date.now(); });

// 比这首实际要的档降一档（已经最低就不动），记成这次打开网页的上限，正在放的从原位置换链
async function downgrade() {
  clearTimeout(stallTimer);
  stalls = 0;
  inStall = false;
  const song = current;
  if (!song) return;
  const from = song.proxied ? proxyLevel() : (song.asked || wanted());
  const next = stepDown(from);
  if (next === from) return;
  autoCap = next;
  try { sessionStorage.setItem('dj_auto_q', next); } catch { /* 存不了就只管这一页 */ }
  await swapCurrent();
}

// 正在放的这首按现在要的档换链，接着原来的进度放（口播时不换，轮到歌时 startSong 会按新档重取）
async function swapCurrent() {
  const song = current;
  if (!song || mode !== 'song' || song.asked === wanted()) return quality.paint();
  const at = audio.currentTime || 0;
  try { await refetch(song); } catch (error) { return setNotice(error.message); }
  if (current !== song || mode !== 'song') return;
  const playing = !audio.paused;
  song.ladder = null;
  setSrc(srcOf(song), at);
  applyLoudness(song.gain);
  if (playing || wantPlay) audio.play().catch(() => {});
}

// 没有直链时走 /media（最高 CD）
const srcOf = (song) => song.direct || `/media/${song.id}?q=${proxyLevel()}`;

$('playBtn').addEventListener('click', () => {
  if (!isMusicTab()) return;
  if (isPublicRadioActive()) pausePublicRadio();
  else playCurrentSong();
});
$('nextBtn').addEventListener('click', () => {
  if (!isMusicTab()) return;
  wantPlay = true;
  try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
  playNext();
});
function send() {
  const text = $('moodInput').value.trim();
  if (!text) return;
  $('moodInput').value = '';
  chattedThisSession = true;
  $('starterChips')?.classList.add('hidden');
  enterChat();
  ask(text);
}
$('sendBtn').addEventListener('click', send);
onEnter($('moodInput'), send);

// ---- 红心、最近听过 ----
function renderFav({ pulse = false } = {}) {
  paintHeart($('favBtn'), Boolean(current?.liked), { pulse });
  $('favBtn').disabled = !current;
}
renderFav();

async function toggleFav(song) {
  const on = !song.liked;
  try {
    const out = await api('/api/fav', { method: 'POST', body: { id: song.id, title: song.title, artist: song.artist, cover: song.cover, on } });
    song.liked = out.liked;
    if (on && !out.synced) setNotice('已记下红心。绑定网易云后会同步到你的「我喜欢的音乐」');
  } catch (error) { setNotice(error.message); }
}

$('favBtn').addEventListener('click', async () => {
  if (!current) return;
  await toggleFav(current);
  renderFav({ pulse: true });
});

function playCurrentSong() {
  wantPlay = true;
  if (!current) {
    try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
    setPlaying(true);
    return playNext();
  }
  if (audio.paused) {
    try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
    if ($('playBtn').dataset.takeover === '1') startHeartbeat(true);
    audio.play().catch(() => {});
  }
}

function playFromQueue(song, queueIndex = -1) {
  const idxInQ = queueIndex >= 0 && queue[queueIndex]?.id === song.id
    ? queueIndex
    : queue.findIndex((s) => s.id === song.id);
  if (idxInQ < 0) return playFromHistory(song);
  const [picked] = queue.splice(idxInQ, 1);
  queue.unshift(picked);
  wantPlay = true;
  try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
  playNext();
}

async function playFromHistory(song) {
  try {
    const level = wanted();
    const info = await api(`/api/song/${song.id}?q=${level}`);
    wantPlay = true;
    try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* ignore */ }
    queue.unshift({ ...song, ...info, asked: level, say: '', voice: '' });
    playNext();
  } catch (error) { setNotice(error.message); }
}

// ---- 面板 ----
let qrReturnToAccount = false;
function setAccountMsg(text, kind = '') {
  const node = $('accountResult');
  if (!node) return;
  node.textContent = text || '';
  node.classList.remove('ok', 'error', 'pending');
  if (kind) node.classList.add(kind);
}
function openSheet(id) {
  chatStrip.setOpen(false);
  $(id).classList.remove('hidden');
  $(id).setAttribute('aria-hidden', 'false');
  immersive.idleHider.refresh();
}
function closeSheet(id, { restoreAccount = false } = {}) {
  if (id === 'qrBackdrop') clearInterval(qrTimer);
  $(id).classList.add('hidden');
  $(id).setAttribute('aria-hidden', 'true');
  if (id === 'qrBackdrop') {
    const goBack = restoreAccount && qrReturnToAccount;
    qrReturnToAccount = false;
    if (goBack) openSheet('accountBackdrop');
  }
  immersive.idleHider.refresh();
}
for (const id of SHEETS) {
  $(id).addEventListener('click', (event) => {
    if (event.target === $(id) || event.target.closest('[data-close]')) {
      closeSheet(id, { restoreAccount: id === 'qrBackdrop' });
    }
  });
}
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.key !== 'Escape') return;
  if (document.querySelector('.nb-drawer-backdrop:not(.hidden)')) return;
  const recUp = $('recBackdrop') && !$('recBackdrop').classList.contains('hidden');
  if (recUp) return;
  if ($('qrBackdrop') && !$('qrBackdrop').classList.contains('hidden')) {
    event.preventDefault();
    closeSheet('qrBackdrop', { restoreAccount: true });
    return;
  }
  if ($('accountBackdrop') && !$('accountBackdrop').classList.contains('hidden')) {
    event.preventDefault();
    closeSheet('accountBackdrop');
    return;
  }
  const libUp = $('musicLibBackdrop') && !$('musicLibBackdrop').classList.contains('hidden');
  if (libUp || !chatStrip.isOpen()) return;
  event.preventDefault();
  chatStrip.setOpen(false);
});
let talkMutSeq = 0;
let adultMutSeq = 0;
let memMutSeq = 0;
let confirmedTalk = 'normal';
let confirmedAdult = false;

const talkSaveQueue = createHomePatchQueue({
  send: (body) => api('/api/talk', { method: 'POST', body }),
  onApplied: (data, stillPending, patch) => {
    confirmedTalk = data?.talk || patch?.level || confirmedTalk;
    if (!stillPending.size && me) renderMe();
  },
  onError: (error, rolledBack) => {
    if (rolledBack.length) {
      setAccountMsg(error.message, 'error');
      setNotice(error.message);
    }
  },
});
const adultSaveQueue = createHomePatchQueue({
  send: (body) => api('/api/adult', { method: 'POST', body }),
  onApplied: (data, stillPending, patch) => {
    if (typeof data?.adult === 'boolean') confirmedAdult = data.adult;
    else if (typeof patch?.on === 'boolean') confirmedAdult = patch.on;
    if (!stillPending.size && me) renderMe();
  },
  onError: (error, rolledBack) => {
    if (rolledBack.length) {
      setAccountMsg(error.message, 'error');
      setNotice(error.message);
    }
  },
});

$('accountBtn').addEventListener('click', () => {
  $('pairShow').classList.add('hidden');
  $('pairLinkRow').classList.add('hidden');
  setAccountMsg('');
  paintPublicTheme();
  globalThis.claudioShell?.syncBackLabel?.($('accountBackdrop'));
  openSheet('accountBackdrop');
  if (me) {
    if (!talkSaveQueue.isBusy()) confirmedTalk = me.talk || 'normal';
    if (!adultSaveQueue.isBusy()) confirmedAdult = Boolean(me.adult);
  }
  const snapTalk = talkMutSeq;
  const snapAdult = adultMutSeq;
  const snapMem = memMutSeq;
  const snapMe = me;
  api('/api/me?fresh=1').then((fresh) => {
    if (snapMe && me !== snapMe) return;
    const talkDirty = talkMutSeq !== snapTalk || talkSaveQueue.isBusy();
    const adultDirty = adultMutSeq !== snapAdult || adultSaveQueue.isBusy();
    if (!talkDirty) confirmedTalk = fresh.talk || 'normal';
    if (!adultDirty) confirmedAdult = Boolean(fresh.adult);
    me = mergeFreshAccount(fresh, me, {
      talk: talkDirty,
      adult: adultDirty,
      memory: memMutSeq !== snapMem,
    });
    if (syncDramaAccess()) return;
    renderMe();
  }).catch(() => {});
});

// 外观（深色 · 浅色 · 跟随系统）：走 theme.js 同一套 localStorage 与 prefers-color-scheme
function paintPublicTheme() {
  const seg = $('publicThemeSeg');
  if (!seg) return;
  const raw = window.claudioTheme?.getPref?.() ?? store.get('claudio-theme');
  const pref = raw === 'light' || raw === 'auto' ? raw : 'dark';
  for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === pref));
}
$('publicThemeSeg')?.addEventListener('click', (event) => {
  const value = event.target.closest('button')?.dataset.value;
  if (!value) return;
  if (window.claudioTheme?.setPref) {
    window.claudioTheme.setPref(value, { transition: true });
  } else {
    store.set('claudio-theme', value);
    const light = value === 'light' || (value === 'auto' && window.matchMedia?.('(prefers-color-scheme: light)')?.matches);
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
  }
  paintPublicTheme();
  lyricView?.recenter();
});
window.addEventListener('claudio:theme-change', () => {
  paintPublicTheme();
  lyricView?.recenter();
});
paintPublicTheme();

$('pairBtn').addEventListener('click', async () => {
  setAccountMsg('');
  try {
    const { code } = await api('/api/pair/create', { method: 'POST' });
    $('pairShow').textContent = code;
    $('pairShow').classList.remove('hidden');
    // 同一个配对码的链接版（10 分钟、用一次），发到另一台设备上点开就绑
    $('pairUrl').textContent = `${location.origin}/pair#${code}`;
    $('pairCopy').textContent = '复制链接';
    $('pairLinkRow').classList.remove('hidden');
  } catch (error) { setAccountMsg(error.message, 'error'); setNotice(error.message); }
});
$('pairCopy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('pairUrl').textContent);
    $('pairCopy').textContent = '已复制';
  } catch {
    getSelection()?.selectAllChildren($('pairUrl')); // 复制不了就选中，长按自己复制
  }
});

// 聊天模式开关：记在这台设备上，默认开
$('chatSeg').addEventListener('click', (event) => {
  const value = event.target.closest('button')?.dataset.value;
  if (!value) return;
  store.set('dj_chat', value);
  if (value === 'off') exitChat();
  paintChatSeg();
});
paintChatSeg();

// 口播频率、本地语气扩展：选了就记在服务端（换设备也算），串行排队防并发覆盖
$('talkSeg').addEventListener('click', (event) => {
  const value = event.target.closest('button')?.dataset.value;
  if (!me || !value || value === me.talk) return;
  if (!talkSaveQueue.isBusy()) confirmedTalk = me.talk || 'normal';
  talkMutSeq += 1;
  me.talk = value;
  renderMe();
  setAccountMsg('');
  void talkSaveQueue.enqueue({
    key: 'talk',
    patch: { level: value },
    rollback: () => {
      if (me) {
        me.talk = confirmedTalk;
        renderMe();
      }
    },
  });
});
$('adultSeg').addEventListener('click', (event) => {
  const value = event.target.closest('button')?.dataset.value;
  if (!me || !value || (value === 'on') === Boolean(me.adult)) return;
  if (!adultSaveQueue.isBusy()) confirmedAdult = Boolean(me.adult);
  adultMutSeq += 1;
  const next = value === 'on';
  me.adult = next;
  renderMe();
  setAccountMsg('');
  void adultSaveQueue.enqueue({
    key: 'adult',
    patch: { on: next },
    rollback: () => {
      if (me) {
        me.adult = confirmedAdult;
        renderMe();
      }
    },
  });
});

$('memBtn').addEventListener('click', async () => {
  memMutSeq += 1;
  await api('/api/memory/clear', { method: 'POST' }).catch(() => {});
  if (!me) return;
  me.prefs = [];
  me.notesCount = 0;
  renderMe();
  publicSide?.refresh?.({ trigger: 'force', force: true });
});

$('logoutBtn').addEventListener('click', async () => {
  if (!confirm('这台设备退出后要重新配对才能用，确定吗？')) return;
  stopAllAudioForGate();
  globalThis.claudioDrama?.reset?.({ clearLocal: true });
  me = null;
  queue = [];
  current = null;
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  closeSheet('accountBackdrop');
  load();
});

$('ncmBtn').addEventListener('click', async () => {
  if (me.bound) {
    if (!confirm('解绑后会删掉这里保存的网易云登录，确定吗？')) return;
    await api('/api/ncm/unbind', { method: 'POST' }).catch(() => {});
    me = await api('/api/me');
    return renderMe();
  }
  closeSheet('accountBackdrop');
  startQr({ from: '设置' });
});

const QR_TEXT = { 801: '用网易云音乐 App 扫码', 802: '已扫码，在手机上点确认', 800: '二维码过期了，关掉重来' };
async function startQr({ from = '' } = {}) {
  qrReturnToAccount = from === '设置';
  globalThis.claudioShell?.syncBackLabel?.($('qrBackdrop'), from);
  openSheet('qrBackdrop');
  $('qrImg').removeAttribute('src');
  $('qrMsg').textContent = '…';
  try {
    const { img } = await api('/api/ncm/qr', { method: 'POST' });
    $('qrImg').src = img;
    $('qrMsg').textContent = QR_TEXT[801];
  } catch (error) {
    $('qrMsg').textContent = error.message;
    return;
  }
  const started = Date.now();
  clearInterval(qrTimer);
  qrTimer = setInterval(async () => {
    if (Date.now() - started > 180_000) { clearInterval(qrTimer); $('qrMsg').textContent = QR_TEXT[800]; return; }
    try {
      const out = await api('/api/ncm/qr/status');
      if (out.code === 803) {
        clearInterval(qrTimer);
        $('qrMsg').textContent = `已绑定 ${out.nickname || ''}`;
        me = await api('/api/me');
        renderMe();
        setTimeout(() => closeSheet('qrBackdrop'), 1200);
      } else if (out.code === 800) {
        clearInterval(qrTimer);
        $('qrMsg').textContent = QR_TEXT[800];
      } else {
        $('qrMsg').textContent = QR_TEXT[out.code] || `网易云返回 ${out.code}：${out.message || '登录没成功'}`;
        if (!QR_TEXT[out.code]) clearInterval(qrTimer);
      }
    } catch (error) { $('qrMsg').textContent = error.message; }
  }, 3000);
}
$('bindTip').addEventListener('click', () => startQr());

let started = false;
export function startPublic(bootData = null) {
  if (started) return;
  started = true;
  paintChatSeg();
  load(bootData);
}
if (!document.querySelector('meta[name="claudio-boot"]')) startPublic(null);
