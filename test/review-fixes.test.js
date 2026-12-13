import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { shouldPersistProgress, initPodcasts } from '../web/podcasts.js';
import { shouldPersistDramaProgress, initDrama } from '../web/drama.js';
import { SILENT_MP3 } from '../web/media-unlock.js';

const flush = async () => {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class MiniEvents {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, fn, opts = {}) {
    const set = this._listeners.get(type) || new Set();
    set.add({ fn, once: Boolean(opts?.once) });
    this._listeners.set(type, set);
  }
  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const item of [...set]) if (item.fn === fn) set.delete(item);
  }
  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev?.type;
    const event = typeof ev === 'string'
      ? { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} }
      : { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, target: this, ...ev };
    for (const item of [...(this._listeners.get(type) || [])]) {
      if (item.once) this._listeners.get(type).delete(item);
      item.fn.call(this, event);
    }
    const prop = this[`on${type}`];
    if (typeof prop === 'function') prop.call(this, event);
    return true;
  }
}

class MiniNode extends MiniEvents {
  constructor(tag = 'div', id = '') {
    super();
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.attributes = new Map();
    this.classes = new Set();
    this.children = [];
    this.value = '';
    this.textContent = '';
    this.disabled = false;
    this.hidden = false;
    this.classList = {
      add: (...xs) => xs.forEach((x) => this.classes.add(x)),
      remove: (...xs) => xs.forEach((x) => this.classes.delete(x)),
      contains: (x) => this.classes.has(x),
      toggle: (x, f = !this.classes.has(x)) => (f ? this.classes.add(x) : this.classes.delete(x)),
    };
  }
  get className() { return [...this.classes].join(' '); }
  set className(v) {
    this.classes.clear();
    for (const c of String(v || '').split(/\s+/).filter(Boolean)) this.classes.add(c);
  }
  set innerHTML(v) { this._html = String(v); }
  get innerHTML() { return this._html || ''; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...kids) { this.children.push(...kids); }
  appendChild(kid) { this.children.push(kid); return kid; }
  replaceChildren(...kids) { this.children = kids; }
  remove() {}
  focus() {}
  blur() {}
  click() { this.dispatchEvent('click'); }
  closest(sel) {
    if (sel === 'button' && this.tagName === 'BUTTON') return this;
    return null;
  }
  querySelector(sel) {
    if (sel === 'span') return this.children.find((c) => c.tagName === 'SPAN') || null;
    if (sel === '.pod-chap' || sel === '.drama-scene-btn') return null;
    return this.children[0] || null;
  }
  querySelectorAll(sel) {
    if (sel === 'button') return this.children.filter((c) => c.tagName === 'BUTTON');
    return [];
  }
}

class MiniMedia extends MiniNode {
  constructor(tag = 'audio') {
    super(tag);
    this.paused = true;
    this.ended = false;
    this.readyState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    this.playbackRate = 1;
    this.volume = 1;
    this.muted = false;
    this.playCalls = 0;
    this._src = '';
  }
  set src(v) {
    this._src = String(v || '');
    this.attributes.set('src', this._src);
    this.readyState = 0;
    this.currentTime = 0;
    this.ended = false;
  }
  get src() { return this._src; }
  get currentSrc() { return this._src; }
  removeAttribute(k) {
    super.removeAttribute(k);
    if (k === 'src') this._src = '';
  }
  load() {}
  play() {
    this.playCalls += 1;
    this.paused = false;
    this.dispatchEvent('play');
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent('pause');
  }
}

function withFakeBrowser(fn, { vol = '100', ua = 'Mozilla/5.0' } = {}) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    location: globalThis.location,
    fetch: globalThis.fetch,
    CustomEvent: globalThis.CustomEvent,
    MediaMetadata: globalThis.MediaMetadata,
    Blob: globalThis.Blob,
  };
  const elements = new Map();
  const createdMedia = [];
  const storage = new Map();
  const beacons = [];
  const fetches = [];
  const actionHandlers = {};
  let posState = 'unset';

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, new MiniNode('div', id));
    return elements.get(id);
  };
  const volNode = new MiniNode('input', 'vol');
  volNode.value = String(vol);
  elements.set('vol', volNode);
  elements.set('podcastBtn', new MiniNode('button', 'podcastBtn'));
  elements.set('talkHead', new MiniNode('div', 'talkHead'));
  elements.set('talkBody', new MiniNode('div', 'talkBody'));
  elements.set('dramaBtn', new MiniNode('button', 'dramaBtn'));
  elements.set('dramaCold', new MiniNode('div', 'dramaCold'));
  elements.set('dramaHead', new MiniNode('div', 'dramaHead'));
  elements.set('dramaBody', new MiniNode('div', 'dramaBody'));

  const doc = new MiniEvents();
  doc.body = new MiniNode('body', 'body');
  doc.documentElement = new MiniNode('html', 'html');
  doc.visibilityState = 'visible';
  doc.getElementById = (id) => elements.get(id) || null;
  doc.createElement = (tag) => {
    if (tag === 'audio' || tag === 'video') {
      const m = new MiniMedia(tag);
      createdMedia.push(m);
      return m;
    }
    return new MiniNode(tag);
  };
  doc.createTextNode = (text) => ({ textContent: String(text ?? '') });
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];

  const win = new MiniEvents();
  win.document = doc;
  win.innerWidth = 390;
  win.innerHeight = 844;
  const mediaSession = {
    metadata: null,
    playbackState: 'none',
    setActionHandler(action, handler) { actionHandlers[action] = handler; },
    setPositionState(st) { posState = st; },
  };
  const nav = {
    userAgent: ua,
    platform: 'MacIntel',
    maxTouchPoints: 0,
    mediaSession,
    sendBeacon(url, blob) { beacons.push({ url, blob }); return true; },
  };
  const ls = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({}) });

  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.localStorage = ls;
  globalThis.location = { origin: 'http://localhost:8080', href: 'http://localhost:8080/' };
  globalThis.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
  globalThis.MediaMetadata = class { constructor(init) { Object.assign(this, init); } };
  globalThis.fetch = async (url, init = {}) => {
    fetches.push({ url: String(url), ...init });
    return fetchImpl(String(url), init);
  };

  const api = {
    win, doc, nav, mediaSession, actionHandlers, storage, beacons, fetches, createdMedia, getEl,
    getPosState: () => posState,
    setFetch: (f) => { fetchImpl = f; },
  };
  return Promise.resolve().then(() => fn(api)).finally(() => {
    Object.defineProperty(globalThis, 'navigator', { value: saved.navigator, configurable: true, writable: true });
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.localStorage = saved.localStorage;
    globalThis.location = saved.location;
    globalThis.fetch = saved.fetch;
    globalThis.CustomEvent = saved.CustomEvent;
    globalThis.MediaMetadata = saved.MediaMetadata;
    globalThis.Blob = saved.Blob;
  });
}

// ── 1. 纯函数 + 运行时：未真播时不覆写 0:00、不打回已听完；Media Session 让路清理；音量同步与 isPriming error 守卫 ──
test('审查第 1 条纯函数：shouldPersistProgress / shouldPersistDramaProgress 仅在真播过、拖动跳章或明确完播时允许落盘', () => {
  for (const fn of [shouldPersistProgress, shouldPersistDramaProgress]) {
    assert.equal(fn({ hasItem: false, hasPlayed: true }), false);
    assert.equal(fn({ hasItem: true, hasPlayed: false, hasSeeked: false, finished: false }), false);
    assert.equal(fn({ hasItem: true, hasPlayed: true, hasSeeked: false, finished: false }), true);
    assert.equal(fn({ hasItem: true, hasPlayed: false, hasSeeked: true, finished: false }), true);
    assert.equal(fn({ hasItem: true, hasPlayed: false, hasSeeked: false, finished: true }), true);
  }
});

test('审查第 1 / 5 / 10 条（听讲）：未播不覆盖 0:00 与已听完、让路清空 Media Session、初值音量与 priming error 守卫', async () => {
  await withFakeBrowser(async (env) => {
    const epUnfinished = {
      id: 'ep-1',
      title: '未听完的一期',
      durationSec: 1800,
      audioUrl: '/api/podcasts/ep-1/audio',
      chapters: [{ title: '开场', startSec: 0 }, { title: '核心', startSec: 600 }],
      progress: { positionSec: 900, finished: false, playbackRate: 1, updatedAt: '2026-12-10T10:00:00Z' },
    };
    const epFinished = {
      id: 'ep-2',
      title: '已听完的一期',
      durationSec: 1200,
      audioUrl: '/api/podcasts/ep-2/audio',
      chapters: [{ title: '全章', startSec: 0 }],
      progress: { positionSec: 1200, finished: true, playbackRate: 1, updatedAt: '2026-12-11T10:00:00Z' },
    };
    env.setFetch(async (url) => {
      if (url === '/api/podcasts/ep-1') return { ok: true, status: 200, json: async () => ({ episode: structuredClone(epUnfinished) }) };
      if (url === '/api/podcasts/ep-2') return { ok: true, status: 200, json: async () => ({ episode: structuredClone(epFinished) }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    const pod = initPodcasts({ readOnly: false });
    const [mainAudio, audAudio] = env.createdMedia;
    // 第 10 条：初始音量 40% 应同时落到主音轨和试音音轨
    assert.equal(mainAudio.volume, 0.4);
    assert.equal(audAudio.volume, 0.4);
    pod.controller.setVolume(0.25);
    assert.equal(mainAudio.volume, 0.25);
    assert.equal(audAudio.volume, 0.25);

    // 第 10 条：priming 期间触发 error 必须忽略，不能置出「音频加载出错」
    mainAudio.dataset.priming = '1';
    mainAudio.src = SILENT_MP3;
    mainAudio.dispatchEvent('error');
    assert.equal(pod.controller.getState().hasAudioError, false);
    assert.equal(pod.controller.getState().statusMsg, '');
    delete mainAudio.dataset.priming;

    // 第 1 条（iOS readyState=0）：选中未听完期但没点播放，锁屏/关页/改倍速/切期均不得写 0:00
    await pod.selectEpisode('ep-1', { autoPlay: false });
    assert.equal(mainAudio.readyState, 0);
    assert.equal(mainAudio.currentTime, 0);
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent('visibilitychange');
    env.win.dispatchEvent('pagehide');
    pod.controller.cycleSpeed();
    assert.equal(env.fetches.some((f) => f.url.endsWith('/progress')), false, '未播放前不得 POST 进度');
    assert.equal(env.beacons.length, 0, '未播放前不得 sendBeacon 覆盖进度');
    assert.equal(env.storage.get('claudio-podcast-progress'), undefined, '未播放前不得写 localStorage');

    // 第 1 条（已听完期）：切过来看一眼再切后台/关页，不得抹掉 finished
    await pod.selectEpisode('ep-2', { autoPlay: false });
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent('visibilitychange');
    env.win.dispatchEvent('pagehide');
    assert.equal(env.fetches.some((f) => f.url.endsWith('/progress')), false, '看一眼已听完期不得改写进度');
    assert.equal(env.beacons.length, 0);

    // 用户拖动/跳章（即便 readyState=0）应写 600 且后续 pagehide 也保持 600 不退回 0
    await pod.selectEpisode('ep-1', { autoPlay: false });
    pod.seekTo(600);
    const savedAfterSeek = JSON.parse(env.storage.get('claudio-podcast-progress'))['ep-1'];
    assert.equal(savedAfterSeek.positionSec, 600);
    env.win.dispatchEvent('pagehide');
    const savedAfterHide = JSON.parse(env.storage.get('claudio-podcast-progress'))['ep-1'];
    assert.equal(savedAfterHide.positionSec, 600, 'readyState=0 时 pagehide 应读 currentPlaybackSec 而非 0');

    // 第 5 条：播过后让路给电台（claudio:dj-play）时清掉 Media Session；即使先手动暂停再让路也应清掉
    await pod.playCurrent();
    mainAudio.dispatchEvent('playing');
    assert.equal(env.mediaSession.metadata?.title, '未听完的一期');
    assert.equal(typeof env.actionHandlers.play, 'function');
    pod.pauseCurrent();
    env.win.dispatchEvent(new CustomEvent('claudio:dj-play'));
    assert.equal(env.mediaSession.metadata, null, '让路后应清掉 Media Session 元数据');
    assert.equal(env.mediaSession.playbackState, 'none');
    assert.equal(env.actionHandlers.play, null);
    assert.equal(env.actionHandlers.pause, null);
    assert.equal(env.actionHandlers.seekto, null);
    assert.equal(env.actionHandlers.nexttrack, null);
    assert.equal(env.getPosState(), null);

    // 已经交出 Media Session 后再收到 claudio:dj-play 不得误清电台新装的 Media Session
    env.mediaSession.metadata = { title: '电台新歌' };
    env.win.dispatchEvent(new CustomEvent('claudio:dj-play'));
    assert.equal(env.mediaSession.metadata?.title, '电台新歌');
  }, { vol: '40' });
});

test('审查第 1 / 5 / 10 条（有声剧）：未播不覆盖 0:00 与已听完、让路清空 Media Session、音量含原声与 priming 守卫', async () => {
  await withFakeBrowser(async (env) => {
    const dramaObj = {
      id: 'd-1',
      title: '示例有声剧',
      author: '作者',
      cover: { wideUrl: '/c-wide.jpg', squareUrl: '/c-sq.jpg' },
      trailer: { title: '先导预告', durationSec: 30, landscapeUrl: '/trailer.mp4' },
      chapters: [
        {
          id: 'ch-1', label: '第一章', title: '序幕', status: 'published', durationSec: 1500,
          audioUrl: '/api/dramas/d-1/chapters/ch-1/audio',
          scenes: [{ title: '场一', startSec: 0 }, { title: '场二', startSec: 400 }],
          progress: { positionSec: 700, finished: false, updatedAt: '2026-12-10T10:00:00Z' },
        },
        {
          id: 'ch-2', label: '第二章', title: '尾声', status: 'published', durationSec: 1000,
          audioUrl: '/api/dramas/d-1/chapters/ch-2/audio',
          scenes: [{ title: '尾声', startSec: 0 }],
          progress: { positionSec: 1000, finished: true, updatedAt: '2026-12-11T10:00:00Z' },
        },
      ],
      characters: [],
      resume: { chapterId: 'ch-1', hasProgress: true, positionSec: 700 },
    };
    env.setFetch(async (url) => {
      if (url === '/api/dramas') return { ok: true, status: 200, json: async () => ({ dramas: [{ id: 'd-1', title: dramaObj.title }] }) };
      if (url === '/api/dramas/d-1') return { ok: true, status: 200, json: async () => ({ drama: structuredClone(dramaObj) }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    const drama = initDrama({ standalone: false });
    const [mainAudio, voiceAudio] = env.createdMedia;
    // 第 10 条：初始音量 30% 落到主音轨和角色原声音轨
    assert.equal(mainAudio.volume, 0.3);
    assert.equal(voiceAudio.volume, 0.3);
    drama.controller.setVolume(0.5);
    assert.equal(mainAudio.volume, 0.5);
    assert.equal(voiceAudio.volume, 0.5);

    // 第 10 条：priming error 守卫
    mainAudio.dataset.priming = '1';
    mainAudio.src = SILENT_MP3;
    mainAudio.dispatchEvent('error');
    assert.equal(drama.controller.getState().hasAudioError, false);
    delete mainAudio.dataset.priming;

    // 第 1 条：激活载入 ch-1（readyState=0，未播），切后台/关页/倍速/切去 ch-2 都不写 0:00
    await drama.activate();
    // 第 10 条：激活渲染出的预告片 <video> 也继承当前音量（0.5）
    const trailerVideo = env.createdMedia.find((m) => m.tagName === 'VIDEO');
    if (trailerVideo) assert.equal(trailerVideo.volume, 0.5);
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent('visibilitychange');
    env.win.dispatchEvent('pagehide');
    drama.controller.cycleSpeed();
    await drama.selectChapter('ch-2', { autoPlay: false });
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent('visibilitychange');
    env.win.dispatchEvent('pagehide');
    assert.equal(env.fetches.some((f) => f.url.endsWith('/progress')), false, '未播过任何章节时不得 POST 进度');
    assert.equal(env.beacons.length, 0);
    assert.equal(env.storage.get('claudio-drama-progress'), undefined);

    // 第 5 条：播过后让路给电台，清掉 Media Session
    await drama.selectChapter('ch-1', { autoPlay: true });
    mainAudio.dispatchEvent('playing');
    assert.match(env.mediaSession.metadata?.title || '', /第一章/);
    env.win.dispatchEvent(new CustomEvent('claudio:dj-play'));
    assert.equal(env.mediaSession.metadata, null);
    assert.equal(env.mediaSession.playbackState, 'none');
    assert.equal(env.actionHandlers.play, null);
    assert.equal(env.actionHandlers.seekto, null);
  }, { vol: '30' });
});

// ── 2. 公用版 VM 测试：覆盖第 2 / 4 / 7 / 8 / 10 条 ──
function createPublicHarness({ ua = 'Mozilla/5.0', stored = {} } = {}) {
  const src = readFileSync(new URL('../web/public.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/^export function /gm, 'function ');

  const mediaUnlockSrc = readFileSync(new URL('../web/media-unlock.js', import.meta.url), 'utf8')
    .replace(/^export /gm, '');
  const settingsModelSrc = readFileSync(new URL('../web/settings-model.js', import.meta.url), 'utf8')
    .replace(/^export /gm, '');

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, new MiniNode('div', id));
    return elements.get(id);
  };
  for (const id of [
    'loading', 'gate', 'app', 'notice', 'moodInput', 'starterChips', 'quotaTag', 'meName',
    'ncmState', 'ncmBtn', 'devState', 'pairBtn', 'bindTip', 'memState', 'talkSeg', 'adultGroup',
    'adultTitle', 'adultSeg', 'gateMsg', 'gateApply', 'dramaBtn', 'pairForm', 'pairCode', 'wechatGo',
    'bdA', 'bdB', 'nowQuality', 'nowState', 'nowTitle', 'nowMeta', 'stream', 'lyricLine', 'lyricBox',
    'djLine', 'djSay', 'chat', 'chatLog', 'chatToggle', 'fullscreenBtn', 'playBtn', 'nextBtn',
    'sendBtn', 'favBtn', 'vol', 'chatSeg', 'chatMode', 'chatModeExit', 'driveListen',
    'barFill', 'curTime', 'durTime', 'connState', 'bar', 'barBubble',
    'accountBackdrop', 'qrBackdrop', 'accountBtn', 'accountResult', 'pairShow', 'pairLinkRow',
    'pairUrl', 'pairCopy', 'publicThemeSeg', 'memBtn', 'logoutBtn', 'qrImg', 'qrMsg',
  ]) getEl(id);

  // 为 talkSeg / adultSeg / chatSeg 放入真实按钮
  for (const val of ['chatty', 'normal', 'quiet', 'off']) {
    const b = new MiniNode('button');
    b.dataset.value = val;
    getEl('talkSeg').append(b);
  }
  for (const val of ['off', 'on']) {
    const b = new MiniNode('button');
    b.dataset.value = val;
    getEl('adultSeg').append(b);
  }
  for (const val of ['on', 'off']) {
    const b = new MiniNode('button');
    b.dataset.value = val;
    getEl('chatSeg').append(b);
  }
  const bindSpan = new MiniNode('span');
  getEl('bindTip').append(bindSpan);
  getEl('accountBackdrop').classList.add('hidden');
  getEl('qrBackdrop').classList.add('hidden');

  const audios = [];
  const storage = new Map(Object.entries(stored));
  const sessStorage = new Map();
  const calls = [];
  const routes = [];
  const dispatched = [];

  class PubAudio extends MiniMedia {
    constructor() {
      super('audio');
      audios.push(this);
    }
  }

  const doc = new MiniEvents();
  doc.body = new MiniNode('body', 'body');
  doc.documentElement = new MiniNode('html', 'html');
  doc.getElementById = getEl;
  doc.createElement = (tag) => (tag === 'audio' ? new PubAudio() : new MiniNode(tag));
  doc.querySelector = (sel) => (sel === 'meta[name="claudio-boot"]' ? {} : null);
  doc.querySelectorAll = () => [];

  const win = new MiniEvents();
  const origDispatch = win.dispatchEvent.bind(win);
  win.dispatchEvent = (ev) => {
    dispatched.push({ type: typeof ev === 'string' ? ev : ev?.type, detail: ev?.detail });
    return origDispatch(ev);
  };
  win.document = doc;

  const timers = new Set();
  const trackTimeout = (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); id.unref?.(); timers.add(id); return id; };
  const trackInterval = (fn, ms) => { const id = setInterval(fn, ms); id.unref?.(); timers.add(id); return id; };
  const untrackTimer = (id) => { clearTimeout(id); clearInterval(id); timers.delete(id); };

  const isIosUa = /iP(hone|ad|od)/.test(ua);
  const ctx = vm.createContext({
    window: win,
    document: doc,
    Audio: PubAudio,
    URL,
    URLSearchParams,
    AbortSignal,
    setTimeout: trackTimeout,
    clearTimeout: untrackTimer,
    setInterval: trackInterval,
    clearInterval: untrackTimer,
    requestAnimationFrame: (fn) => trackTimeout(fn, 0),
    performance: { now: () => Date.now() },
    confirm: () => true,
    location: { origin: 'http://localhost:8080', href: 'http://localhost:8080/', pathname: '/', hash: '' },
    history: { replaceState() {} },
    navigator: { userAgent: ua, platform: isIosUa ? 'iPhone' : 'MacIntel', maxTouchPoints: isIosUa ? 5 : 0 },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: {
      getItem: (k) => (sessStorage.has(k) ? sessStorage.get(k) : null),
      setItem: (k, v) => sessStorage.set(k, String(v)),
      removeItem: (k) => sessStorage.delete(k),
    },
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    claudioMode: { mode: 'public', features: { chatMode: true, podcasts: true, notebook: true } },
    fetch: async (url, init = {}) => {
      const call = { url: String(url), method: init.method || 'GET', body: init.body };
      calls.push(call);
      const idx = routes.findIndex((r) => (typeof r.match === 'function' ? r.match(call) : call.url.startsWith(r.match)));
      if (idx >= 0) {
        const [{ handle }] = routes.splice(idx, 1);
        return typeof handle === 'function' ? handle(call) : handle;
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ ok: true }),
        blob: async () => new Blob(['voice']),
      };
    },
    // 桩依赖（与 ui.js / lyrics.js / side.js 同签名的轻量壳）
    parseLrc: () => null,
    createLyricView: () => ({ render() {}, setTime() {}, recenter() {}, destroy() {} }),
    startLyricClock: () => ({ refresh() {}, stop() {} }),
    LYRIC_LEAD: 0,
    createCovers: () => ({ paintThumbs() {}, setBackdrop() {} }),
    createChatStrip: () => ({ add() {}, setOpen() {}, isOpen: () => false }),
    wireImmersive: () => ({ idleHider: { refresh() {} } }),
    MASCOT: '/mascot.png',
    fmtTime: () => '0:00',
    paintProgress: () => {},
    paintHeart: () => {},
    onEnter: () => {},
    createSayCard: () => () => {},
    attachScrubber: () => ({ isScrubbing: () => false, syncAria() {} }),
    createQualityMenu: () => ({ paint() {} }),
    isLevel: (v) => ['standard', 'exhigh', 'lossless'].includes(v),
    minLevel: (a) => a,
    rank: () => 1,
    stepDown: (v) => v,
    initSide: () => ({ refresh() {} }),
    console: { warn() {}, error() {}, log() {} },
  });
  ctx.URL.createObjectURL = () => 'blob:fake-voice';
  ctx.URL.revokeObjectURL = () => {};

  const helpers = `
    const { isPriming, unlockOnFirstGesture, SILENT_MP3 } = (() => { ${mediaUnlockSrc}\nreturn { isPriming, unlockOnFirstGesture, SILENT_MP3 }; })();
    const { mergeFreshAccount, createHomePatchQueue } = (() => { ${settingsModelSrc}\nreturn { mergeFreshAccount, createHomePatchQueue }; })();
  `;
  const hooks = `
    globalThis.__pub = {
      startPublic, enterApp, ask, speakReply, enterChat, load,
      get audio() { return audio; },
      get talk() { return talk; },
      get me() { return me; },
      setMe(v) { me = v; },
      get wantPlay() { return wantPlay; },
      get queue() { return queue; },
    };
  `;
  new vm.Script(`${helpers}\n${src}\n${hooks}`, { filename: 'public.vm.js' }).runInContext(ctx, { timeout: 2000 });
  return {
    ctx, win, doc, getEl, audios, calls, dispatched,
    pub: ctx.__pub,
    route(match, handle) { routes.push({ match, handle }); },
  };
}

function jsonResp(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => data,
  };
}

test('审查第 2 / 4 条（公用版）：在途回话语音与首轮 ask("") 被让路或点暂停作废，不得双路叠音或抢播', async () => {
  const h = createPublicHarness();
  h.pub.setMe({ name: '测试', bound: true, canAsk: true, remaining: 20, devices: 1, maxDevices: 3, talk: 'normal' });

  // 1. 首轮空队列点播放触发 ask('')，在途时 claudioMusic.isPlaying 为 true；切去听讲让路后迟到歌不得抢播
  const chatD1 = deferred();
  h.route('/api/chat', chatD1.promise);
  h.getEl('playBtn').click();
  await flush();
  assert.equal(h.pub.wantPlay, true);
  assert.equal(h.ctx.claudioMusic.isPlaying(), true, '首轮 ask("") 在途时应视为在响');

  // 切去听讲让路
  h.win.dispatchEvent(new h.ctx.CustomEvent('claudio:podcast-play', { detail: { id: 'ep1' } }));
  await flush();
  assert.equal(h.pub.wantPlay, false);
  assert.equal(h.ctx.claudioMusic.isPlaying(), false);

  chatD1.resolve(jsonResp({
    songs: [{ id: 's1', title: '迟到的歌', artist: '歌手', direct: 'http://cdn/s1.mp3' }],
    say: '',
  }));
  await flush();
  assert.equal(h.pub.audio.playCalls, 0, '让路后迟到的 ask("") 不得调用 playNext() 抢播');
  assert.equal(h.pub.queue.length, 1, '迟到的歌可留在队列里备下次播');

  // 2. 清空队列再测第 4 条：首轮 ask('') 在途时用户自己再点一次 #playBtn 应能取消 wantPlay
  h.pub.queue.length = 0;
  const chatD2 = deferred();
  h.route('/api/chat', chatD2.promise);
  h.getEl('playBtn').click();
  await flush();
  assert.equal(h.ctx.claudioMusic.isPlaying(), true);
  h.getEl('playBtn').click();
  await flush();
  assert.equal(h.pub.wantPlay, false, '首轮 ask("") 在途时再点播放键应取消起播');
  assert.equal(h.ctx.claudioMusic.isPlaying(), false);
  chatD2.resolve(jsonResp({ songs: [{ id: 's2', title: '取消后的歌', artist: '歌手', direct: 'http://cdn/s2.mp3' }] }));
  await flush();
  assert.equal(h.pub.audio.playCalls, 0);

  // 3. 聊天回话语音在途时切去有声剧：replySeq 递增作废，语音返回后 talk.play() 不得出声
  h.pub.enterChat();
  const voiceD = deferred();
  h.route('/api/voice/v-slow', voiceD.promise);
  const speakP = h.pub.speakReply({ voice: 'v-slow' });
  await flush();
  h.win.dispatchEvent(new h.ctx.CustomEvent('claudio:drama-play', { detail: { dramaId: 'd1', chapterId: 'c1' } }));
  await flush();
  voiceD.resolve({
    ok: true,
    status: 200,
    headers: { get: () => null },
    blob: async () => new Blob(['audio']),
  });
  await speakP;
  assert.equal(h.pub.talk.playCalls, 0, '让路后迟到的回话语音不得调用 talk.play()');
  assert.equal(h.pub.audio.playCalls, 0);
});

test('审查第 7 / 8 / 10 条（公用版）：/api/me?fresh=1 迟到不覆盖口播档、登出与 401 停长音频、换号藏有声剧、音量同步与 iOS 解锁', async () => {
  const h = createPublicHarness({ ua: 'Mozilla/5.0 (Macintosh)', stored: { dj_vol: '35' } });
  const podVols = [];
  let podPaused = 0;
  let dramaPaused = 0;
  let dramaClosed = 0;
  let currentTab = 'drama';
  h.ctx.claudioPodcast = {
    pauseCurrent: () => { podPaused += 1; },
    close: () => {},
    controller: { setVolume: (v) => podVols.push(v) },
  };
  h.ctx.claudioDrama = {
    pauseCurrent: () => { dramaPaused += 1; },
    stopTrailer: () => {},
    close: () => { dramaClosed += 1; },
    controller: { setVolume: () => {} },
  };
  h.ctx.claudioShell = {
    getTab: () => currentTab,
    setTab: (t) => { currentTab = t; h.doc.body.dataset.tab = t; },
    syncBackLabel: () => {},
  };

  // 第 10 条：公用版启动恢复 dj_vol=35 时应同步音量（随后再触发 input 也同步）
  assert.equal(Number(h.getEl('vol').value), 35);
  h.getEl('vol').dispatchEvent('input');
  assert.equal(podVols.at(-1), 0.35);

  // 第 8 条：有 drama 权限登录露出 #dramaBtn，再换无 drama 权限账号时隐藏 #dramaBtn 并把 drama 页切回 music
  h.pub.startPublic({
    auth: 'ok',
    me: { name: 'A', drama: true, bound: true, canAsk: true, remaining: 20, devices: 1, maxDevices: 3, talk: 'normal' },
  });
  await flush();
  assert.equal(h.getEl('dramaBtn').classList.contains('hidden'), false);

  // 第 7 条：打开设置发起慢 /api/me?fresh=1，期间把口播改成 quiet，迟到 fresh 不得刷回 normal
  const freshD = deferred();
  h.route('/api/me?fresh=1', freshD.promise);
  h.route('/api/talk', jsonResp({ ok: true, talk: 'quiet' }));
  h.getEl('accountBtn').click();
  await flush();
  const quietBtn = h.getEl('talkSeg').children.find((b) => b.dataset.value === 'quiet');
  h.getEl('talkSeg').dispatchEvent({ type: 'click', target: quietBtn });
  await flush();
  assert.equal(h.pub.me.talk, 'quiet');

  freshD.resolve(jsonResp({ name: 'A', drama: true, bound: true, canAsk: true, remaining: 19, devices: 1, maxDevices: 3, talk: 'normal' }));
  await flush();
  assert.equal(h.pub.me.talk, 'quiet', '/api/me?fresh=1 迟到不得覆盖刚改过的口播档');
  assert.equal(h.pub.me.remaining, 19, '未修改的字段照常更新');

  // 第 8 条：登出必须派发 claudio:sound-elsewhere 并暂停听讲 / 有声剧
  h.route('/api/logout', jsonResp({ ok: true }));
  h.route('/api/me', jsonResp({ error: 'invalid' }, 401));
  h.route('/api/claim', jsonResp({ status: 'none' }));
  h.getEl('logoutBtn').click();
  await flush();
  assert.ok(h.dispatched.some((e) => e.type === 'claudio:sound-elsewhere'), '退出设备应派发 claudio:sound-elsewhere');
  assert.ok(podPaused >= 1, '退出设备应暂停听讲');
  assert.ok(dramaPaused >= 1, '退出设备应暂停有声剧');

  // 换绑无 drama 权限账号：#dramaBtn 藏起来、tab 从 drama 切回 music
  currentTab = 'drama';
  h.doc.body.dataset.tab = 'drama';
  h.pub.setMe({ name: 'B', drama: false, bound: true, canAsk: true, remaining: 20, devices: 1, maxDevices: 3, talk: 'normal' });
  await h.pub.enterApp();
  assert.equal(h.getEl('dramaBtn').classList.contains('hidden'), true, '无有声剧权限账号应隐藏 #dramaBtn');
  assert.equal(currentTab, 'music', '停在有声剧页换无权限账号应切回音乐页');
  assert.ok(dramaClosed >= 1);

  // 第 10 条：iOS 公用版主 <audio> 走 unlockOnFirstGesture，静音解锁触发的 playing/ended/error 被 isPriming 拦下
  const ios = createPublicHarness({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
  ios.doc.dispatchEvent('touchend');
  await flush();
  assert.equal(ios.pub.audio.playCalls, 1, 'iOS 首次手势应预解锁公用版主 <audio>');
  // 正在 priming 时触发 playing / ended / error 均不误触发播放态或 playNext
  ios.pub.audio.dataset.priming = '1';
  ios.pub.audio.src = SILENT_MP3;
  const callsBefore = ios.calls.length;
  ios.pub.audio.dispatchEvent('playing');
  ios.pub.audio.dispatchEvent('ended');
  ios.pub.audio.dispatchEvent('error');
  assert.equal(ios.doc.body.classList.contains('playing'), false, 'priming 触发的 playing 不得标为播放中');
  assert.equal(ios.calls.length, callsBefore, 'priming 触发的 ended/error 不得发起 /api/chat 或切歌');
});
