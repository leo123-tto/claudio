// 连着切歌当场纠偏
import test from 'node:test';
import assert from 'node:assert/strict';
import { driftText, energyOf, languageOf, sameDirection, skipDrift } from '../server/skip-drift.js';

const now = Date.parse('2026-12-04T10:00:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();
const skip = (title, artist, min, extra = {}) => ({ type: 'skip', at: at(min), song: { title, artist }, listenedSec: 6, listenRatio: 0.03, ...extra });

test('语种和快慢：先看曲风标签，没有再看字', () => {
  assert.equal(languageOf({ title: 'Some Song', artist: 'Some Band' }), '英文');
  assert.equal(languageOf({ title: '夜曲', artist: '某人', genre: '流行-粤语流行' }), '粤语');
  assert.equal(languageOf({ title: 'さくら', artist: 'X' }), '日语');
  assert.equal(languageOf({ title: '夜曲', artist: '某人' }), '');
  assert.equal(energyOf({ genre: '电子 / 舞曲' }), '快');
  assert.equal(energyOf({ genre: '民谣' }), '慢');
  assert.equal(energyOf({}), '');
});

test('最近两首都在 30 分钟内秒切、同语种：纠偏；听完一首就解除；垫场歌和朋友推荐不算', () => {
  const two = [skip('Fast One', 'A', 6), skip('Fast Two', 'B', 2)];
  const drift = skipDrift(two, { now });
  assert.equal(drift.language, '英文');
  assert.match(driftText(drift), /连着切掉了 《Fast One》、《Fast Two》（都是英文歌）.*这一期别选英文歌/);
  assert.equal(skipDrift([...two, { type: 'play_completed', at: at(1), song: { title: '听完', artist: 'C' }, listenRatio: 1 }], { now }), null);
  assert.equal(skipDrift([skip('Old', 'A', 50), skip('Fast Two', 'B', 2)], { now }), null);
  assert.equal(skipDrift([skip('Fast One', 'A', 6), skip('Slow', 'B', 2, { listenedSec: 200, listenRatio: 0.9 })], { now }), null);
  const filler = skipDrift([skip('Fast One', 'A', 6), skip('垫场', 'F', 4, { source: 'filler' }), skip('Fast Two', 'B', 2)], { now });
  assert.equal(filler.songs.length, 2);
  assert.ok(skipDrift([skip('Fast One', 'A', 6), skip('朋友的', 'F', 4, { discoveryType: 'friend' }), skip('Fast Two', 'B', 2)], { now }));
});

test('补曲风：同一档快慢也算；两首不同类只给笼统的「换个方向」，缓冲不扔', () => {
  const genres = { 甲: '电子', 乙: '舞曲' };
  const drift = skipDrift([skip('甲', '某', 6), skip('乙', '某', 2)], { now, lookup: (song) => ({ genre: genres[song.title] }) });
  assert.equal(drift.energy, '快');
  assert.match(driftText(drift), /都偏快.*换成节奏慢一点、轻一点的/);
  assert.equal(sameDirection([{ title: '丙', genre: '电子' }], drift), true);
  assert.equal(sameDirection([{ title: '丁', genre: '民谣' }], drift), false);
  const mixed = skipDrift([skip('甲', '某', 6), skip('Some Song', 'B', 2)], { now });
  assert.ok(mixed && !mixed.language && !mixed.energy);
  assert.match(driftText(mixed), /明显换个方向/);
  assert.equal(sameDirection([{ title: 'X' }], mixed), false);
});

test('他的主食语种不按语种纠偏：秒切两首华语歌不会把华语全扔掉', async () => {
  const { dominantLanguage } = await import('../server/skip-drift.js');
  const done = (title, artist, genre) => ({ type: 'play_completed', at: at(100), song: { title, artist }, listenRatio: 1, genre });
  const history = [done('甲', '某', ''), done('乙', '某', ''), done('Song', 'X', '')];
  assert.equal(dominantLanguage(history), '华语');
  const lookup = () => ({ genre: '流行-华语流行' });
  const drift = skipDrift([skip('丙', '某', 6), skip('丁', '某', 2)], { now, lookup, dominant: '华语' });
  assert.equal(drift.language, '');
  assert.equal(sameDirection([{ title: '戊', genre: '华语' }], drift), false);
  assert.equal(skipDrift([skip('A Song', 'X', 6), skip('B Song', 'Y', 2)], { now, dominant: '华语' }).language, '英文');
});
