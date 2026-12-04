import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initViewport, SHORT_QUERY } from '../web/viewport.js';
import { createLyricView } from '../web/lyrics.js';

const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');

// 一个只认宽高 / 宽高比的小型媒体查询求值器：够验证 iPhone Duo 各姿态落在哪一态
function matches(query, w, h) {
  return query.split(',').some((part) => part.trim().split(/\s+and\s+/).every((cond) => {
    const m = cond.match(/^\((min|max)-(width|height|aspect-ratio):\s*([\d.]+)(?:px|\/(\d+))?\)$/);
    if (!m) return false;
    const [, dir, prop, a, b] = m;
    const value = prop === 'width' ? w : prop === 'height' ? h : w / h;
    const limit = prop === 'aspect-ratio' ? Number(a) / Number(b) : Number(a);
    return dir === 'min' ? value >= limit : value <= limit;
  }));
}
const queryNear = (marker) => {
  const at = css.indexOf(marker);
  assert.ok(at > 0, `styles.css 里找不到 ${marker}`);
  return css.slice(css.indexOf('@media', at), css.indexOf('{', css.indexOf('@media', at))).replace('@media', '').trim();
};

const VIEWS = {
  closedPortrait: [382, 580], closedLandscape: [594, 368], openLandscape: [951, 585], openPortrait: [669, 867], split: [385, 571],
  phone: [390, 844], tablet: [820, 1180], desktop: [2560, 1440],
};

test('五种 Duo 视口各落进对应的一态，普通手机 / 平板 / 大屏不误入', () => {
  const closedPortrait = queryNear('/* ① 合上竖屏');
  const closedLandscape = queryNear('/* ② 合上横屏');
  const openLandscape = queryNear('/* ③ 展开横屏');
  const openPortrait = queryNear('/* ④ 展开竖屏');
  const hit = (q, name) => matches(q, ...VIEWS[name]);
  assert.ok(hit(closedPortrait, 'closedPortrait') && hit(closedPortrait, 'split'));
  assert.ok(!hit(closedPortrait, 'closedLandscape') && !hit(closedPortrait, 'openLandscape') && !hit(closedPortrait, 'phone'));
  assert.ok(hit(closedLandscape, 'closedLandscape') && !hit(closedLandscape, 'openLandscape') && !hit(closedLandscape, 'closedPortrait'));
  assert.ok(hit(openLandscape, 'openLandscape') && !hit(openLandscape, 'closedLandscape') && !hit(openLandscape, 'desktop'));
  assert.ok(hit(openPortrait, 'openPortrait') && hit(openPortrait, 'tablet') && !hit(openPortrait, 'phone') && !hit(openPortrait, 'openLandscape'));
});

test('合上横屏 594 宽进得了双栏（原来差 6px 进不去）', () => {
  const wide = queryNear('/* ── 宽窗：左边封面 + 控制');
  assert.ok(matches(wide, 594, 368));
  assert.ok(!matches(wide, 382, 580) && !matches(wide, 669, 867));
});

test('矮屏对话入口只在合上两态出现，展开两态不出现', () => {
  assert.ok(matches(SHORT_QUERY, 382, 580) && matches(SHORT_QUERY, 385, 571) && matches(SHORT_QUERY, 594, 368));
  assert.ok(!matches(SHORT_QUERY, 951, 585) && !matches(SHORT_QUERY, 669, 867) && !matches(SHORT_QUERY, 390, 844));
});

function fakeDom({ short }) {
  const listeners = {};
  const node = () => { const cls = new Set(); const attrs = {}; const on = {};
    return { classList: { add: (c) => cls.add(c), contains: (c) => cls.has(c), toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)) },
      setAttribute: (k, v) => { attrs[k] = v; }, attrs, on, addEventListener: (e, f) => { on[e] = f; }, click() { on.click?.(); } }; };
  const els = { chatPeek: node(), chatToggle: node(), chat: node(), sayCard: node() };
  const query = { matches: short, addEventListener: (e, f) => { listeners[e] = f; } };
  return { els, listeners, query, doc: { getElementById: (id) => els[id] }, win: { matchMedia: () => query } };
}

test('矮屏里口播小卡默认收成一行；进矮屏时再收一次；气泡键点的是原来的对话开关', () => {
  const d = fakeDom({ short: true });
  let toggled = 0;
  d.els.chatToggle.on.click = () => { toggled += 1; };
  globalThis.MutationObserver ??= class { observe() {} };
  initViewport(d.doc, d.win);
  assert.ok(d.els.sayCard.classList.contains('folded'));
  assert.equal(d.els.sayCard.attrs['aria-expanded'], 'false');
  d.els.chatPeek.click();
  assert.equal(toggled, 1);

  const tall = fakeDom({ short: false });
  initViewport(tall.doc, tall.win);
  assert.ok(!tall.els.sayCard.classList.contains('folded'));
  tall.query.matches = true; tall.listeners.change();
  assert.ok(tall.els.sayCard.classList.contains('folded'));
});

test('歌词尺寸变化后 250ms 补一次居中，销毁后不再补', async () => {
  const resize = new EventTarget();
  let observed = null;
  const view = Object.assign(resize, { ResizeObserver: class { constructor(fn) { observed = fn; } observe() {} disconnect() {} }, visualViewport: new EventTarget() });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', defaultView: view });
  let heights = 0;
  const host = { ownerDocument: doc, dataset: {}, style: {}, children: [], classList: { add() {}, toggle() {}, contains: () => false },
    get clientHeight() { heights += 1; return 300; }, replaceChildren() {}, querySelector: () => null };
  doc.createElement = () => ({ ownerDocument: doc, dataset: {}, style: {}, children: [], classList: { add() {}, toggle() {}, contains: () => false }, replaceChildren() {}, clientHeight: 300, offsetHeight: 40, offsetTop: 0 });
  const lyric = createLyricView(host, {});
  lyric.render([{ t: 1, text: '一' }, { t: 2, text: '二' }]);
  const before = heights;
  view.visualViewport.dispatchEvent(new Event('resize'));
  const afterEvent = heights;
  assert.ok(afterEvent > before, '尺寸变了先居中一次');
  await new Promise((r) => setTimeout(r, 320));
  assert.ok(heights > afterEvent, '停下 250ms 后再补一次');
  const settled = heights;
  view.visualViewport.dispatchEvent(new Event('resize'));
  lyric.destroy();
  await new Promise((r) => setTimeout(r, 320));
  assert.ok(heights <= settled + 2, '销毁后不再补');
  assert.equal(typeof observed, 'function');
});
