import fs from 'node:fs';
import path from 'node:path';
import { styleConstraints } from './style-request.js';
import { chatModeRules, recentTurnsText } from './chat-mode.js';
import { config } from './config.js';
import { recentPlays, recentMessages } from './state.js';
import { summaryLine } from './weather.js';
import { readMemory } from './memory.js';
import { getSettings } from './settings.js';
import {
  buildRecommendationBrief,
  laneBrief,
  parseFavoriteSongs,
} from './recommendation.js';
import { privateRecommendation } from './private-recs.js';
import {
  currentProfile,
  dislikedSongs as readDislikedSongs,
  recentFingerprints,
  recentLanes,
  recentListenedSongs,
  readEvents,
  songsPlayedSince,
} from './events.js';
import { getDiscoveryPool } from './discovery.js';
import { signalWeight } from './profile.js';
import { banStore } from './bans.js';
import { factStore } from './song-meta.js';
import { currentScene, sceneText } from './scene.js';
import { DRIVE_PROMPT } from './drive.js';
import { readToneExtension, toneFor, toneKey, tonePrompt } from './tone.js';
import { loadPersona, personaMode, personaNow } from './persona.js';
import { backgroundText, mentionableText, notebookIsSource, personalNotebook, pickMentionable, sameSong } from './notebook.js';
import { currentRelation, relationText } from './familiarity.js';
import { closingDue, freshUserLines, greetingAllowed, NO_GREETING, recentSayShapes } from './say-variety.js';
import { buildSayPrompt, createAngleMemory, LENGTHS, pickAngle, pickLength, planCard, recentActions, repeatedPhrases } from './say-plan.js';
import { isFillerEvent, isFriendEvent } from './profile.js';

// 自动节目口播的切入角度：最近用过的存在数据目录，重启不清零
const angleMemory = createAngleMemory(path.join(config.paths.cache, 'say-angles.json'));

function readSafe(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function readUserDoc(name) {
  return readSafe(path.join(config.paths.user, name))
    .split('\n')
    .filter((line) => !line.trim().startsWith('>'))
    .join('\n')
    .trim();
}

function readPlaylists() {
  try {
    const data = JSON.parse(readSafe(path.join(config.paths.user, 'playlists.json')) || '{}');
    return (Array.isArray(data.playlists) ? data.playlists : [])
      .filter((playlist) => playlist?.name && !playlist.name.includes('示例') && playlist.songs?.length)
      .map((playlist) => `【${playlist.name}${playlist.mood ? ` · ${playlist.mood}` : ''}】\n${playlist.songs
        .map((song) => `  - ${song.title} — ${song.artist || ''}`).join('\n')}`)
      .join('\n');
  } catch { return ''; }
}

function readFavorites() {
  return parseFavoriteSongs(readSafe(path.join(config.paths.user, 'favorites.md')));
}

function seededRng(key) {
  let seed = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    seed = Math.imul(seed ^ key.charCodeAt(index), 16777619);
  }
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function sample(items, count, rng) {
  const pool = mergeSongs(items);
  const picked = [];
  while (pool.length && picked.length < count) {
    picked.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
  }
  return picked;
}

function formatSongs(songs = []) {
  return songs.map((song) => {
    const facts = [song.year, song.genre].filter(Boolean).join(' ');
    return facts ? `- ${song.title} — ${song.artist}（${facts}）` : `- ${song.title} — ${song.artist}`;
  }).join('\n') || '（暂无）';
}

function withFacts(songs = []) {
  return songs.map((song) => ({ ...song, ...factStore.lookup(song) }));
}

function songKey(song) {
  return `${String(song?.title || '').toLocaleLowerCase()}|${String(song?.artist || '').toLocaleLowerCase()}`;
}

function mergeSongs(primary = [], extra = []) {
  const seen = new Set();
  const result = [];
  for (const song of [...primary, ...extra]) {
    const key = songKey(song);
    if (key === '|' || seen.has(key)) continue;
    seen.add(key);
    result.push(song);
  }
  return result;
}

const LANE_LABEL = {
  bridge: '口味桥接',
  main: '主力精准',
  near: '邻近延伸',
  surprise: '意外盲盒',
};

function formatPool(songs = []) {
  return songs.map((song) => {
    const label = LANE_LABEL[song.lane] || LANE_LABEL.bridge;
    // 私有排序给的匹配分和标签（大脑据此挑；不是事实，口播别念标签）
    const extra = [Number.isFinite(song.match) ? `匹配 ${song.match}` : '', song.tags?.length ? song.tags.join(' · ') : '', song.vault ? '旧爱重逢：收藏里很久没放的' : '']
      .filter(Boolean).join('｜');
    return `- [${label}] ${song.title} — ${song.artist}${extra ? `（${extra}）` : ''}`;
  }).join('\n') || '（暂无）';
}

// 同一场景以前的反应：喜欢 / 听完的、很快跳过 / 不喜欢的，各取最近 5 首。只看最近 90 天，垫场歌不算。
export function sceneMemory(events, scene) {
  const since = Date.now() - 90 * 24 * 3600_000;
  const liked = new Map();
  const skipped = new Map();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.scene !== scene.key || !event.song?.title || isFillerEvent(event)) continue;
    if (new Date(event.at).getTime() < since) break;
    const name = `${event.song.title} - ${event.song.artist || ''}`.trim();
    const weight = signalWeight(event);
    if (weight >= 20 && !skipped.has(name)) liked.set(name, true);
    else if (weight < 0 && !liked.has(name)) skipped.set(name, true);
  }
  const top = (map) => [...map.keys()].slice(0, 5).join('；');
  if (!liked.size && !skipped.size) return '';
  return [`## 这个场景（${scene.label}）以前`,
    liked.size ? `喜欢或听完：${top(liked)}` : '',
    skipped.size ? `很快跳过或不喜欢：${top(skipped)}` : '',
  ].filter(Boolean).join('\n');
}

function explicitSongRequest(input = '') {
  const text = String(input).trim();
  if (!text || styleConstraints(text).length) return false;
  if (/《[^》]+》|“[^”]+”|「[^」]+」/.test(text)) return true;
  if (/(推荐|新的|新歌|冷门|小众|类似|随便|换一批)/.test(text)) return false;
  return /(播放|放一下|放首|来一首|想听).{1,30}/.test(text);
}

function profileText(profile, tagText = '') {
  const likedArtists = profile.artists.filter((item) => item.score > 0).slice(0, 10)
    .map((item) => `${item.artist}(${item.score})`).join('、');
  const avoidedArtists = profile.artists.filter((item) => item.score < 0).slice(-8)
    .map((item) => `${item.artist}(${item.score})`).join('、');
  // 只输出口味统计，不再输出「已确认的偏好」那种记忆文字：
  // 记忆的唯一来源是笔记本，画像里再塞一遍，用户在笔记本里删掉的那条就会从这里漏回提示词。
  return [
    likedArtists ? `正向歌手信号：${likedArtists}` : '',
    avoidedArtists ? `负向歌手信号：${avoidedArtists}` : '',
    tagText,
  ].filter(Boolean).join('\n') || '（行为画像刚开始积累，先参考口味档案）';
}

// pickOnly：自动节目的第一步只选歌，口播等歌定了再写（buildSayBundle）。drift：连着切歌时的纠偏（server/skip-drift.js）。
export function buildPromptBundle({ userInput = '', mood = '', sleep = null, nowPlaying = null, briefSay = false, drive = false, excludeSongs = [], recentSays = [], now = new Date(), scene = currentScene(now), toneExtension = false, singleSong = false, chatMode = false, pickOnly = false, drift = '' } = {}) {
  const settings = getSettings();
  const favoriteSongs = readFavorites();
  const actualRecent = recentListenedSongs(50);
  const legacyRecent = recentPlays(20).map(({ title, artist }) => ({ title, artist }));
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const playedToday = songsPlayedSince(readEvents(), dayStart.getTime());
  const recentSongs = withFacts(mergeSongs(mergeSongs(actualRecent.length ? actualRecent : legacyRecent, playedToday), excludeSongs));
  const banned = banStore.ensureSeeded(readDislikedSongs());
  const profile = currentProfile();
  const messages = recentMessages(20);
  const persona = loadPersona();
  // 发现位按概率抽（见 recommendation.js 的 LANE_ODDS）：种子 = 小时 + 已推荐过几期，同一期重建提示词结果不变（好命中缓存），下一期换
  const allEvents = readEvents();
  const recCount = allEvents.filter((event) => event.type === 'recommendation').length;
  const brief = buildRecommendationBrief({
    mode: settings.recommendation.mode,
    messages,
    recentFingerprints: recentFingerprints(),
    recentLanes: recentLanes(),
    rng: seededRng(`lane|${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${now.getHours()}|${recCount}`),
  });
  const lane = laneBrief(brief.discoveryLane);
  // 睡前最后一段（定时剩 5 分钟内，或听众说要睡了之后的头一段）用每晚的结束语收尾；一晚只说一次
  const lastOfNight = closingDue({ sleep, scene, messages, closing: persona.closing, chat: Boolean(userInput) });
  const userLines = freshUserLines(messages, { now: now.getTime(), skipAnswered: !userInput });
  const recentArtists = [...new Set(recentSongs.map((song) => song.artist).filter(Boolean))].slice(0, 5);
  const isExplicitSongRequest = explicitSongRequest(userInput);
  const hasPositiveStyle = styleConstraints([userInput, mood].filter(Boolean).join(' ')).some(Array.isArray);

  const tone = toneFor(toneKey({ now, scene, drive }));
  const weather = summaryLine();
  const sceneHistory = sceneMemory(readEvents(), scene);
  const environment = [
    `现在时间：${now.toLocaleString('zh-CN', { hour12: false })}`,
    weather ? `天气：${weather}` : '',
    mood ? `当前心情：${mood}` : '',
  ].filter(Boolean).join('\n');

  const taste = readSafe(path.join(config.paths.user, 'taste.md'));
  // 品味摘要只写口味。老版本写的「已经确认的偏好：…」是记忆原文，即便文件还没重建也不许进提示词
  // （否则笔记本里删掉的那条会从这个缓存漏回来）。
  const tasteDigest = readSafe(path.join(config.paths.cache, 'taste-digest.md'))
    .split('\n')
    .filter((line) => !line.includes('已经确认的偏好'))
    .join('\n')
    .trim();
  // 记忆源：迁移过的笔记本是唯一来源，memory.md 只当回滚备份、不再注入（删掉的条目不能从旧文件里漏回来）。
  const book = personalNotebook();
  const bookNotes = book.list();
  const useNotebook = notebookIsSource(book);
  const oldMemory = useNotebook ? '' : readMemory(24);
  const mentionable = pickMentionable(bookNotes, { recentSongs, limit: 5, now });
  // 迁移后笔记本接管记忆：稳定的背景（含标了别主动提的）从这里来，memory.md 不再注入。
  // quiet（分手、丧事、生病、职场冲突…）默认不进提示词，只有这轮他自己先说到相关的词才带上。
  const background = useNotebook ? backgroundText(bookNotes, { limit: 12, userInput }) : '';
  const relation = currentRelation({ notes: bookNotes.filter((note) => note.status === 'active').length });
  const routines = readUserDoc('routines.md');
  const moodRules = readUserDoc('mood-rules.md');
  const playlists = readPlaylists();
  // 两份样本各用独立种子，同一小时复用前缀，改曲库仍立即生效。
  const hourKey = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours()].join('-');
  const favoriteSample = sample(favoriteSongs, 12, seededRng(`favorites|${hourKey}`));
  // 先排除程序会拦下的歌，避免候选池反复引导空节目。
  const excludedPoolKeys = new Set([...recentSongs, ...banned].map(songKey));
  const eligiblePool = mergeSongs(getDiscoveryPool(200)).filter((song) => !excludedPoolKeys.has(songKey(song)));
  // 私有加权排序（包 2）：按他自己的标签 / 歌手分排出前 12 首（主力 8 + 邻近 3 + 意外 1），种子按小时固定，好命中前缀缓存
  const ranked = privateRecommendation({
    pool: eligiblePool,
    exclude: excludedPoolKeys,
    favorites: favoriteSongs,
    events: allEvents,
    scene: scene.key,
    recentArtists,
    rng: seededRng(`pool|${hourKey}|${lane.lane}`),
    now,
  });
  const pool = withFacts(ranked.songs);

  const outputContract = `JSON 字段顺序必须是 say、intent、action、actionValue、play、reason、memoryCandidates、memoryRef：
{"say":"中文口播","intent":"chat","action":"none","actionValue":0,"play":[],"reason":"意图与选择依据","memoryCandidates":[],"memoryRef":null}
- say：必须第一个生成。聊天和推荐用中文口语 40 到 80 字（不算演出标记），少于 40 字就太干了；本次任务若要求简短口播则按任务长度。控制确认就一句，20 字内。
  除了把歌带出来，再给一两句有内容的：为什么此刻放它（时段、工作日还是周末、听众的口味或刚说的话），或一点你确实知道的歌曲 / 歌手背景，偶尔轻轻聊一句。说法每次都换，不用固定句式和开场套话，不清单式念歌名。
  不引用歌词。背景没把握就不说，不编年份、奖项、轶事。你看不到曲库、版权和音源：歌放不出来只说这会儿拿不到，不说「没有别的源」「只有这一个版本」「没版权」这类你确认不了的话。数字写阿拉伯数字，歌名用《》，句末用全角句号、问号或感叹号，每句不超过 40 字。
- intent：只能是 chat / recommend / control。先判断听众是在陪伴聊天、想换音乐，还是要求操作播放器。
- action：control 时只能是 pause / resume / next / previous / stop / favorite / dislike / volume_up / volume_down / volume_set；其他意图必须是 none。
- actionValue：仅 volume_set 时填 0–100，其余填 0。
- play：只有 recommend 才能给歌曲，默认给 3 个候选；听众明确提出正向曲风、乐器或情绪要求时给 5 个候选，所有候选都须满足要求，宁可少给。仅排除某类音乐不启用 5 个候选。chat 和 control 必须给 []，绝不能因为对话里提到“歌”就自动推荐。按 play 顺序只播放前两首，其余仅是不可播时的备选；say 只可按顺序提到前两首，不能提备选。
- play 每一项固定写成 {"title":"歌名","artist":"歌手","discoveryType":"adjacent","lane":"main","bridgeFrom":"从哪条偏好接过来","score":80}。title、artist 必填，写网易云上的原名，不加书名号，不写 Live / 伴奏 / 翻唱版；听众要别人唱的版本时例外，artist 写唱这个版本的歌手。网易云没有版权的歌手（如周杰伦）不要选，放不出来。
- discoveryType 只能是 familiar / adjacent / explore；score 是 0–100 的综合适配分。从候选池选的歌把 lane 照抄：main / near / surprise。
- memoryCandidates：只记录听众这次亲自表达的新证据，格式 {"key":"类别","value":"事实","evidence":"原话依据"}；没有就 []。
- memoryRef：这一期口播如果引用了「可提往事」里的某一条，填它的 id（形如 n_ab12cd34）；没引用就 null。最多一条，而且那条挂的歌必须出现在 play 的前两首里，否则不要引用。`;

  const styleRules = `本次有明确的正向曲风、乐器或情绪要求：${[userInput, mood].filter(Boolean).join(' ')}。
若 intent=recommend，给 5 个候选，全部满足本次要求；前两首计划播放，后三首只作不可播时的备选，say 只提到前两首。宁可少给，不用不符的歌补位。
桥接、发现位轮换和起手指纹都让位于本次要求，不为凑轨位改变曲风、乐器或情绪；候选池仅作参考，可选池外更合适的歌。
最近听过和今天已经播过的不重复；禁播清单里的歌不要再选，除非听众明确点名。没有点名时不照搬收藏原曲。`;

  // 工作、深夜、睡前这类要安静的场景，自动节目的桥接和发现位也得服从场景，口播长度也按场景来。
  const sceneFirst = ['work', 'late', 'sleep'].includes(scene.key)
    ? `\n此刻是${scene.label}：桥接和发现位都必须符合「此刻场景」的要求，不符就不选（发现位可以换成符合场景的新歌或老歌）。`
    : '';
  const automaticRules = (hasPositiveStyle ? `这次是自动推荐，intent=recommend，action=none。\n${styleRules}` : `这次是自动推荐。两首歌里要有一首口味桥接，再有一首本期发现位「${lane.name}」。
候选池是按他自己的口味权重排好的（不看大众热度），分三轨：主力精准 / 邻近延伸 / 意外盲盒。本期发现位是 ${lane.name}：${lane.hint}
起手指纹：语言=${brief.openingFingerprint.language}，能量=${brief.openingFingerprint.energy}，方向=${brief.openingFingerprint.familiarity}。
硬要求：
1. 收藏原曲只用来理解口味。听众没有点名时，不要直接选收藏原曲；候选池里标了「旧爱重逢」的那首例外，可以放。
2. 3 个候选里必须有一首口味桥接：从候选池标了「主力精准」的里选，discoveryType=adjacent，lane=main，bridgeFrom 写清它从哪条已知偏好接过来，而且不是收藏原曲。
3. 再必须有一首本期发现位，lane=${lane.lane}，discoveryType=${lane.lane === 'main' ? 'adjacent' : 'explore'}，从候选池标了「${lane.name}」的里选。
3.1 自动推荐只从候选池里选，不要拿池外的热门歌、榜单歌充数；池里匹配分越高越贴他的口味。候选池少于 6 首时才可以选池外同样贴合「偏爱的标签」的歌。
4. 最近听过和今天已经播过的不重复；最近 5 位歌手尽量不重复。禁播清单里的歌不要再选，除非听众这次明确点名。
5. 不选翻唱、Live、DJ 版、各种「xx版」，写原唱原名。`) + sceneFirst;

  const chatRules = `听众刚说了话。你既是能放歌的私人 DJ，也是可以日常交流的陪伴者。按以下优先级判断：
1. 普通聊天、倾诉、问问题、评价当前歌：intent=chat，action=none，play=[]。认真回应内容，让当前歌继续，绝不强行转成推荐。他说好听、喜欢、记下，只是在记这首，不要因此换歌。
2. 明确要求推荐、换一批、想听某种音乐或点具体歌曲：intent=recommend，action=none，${hasPositiveStyle ? '给 5 个候选，全部满足明确要求；桥接、发现位轮换和起手指纹都让位于本次要求。' : '给 3 个候选。听众说了要哪种（语言、年代、歌手、场景，比如粤语老歌、跑步、某位歌手）时，3 首都必须符合，候选池里不符的歌不用，桥接和发现位让位；只说换一首、没说要哪种时，才留一首口味桥接，再掺一首和他口味只差一维、或他少听但没讨厌过的方向（不要拿榜单热歌充数）。没有点名时不要照搬收藏原曲。'}明确点了某首具体歌时才允许命中收藏原曲。
   要某首歌的别的版本（别人唱的、翻唱、Live）：也是 recommend，给 3 个这首歌由其他歌手唱的版本，不要回答没有别的版本。
3. 要操作软件播放器：intent=control，play=[]，action 对应暂停、继续、下一首、上一首、停止、收藏、不喜欢或音量。可用功能只有 pause/resume/next/previous/stop/favorite/dislike/volume_up/volume_down/volume_set，不要编造其他按钮。
不确定时优先 chat，不要擅自换歌。回应要像熟悉的朋友，直接自然，不复述规则。`;

  const recentDjLines = recentSayShapes([...messages
    .filter((item) => item?.role === 'claudio')
    .map((item) => item.content), ...recentSays]
    .filter((text, index, list) => text && list.lastIndexOf(text) === index));
  // 当面说话不拦问好（他说「早」她也该回「早」）
  const greet = Boolean(userInput) || greetingAllowed(messages, { now: now.getTime(), held: recentSays, currentTier: tone.key, tierOf: (at) => toneKey({ now: at, scene: currentScene(at), drive }) });

  // 不变的放前面、每次都变的放后面：本地盒子、DeepSeek、Claude 都按前缀复用缓存，首字更快。
  // 盒子按 2048 token 一块缓存（2026-11-22 实测：同前缀第二次 prefill 1.9 → 0.85 秒），点歌和自动节目共用前面这块，
  // 所以点歌不删中间段落；最近听过也全带（少带会让大脑挑到被滤掉的歌、选歌落空）。点歌只在尾部加一句要短。
  const chat = Boolean(userInput);
  const prompt = [
    persona.body,
    '## 输出契约（严格只输出 JSON）\n' + outputContract,
    '## 听众口味档案\n' + (taste || '（尚未填写）'),
    playlists ? '## 听众手工歌单（理解场景，不要把它当默认点歌单）\n' + playlists : '',
    routines ? '## 作息\n' + routines : '',
    moodRules ? '## 情绪规则\n' + moodRules : '',
    tasteDigest ? '## 持续整理的品味（他亲口说过好听或点过爱心后自动整理；手写口味档案仍以 taste.md 为准）\n' + tasteDigest : '',
    oldMemory ? '## 人工可编辑的长期记忆（保留旧系统，只作稳定背景）\n' + oldMemory : '',
    background ? '## 她记得的事（稳定背景，用来更懂人；不要拿来当口播开场梗）\n' + background : '',
    mentionable.length ? '## 可提往事（这次她能不能提起旧事，只看这里）\n' + mentionableText(mentionable)
      + '\n规则：一整期最多提一件，而且必须和这次要放的歌是同一件事（那条挂的歌就在你要放的歌里）；只能从上面挑，挑不到就不提，绝不编。不提就 memoryRef=null。' : '',
    '## 你们的关系（决定怎么说话，不要说出来）\n' + relationText(relation, { length: false }),
    banned.length ? '## 禁播（自动推荐不要再选，听众可以要求恢复）\n' + formatSongs(banned) : '',
    favoriteSample.length ? '## 收藏曲口味样本（只作锚点，自动推荐严禁照搬原曲）\n' + formatSongs(favoriteSample) : '',
    '## 结构化行为画像（分数越高越偏爱，负数表示避开）\n' + profileText(profile, ranked.profileText),
    '## 最近听过（硬避重；含今天播过的，程序还会再滤一遍）\n' + formatSongs(recentSongs.map(({ title, artist }) => ({ title, artist }))),
    // 点歌不给候选池：实测大脑会照抄池里的歌（点陈奕迅给张信哲、点粤语老歌给池里的国语歌）；程序兜底仍会用池子。
    pool.length && !userInput ? '## 候选池\n' + (hasPositiveStyle
      ? '仅作参考，轨位和起手方向让位于本次明确要求；不符要求的歌不用。\n'
      : `按他自己的口味权重排好、按轨标注（括号里是匹配分和标签，只供你挑歌，不是要念的内容）。本期发现位是${lane.name}。选一首口味桥接，再选一首本期发现位，lane 照抄。\n`) + formatPool(pool) : '',
    recentDjLines.length ? '## 最近几段口播（开头、结尾、句式和意象都不得复用）\n' + recentDjLines.join('\n') : '',
    userLines.length ? '## 听众最近两小时说过的话（只作背景；标了「已经回过」的别再接，也别拿他的原话当开场）\n' + userLines.map((line) => `- ${line}`).join('\n') : '',
    '## 本次最高优先级任务\n' + (userInput ? chatRules : automaticRules),
    userInput && hasPositiveStyle ? styleRules : '',
    chat && !chatMode ? '本次是听众当面说话，要快：say 用 2 句、40 到 70 字（不算标记），别只回一句「好，放某某」；reason 15 字内；memoryCandidates 只在听众这次明确说了喜好时写，否则 []。' : '',
    chat && chatMode ? 'reason 15 字内；memoryCandidates 只在听众这次明确说了自己的事或喜好时写，否则 []。' : '',
    briefSay ? '本次简短口播：推荐或聊天只说一句，30到45个字，不要第二句；控制确认仍在20字内。' : '',
    // 话多档：每首歌前都说，一段只放一首（覆盖上面「两首」「前两首」的说法）
    singleSong ? '本段只放一首歌：程序只播放 play 的第一首，其余只作不可播时的备选；say 只介绍这一首，不提第二首。把你最想放的那首排第一。' : '',
    drive ? DRIVE_PROMPT : '',
    // 人格的哪一面、语气档按时段变，放在后面（不影响前面的缓存前缀）
    personaNow(personaMode({ toneKey: tone.key, now, text: [userInput, mood].join(' ') }), { closing: lastOfNight && !drive && !pickOnly ? persona.closing : '' }),
    pickOnly ? '' : tonePrompt(tone, { extension: toneExtension && !drive ? readToneExtension() : null, now }),
    greet || pickOnly ? '' : NO_GREETING,
    sleep?.remainingMin != null ? `## 睡前模式\n约 ${sleep.remainingMin} 分钟后睡，歌曲能量逐步下降；剩 5 分钟内温柔收尾。` : '',
    '## 此刻场景\n' + sceneText(scene),
    sceneHistory,
    '## 环境\n' + environment,
    nowPlaying?.type === 'song'
      ? `## 正在播放\n《${nowPlaying.title}》— ${nowPlaying.artist}${[nowPlaying.year, nowPlaying.genre].filter(Boolean).length ? `（${[nowPlaying.year, nowPlaying.genre].filter(Boolean).join(' ')}）` : ''}。听众说“这首”就是指它；评价它时通常 play=[]。`
      : '',
    // 聊天模式：最近几轮对话和聊天规则放最末（每轮都变，不影响前面的缓存前缀）
    chat && chatMode && recentTurnsText(recentMessages(16)) ? '## 最近的对话（旧 → 新）\n' + recentTurnsText(recentMessages(16)) : '',
    chat && chatMode ? chatModeRules({ drive }) : '',
    userInput ? '## 听众刚说\n' + userInput : '',
    !userInput && drift ? drift : '',
    pickOnly ? '## 这一步只选歌\nsay 写空字符串 ""，memoryRef 写 null：口播等歌定下来、拿到歌的真实信息以后另外写。play 照常给 3 个候选，把最想放的排第一。' : '',
  ].filter(Boolean).join('\n\n');

  return {
    prompt,
    tone,
    recommendation: {
      favoriteSongs,
      recentSongs,
      dislikedSongs: [],
      bannedSongs: banned,
      recentArtists,
      explicitRequest: isExplicitSongRequest,
      styleRequest: [userInput, mood].filter(Boolean).join(' '),
      fingerprint: brief.openingFingerprint.id,
      mode: brief.mode,
      discoveryLane: lane.lane,
      poolSongs: pool,
      mentionable,
      relation: { stage: relation.stage, label: relation.label },
    },
    greet,
    closing: lastOfNight && !drive && !pickOnly,
  };
}

export function buildPrompt(options = {}) {
  return buildPromptBundle(options).prompt;
}

// 自动节目第二步：歌已经定好（song 是马上要放的那首，带网易云拿到的专辑 / 年份 / 曲风），再写口播。
// prev：这一期前面会放的那首（缓冲里上一期的最后一首）。不带选歌规则、收藏样本这些，只给写口播用得上的。
// 返回 prompt(retryNote) 和写完检查要用的东西；角度在这里定并记下（重启不清零）。
export function buildSayBundle({
  song, prev = null, now = new Date(), scene = currentScene(now), drive = false, sleep = null,
  recentSays = [], toneExtension = false, rng = Math.random, memory = angleMemory, events = readEvents(400),
} = {}) {
  const persona = loadPersona();
  const messages = recentMessages(20);
  const tone = toneFor(toneKey({ now, scene, drive }));
  const weather = summaryLine();
  const profile = currentProfile();
  const ignore = (event) => isFillerEvent(event) || isFriendEvent(event);
  const actions = recentActions(events, { now: now.getTime(), ignore });
  const likedArtist = profile.artists.some((item) => item.score >= 40
    && String(song.artist || '').toLocaleLowerCase().includes(String(item.artist || '').toLocaleLowerCase()));
  const favorite = readFavorites().some((fav) => songKey(fav) === songKey(song));
  const thisSong = { ...factStore.lookup(song), ...song,
    heard: favorite ? '他收藏过这首' : likedArtist ? '他常听这位歌手' : '' };
  const prevSong = prev?.title ? { ...factStore.lookup(prev), ...prev, bridgeFrom: '' } : null;

  const material = { prev: prevSong, weather, actions, song: thisSong };
  const weekend = [0, 6].includes(now.getDay());
  const angle = pickAngle({ sceneKey: scene.key, material, recent: memory.recent(), rng });
  const length = drive ? 'short' : pickLength({ toneKey: tone.key, sceneKey: scene.key, angle, weekend, rng });
  const greet = greetingAllowed(messages, { now: now.getTime(), held: recentSays, currentTier: tone.key,
    tierOf: (at) => toneKey({ now: at, scene: currentScene(at), drive }) });
  const closing = !drive && closingDue({ sleep, scene, messages, closing: persona.closing }) ? persona.closing : '';

  // 可提往事：只给挂着这首歌的那几条（歌已经定了，挂别的歌的提了也放不出来）
  const book = personalNotebook();
  const mentionable = pickMentionable(book.list(), { recentSongs: [thisSong], limit: 5, now })
    .filter((note) => (note.songs || []).some((s) => sameSong(s, thisSong)));

  const pastSays = [...messages.filter((item) => item?.role === 'claudio').map((item) => item.content), ...recentSays]
    .filter((text, index, list) => text && list.lastIndexOf(text) === index).slice(-6);
  const avoid = repeatedPhrases(pastSays, { exclude: [thisSong.title, thisSong.artist, prevSong?.title, prevSong?.artist] });
  const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const moment = [
    `${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()]} ${clock}，${now.getMonth() + 1} 月 · ${scene.label}`,
    weather ? `天气：${weather}` : '',
    sleep?.remainingMin != null ? `他定了睡眠定时，约 ${sleep.remainingMin} 分钟后停。` : '',
  ].filter(Boolean).join('\n');
  const card = planCard({ angle, length, greet, closing, drive, memory: mentionable.length > 0 });
  const relation = currentRelation({ notes: book.list().filter((note) => note.status === 'active').length });
  const parts = {
    persona: persona.body,
    relation: relationText(relation, { length: false }),
    tone: tonePrompt(tone, { extension: toneExtension && !drive ? readToneExtension() : null, now }),
    personaNow: personaNow(personaMode({ toneKey: tone.key, now })),
    moment, prev: prevSong, song: thisSong, actions, recentSays: pastSays, avoid,
    mentionable: mentionable.length ? mentionableText(mentionable) : '', card,
  };
  return {
    prompt: (retryNote = '') => buildSayPrompt({ ...parts, retryNote }),
    angle, length, limits: drive ? { min: 4, max: 20 } : LENGTHS[length], greet, closing: Boolean(closing), tone,
    recentSays: pastSays, avoid, mentionable,
    allowedTitles: [thisSong.title, thisSong.album, prevSong?.title, prevSong?.album].filter(Boolean),
    commit: () => memory.push(angle),
  };
}
