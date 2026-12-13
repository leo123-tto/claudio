import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TAB_LABELS, normalizeTab, tabLabel, initShell } from '../web/shell.js';

function fakeNode(id = '') {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  return {
    id,
    dataset: {},
    textContent: '',
    style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
    classList: {
      add: (...xs) => xs.forEach((x) => classes.add(x)),
      remove: (...xs) => xs.forEach((x) => classes.delete(x)),
      contains: (x) => classes.has(x),
      toggle: (x, f = !classes.has(x)) => (f ? classes.add(x) : classes.delete(x)),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn();
    },
    getBoundingClientRect: () => ({ bottom: 52 }),
  };
}

test('顶栏三入口规范化与文案', () => {
  assert.deepEqual(TAB_LABELS, { music: '音乐', talk: '听讲', drama: '有声剧' });
  assert.equal(normalizeTab('talk'), 'talk');
  assert.equal(normalizeTab('drama'), 'drama');
  assert.equal(normalizeTab('weird'), 'music');
  assert.equal(tabLabel('music'), '音乐');
  assert.equal(tabLabel('talk'), '听讲');
  assert.equal(tabLabel('drama'), '有声剧');
});

test('initShell 维护三入口当前态、互斥收起与二级页返回文案', () => {
  const musicTabBtn = fakeNode('musicTabBtn');
  const podcastBtn = fakeNode('podcastBtn');
  const dramaBtn = fakeNode('dramaBtn');
  const historyBtn = fakeNode('historyBtn');
  const topbar = fakeNode('topbar');
  const body = fakeNode('body');
  const documentElement = fakeNode('html');
  const backLabel = fakeNode('backLabel');
  const backBtn = fakeNode('backBtn');
  const sheet = {
    querySelectorAll: (sel) => (sel === '[data-back-label]' ? [backLabel] : []),
    querySelector: (sel) => (sel === '.back-btn' ? backBtn : null),
  };
  const els = { musicTabBtn, podcastBtn, dramaBtn, historyBtn };
  const doc = {
    body,
    documentElement,
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => (sel === '.topbar' ? topbar : null),
  };

  let podClosed = 0;
  let dramaClosed = 0;
  let musicLibToggled = 0;
  let podListOpened = 0;
  let dramaCatalogOpened = 0;
  const prevPod = globalThis.claudioPodcast;
  const prevDrama = globalThis.claudioDrama;
  const prevMusicLib = globalThis.claudioMusicLib;
  globalThis.claudioPodcast = { close: () => { podClosed += 1; }, openList: () => { podListOpened += 1; } };
  globalThis.claudioDrama = { close: () => { dramaClosed += 1; }, openCatalog: () => { dramaCatalogOpened += 1; } };
  globalThis.claudioMusicLib = { toggle: () => { musicLibToggled += 1; } };

  try {
    const shell = initShell({ doc, win: {} });
    assert.equal(shell.getTab(), 'music');
    assert.equal(musicTabBtn.getAttribute('aria-current'), 'page');
    assert.equal(podcastBtn.getAttribute('aria-current'), 'false');
    assert.equal(dramaBtn.getAttribute('aria-current'), 'false');
    assert.equal(documentElement.style.props['--topbar-bottom'], '52px');

    // 目录键按当前页打开对应目录
    historyBtn.click();
    assert.equal(musicLibToggled, 1);
    assert.equal(podListOpened, 0);
    assert.equal(dramaCatalogOpened, 0);

    podcastBtn.click();
    assert.equal(shell.getTab(), 'talk');
    assert.equal(podcastBtn.getAttribute('aria-current'), 'page');
    assert.equal(musicTabBtn.getAttribute('aria-current'), 'false');
    assert.equal(dramaClosed, 1);

    historyBtn.click();
    assert.equal(podListOpened, 1);

    shell.syncBackLabel(sheet);
    assert.equal(backLabel.textContent, '听讲');
    assert.equal(backBtn.getAttribute('aria-label'), '返回听讲');

    dramaBtn.click();
    assert.equal(shell.getTab(), 'drama');
    assert.equal(dramaBtn.getAttribute('aria-current'), 'page');
    assert.equal(podClosed, 1);

    historyBtn.click();
    assert.equal(dramaCatalogOpened, 1);

    musicTabBtn.click();
    assert.equal(shell.getTab(), 'music');
    assert.equal(musicTabBtn.getAttribute('aria-current'), 'page');
    assert.equal(podClosed, 2);
    assert.equal(dramaClosed, 2);

    shell.onPanelOpen('talk');
    assert.equal(shell.getTab(), 'talk');
    shell.onPanelClose('talk');
    assert.equal(shell.getTab(), 'music');
  } finally {
    globalThis.claudioPodcast = prevPod;
    globalThis.claudioDrama = prevDrama;
    globalThis.claudioMusicLib = prevMusicLib;
  }
});

test('index.html 外壳契约：顶栏三入口 + 目录与设置、无停止键、工具行三键、二级页统一返回', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="stopBtn"/, '不再有停止键');
  assert.doesNotMatch(html, /id="liveTag"/, '顶栏不再有 LIVE/OFFLINE 标签');
  assert.doesNotMatch(html, /id="friendsBtn"/, '顶栏不再单独放好友键');
  assert.doesNotMatch(html, /<use href="#i-close"\/>/, '二级页不再使用 × 关闭键');

  const topbar = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)?.[1] || '';
  assert.match(topbar, /id="musicTabBtn"[^>]*aria-current="page"/);
  assert.match(topbar, /id="podcastBtn"[^>]*data-cap="podcasts"/);
  assert.match(topbar, /id="dramaBtn"[^>]*data-cap="drama"/);
  assert.match(topbar, /id="historyBtn"/);
  assert.match(topbar, /id="settingsBtn"/);
  assert.match(topbar, /id="accountBtn"/);
  assert.doesNotMatch(topbar, /id="driveBtn"|id="fullscreenBtn"|id="lanePill"|id="chatMode"|id="quotaTag"/);

  const subRow = html.match(/<div class="sub-row">([\s\S]*?)<\/div>\s*<\/section>/)?.[1] || '';
  assert.match(subRow, /id="airplayBtn"/);
  assert.match(subRow, /id="driveBtn"/);
  assert.match(subRow, /id="sleepBtn"/);

  const panePills = html.match(/<div class="pane-pills">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(panePills, /id="lyricMoodPane"/);
  assert.match(panePills, /id="lyricStylePane"/);
  assert.match(panePills, /id="fullscreenBtn"/);

  const stageHead = html.match(/<div class="stage-head">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(stageHead, /data-cap="notebook"/);
  assert.doesNotMatch(stageHead, /id="podcastBtn"|id="dramaBtn"/);

  const composerWrap = html.match(/<div class="composer-wrap">([\s\S]*?)<\/div>\s*<aside/)?.[1] || '';
  assert.match(composerWrap, /id="chatMode"/);

  const accountSheet = html.match(/id="accountBackdrop"([\s\S]*?)id="musicLibBackdrop"/)?.[1] || '';
  assert.match(accountSheet, /id="quotaTag"/);

  // 第 3 段：旧历史弹层与独立好友弹层已合并进音乐目录，不再存在
  assert.doesNotMatch(html, /id="historyBackdrop"/, '不再保留旧历史弹层');
  assert.doesNotMatch(html, /id="friendsBackdrop"/, '不再保留独立好友弹层');
  assert.match(html, /id="musicLibBackdrop"[\s\S]*?id="musicLibBack"[\s\S]*?id="friendsRoot"/);
});

test('统一播放器播控键互斥契约：音乐页与长音频页（听讲/有声剧）两组键位互不泄漏，且不被 .btn-skip 盖掉', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');

  const mainRow = html.match(/<div class="main-row">([\s\S]*?)<\/div>/)?.[1] || '';
  const buttons = [...mainRow.matchAll(/<button\s+([^>]+)>/g)].map((m) => {
    const attrs = m[1];
    const id = attrs.match(/id="([^"]+)"/)?.[1] || '';
    const cls = (attrs.match(/class="([^"]+)"/)?.[1] || '').split(/\s+/).filter(Boolean);
    return { id, cls };
  });

  const musicIds = buttons.filter((b) => b.cls.includes('music-ctl')).map((b) => b.id);
  const longIds = buttons.filter((b) => b.cls.includes('long-ctl')).map((b) => b.id);
  assert.deepEqual(musicIds, ['dislikeBtn', 'prevBtn', 'nextBtn', 'favBtn']);
  assert.deepEqual(longIds, ['speedBtn', 'skipBackBtn', 'skipFwdBtn', 'nextSectionBtn']);
  // 没有任何按钮同时挂 music-ctl 和 long-ctl
  assert.equal(buttons.some((b) => b.cls.includes('music-ctl') && b.cls.includes('long-ctl')), false);
  assert.equal(buttons.some((b) => b.id === 'playBtn'), true);

  // 关键回归检查：隐藏 .long-ctl 的规则必须在 .btn-skip 和 .btn-side 之后，避免同权重 display:grid 覆盖
  const btnSideIdx = css.indexOf('.btn-side {');
  const btnSkipIdx = css.indexOf('.btn-skip {');
  const hideLongIdx = css.indexOf('body:not(.tab-talk):not(.tab-drama) .long-ctl { display: none !important; }');
  const hideMusicIdx = css.indexOf('body:is(.tab-talk, .tab-drama) .music-ctl { display: none !important; }');
  const showLongIdx = css.indexOf('body:is(.tab-talk, .tab-drama) .long-ctl { display: grid; }');
  assert.ok(btnSideIdx > 0 && btnSkipIdx > 0);
  assert.ok(hideLongIdx > btnSkipIdx && hideLongIdx > btnSideIdx, '隐藏 .long-ctl 须在 .btn-skip / .btn-side 之后');
  assert.ok(hideMusicIdx > btnSkipIdx && showLongIdx > btnSkipIdx);

  // 按钮不许被 flex 挤成窄条
  const btnSkipBlock = css.slice(btnSkipIdx, css.indexOf('}', btnSkipIdx) + 1);
  const btnPlayIdx = css.indexOf('.btn-play {');
  const btnPlayBlock = css.slice(btnPlayIdx, css.indexOf('}', btnPlayIdx) + 1);
  assert.match(btnSkipBlock, /flex:\s*none/);
  assert.match(btnPlayBlock, /flex:\s*none/);

  // 1440px 宽屏下，drama-cold 不应串扰 tab-talk 布局，talk-empty 不应串扰 tab-drama 布局
  assert.doesNotMatch(css, /:is\(\.tab-talk,\s*\.tab-drama\):not\(\.talk-empty\):not\(\.drama-cold\)/);
});
