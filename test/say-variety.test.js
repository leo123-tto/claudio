import test from 'node:test';
import assert from 'node:assert/strict';
import { closingDue, createAnglePicker, freshUserLines, greetingAllowed, recentSayShapes } from '../server/say-variety.js';

const CLOSING = '今天就到这儿。灯我帮你留着，晚安。';
const at = (h, m) => new Date(2026, 10, 29, h, m).getTime();

test('结束语一晚只说一次：说了要睡之后的头一段带，之后不带（实测一晚连念 5 遍）', () => {
  const scene = { key: 'sleep', declared: { at: new Date(at(23, 40)).toISOString() } };
  assert.equal(closingDue({ scene, messages: [], closing: CLOSING, chat: true }), true);
  // 后台节目不带（提前备好、还没进对话记录，靠记录判断会连着两期都带）
  assert.equal(closingDue({ scene, messages: [], closing: CLOSING }), false);
  const said = [{ role: 'claudio', content: `今天辛苦了。${CLOSING}`, at: at(23, 41) }];
  assert.equal(closingDue({ scene, messages: said, closing: CLOSING, chat: true }), false);
  // 头一段没念也不再追着要
  assert.equal(closingDue({ scene, messages: [{ role: 'claudio', content: '快睡吧。', at: at(23, 41) }], closing: CLOSING, chat: true }), false);
  // 前一晚道过别不算
  const yesterday = [{ role: 'claudio', content: CLOSING, at: at(23, 0) - 86400_000 }];
  assert.equal(closingDue({ scene, messages: yesterday, closing: CLOSING, chat: true }), true);
  assert.equal(closingDue({ scene: { key: 'late' }, messages: [], closing: CLOSING, chat: true }), false);
  assert.equal(closingDue({ sleep: { remainingMin: 4 }, scene: { key: 'late' }, closing: CLOSING }), true);
});

test('听众的话只给最近两小时，回过的标出来', () => {
  const now = at(23, 52);
  const lines = freshUserLines([
    { role: 'user', content: '上周的测试话', at: now - 7 * 86400_000 },
    { role: 'user', content: '晚上好，今天有点累', at: at(23, 40) },
    { role: 'claudio', content: '辛苦了。', at: at(23, 40) },
    { role: 'user', content: '这首好听', at: at(23, 50) },
  ], { now });
  assert.deepEqual(lines, ['晚上好，今天有点累（已经回过）', '这首好听']);
  assert.deepEqual(freshUserLines([{ role: 'user', content: 'hello', at: now - 60_000 }, { role: 'claudio', content: '嗯', at: now }], { now, skipAnswered: true }), []);
});

test('只有一轮的头一段或换了时段档才问好', () => {
  const tierOf = (d) => (d.getHours() >= 23 ? 'late' : 'night');
  assert.equal(greetingAllowed([], { now: at(23, 0) }), true);
  // 缓冲一口气备两期：第二期备的时候第一期还没开声、不在对话记录里，也不算头一段
  assert.equal(greetingAllowed([], { now: at(23, 0), held: ['第一期的口播'] }), false);
  const recent = [{ role: 'claudio', content: 'x', at: at(23, 30) }];
  assert.equal(greetingAllowed(recent, { now: at(23, 40), tierOf, currentTier: 'late' }), false);
  assert.equal(greetingAllowed(recent, { now: at(23, 30) + 31 * 60_000, tierOf, currentTier: 'late' }), true);
  const before = [{ role: 'claudio', content: 'x', at: at(22, 50) }];
  assert.equal(greetingAllowed(before, { now: at(23, 5), tierOf, currentTier: 'late' }), true);
});

test('说法角度每段换，最近两个不重复；安静场景只用三种', () => {
  let i = 0;
  const picker = createAnglePicker({ rng: () => ((i += 0.37) % 1) });
  const seq = Array.from({ length: 8 }, () => picker.next());
  for (let k = 2; k < seq.length; k += 1) {
    assert.ok(!seq.slice(k - 2, k).includes(seq[k]), `第 ${k} 段 ${seq[k]} 和前两段重复`);
  }
  const quiet = createAnglePicker({ rng: () => 0.5 });
  const quietSeq = Array.from({ length: 6 }, () => quiet.next({ sceneKey: 'sleep' }));
  assert.ok(quietSeq.every((key) => ['song', 'moment', 'stance'].includes(key)));
  assert.ok(!createAnglePicker({ rng: () => 0.99 }).next({ single: true }).includes('link'));
});

test('最近口播给开头和结尾，结束语重复能看出来', () => {
  const shapes = recentSayShapes([`今天辛苦了，你还在。这首放完就收。${CLOSING}`, '一句话']);
  assert.deepEqual(shapes, ['- 开头「今天辛苦了」… 结尾「灯我帮你留着，晚安」', '- 「一句话」']);
});
