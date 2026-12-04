import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-tags-'));
process.env.CLAUDIO_DATA_DIR = root;
process.env.CLAUDIO_RESOURCE_ROOT = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const {
  cleanModelTags, createTagStore, createTagger, eraFrom, genresFrom, isValidTag, langFrom, mergeTags, parseTagging, ruleTags, taggingPrompt,
} = await import('../server/song-tags.js');

test('规则标签：网易云曲风串直出语种 / 曲风，年份直出年代；泛泛的「流行」和只有汉字的歌名留给模型', () => {
  assert.deepEqual(ruleTags({ title: '夜空中最亮的星', artist: '逃跑计划' }, { genre: '摇滚-流行摇滚 / 国语', year: 2011 }),
    ['lang:华语', 'era:2010s', 'genre:摇滚']);
  assert.deepEqual(ruleTags({ title: 'Demons', artist: 'Imagine Dragons' }, { genre: '流行-欧美流行 / 英语' }), ['lang:英语']);
  assert.deepEqual(ruleTags({ title: '晴天', artist: '某歌手' }, {}), []);
  assert.equal(langFrom({ title: 'Lemon', artist: '米津玄師' }), '');
  assert.equal(langFrom({ title: 'レモン', artist: '米津玄師' }), '日语');
  assert.equal(langFrom({ title: 'x', artist: 'y', genre: '粤语' }), '粤语');
  assert.deepEqual(genresFrom('民谣 / 独立 / 摇滚'), ['民谣', '独立/Indie']);
  assert.deepEqual(genresFrom('R&B/Soul'), ['R&B']);
  assert.equal(eraFrom(1987), '80s及以前');
  assert.equal(eraFrom(1999), '90s');
  assert.equal(eraFrom(2024), '2020s');
  assert.equal(eraFrom(''), '');
});

test('模型标签只认词表原词，每维按上限截断；规则的语种 / 年代优先于模型', () => {
  const tags = cleanModelTags({ lang: '国语', mood: ['温柔治愈', '雨夜独自开车微醺感', '微郁深沉', '清冷疏离'], energy: '中慢/舒缓', vocal: ['钢琴主导'] });
  assert.deepEqual(tags, ['mood:温柔治愈', 'mood:微郁深沉', 'energy:中慢/舒缓', 'vocal:钢琴主导']);
  assert.ok(tags.every(isValidTag));
  assert.deepEqual(mergeTags(['lang:粤语', 'genre:摇滚'], ['lang:华语', 'genre:民谣', 'genre:爵士', 'mood:燃/推进感']),
    ['lang:粤语', 'genre:摇滚', 'genre:民谣', 'mood:燃/推进感']);
});

test('解析模型回复：按序号对回歌，坏 JSON 回空，越界序号忽略', () => {
  const text = '好的：{"songs":[{"i":1,"mood":["松弛惬意"],"energy":"中速/律动","vocal":["原声吉他"]},{"i":9,"mood":["温柔治愈"]}]}';
  assert.deepEqual(parseTagging(text, 2), [[], ['mood:松弛惬意', 'energy:中速/律动', 'vocal:原声吉他']]);
  assert.deepEqual(parseTagging('不是 JSON', 2), []);
  const prompt = taggingPrompt([{ title: '甲', artist: '乙' }], { known: () => ['lang:华语'] });
  assert.match(prompt, /甲 — 乙（已知：华语）/);
  assert.match(prompt, /温柔治愈/);
});

test('标签库：存模型标签、合上此刻的规则标签；试两次都打不出来就不再排队；文件 0600', () => {
  const file = path.join(root, 'cache', 'song-tags-a.json');
  let facts = {};
  const store = createTagStore(file, { facts: () => facts });
  const song = { title: '甲歌', artist: '乙' };
  assert.equal(store.done(song), false);
  store.remember(song, { model: ['mood:温柔治愈', 'mood:乱写', 'energy:极慢/静谧'] });
  assert.deepEqual(store.tagsOf(song), ['mood:温柔治愈', 'energy:极慢/静谧']);
  facts = { genre: '民谣 / 国语', year: 2015 };
  assert.deepEqual(store.tagsOf({ title: ' 甲歌 ', artist: '乙' }), ['lang:华语', 'era:2010s', 'genre:民谣', 'mood:温柔治愈', 'energy:极慢/静谧']);
  assert.equal(store.done(song), true);
  const other = { title: '冷门', artist: '丙' };
  store.remember(other, { tried: true });
  assert.equal(store.done(other), false);
  store.remember(other, { tried: true });
  assert.equal(store.done(other), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

function manualTimers() {
  const timers = [];
  return {
    timers,
    setTimeoutFn(fn, delay) { const t = { fn, delay, unref() {} }; timers.push(t); return t; },
    clearTimeoutFn(t) { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    async runNext() { const t = timers.shift(); await t.fn(); await new Promise((r) => setImmediate(r)); },
  };
}

test('后台打标：一次只跑一批、去重、前台忙就让路、盒子不通放回队列、已打过的不再排', async () => {
  const store = createTagStore(path.join(root, 'cache', 'song-tags-b.json'));
  const clock = manualTimers();
  let busy = true;
  const prompts = [];
  let fail = false;
  const tagger = createTagger({
    store, busy: () => busy, batchSize: 2, gapMs: 0, retryMs: 1000,
    setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn, log: { log() {}, warn() {} },
    call: async (prompt) => {
      prompts.push(prompt);
      if (fail) throw new Error('box down');
      return JSON.stringify({ songs: [{ i: 0, mood: ['温柔治愈'], energy: '中慢/舒缓' }, { i: 1 }] });
    },
  });
  const songs = [{ title: 'A', artist: 'x' }, { title: 'B', artist: 'x' }, { title: 'A', artist: 'x' }, { title: 'C', artist: 'x' }];
  assert.equal(tagger.enqueue(songs), 3);
  await clock.runNext();
  assert.equal(prompts.length, 0, '前台在忙，不打');
  busy = false;
  await clock.runNext();
  assert.equal(prompts.length, 1);
  assert.equal(store.done({ title: 'A', artist: 'x' }), true);
  assert.equal(store.done({ title: 'B', artist: 'x' }), false, '没结果的记一次失败，还能再试');
  assert.equal(tagger.pending(), 1);
  fail = true;
  await clock.runNext();
  assert.equal(tagger.pending(), 1, '盒子不通，放回队列');
  assert.equal(tagger.stats().failed, 1);
  assert.equal(tagger.enqueue([{ title: 'A', artist: 'x' }]), 0, '打过的不再排');
  tagger.stop();
});
