import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pickTaste, STATES } from '../web/taste-view.js';
import { tagFeedback } from '../web/toast.js';
import { pickFeedbackTags } from '../server/private-recs.js';

const tag = (dim, word, { effective, evidence = 5, override = 'auto', auto = effective ?? 0 } = {}) => ({ tag: `${dim}:${word}`, word, auto, evidence, override, effective });

test('口味卡：最偏爱取有效分最高的 4 枚，最不爱先放屏蔽的再放最低分的 3 枚，没证据的不上榜', () => {
  const data = { ok: true, dims: {
    vocal: { name: '人声编曲', tags: [tag('vocal', '清澈女声', { effective: 60 }), tag('vocal', '乐队/合唱', { effective: -30 }), tag('vocal', '钢琴主导', { effective: 0, evidence: 0, auto: 0 })] },
    genre: { name: '曲风', tags: [tag('genre', '抒情流行', { effective: 50 }), tag('genre', '摇滚', { effective: -10 }), tag('genre', '说唱', { effective: null, override: 'block', evidence: 0 }), tag('genre', '民谣', { effective: 20 })] },
    mood: { name: '情绪', tags: [tag('mood', '微郁深沉', { effective: 40 }), tag('mood', '燃/推进感', { effective: -50 }), tag('mood', '明亮轻快', { effective: 5 })] },
  } };
  const { love, avoid } = pickTaste(data);
  assert.deepEqual(love.map((t) => t.word), ['清澈女声', '抒情流行', '微郁深沉', '民谣']);
  assert.deepEqual(avoid.map((t) => t.word), ['说唱', '燃/推进感', '乐队/合唱']);
});

test('口味卡：什么都没学到时两边都是空', () => {
  const { love, avoid } = pickTaste({ ok: true, dims: { mood: { name: '情绪', tags: [tag('mood', '温柔治愈', { effective: 0, evidence: 0, auto: 0 })] } } });
  assert.deepEqual([love, avoid], [[], []]);
  assert.deepEqual(pickTaste(null), { love: [], avoid: [] });
});

test('四态胶囊顺序固定：多来点 / 照旧 / 少来点 / 别推，对应接口的 more / auto / less / block', () => {
  assert.deepEqual(STATES, [['more', '多来点'], ['auto', '照旧'], ['less', '少来点'], ['block', '别推']]);
});

test('浮条文案：把动到的标签说成「清澈女声 +，华语抒情 +」，没标签就空', () => {
  const tags = [{ tag: 'vocal:清澈女声', word: '清澈女声' }, { tag: 'genre:抒情流行', word: '抒情流行' }];
  assert.equal(tagFeedback(tags, '+'), '清澈女声 +，抒情流行 +');
  assert.equal(tagFeedback(tags, '−'), '清澈女声 −，抒情流行 −');
  assert.equal(tagFeedback([], '+'), '');
  assert.equal(tagFeedback(undefined, '+'), '');
});

test('服务端挑回响标签：人声编曲 > 曲风 > 情绪 > 节奏 > 语种 > 年代，最多 2 枚', () => {
  const got = pickFeedbackTags(['lang:华语', 'era:2010s', 'mood:微郁深沉', 'genre:抒情流行', 'vocal:清澈女声', 'energy:中慢/舒缓']);
  assert.deepEqual(got.map((t) => t.tag), ['vocal:清澈女声', 'genre:抒情流行']);
  assert.deepEqual(pickFeedbackTags(['lang:华语', 'era:2010s']).map((t) => t.word), ['华语', '2010s']);
  assert.deepEqual(pickFeedbackTags([]), []);
});

test('接线：统计页留的 .stat-extra 由 side.js 挂口味卡，喜欢 / 不喜欢浮条读服务端回的 tags', () => {
  const side = readFileSync(new URL('../web/side.js', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(side, /renderTasteCard\(extra/);
  assert.match(side, /\/api\/taste\/tags/);
  assert.match(app, /tagFeedback\(data\?\.tags, '\+'\)/);
  assert.match(app, /tagFeedback\(data\?\.tags, '−'\)/);
  assert.match(server, /tags: feedbackTags\(\{ title, artist \}\)/);
});
