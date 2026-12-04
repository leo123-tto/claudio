// 自动节目口播第二步：角度、长短、套话 / 重复检查、歌曲卡。都是纯逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANGLE_KEYS, availableAngles, buildSayPrompt, createAngleMemory, pickAngle, pickLength, planCard, recentActions,
  repeatedPhrases, sayProblem, similarity, songCard,
} from '../server/say-plan.js';

const rich = { prev: { title: '上一首' }, weather: '小雨 12°C', actions: ['他刚才给《某歌》点了喜欢'], song: { bridgeFrom: '从某位歌手接过来' } };

test('8 个角度；按手里的材料开放：没有上一首不承接、没有动作不呼应、没有天气不说体感、没有思路不牵线', () => {
  assert.equal(ANGLE_KEYS.length, 8);
  assert.deepEqual(availableAngles({ material: rich }).sort(), [...ANGLE_KEYS].sort());
  const bare = availableAngles({ material: { song: {} } });
  for (const key of ['handoff', 'behavior', 'weather', 'bridge']) assert.ok(!bare.includes(key), key);
  // 安静场景不砍成 3 个：只去掉亮立场和跨界牵线
  assert.deepEqual(availableAngles({ sceneKey: 'work', material: rich }).sort(), ['behavior', 'detail', 'handoff', 'minimal', 'picture', 'weather']);
});

test('最近 4 段用过的角度不选；全用过就选最久没用的', () => {
  const recent = ['detail', 'stance', 'picture', 'minimal'];
  for (let i = 0; i < 20; i += 1) {
    const key = pickAngle({ material: rich, recent, rng: () => i / 20 });
    assert.ok(!recent.includes(key), key);
  }
  // 材料少（只剩 4 个能用）而且都用过：选最久没用的那个
  assert.equal(pickAngle({ material: { song: {} }, recent: ['detail', 'stance', 'picture', 'minimal'].reverse() }), 'minimal');
});

test('角度记录存盘，重启不清零', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-angles-')), 'say-angles.json');
  createAngleMemory(file).push('detail');
  createAngleMemory(file).push('nope');
  createAngleMemory(file).push('picture');
  assert.deepEqual(createAngleMemory(file).recent(), ['detail', 'picture']);
});

test('长短三档：极简留白一定短；上班、深夜不出长段；傍晚、周末才可能长', () => {
  assert.equal(pickLength({ angle: 'minimal', rng: () => 0.99 }), 'short');
  for (let i = 0; i < 100; i += 1) assert.notEqual(pickLength({ sceneKey: 'work', toneKey: 'work', rng: () => i / 100 }), 'long');
  for (let i = 0; i < 100; i += 1) assert.notEqual(pickLength({ toneKey: 'late', rng: () => i / 100 }), 'long');
  assert.equal(pickLength({ toneKey: 'evening', rng: () => 0.99 }), 'long');
  assert.equal(pickLength({ toneKey: 'day', weekend: true, rng: () => 0.99 }), 'long');
  assert.equal(pickLength({ toneKey: 'day', rng: () => 0.99 }), 'mid');
});

test('最近几段反复出现的说法挑出来（歌名歌手不算），留最长的', () => {
  const says = ['先把人声放远一点，陪你工作。', '午后把人声放远一点，听《某歌》。', '《某歌》挺好，人声放远一点。'];
  const found = repeatedPhrases(says, { exclude: ['某歌'] });
  assert.ok(found.includes('人声放远一点'), found.join('|'));
  assert.ok(!found.some((gram) => gram.includes('某歌')));
  assert.ok(!found.includes('放远一点'));
});

test('写完检查：套话、和最近一段太像、提了不放的歌、长短离谱都要重写；专辑名不算别的歌', () => {
  assert.match(sayProblem('这首不抢注意力。'), /不抢注意力/);
  assert.match(sayProblem('一首歌。', { avoid: ['一首歌'] }), /一首歌/);
  assert.match(sayProblem('窗外下着小雨，甲乐队这首《候选甲》来了。', { recentSays: ['窗外下着小雨，甲乐队这首《候选甲》来了！'] }), /太像/);
  assert.match(sayProblem('听《别的歌》。', { allowedTitles: ['候选甲'] }), /不放的《别的歌》/);
  assert.equal(sayProblem('《候选甲》收在《某张专辑》里。', { allowedTitles: ['候选甲', '某张专辑'] }), '');
  assert.match(sayProblem('好。', { length: { min: 35, max: 60 } }), /长度/);
  assert.equal(sayProblem('[pause] <whisper>甲乐队这首《候选甲》，2017 年的。</whisper>', { allowedTitles: ['候选甲'], length: { min: 12, max: 30 } }), '');
  assert.match(sayProblem(''), /空/);
  assert.ok(similarity('完全不同的一句话', '另外一段内容') < 0.3);
});

test('歌曲卡只写拿到的事实；选歌思路标明不算事实', () => {
  const card = songCard({ title: '候选甲', artist: '甲乐队', year: 2017, genre: '流行-粤语流行', bridgeFrom: '从某位歌手接过来' });
  assert.match(card, /《候选甲》— 甲乐队\n发行：2017 年\n曲风 \/ 语种：流行-粤语流行/);
  assert.doesNotMatch(card, /专辑|时长/);
  assert.match(card, /选它的思路（选歌时随手写的，不算事实/);
  assert.doesNotMatch(songCard({ title: '同名', artist: 'A', album: '同名' }), /专辑/);
});

test('他刚才：只说 30 分钟内真发生的，垫场歌不算', () => {
  const now = Date.parse('2026-12-04T10:00:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const events = [
    { type: 'skip', at: at(50), song: { title: '太早' }, listenedSec: 3 },
    { type: 'skip', at: at(8), song: { title: '甲' }, listenedSec: 5 },
    { type: 'skip', at: at(5), song: { title: '垫场' }, listenedSec: 4, source: 'filler' },
    { type: 'skip', at: at(3), song: { title: '乙' }, listenedSec: 9 },
    { type: 'favorite', at: at(1), song: { title: '丙' } },
  ];
  const lines = recentActions(events, { now, ignore: (e) => e.source === 'filler' });
  assert.deepEqual(lines, ['他刚才很快切掉了 《甲》、《乙》', '他刚才给《丙》点了喜欢']);
});

test('指令卡是唯一管角度、长短、问好、收尾的地方；提示词不带选歌规则', () => {
  const card = planCard({ angle: 'picture', length: 'short', greet: false, closing: '晚安。' });
  assert.match(card, /切入角度：微型画面/);
  assert.match(card, /一句，12–30 字/);
  assert.match(card, /不问好/);
  assert.match(card, /一字不改：「晚安。」/);
  assert.match(planCard({ angle: 'detail', length: 'mid', drive: true }), /20 字以内/);
  const prompt = buildSayPrompt({ persona: '你是 Vera。', song: { title: '候选甲', artist: '甲乐队' }, prev: { title: '上一首', artist: '乙' }, card, retryNote: '用了「慢慢听」这个说法' });
  assert.match(prompt, /## 刚才放的（上一首）\n《上一首》— 乙/);
  assert.match(prompt, /## 重写\n上一版的问题：用了「慢慢听」这个说法/);
  assert.doesNotMatch(prompt, /桥接|发现位必须|候选池/);
  assert.ok(prompt.indexOf('你是 Vera') < prompt.indexOf('## 这一首'));
});
