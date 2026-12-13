import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SLEEP_CHOICES,
  SLEEP_STORE_KEY,
  resolveActiveSource,
  endOptionLabel,
  buildSleepOptions,
  computeSleepBadge,
  parseStoredSleep,
  serializeStoredSleep,
  initSleep,
} from '../web/sleep.js';
import {
  resolveDriveTarget,
  shouldSyncServerDrive,
  buildDriveView,
  initDrive,
} from '../web/drive.js';

function fakeNode(id = '', tag = 'div') {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  let children = [];
  const node = {
    id,
    tagName: tag.toUpperCase(),
    dataset: {},
    textContent: '',
    title: '',
    value: '',
    style: {},
    classList: {
      add: (...xs) => xs.forEach((x) => classes.add(x)),
      remove: (...xs) => xs.forEach((x) => classes.delete(x)),
      contains: (x) => classes.has(x),
      toggle: (x, f = !classes.has(x)) => (f ? classes.add(x) : classes.delete(x)),
    },
    set className(v) {
      classes.clear();
      for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get className() { return [...classes].join(' '); },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const list = listeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, extra = {}) {
      const ev = { type, target: node, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      return ev;
    },
    click() { return node.dispatch('click'); },
    focus() {},
    blur() {},
    replaceChildren(...els) { children = els; },
    get children() { return children; },
    querySelector(sel) {
      if (sel === '.sleep-opt.selected') return children.find((c) => c.classList.contains('selected')) || null;
      if (sel === '.sleep-opt') return children[0] || null;
      return null;
    },
  };
  return node;
}

function fakeWin() {
  const listeners = new Map();
  const fetches = [];
  return {
    fetches,
    fetch(url, init) {
      fetches.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return Promise.resolve({ ok: true });
    },
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const list = listeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit(type, detail) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type, detail });
    },
  };
}

function fakeDoc(els) {
  const body = fakeNode('body', 'body');
  const listeners = new Map();
  return {
    body,
    visibilityState: 'visible',
    activeElement: null,
    getElementById: (id) => els[id] || null,
    createElement: (tag) => fakeNode('', tag),
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const list = listeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit(type, extra = {}) {
      const ev = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      return ev;
    },
  };
}

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('规则 5 纯函数：正在响的那一路优先于当前页，没在响时回落当前页', () => {
  assert.equal(resolveActiveSource({ tab: 'talk', musicPlaying: true }), 'music');
  assert.equal(resolveActiveSource({ tab: 'music', talkPlaying: true }), 'talk');
  assert.equal(resolveActiveSource({ tab: 'music', dramaPlaying: true }), 'drama');
  assert.equal(resolveActiveSource({ tab: 'talk' }), 'talk');
  assert.equal(resolveActiveSource({ tab: 'drama' }), 'drama');
  assert.equal(resolveActiveSource({ tab: 'music' }), 'music');
  assert.equal(resolveDriveTarget({ tab: 'drama', musicPlaying: true }), 'music');
});

test('睡眠抽屉选项与徽标：按正在响的那一路切换结束项，红点 ● 代表到结束', () => {
  assert.deepEqual(SLEEP_CHOICES, [15, 30, 45, 60]);
  assert.equal(endOptionLabel('music'), '放完这首');
  assert.equal(endOptionLabel('talk'), '本期结束');
  assert.equal(endOptionLabel('drama'), '本章结束');

  const opts30 = buildSleepOptions({ mode: 'timer', preset: 30 }, 'talk');
  assert.equal(opts30.length, 6);
  assert.deepEqual(opts30.map((o) => o.label), ['15 分钟', '30 分钟', '45 分钟', '60 分钟', '本期结束', '关闭定时']);
  assert.equal(opts30[1].selected, true);
  assert.equal(opts30[4].selected, false);
  assert.equal(opts30[5].selected, false);

  const optsEnd = buildSleepOptions({ mode: 'end' }, 'drama');
  assert.equal(optsEnd[4].label, '本章结束');
  assert.equal(optsEnd[4].selected, true);

  const now = 1_000_000;
  assert.deepEqual(computeSleepBadge({ mode: 'off' }, 'music', now), {
    active: false, badge: '', remainingMin: null, msLeft: null, title: '睡眠定时', standaloneText: '定时',
  });
  const bMin = computeSleepBadge({ mode: 'timer', endAt: now + 18 * 60_000 + 5000 }, 'music', now);
  assert.equal(bMin.active, true);
  assert.equal(bMin.badge, '19');
  assert.equal(bMin.remainingMin, 19);
  const bEnd = computeSleepBadge({ mode: 'end' }, 'talk', now);
  assert.equal(bEnd.active, true);
  assert.equal(bEnd.badge, '●');
  assert.equal(bEnd.msLeft, Infinity);
  assert.equal(bEnd.title, '睡眠定时 · 本期结束');
});

test('睡眠定时持久化：支持新版 JSON 与旧版时间戳兼容，过期自动忽略', () => {
  const now = 1_700_000_000_000;
  const raw = serializeStoredSleep({ mode: 'timer', endAt: now + 600_000, preset: 30 });
  assert.deepEqual(parseStoredSleep(raw, now), { mode: 'timer', endAt: now + 600_000, preset: 30 });
  assert.deepEqual(parseStoredSleep(String(now + 600_000), now), { mode: 'timer', endAt: now + 600_000, preset: null });
  assert.equal(parseStoredSleep(String(now - 5000), now), null);
  assert.equal(serializeStoredSleep({ mode: 'end' }), null);
});

test('驾驶模式视图与 /api/drive 同步规则：只在接管音乐时显示「跟 Vera 说」并上报服务端', () => {
  assert.equal(shouldSyncServerDrive({ on: true, target: 'music', driveSync: true }), true);
  assert.equal(shouldSyncServerDrive({ on: true, target: 'talk', driveSync: true }), false);
  assert.equal(shouldSyncServerDrive({ on: true, target: 'drama', driveSync: true }), false);
  assert.equal(shouldSyncServerDrive({ on: false, target: 'music', driveSync: true }), false);

  const vm = buildDriveView({ target: 'music', music: { kicker: 'BESTie', title: 'LOVE OPTIONS', playing: true, liked: true } });
  assert.equal(vm.kicker, 'BESTie');
  assert.equal(vm.title, 'LOVE OPTIONS');
  assert.equal(vm.showMic, true);
  assert.equal(vm.liked, true);
  assert.equal(vm.playLabel, '暂停');

  const vt = buildDriveView({ target: 'talk', talk: { kicker: '听讲 · 它到底在学什么', title: '答错了，机器怎么知道该改哪儿', playing: true } });
  assert.equal(vt.kicker, '听讲 · 它到底在学什么');
  assert.equal(vt.title, '答错了，机器怎么知道该改哪儿');
  assert.equal(vt.showMic, false);

  const vd = buildDriveView({ target: 'drama', drama: { kicker: '示例有声剧 · 第一章', title: '序幕', playing: false } });
  assert.equal(vd.kicker, '示例有声剧 · 第一章');
  assert.equal(vd.title, '序幕');
  assert.equal(vd.showMic, false);
  assert.equal(vd.playLabel, '播放');
});

test('initDrive：在听讲页开驾驶但音乐在响 → 接管音乐且返回「‹ 听讲」；在音乐页开驾驶但听讲在响 → 接管听讲且不报 /api/drive', () => {
  const els = {};
  for (const id of [
    'drive', 'driveExit', 'driveTitle', 'driveArtist', 'driveStatus', 'driveQuality',
    'driveFav', 'driveBack15', 'drivePlay', 'driveNext', 'driveFwd30',
    'driveMic', 'driveMicText', 'driveType', 'driveInput', 'driveBtn',
    'nowTitle', 'nowMeta', 'nowQuality', 'favBtn', 'playBtn', 'nextBtn', 'voiceBtn', 'moodInput', 'sendBtn', 'nowState', 'notice',
  ]) els[id] = fakeNode(id);
  els.drive.classList.add('hidden');
  els.driveType.classList.add('hidden');
  els.nowQuality.classList.add('hidden');

  const doc = fakeDoc(els);
  const win = fakeWin();
  let tab = 'talk';
  const calls = [];
  let musicPlaying = true;
  let talkPlaying = false;
  let dramaPlaying = false;

  const prevShell = globalThis.claudioShell;
  let backSynced = 0;
  globalThis.claudioShell = {
    getTab: () => tab,
    syncBackLabel: () => { backSynced += 1; },
  };

  const music = {
    isPlaying: () => musicPlaying,
    toggle: () => { musicPlaying = !musicPlaying; calls.push('music:toggle'); },
    next: () => calls.push('music:next'),
    favorite: () => calls.push('music:fav'),
    getState: () => ({ playing: musicPlaying, title: 'LOVE OPTIONS', kicker: 'BESTie', liked: false }),
  };
  const podcast = {
    isPlaying: () => talkPlaying,
    controller: {
      toggle: () => { talkPlaying = !talkPlaying; calls.push('talk:toggle'); },
      skipBy: (d) => calls.push(`talk:skip:${d}`),
      getState: () => ({ playing: talkPlaying, kicker: '听讲 · 它到底在学什么', title: '答错了，机器怎么知道该改哪儿' }),
    },
  };
  const drama = {
    isPlaying: () => dramaPlaying,
    controller: {
      toggle: () => { dramaPlaying = !dramaPlaying; calls.push('drama:toggle'); },
      skipBy: (d) => calls.push(`drama:skip:${d}`),
      getState: () => ({ playing: dramaPlaying, kicker: '示例有声剧 · 第一章', title: '序幕' }),
    },
  };

  try {
    const drv = initDrive({
      features: { drive: true, driveSync: true },
      doc,
      win,
      getTab: () => tab,
      getMusic: () => music,
      getPodcast: () => podcast,
      getDrama: () => drama,
    });

    // 1. 在听讲页、音乐在响：点驾驶 → 接管音乐、同步返回标签、报 /api/drive {on:true}
    els.driveBtn.click();
    assert.equal(drv.isOn(), true);
    assert.equal(drv.getTarget(), 'music');
    assert.equal(backSynced, 1);
    assert.equal(els.drive.dataset.target, 'music');
    assert.equal(els.drive.dataset.playing, 'true');
    assert.equal(els.driveArtist.textContent, 'BESTie');
    assert.equal(els.driveTitle.textContent, 'LOVE OPTIONS');
    assert.deepEqual(win.fetches, [{ url: '/api/drive', body: { on: true } }]);

    els.driveFav.click();
    els.driveNext.click();
    els.drivePlay.click();
    assert.deepEqual(calls, ['music:fav', 'music:next', 'music:toggle']);
    assert.equal(els.drive.dataset.playing, 'false');

    // 退出驾驶 → 报 /api/drive {on:false}
    els.driveExit.click();
    assert.equal(drv.isOn(), false);
    assert.deepEqual(win.fetches, [
      { url: '/api/drive', body: { on: true } },
      { url: '/api/drive', body: { on: false } },
    ]);

    // 2. 在音乐页、听讲在响：开驾驶 → 接管听讲、不报 /api/drive、三键走 -15 / toggle / +30
    tab = 'music';
    musicPlaying = false;
    talkPlaying = true;
    win.fetches.length = 0;
    calls.length = 0;

    els.driveBtn.click();
    assert.equal(drv.getTarget(), 'talk');
    assert.equal(els.drive.dataset.target, 'talk');
    assert.equal(els.drive.dataset.playing, 'true');
    assert.equal(els.driveArtist.textContent, '听讲 · 它到底在学什么');
    assert.equal(els.driveTitle.textContent, '答错了，机器怎么知道该改哪儿');
    assert.equal(win.fetches.length, 0, '接管听讲时不上报 /api/drive');

    els.driveBack15.click();
    els.driveFwd30.click();
    els.drivePlay.click(); // 暂停听讲：target 仍锁定 talk，不跳回音乐页
    assert.deepEqual(calls, ['talk:skip:-15', 'talk:skip:30', 'talk:toggle']);
    assert.equal(drv.getTarget(), 'talk');
    assert.equal(els.drive.dataset.playing, 'false');

    // Esc 退出，仍不上报 /api/drive
    doc.emit('keydown', { key: 'Escape' });
    assert.equal(drv.isOn(), false);
    assert.equal(win.fetches.length, 0);

    // 3. 在有声剧页、无在响：回落当前页（有声剧）
    tab = 'drama';
    musicPlaying = false;
    talkPlaying = false;
    dramaPlaying = false;
    calls.length = 0;
    els.driveBtn.click();
    assert.equal(drv.getTarget(), 'drama');
    assert.equal(els.driveArtist.textContent, '示例有声剧 · 第一章');
    assert.equal(els.driveTitle.textContent, '序幕');
    els.driveBack15.click();
    els.driveFwd30.click();
    assert.deepEqual(calls, ['drama:skip:-15', 'drama:skip:30']);
    drv.set(false);

    // 4. 驾驶中途从音乐切到听讲：先前报过 /api/drive {on:true}，切过去后自动补报 {on:false}
    tab = 'music';
    musicPlaying = true;
    talkPlaying = false;
    win.fetches.length = 0;
    els.driveBtn.click();
    assert.equal(drv.getTarget(), 'music');
    assert.deepEqual(win.fetches, [{ url: '/api/drive', body: { on: true } }]);
    musicPlaying = false;
    talkPlaying = true;
    win.emit('claudio:podcast-play', { id: 'ep1' });
    assert.equal(drv.getTarget(), 'talk');
    assert.deepEqual(win.fetches, [
      { url: '/api/drive', body: { on: true } },
      { url: '/api/drive', body: { on: false } },
    ]);
    drv.set(false);
    assert.equal(win.fetches.length, 2, '已切到听讲并关闭过服务端驾驶，退出时不再重复发 /api/drive');
  } finally {
    globalThis.claudioShell = prevShell;
  }
});

test('initSleep：统一抽屉跟着正在响的那一路走，中途切路保留剩余时间并自动切换结束语义', () => {
  const els = {
    sleepBtn: fakeNode('sleepBtn', 'button'),
    sleepBadge: fakeNode('sleepBadge', 'span'),
    sleepBackdrop: fakeNode('sleepBackdrop', 'div'),
    sleepVeil: fakeNode('sleepVeil', 'button'),
    sleepOpts: fakeNode('sleepOpts', 'div'),
  };
  els.sleepBackdrop.classList.add('hidden');
  const doc = fakeDoc(els);
  const win = fakeWin();
  const storage = fakeStorage();

  let nowMs = 1_700_000_000_000;
  let tab = 'music';
  let musicPlaying = true;
  let talkPlaying = false;
  let dramaPlaying = false;
  const log = [];

  const music = {
    isPlaying: () => musicPlaying,
    setAfterTrack: (v) => log.push(`music:afterTrack:${v}`),
    setSleepCinema: (ms) => log.push(`music:cinema:${ms === null ? 'null' : ms === Infinity ? 'inf' : Math.round(ms / 60_000)}`),
    sleepStop: () => { musicPlaying = false; log.push('music:sleepStop'); sleep.clear(); },
    sleepDormant: () => log.push('music:dormant'),
    setStatus: (t) => log.push(`music:status:${t}`),
    onSleepDrawerToggle: () => {},
  };
  const podcast = {
    isPlaying: () => talkPlaying,
    controller: {
      pause: () => { talkPlaying = false; log.push('talk:pause'); },
      setStatus: (t) => log.push(`talk:status:${t}`),
    },
  };
  const drama = {
    isPlaying: () => dramaPlaying,
    controller: {
      pause: () => { dramaPlaying = false; log.push('drama:pause'); },
      setStatus: (t) => log.push(`drama:status:${t}`),
    },
  };

  const sleep = initSleep({
    mode: 'personal',
    doc,
    win,
    now: () => nowMs,
    storage,
    getTab: () => tab,
    getMusic: () => music,
    getPodcast: () => podcast,
    getDrama: () => drama,
  });

  try {
    // 1. 音乐在响时打开抽屉 → 6 项含「放完这首」，点 30 分钟
    els.sleepBtn.click();
    assert.equal(els.sleepBackdrop.classList.contains('hidden'), false);
    assert.deepEqual(els.sleepOpts.children.map((c) => c.textContent), ['15 分钟', '30 分钟', '45 分钟', '60 分钟', '放完这首', '关闭定时']);
    els.sleepOpts.children[1].click(); // 30 分钟
    assert.equal(els.sleepBackdrop.classList.contains('hidden'), true);
    assert.equal(els.sleepBadge.textContent, '30');
    assert.ok(storage.getItem(SLEEP_STORE_KEY), '倒计时已写入 localStorage');

    // 2. 过 10 分钟后改听听讲（切到听讲在响）→ 定时跟过去、剩余 20 分钟不变、抽屉结束项变为「本期结束」
    nowMs += 10 * 60_000;
    musicPlaying = false;
    talkPlaying = true;
    win.emit('claudio:podcast-play', { id: 'ep1' });
    assert.equal(els.sleepBadge.textContent, '20');

    els.sleepBtn.click();
    assert.equal(els.sleepOpts.children[1].classList.contains('selected'), true, '30 分钟仍标红选中');
    assert.equal(els.sleepOpts.children[4].textContent, '本期结束');
    doc.emit('keydown', { key: 'Escape' });
    assert.equal(els.sleepBackdrop.classList.contains('hidden'), true);

    // 3. 到点（再过 20 分钟）→ 停的是正在响的听讲，不调用 music:sleepStop，个人版补发 /api/sleep（dormant）
    log.length = 0;
    nowMs += 20 * 60_000;
    assert.equal(sleep.checkDue(), true);
    assert.equal(talkPlaying, false);
    assert.ok(log.includes('talk:pause'));
    assert.ok(log.includes('music:dormant'));
    assert.equal(log.includes('music:sleepStop'), false);
    assert.equal(els.sleepBadge.textContent, '');

    // 4. 设「放完这首」→ 徽标变 ●、电台 afterTrack=true；中途切到有声剧 → 自动变「本章结束」、电台 afterTrack=false
    musicPlaying = true;
    talkPlaying = false;
    dramaPlaying = false;
    log.length = 0;
    els.sleepBtn.click();
    els.sleepOpts.children[4].click(); // 放完这首
    assert.equal(els.sleepBadge.textContent, '●');
    assert.ok(log.includes('music:afterTrack:true'));
    assert.ok(log.includes('music:cinema:inf'));

    musicPlaying = false;
    dramaPlaying = true;
    log.length = 0;
    win.emit('claudio:drama-play', { dramaId: 'd1', chapterId: 'ch01' });
    assert.equal(els.sleepBadge.textContent, '●');
    assert.equal(els.sleepBtn.title, '睡眠定时 · 本章结束');
    assert.ok(log.includes('music:afterTrack:false'));

    // 有声剧本章播完 → 触发收尾并清定时
    log.length = 0;
    assert.equal(sleep.onSourceEnded('drama'), true);
    assert.equal(els.sleepBadge.textContent, '');
    assert.ok(log.includes('drama:status:本章已播完，晚安'));
    assert.ok(log.includes('music:dormant'));
  } finally {
    sleep.destroy();
  }

  // 5. 公用版：倒计时与「放完这首」均不发个人版 /api/sleep（不调用 sleepDormant），到点停音乐或听讲
  const pubLog = [];
  let pubMusicOn = true;
  const pubSleep = initSleep({
    mode: 'public',
    doc,
    win,
    now: () => nowMs,
    storage: fakeStorage(),
    getTab: () => 'music',
    getMusic: () => ({
      isPlaying: () => pubMusicOn,
      setAfterTrack: (v) => pubLog.push(`after:${v}`),
      setSleepCinema: () => {},
      sleepStop: (ms) => { pubMusicOn = false; pubLog.push(`stop:${ms ?? 'default'}`); pubSleep.clear(); },
      sleepDormant: () => pubLog.push('dormant'),
      setStatus: () => {},
      onSleepDrawerToggle: () => {},
    }),
  });
  try {
    pubSleep.armEnd();
    assert.ok(pubLog.includes('after:true'));
    pubSleep.onSourceEnded('music');
    assert.ok(pubLog.includes('stop:300'));
    assert.equal(pubLog.includes('dormant'), false, '公用版不发个人版 /api/sleep');
  } finally {
    pubSleep.destroy();
  }
});

test('第 5 段契约检查：单套睡眠抽屉、无双套定时、驾驶模式双键组权重与 play 图标独立于 body.playing', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
  const podcastsJs = readFileSync(new URL('../web/podcasts.js', import.meta.url), 'utf8');
  const podcastsCss = readFileSync(new URL('../web/podcasts.css', import.meta.url), 'utf8');
  const dramaJs = readFileSync(new URL('../web/drama.js', import.meta.url), 'utf8');
  const shellJs = readFileSync(new URL('../web/shell.js', import.meta.url), 'utf8');

  // 统一睡眠抽屉存在；听讲与有声剧不再各自维护睡眠定时器或菜单
  assert.match(html, /id="sleepBackdrop"[\s\S]*?id="sleepOpts"/);
  assert.doesNotMatch(podcastsJs, /armPodSleep|clearPodSleep|checkPodSleepOnTick/);
  assert.doesNotMatch(dramaJs, /toggleSleepMenu|armSleepEndOfChapter|paintStandaloneSleepButton/);
  assert.doesNotMatch(podcastsCss, /\.pod-sleep-menu/);
  assert.match(shellJs, /\.sleep-backdrop:not\(\.hidden\)/);

  // 驾驶模式：上方小字 #driveArtist 在 #driveTitle 之前，五键含 -15 / +30，play 图标不绑定 body.playing
  const driveSection = html.match(/<section class="drive[\s\S]*?<\/section>/)?.[0] || '';
  assert.ok(driveSection.indexOf('id="driveArtist"') < driveSection.indexOf('id="driveTitle"'), '上方小字须在大字之上');
  assert.match(driveSection, /id="driveBack15"/);
  assert.match(driveSection, /id="driveFwd30"/);
  assert.match(driveSection, /跟 Vera 说/);
  assert.doesNotMatch(css, /body\.playing \.drive-key\.play/);
  assert.match(css, /\.drive\[data-playing="true"\] \.drive-key\.play \.ico-pause/);

  const driveKeyIdx = css.indexOf('.drive-key {');
  const hideLongDriveIdx = css.indexOf('.drive[data-target="music"] .drive-long-ctl { display: none; }');
  assert.ok(driveKeyIdx > 0 && hideLongDriveIdx > driveKeyIdx, '隐藏驾驶长音频键的规则须在 .drive-key 之后');
});

test('只听剧独立模式（body.mode-drama-only）暂停时打开睡眠定时仍识别为有声剧', () => {
  const els = {
    sleepBtn: fakeNode('sleepBtn', 'button'),
    sleepBadge: fakeNode('sleepBadge', 'span'),
    sleepBackdrop: fakeNode('sleepBackdrop', 'div'),
    sleepVeil: fakeNode('sleepVeil', 'button'),
    sleepOpts: fakeNode('sleepOpts', 'div'),
    dramaSleepBtn: fakeNode('dramaSleepBtn', 'button'),
  };
  els.sleepBackdrop.classList.add('hidden');
  const doc = fakeDoc(els);
  doc.body.classList.add('mode-drama-only');
  const win = fakeWin();
  const storage = fakeStorage();
  const log = [];
  const prevShell = globalThis.claudioShell;
  globalThis.claudioShell = null;

  const music = {
    isPlaying: () => false,
    setStatus: (t) => log.push(`music:${t}`),
  };
  const drama = {
    isPlaying: () => false,
    controller: {
      pause: () => log.push('drama:pause'),
      setStatus: (t) => log.push(`drama:${t}`),
    },
  };

  const sleep = initSleep({
    mode: 'public',
    doc,
    win,
    now: () => 1_700_000_000_000,
    storage,
    getMusic: () => music,
    getDrama: () => drama,
  });
  try {
    assert.equal(sleep.getState().activeSource, 'drama');
    sleep.open();
    assert.equal(els.sleepOpts.children[4].textContent, '本章结束', '抽屉结束项应为「本章结束」而非「放完这首」');
    els.sleepOpts.children[4].click();
    assert.equal(els.dramaSleepBtn.textContent, '本章完');
    assert.ok(log.includes('drama:本章结束后暂停'), '状态提示应发给有声剧而非电台');
    assert.equal(log.some((s) => s.startsWith('music:')), false);
  } finally {
    sleep.destroy();
    globalThis.claudioShell = prevShell;
  }
});
