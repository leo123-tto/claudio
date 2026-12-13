import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MUSIC_LIB_TAB_KEY,
  availableMusicTabs,
  resolveMusicLibTab,
  isSameSong,
  buildQueueEntries,
} from '../web/side.js';
import {
  nextPodcastSlotLabel,
  formatUpcomingKicker,
  formatEpisodeListMeta,
} from '../web/podcasts.js';
import { groupDramasByUniverse } from '../web/drama.js';

test('音乐目录分段顺序与能力裁切：队列 · 最近听过 · 好友 · 统计，没有的栏不出现', () => {
  assert.deepEqual(
    availableMusicTabs({ mode: 'personal', friends: true }),
    [['queue', '队列'], ['recent', '最近听过'], ['friends', '好友'], ['stats', '统计']],
  );
  assert.deepEqual(
    availableMusicTabs({ mode: 'personal', friends: false }),
    [['queue', '队列'], ['recent', '最近听过'], ['stats', '统计']],
  );
  assert.deepEqual(
    availableMusicTabs({ mode: 'public', friends: true }),
    [['queue', '队列'], ['recent', '最近听过'], ['friends', '好友']],
  );
  assert.deepEqual(
    availableMusicTabs({ mode: 'public', friends: false }),
    [['queue', '队列'], ['recent', '最近听过']],
  );
});

test('音乐目录记住上次停在哪一栏（无效或能力关闭时回落队列）', () => {
  assert.equal(MUSIC_LIB_TAB_KEY, 'claudio-music-lib-tab');
  const personalTabs = availableMusicTabs({ mode: 'personal', friends: true });
  const publicTabs = availableMusicTabs({ mode: 'public', friends: false });

  assert.equal(resolveMusicLibTab('', personalTabs), 'queue');
  assert.equal(resolveMusicLibTab('recent', personalTabs), 'recent');
  assert.equal(resolveMusicLibTab('friends', personalTabs), 'friends');
  assert.equal(resolveMusicLibTab('stats', personalTabs), 'stats');

  // 公用版无统计 / 无好友时，不会卡在不可见栏
  assert.equal(resolveMusicLibTab('stats', publicTabs), 'queue');
  assert.equal(resolveMusicLibTab('friends', publicTabs), 'queue');
  assert.equal(resolveMusicLibTab('recent', publicTabs), 'recent');
});

test('音乐目录队列条目：当前这首置顶标红点、与待播首首去重、保留原队列索引', () => {
  const cur = { id: '101', title: '연애의 조건', artist: 'BESTie' };
  const up1 = { id: '102', title: '下一首', artist: '歌手 B' };
  const up2 = { id: '103', title: '第三首', artist: '歌手 C' };

  assert.equal(isSameSong(cur, { id: 101, title: '别名', artist: 'x' }), true);
  assert.equal(isSameSong({ title: '无 ID 歌', artist: '甲' }, { title: '无 ID 歌', artist: '甲' }), true);
  assert.equal(isSameSong(cur, up1), false);

  const entries = buildQueueEntries(cur, [up1, up2]);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].isCurrent, true);
  assert.equal(entries[0].song.id, '101');
  assert.equal(entries[1].isCurrent, false);
  assert.equal(entries[1].queueIndex, 0);
  assert.equal(entries[2].queueIndex, 1);

  // 如果待播第 0 首正好等于当前歌，不重复显示
  const deduped = buildQueueEntries(cur, [cur, up1]);
  assert.deepEqual(deduped.map((e) => [e.song.id, e.isCurrent, e.queueIndex]), [
    ['101', true, -1],
    ['102', false, 1],
  ]);

  // 没在放歌时仅列待播
  assert.deepEqual(buildQueueEntries(null, [up1]).map((e) => [e.song.id, e.isCurrent, e.queueIndex]), [
    ['102', false, 0],
  ]);
  assert.deepEqual(buildQueueEntries(null, []), []);
});

test('听讲目录下一期预告时段按北京时间推算「周X晚」，自定义排期原样保留', () => {
  const note = '周日、周二、周五晚更新';
  // 2026-12-12 18:00 北京时间（周六）→ 周日晚
  assert.equal(nextPodcastSlotLabel(note, new Date('2026-12-12T10:00:00Z')), '周日晚');
  // 2026-12-13 18:00 北京时间（周日 21 点前）→ 当晚周日晚
  assert.equal(nextPodcastSlotLabel(note, new Date('2026-12-13T10:00:00Z')), '周日晚');
  // 2026-12-13 22:00 北京时间（周日 21 点后）→ 周二晚
  assert.equal(nextPodcastSlotLabel(note, new Date('2026-12-13T14:00:00Z')), '周二晚');
  // 2026-12-17 12:00 北京时间（周四）→ 周五晚
  assert.equal(nextPodcastSlotLabel(note, new Date('2026-12-17T04:00:00Z')), '周五晚');
  // 自定义不含周几的排期文案原样保留
  assert.equal(nextPodcastSlotLabel('每周不定期更新', new Date('2026-12-12T10:00:00Z')), '每周不定期更新');

  // 第 3 段审查修正：领域名合并进预告卡顶部小字「下一期 · 周日晚 · 管理」，不再单独挂在标题旁
  assert.equal(formatUpcomingKicker(note, '管理', new Date('2026-12-12T10:00:00Z')), '下一期 · 周日晚 · 管理');
  assert.equal(formatUpcomingKicker(note, '', new Date('2026-12-12T10:00:00Z')), '下一期 · 周日晚');
});

test('听讲目录期列表副文案：新一期 / 正在听剩 N 分 / 已听完 / 时长', () => {
  const ep = { durationSec: 765, progress: { positionSec: 0, finished: false } };
  assert.equal(
    formatEpisodeListMeta(ep, { isNewerUnheard: true, currentSec: 0 }),
    '新一期 · 13 分钟',
  );
  assert.equal(
    formatEpisodeListMeta(ep, { isCurrent: true, isPlaying: true, currentSec: 105 }),
    '正在听 · 剩 11 分',
  );
  assert.equal(
    formatEpisodeListMeta(ep, { isCurrent: true, isPlaying: false, currentSec: 105 }),
    '正在听 · 剩 11 分',
  );
  assert.equal(
    formatEpisodeListMeta({ durationSec: 765, progress: { positionSec: 765, finished: true } }, {}),
    '已听完 · 13 分钟',
  );
  assert.equal(
    formatEpisodeListMeta(ep, {}),
    '13 分钟',
  );
});

test('有声剧目录多部剧 / 宇宙层级分组', () => {
  // 同宇宙两部剧 → 显示宇宙标题
  const sameUni = groupDramasByUniverse([
    { id: 'd1', title: '示例有声剧', universe: { id: 'sample-u', title: '示例悬疑宇宙' } },
    { id: 'd2', title: '无声证人', universe: { id: 'sample-u', title: '示例悬疑宇宙' } },
  ]);
  assert.equal(sameUni.length, 1);
  assert.equal(sameUni[0].showHeading, true);
  assert.equal(sameUni[0].title, '示例悬疑宇宙');
  assert.deepEqual(sameUni[0].dramas.map((d) => d.id), ['d1', 'd2']);

  // 独立单剧宇宙且宇宙名=剧名 → 扁平列表不重复起宇宙标题
  const distinctFlat = groupDramasByUniverse([
    { id: 'd1', title: '剧甲', universe: { id: 'd1', title: '剧甲' } },
    { id: 'd2', title: '剧乙', universe: { id: 'd2', title: '剧乙' } },
  ]);
  assert.equal(distinctFlat.length, 2);
  assert.equal(distinctFlat[0].showHeading, false);
  assert.equal(distinctFlat[1].showHeading, false);

  // 一个宇宙有多部剧时，全部宇宙分组都展示标题
  const mixed = groupDramasByUniverse([
    { id: 'd1', title: '甲一', universe: { id: 'u1', title: '宇宙一' } },
    { id: 'd2', title: '甲二', universe: { id: 'u1', title: '宇宙一' } },
    { id: 'd3', title: '乙一', universe: { id: 'd3', title: '乙一' } },
  ]);
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0].showHeading, true);
  assert.equal(mixed[1].showHeading, true);
});

test('目录页代码契约：彻底移除旧历史/好友弹层、听讲点期不自动开播、有声剧人物页返回「‹ 有声剧」', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
  const friendsJs = readFileSync(new URL('../web/friends.js', import.meta.url), 'utf8');
  const publicJs = readFileSync(new URL('../web/public.js', import.meta.url), 'utf8');
  const sideJs = readFileSync(new URL('../web/side.js', import.meta.url), 'utf8');
  const podcastsJs = readFileSync(new URL('../web/podcasts.js', import.meta.url), 'utf8');
  const dramaJs = readFileSync(new URL('../web/drama.js', import.meta.url), 'utf8');

  for (const [name, src] of [['index.html', html], ['styles.css', css], ['friends.js', friendsJs], ['public.js', publicJs], ['side.js', sideJs]]) {
    assert.doesNotMatch(src, /historyBackdrop|friendsBackdrop/, `${name} 不应残留旧历史或好友弹层`);
  }

  // 规则 6：听讲目录里点一期只换上来，不自动开播；预告卡不再在标题下单独挂领域标签
  assert.match(podcastsJs, /selectEpisode\(ep\.id,\s*\{\s*autoPlay:\s*false\s*\}\)/);
  assert.doesNotMatch(podcastsJs, /pod-next-domain/);

  // 人物详情页返回文案为「有声剧」
  assert.doesNotMatch(dramaJs, /aria-label',\s*'返回人物'|<span>人物<\/span>/);
  assert.match(dramaJs, /drama-person-page[\s\S]*?aria-label',\s*'返回有声剧'[\s\S]*?<span>有声剧<\/span>/);

  // 好友「听」后关闭音乐目录二级页
  assert.match(friendsJs, /insert\('friend',\s*r\.id\);\s*closeMusicLib\(\)/);
  assert.match(friendsJs, /insert\(PLAZA,\s*p\.id\);\s*closeMusicLib\(\)/);

  // 公用版接管同一套 side.js 音乐目录，宽屏 1440+ 统一使用 body.has-side
  assert.match(publicJs, /initSide\(/);
  assert.match(css, /body\.has-side \.side\s*\{/);
});
