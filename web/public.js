// 公用版播放引擎：一个 <audio> 顺序放（口播和歌共用），队列空了就让 DJ 接着排。
// 界面和个人版同一份（index.html / styles.css / ui.js）；这里只管公用版的播放、门口、绑定、配额、最近听过。
import { parseLrc, createLyricView, startLyricClock, LYRIC_LEAD } from './lyrics.js';
import { createCinema, fetchLyricFull } from './lyric-cinema.js?v=5';
import { createCovers, createChatStrip, wireImmersive, MASCOT, fmtTime, paintProgress, paintHeart, onEnter, createSayCard } from './ui.js';
import { attachScrubber } from './scrubber.js';
import { createQualityMenu, isLevel, minLevel, rank, stepDown } from './quality-menu.js';

const $ = (id) => document.getElementById(id);
const audio = document.createElement('audio');
audio.preload = 'auto';
document.body.append(audio);
let me = null;
let queue = [];
let current = null;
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
  for (const id of ['loading', 'gate', 'app']) $(id).classList.toggle('hidden', id !== view);
}

function setNotice(text) { $('notice').textContent = text || ''; }

// 头像那里个人版是「Claudio 记得的事」，公用版没有
document.querySelector('.avatar')?.removeAttribute('title');
$('moodInput').placeholder = '想听点什么';

function renderMe() {
  $('quotaTag').textContent = me ? `今天还剩 ${me.remaining}` : '';
  $('meName').textContent = me.name || 'Claudio';
  $('ncmState').textContent = me.bound ? (me.nickname || '已绑定') + (me.vip ? ' · 会员' : '') : (me.canAsk ? '未绑定' : '未绑定，只放免费歌');
  $('ncmBtn').textContent = me.bound ? '解绑' : '扫码绑定';
  $('devState').textContent = `${me.devices} / ${me.maxDevices}`;
  $('pairBtn').disabled = me.devices >= me.maxDevices;
  // 能不能点歌看 canAsk（绑了，或者有运营者配置的默认音源）；老服务没这个字段时退回看 bound
  const canAsk = me.canAsk ?? me.bound;
  $('moodInput').placeholder = canAsk ? '想听点什么' : '绑定网易云后可以点歌';
  $('bindTip').classList.toggle('hidden', Boolean(canAsk));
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

// 申请人回来：凭申请时存在这个浏览器里的凭据（httpOnly，脚本看不到）问审核结果；批准了服务端直接绑好这台
async function checkClaim() {
  const claim = await api('/api/claim', { method: 'POST' }).catch(() => ({ status: 'none' }));
  if (claim.status === 'entered') return true;
  const text = { pending: '已提交，等待审核', rejected: '未通过', expired: claim.message, blocked: claim.message }[claim.status];
  if (text) $('gateMsg').textContent = text;
  $('gateApply').classList.toggle('hidden', claim.status === 'pending' || claim.status === 'rejected');
  return false;
}

async function load() {
  show('loading');
  const hash = location.pathname === '/join' ? location.hash.slice(1) : '';
  // 配对链接 /pair#123456：已经登录的这台不再占一个设备名额
  const pairCode = location.pathname === '/pair' ? location.hash.slice(1).replace(/\D/g, '') : '';
  if (location.pathname === '/pair') {
    history.replaceState(null, '', '/');
    const already = await api('/api/me').then(() => true, () => false);
    if (!already && pairCode.length === 6) {
      try {
        await api('/api/pair/redeem', { method: 'POST', body: { code: pairCode } });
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
    } catch (error) {
      show('gate');
      $('gateMsg').textContent = error.message;
      return;
    }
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
  renderMe();
  show('app');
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
// 沉浸歌词的「银幕」样式（和个人版同一份）；默认悬浮，自己切过的选择记在本机
// 普通页也放在舞台栏里；普通歌词和逐字歌词是同一个请求（同一首只取一次）
const cinema = createCinema({
  button: $('lyricStyleBtn'),
  pane: document.querySelector('.stage'),
  buttons: [$('lyricStylePane')],
  moodButtons: [$('lyricMoodBtn'), $('lyricMoodPane')],
  onStyle: () => requestAnimationFrame(() => lyricView?.recenter()),
});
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
  fetchLyricFull(song.id).then(({ lrc }) => {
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
const SHEETS = ['accountBackdrop', 'historyBackdrop', 'qrBackdrop'];
const sheetOpen = () => SHEETS.some((id) => !$(id).classList.contains('hidden'))
  || Boolean($('podcastBackdrop') && !$('podcastBackdrop').classList.contains('hidden'));
const chatStrip = createChatStrip({ chat: $('chat'), log: $('chatLog'), toggle: $('chatToggle'), onChange: () => immersive.idleHider.refresh() });
const immersive = wireImmersive({
  button: $('fullscreenBtn'),
  isInteractionActive: () => sheetOpen() || chatStrip.isOpen(),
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
      } else if (error.status === 401) load();
    }
  };
  stopHeartbeat();
  beat(takeover);
  heartbeatTimer = setInterval(() => beat(false), 30_000);
  if (MODE_CFG.features?.friends) { clearInterval(incomingTimer); incomingTimer = setInterval(pollIncoming, 60_000); }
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

async function ask(text = '') {
  if (fetching) return;
  clearTimeout(retryTimer);
  fetching = true;
  $('moodInput').disabled = true;
  if (text) { chatStrip.add('user', text); showDj('…'); $('djSay').classList.add('typing'); }
  try {
    const level = wanted();
    const out = await api('/api/chat', { method: 'POST', body: { text, drive: document.body.classList.contains('drive-on'), quality: level, ahead: Boolean(current),
      ...(text && chatEnabled() ? { chatMode: true } : {}) } });
    for (const song of out.songs || []) song.asked = level;
    if (typeof out.remaining === 'number') me.remaining = out.remaining;
    renderMe();
    if (out.needBind) { if (text) showStage(current ? 'lyric' : 'none'); return startQr(); }
    if (text && out.say) chatStrip.add('dj', out.say);
    setNotice(out.notice || '');
    if (text && out.songs.length && out.when === 'next' && current) {
      // 聊天模式里她自己推的：排在这首后面，回话现在就念
      retries = 0;
      queue = [...out.songs, ...queue];
      if (out.say) showDj(out.say, 8000);
      speakReply(out);
    } else if (out.songs.length) {
      if (text && chatState.active) setBed(false); // 听众要的歌：念完按正常音量放
      retries = 0;
      if (out.voice || out.say) Object.assign(out.songs[0], { voice: out.voice || '', say: out.say || '',
        ...(out.memoryRef ? { memoryRef: out.memoryRef } : {}) });
      // 点歌或空档时最多等 4 秒口播；正在放时预取的那批还早，后台慢慢取
      const voiceReady = prefetchVoice(out.songs[0]);
      for (const song of out.songs.slice(1)) prefetchVoice(song); // 后面几首的报幕是后台现写的，慢慢取
      if (text || !current) await Promise.race([voiceReady, new Promise((r) => setTimeout(r, 4000))]);
      queue = text ? out.songs : [...queue, ...out.songs];
      if (text || !current) { wantPlay = true; playNext(); }
    } else if (text) {
      if (out.say) { showDj(out.say, 8000, out.memoryRef || null); if (chatState.active) speakReply(out); }
      else if (chatState.active && out.intent === 'chat' && !out.notice) { showStage(current ? 'lyric' : 'none'); nod(); }
      else {
        showStage(current ? 'lyric' : 'none');
        if (!out.notice) setNotice('这次没找到能放的歌，换个说法试试');
      }
    } else {
      const wait = retryLater();
      if (!current) setNotice(`${(out.notice || '这次没要到能放的歌').replace(/[。？！.?!]+$/, '')}，${wait} 秒后再试`);
    }
  } catch (error) {
    if (text) showStage(current ? 'lyric' : 'none');
    if (error.status === 401) return load();
    if (!text && error.code !== 'quota') {
      const wait = retryLater();
      // 正在放的时候预取失败不打扰，悄悄重试
      if (!current) setNotice(`${error.message.replace(/[。？！.?!]+$/, '')}，${wait} 秒后再试`);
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
  audio.volume = loudness * (IOS ? 1 : (Number($('vol').value) / 100) * bedLevel * fadeLevel);
  talk.volume = IOS ? 1 : Number($('vol').value) / 100;
}
function applyLoudness(gain) { loudness = loudnessVolume(gain); applyVolume(); }
$('vol').value = Number(store.get('dj_vol') ?? 100);
$('vol').addEventListener('input', () => { store.set('dj_vol', $('vol').value); applyVolume(); });

// ---- 聊天模式（事项 24）----
// 聊着天时歌压到 CHAT_BED，45 秒没人说话回到正常音量。回话另开一路 <audio> 念（电脑、安卓）；
// iPhone 不让网页改音量、第二路也不一定让出声：念回话时先停歌，念完从原处接着放。
const MODE_CFG = globalThis.claudioMode || {};
const CHAT_MODE = Boolean(MODE_CFG.features?.chatMode);
const CHAT_BED = Math.min(1, Math.max(0, Number(MODE_CFG.chat?.bed ?? 0.25)));
const CHAT_IDLE_MS = Math.max(5000, Number(MODE_CFG.chat?.idleMs ?? 45000));
const talk = new Audio();
const chatState = { active: false, bed: false, timer: null };
let bedLevel = 1, bedRamp = null;
let speaking = false, replySeq = 0;
let held = null, inlineUrl = '';
function chatEnabled() { return CHAT_MODE && store.get('dj_chat') !== 'off'; }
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
    }, CHAT_IDLE_MS);
  }
  rampBed(on ? CHAT_BED : 1);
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
// 回话的语音：老板那边 5090 空着才念（204 就只出字），最多等 20 秒；等的时候又说了一句，旧的就不念了
async function speakReply(out) {
  if (!out.voice) return;
  stopPlazaAsk();
  const seq = ++replySeq;
  const holder = { voice: out.voice };
  await Promise.race([prefetchVoice(holder), new Promise((r) => setTimeout(r, 20_000))]);
  if (!holder.voiceUrl) return;
  if (seq !== replySeq || !chatState.active || mode === 'voice') { URL.revokeObjectURL(holder.voiceUrl); return; }
  if (IOS) { speakInline(holder.voiceUrl); return; }
  talk.pause();
  talk.src = holder.voiceUrl;
  speaking = true;
  const done = () => { if (talk.src !== holder.voiceUrl) return; speaking = false; URL.revokeObjectURL(holder.voiceUrl); touchChat(); };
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
  if (inlineUrl) URL.revokeObjectURL(inlineUrl);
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

// 口播：服务端给了 voice 就先在后台取成 blob（老板那边不闲会回 204，就没有）；轮到这首时取好了就先念、念完放歌，
// 没取好就直接放歌，不等。
// 后台现写的报幕，字在响应头 X-Say 里，取到就换掉模板句（没语音也有字）。口播和歌用同一个 <audio>（iOS 上第二个音频元素不一定让自动出声）。
let mode = 'song';
let voiceTimer = null;
let stopPlazaAsk = () => {}; // 广场提示正念着时，收掉它（见 claudio:plaza-prompt）
async function prefetchVoice(song) {
  if (!song?.voice || song.voiceUrl) return;
  try {
    const res = await fetch(`/api/voice/${encodeURIComponent(song.voice)}`, { credentials: 'same-origin', signal: AbortSignal.timeout(90_000) });
    const say = res.headers.get('X-Say');
    if (say) song.say = decodeURIComponent(say);
    if (res.status === 200) song.voiceUrl = URL.createObjectURL(await res.blob());
  } catch { /* 不念就不念 */ }
}

function resetProgress() {
  $('barFill').style.width = '0';
  $('curTime').textContent = '0:00';
  $('durTime').textContent = current?.duration ? fmtTime(current.duration / 1000) : '0:00';
}

async function playNext() {
  clearTimeout(voiceTimer);
  stopPlazaAsk(); // 广场提示正念着：换歌 / 报幕前先收掉
  if (mode === 'chatvoice') { mode = 'song'; held = null; speaking = false; touchChat(); }
  if (current?.voiceUrl) URL.revokeObjectURL(current.voiceUrl);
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
  if (current.voiceUrl && !speaking) {
    mode = 'voice';
    showDj(current.say || '', 0, current.memoryRef || null);
    audio.src = current.voiceUrl;
    applyLoudness(null);
    // 念不完就切（按了暂停就不切）
    voiceTimer = setTimeout(() => { if (wantPlay) voiceEnded(); }, 15000);
    try { await audio.play(); } catch (error) { startSong(error); }
  } else {
    if (current.say) showDj(current.say, 6000, current.memoryRef || null); else showStage('lyric');
    await startSong();
  }
  if (queue.length === 0) ask('');
}

function voiceEnded() { startSong(); }

async function startSong(blocked) {
  clearTimeout(voiceTimer);
  if (!current) return;
  if (mode === 'voice') showStage('lyric');
  mode = 'song';
  const song = current;
  // 早先按别的档取的（换过音质、卡顿降过档）：按现在的档重取再放
  if (song.asked !== wanted()) await refetch(song).catch(() => {});
  if (current !== song) return;
  // 插队放完接回被打断的那首：从打断处接着放
  setSrc(srcOf(song), song.resumeAt || 0);
  applyLoudness(song.gain);
  song.ladder = null;
  try {
    if (blocked?.name === 'NotAllowedError') throw blocked;
    await audio.play();
  } catch (error) {
    // 浏览器要先有一次点击才肯出声（autoplay 规矩），不是坏了
    if (error?.name === 'NotAllowedError') setNotice('浏览器要先点一下才能出声，点 ▶ 开始');
  }
}

function setPlaying(on) {
  document.body.classList.toggle('playing', on);
  $('liveTag').textContent = on ? 'ON AIR' : 'OFF AIR';
  $('liveTag').classList.toggle('on', on);
  lyricClock.refresh();
}
setPlaying(false);

audio.addEventListener('playing', () => {
  setPlaying(true);
  try { window.dispatchEvent(new CustomEvent('claudio:dj-play')); } catch { /* 测试环境无 CustomEvent */ }
  if (!heartbeatTimer) startHeartbeat($('playBtn').dataset.takeover === '1');
  delete $('playBtn').dataset.takeover;
  if (mode === 'song' && current && !current.reported) {
    current.reported = true;
    api('/api/play/started', { method: 'POST', body: { id: current.id, title: current.title, artist: current.artist, cover: current.cover, ...(current.rec ? { rec: current.rec.id } : {}) } }).catch(() => {});
  }
});
// 放每周听讲时暂停公用版 DJ 节目（听完不自动接歌，同时释放同时在播名额）
window.addEventListener('claudio:podcast-play', () => {
  wantPlay = false;
  clearTimeout(retryTimer);
  stopPlazaAsk();
  if (!talk.paused) talk.pause();
  if (!audio.paused) {
    audio.pause();
    stopHeartbeat();
    api('/api/play/stop', { method: 'POST' }).catch(() => {});
  }
});
audio.addEventListener('pause', () => setPlaying(false));
audio.addEventListener('ended', () => (mode === 'voice' ? voiceEnded() : mode === 'chatvoice' ? finishInline() : playNext()));
audio.addEventListener('playing', () => { if (mode === 'song' && fadeIn) { const ms = fadeIn; fadeIn = 0; rampFade(1, ms); } });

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
  const sounding = !audio.paused && mode === 'song';
  wantPlay = true;
  const go = () => { fadeIn = sounding && !IOS ? 2000 : 0; if (fadeIn) { fadeLevel = 0; applyVolume(); } playNext(); };
  if (sounding) rampFade(0, 1200, go); else go();
}
const asked = () => ({ quality: wanted(), drive: document.body.classList.contains('drive-on') });
async function pollIncoming() {
  if (!wantPlay || !current || queue.some((s) => s.rec)) return;
  try {
    const out = await api('/api/friends/incoming', { method: 'POST', body: asked() });
    if (!out.song || queue.some((s) => s.id === out.song.id)) return;
    out.song.asked = wanted();
    prefetchVoice(out.song);
    queue = [out.song, ...queue];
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
  talk.pause();
  talk.src = askBlob;
  speaking = true;
  rampBed(0.3);
  let timer = null;
  const done = () => {
    clearTimeout(timer);
    if (talk.src !== askBlob) return;
    speaking = false; talk.onended = null; talk.onerror = null; stopPlazaAsk = () => {};
    rampBed(chatState.bed ? CHAT_BED : 1);
  };
  stopPlazaAsk = () => { talk.pause(); done(); };
  timer = setTimeout(stopPlazaAsk, 8000); // 卡住了（ended / error 都不来）也别让歌一直压着
  talk.onended = done; talk.onerror = done;
  talk.play().catch(done);
});
audio.addEventListener('timeupdate', () => {
  if (mode !== 'song' || pubScrubber?.isScrubbing()) return;
  paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, audio.currentTime, audio.duration);
  pubScrubber?.syncAria(audio.currentTime, audio.duration, fmtTime(audio.currentTime));
});
audio.addEventListener('seeked', () => { lyricView?.setTime(audio.currentTime + LYRIC_LEAD); lyricView?.recenter(); cinema.setTime(audio.currentTime + LYRIC_LEAD); });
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
const podControlsHomeBar = () => Boolean(globalThis.claudioPodcast?.ownsHomeProgress?.());
pubScrubber = attachScrubber($('bar'), {
  getDuration: () => (podControlsHomeBar() ? globalThis.claudioPodcast.getDurationSec() : audio.duration),
  getCurrentTime: () => (podControlsHomeBar() ? globalThis.claudioPodcast.getCurrentSec() : audio.currentTime),
  canSeek: () => (podControlsHomeBar()
    ? globalThis.claudioPodcast.getDurationSec() > 0
    : (mode === 'song' && Number.isFinite(audio.duration) && audio.duration > 0)),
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
    if (podControlsHomeBar()) {
      globalThis.claudioPodcast.syncHomeBar?.();
    } else if (mode === 'song' && Number.isFinite(audio.duration) && audio.duration > 0) {
      paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, audio.currentTime, audio.duration);
    }
  },
  onCommit(sec) {
    if (podControlsHomeBar()) {
      globalThis.claudioPodcast.seekTo?.(sec);
      const dur = globalThis.claudioPodcast.getDurationSec();
      paintProgress({ fill: $('barFill'), cur: $('curTime'), dur: $('durTime') }, sec, dur);
      pubScrubber.syncAria(sec, dur, fmtTime(sec));
      return;
    }
    if (mode !== 'song' || !audio.duration || !Number.isFinite(audio.duration)) return;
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
audio.addEventListener('waiting', onStall);
audio.addEventListener('stalled', () => { if (audio.readyState < 3) onStall(); });
audio.addEventListener('playing', () => { inStall = false; clearTimeout(stallTimer); });
audio.addEventListener('seeking', () => { seekedAt = Date.now(); });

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
  if (globalThis.claudioPodcast?.isPlaying?.()) {
    globalThis.claudioPodcast.pauseCurrent();
    return;
  }
  wantPlay = true;
  if (!current) return playNext();
  if (audio.paused) {
    if ($('playBtn').dataset.takeover === '1') startHeartbeat(true);
    audio.play().catch(() => {});
  } else {
    wantPlay = false;
    clearTimeout(retryTimer);
    audio.pause();
    stopHeartbeat();
    api('/api/play/stop', { method: 'POST' }).catch(() => {});
  }
});
$('nextBtn').addEventListener('click', () => { wantPlay = true; playNext(); });
function send() {
  const text = $('moodInput').value.trim();
  if (!text) return;
  $('moodInput').value = '';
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

async function renderHistory() {
  const list = $('historyList');
  list.textContent = '';
  let songs = [];
  try { songs = (await api('/api/history')).songs; } catch (error) { setNotice(error.message); }
  $('historyEmpty').classList.toggle('hidden', songs.length > 0);
  for (const song of songs) {
    const li = document.createElement('li');
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = sized(song.cover, 120) || MASCOT;
    img.onerror = () => { img.onerror = null; img.src = MASCOT; };
    const play = document.createElement('button');
    play.className = 'history-play';
    play.type = 'button';
    const t = document.createElement('span');
    t.textContent = song.title;
    const a = document.createElement('span');
    a.className = 'dim';
    a.textContent = song.artist;
    play.append(t, a);
    play.addEventListener('click', () => playFromHistory(song));
    const fav = document.createElement('button');
    fav.type = 'button';
    fav.className = 'icon-btn heart';
    fav.setAttribute('aria-label', '红心');
    fav.innerHTML = '<svg class="ico"><use href="#i-heart"/></svg>';
    paintHeart(fav, Boolean(song.liked));
    fav.addEventListener('click', async () => {
      await toggleFav(song);
      paintHeart(fav, Boolean(song.liked));
      if (current?.id === song.id) { current.liked = song.liked; renderFav(); }
    });
    // 推荐给好友（开了好友才露出来，点了交给 friends.js）
    const rec = document.createElement('button');
    rec.type = 'button';
    rec.className = 'icon-btn rec-btn';
    rec.setAttribute('aria-label', '推荐给好友');
    rec.innerHTML = '<svg class="ico"><use href="#i-share"/></svg>';
    rec.dataset.song = JSON.stringify({ id: song.id, title: song.title, artist: song.artist, cover: song.cover || '' });
    li.append(img, play, fav, rec);
    list.append(li);
  }
}

async function playFromHistory(song) {
  try {
    const level = wanted();
    const info = await api(`/api/song/${song.id}?q=${level}`);
    closeSheet('historyBackdrop');
    wantPlay = true;
    queue.unshift({ ...song, ...info, asked: level, say: '', voice: '' });
    playNext();
  } catch (error) { setNotice(error.message); closeSheet('historyBackdrop'); }
}

// ---- 面板 ----
function openSheet(id) { chatStrip.setOpen(false); $(id).classList.remove('hidden'); immersive.idleHider.refresh(); }
function closeSheet(id) {
  if (id === 'qrBackdrop') clearInterval(qrTimer);
  $(id).classList.add('hidden');
  immersive.idleHider.refresh();
}
for (const id of SHEETS) {
  $(id).addEventListener('click', (event) => {
    if (event.target === $(id) || event.target.closest('[data-close]')) closeSheet(id);
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const open = SHEETS.filter((id) => !$(id).classList.contains('hidden'));
  if (!open.length && !chatStrip.isOpen()) return;
  event.preventDefault();
  open.forEach(closeSheet);
  chatStrip.setOpen(false);
});

$('historyBtn').addEventListener('click', () => { openSheet('historyBackdrop'); renderHistory(); });
$('accountBtn').addEventListener('click', () => {
  $('pairShow').classList.add('hidden');
  $('pairLinkRow').classList.add('hidden');
  openSheet('accountBackdrop');
});

$('pairBtn').addEventListener('click', async () => {
  try {
    const { code } = await api('/api/pair/create', { method: 'POST' });
    $('pairShow').textContent = code;
    $('pairShow').classList.remove('hidden');
    // 同一个配对码的链接版（10 分钟、用一次），发到另一台设备上点开就绑
    $('pairUrl').textContent = `${location.origin}/pair#${code}`;
    $('pairCopy').textContent = '复制链接';
    $('pairLinkRow').classList.remove('hidden');
  } catch (error) { setNotice(error.message); }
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

// 口播频率、本地语气扩展：选了就记在服务端（换设备也算）
$('talkSeg').addEventListener('click', async (event) => {
  const value = event.target.closest('button')?.dataset.value;
  if (!value || value === me.talk) return;
  try { await api('/api/talk', { method: 'POST', body: { level: value } }); } catch (error) { return setNotice(error.message); }
  me.talk = value;
  renderMe();
});
$('adultSeg').addEventListener('click', async (event) => {
  const value = event.target.closest('button')?.dataset.value;
  if (!value || (value === 'on') === Boolean(me.adult)) return;
  try { await api('/api/adult', { method: 'POST', body: { on: value === 'on' } }); } catch (error) { return setNotice(error.message); }
  me.adult = value === 'on';
  renderMe();
});

$('memBtn').addEventListener('click', async () => {
  await api('/api/memory/clear', { method: 'POST' }).catch(() => {});
  me.prefs = [];
  me.notesCount = 0;
  renderMe();
});

$('logoutBtn').addEventListener('click', async () => {
  if (!confirm('这台设备退出后要重新配对才能用，确定吗？')) return;
  audio.pause();
  stopHeartbeat();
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
  startQr();
});

const QR_TEXT = { 801: '用网易云音乐 App 扫码', 802: '已扫码，在手机上点确认', 800: '二维码过期了，关掉重来' };
async function startQr() {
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

load();
