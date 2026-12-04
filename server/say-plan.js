// 自动节目的口播第二步：歌先定好、拿到真实信息，再单独写口播（2026-12 按评审改）。
// 以前是「先写口播、再找歌」，模型手里只有歌名，只能写「节奏干净、不抢注意力」这类换哪首都成立的话。
// 这里管三件事，都是纯逻辑、不读网络：
// 1. 这一段怎么说：8 种切入角度（按手里有什么材料选、最近 4 段用过的不选），长短三档轮换；
// 2. 拼写口播的提示词：上一首和这一首的「歌曲卡」（只写拿到的事实）、他刚才的动作、此刻、最近口播；
// 3. 写完检查：用了套话、和最近哪段太像、点了不该点的歌名，就重写一次。
// 角度记录存在数据目录 cache/say-angles.json，重启不清零。
import fs from 'node:fs';
import path from 'node:path';

// 8 种切入角度。needs：手里得有什么材料才能用这个角度。
export const ANGLES = Object.freeze({
  handoff: {
    label: '曲间承接',
    text: '从刚放完的上一首顺手拐到这一首：说两首之间听感上的延续或反差（换了语种、快慢、男女声、年代的气味），像在播控台推起下一轨。别逐项念年份数字；上一首只能用「刚才放的」那张卡里的信息。',
    needs: (m) => Boolean(m.prev),
  },
  detail: {
    label: '听觉切片',
    text: '只挑这首歌的一个具体点说：卡里写的年份、专辑、曲风、语种，或者你非常确定的一个听感（人声、快慢）。不编创作故事，不说具体乐器和段落，除非你非常确定。',
    needs: () => true,
  },
  weather: {
    label: '体感与天色',
    text: '把此刻的天气、季节或这一天走到哪儿，化成一句体感，再带出这首歌。不报温度数字，不念天气预报。',
    needs: (m) => Boolean(m.weather),
  },
  behavior: {
    label: '行为呼应',
    text: '轻轻回应他刚才的动作（「他刚才」那一段写的），像朋友注意到了，不说「数据」「记录」，不责怪。',
    needs: (m) => Boolean(m.actions?.length),
  },
  stance: {
    label: 'DJ 的立场',
    text: '亮出你自己的态度：偏爱、一点吐槽，或者「这类我平时不太爱，但今天就该它」这样的小反差。态度要落在这首歌上。',
    needs: () => true,
  },
  picture: {
    label: '微型画面',
    text: '用一个具体的生活画面代替形容词，画面和这首歌的气质、和此刻要对得上。自己想一个，别用写滥了的（起雾的车窗、便利店的灯、末班地铁）。',
    needs: () => true,
  },
  bridge: {
    label: '跨界牵线',
    text: '从他熟悉的那条口味（卡里「选它的思路」那一行提到的歌手或风格）自然牵到这首：说清它们像在哪里。不说「桥接」「发现位」「算法」「你没听过的」。',
    needs: (m) => Boolean(m.song?.bridgeFrom),
  },
  minimal: {
    label: '极简留白',
    text: '不解释为什么放，只说半句老朋友式的话，把空间留给前奏。可以只带歌名，甚至不带。',
    needs: () => true,
  },
});
export const ANGLE_KEYS = Object.keys(ANGLES);

// 上班、深夜、准备睡：语气压低，但不砍角度（以前只剩 3 个角度，等于来回转圈）。只是不亮立场、不跨界。
const QUIET_SCENES = new Set(['work', 'late', 'sleep']);
const QUIET_SKIP = new Set(['stance', 'bridge']);
export const ANGLE_COOLDOWN = 4;

export function availableAngles({ sceneKey = '', material = {} } = {}) {
  return ANGLE_KEYS.filter((key) => !(QUIET_SCENES.has(sceneKey) && QUIET_SKIP.has(key)) && ANGLES[key].needs(material));
}

// 最近用过的 4 个不选；都用过了（材料少）就选最久没用的。
export function pickAngle({ sceneKey = '', material = {}, recent = [], rng = Math.random } = {}) {
  const pool = availableAngles({ sceneKey, material });
  const cooled = new Set(recent.slice(-ANGLE_COOLDOWN));
  const fresh = pool.filter((key) => !cooled.has(key));
  if (fresh.length) return fresh[Math.floor(rng() * fresh.length)] || fresh[0];
  return [...pool].sort((a, b) => recent.lastIndexOf(a) - recent.lastIndexOf(b))[0] || 'detail';
}

// 长短三档。不要每段都是工整的 60 字三段式。
export const LENGTHS = Object.freeze({
  short: { label: '极简', min: 12, max: 30, sentences: '一句' },
  mid: { label: '中短', min: 35, max: 60, sentences: '两句' },
  long: { label: '微故事', min: 60, max: 85, sentences: '两到三句' },
});
const LONG_OK = new Set(['evening', 'night', 'lunch', 'weekend', 'relax']);

export function pickLength({ toneKey = '', sceneKey = '', angle = '', weekend = false, rng = Math.random } = {}) {
  if (angle === 'minimal' || toneKey === 'drive') return 'short';
  const quiet = QUIET_SCENES.has(sceneKey) || toneKey === 'late';
  const longOk = !quiet && (LONG_OK.has(toneKey) || LONG_OK.has(sceneKey) || weekend);
  const weights = quiet ? { short: 40, mid: 60, long: 0 }
    : longOk ? { short: 20, mid: 55, long: 25 } : { short: 25, mid: 75, long: 0 };
  let roll = rng() * 100;
  for (const key of ['short', 'mid', 'long']) {
    roll -= weights[key];
    if (roll < 0) return key;
  }
  return 'mid';
}

export function createAngleMemory(file) {
  const read = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data.recent) ? data.recent.filter((key) => ANGLES[key]).slice(-12) : [];
    } catch { return []; }
  };
  return {
    recent: read,
    push(key) {
      if (!ANGLES[key]) return;
      const recent = [...read(), key].slice(-12);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ recent, at: new Date().toISOString() }));
      } catch { /* 记不下就当没记，下次可能重复一个角度 */ }
    },
  };
}

// 写油、写空的说法：模型反复用、换哪首歌都成立。提示词里拉黑，写完再查一遍。
export const CLICHES = Object.freeze([
  '不抢注意力', '不抢神', '不抢你', '不打扰', '不吵', '有旋律', '带点故事感', '故事感', '换个口味', '慢慢听',
  '陪你进入', '进入状态', '工作状态', '节奏干净', '像老朋友一样', '刚刚好', '正合适', '特别适合这个时间',
  '适合这个点', '温柔流动', '当背景', '老歌了',
]);

const PUNCT = /[\s，。！？!?；;、：:,.…“”"'‘’《》（）()【】\[\]<>/—-]+/;

// 最近几段口播里反复出现的说法（3–6 个字、出现在 2 段以上），歌名歌手不算。给下一段「这次别用」。
export function repeatedPhrases(says = [], { exclude = [], limit = 8 } = {}) {
  const texts = says.filter(Boolean).slice(-8).map((say) => String(say).replace(/\[[^\]]*\]|<\/?[a-z]+>/gi, ''));
  const skip = exclude.map((name) => String(name || '').toLowerCase()).filter((name) => name.length >= 2);
  const counts = new Map();
  for (const text of texts) {
    const seen = new Set();
    for (const piece of text.split(PUNCT)) {
      for (let size = 6; size >= 3; size -= 1) {
        for (let i = 0; i + size <= piece.length; i += 1) {
          const gram = piece.slice(i, i + size);
          if (seen.has(gram) || /^[\d\sA-Za-z]+$/.test(gram)) continue;
          seen.add(gram);
          counts.set(gram, (counts.get(gram) || 0) + 1);
        }
      }
    }
  }
  const found = [...counts].filter(([gram, n]) => n >= 2
    && !skip.some((name) => name.includes(gram.toLowerCase()) || gram.toLowerCase().includes(name)))
    .sort((a, b) => b[0].length - a[0].length || b[1] - a[1])
    .map(([gram]) => gram);
  // 留最长的：「不抢你注意力」在了，「抢你注意」就不用再列
  const kept = [];
  for (const gram of found) if (!kept.some((other) => other.includes(gram))) kept.push(gram);
  return kept.slice(0, limit);
}

function bigrams(text) {
  const flat = String(text || '').replace(/\[[^\]]*\]|<\/?[a-z]+>/gi, '').replace(/[^\p{L}\p{N}]+/gu, '');
  const set = new Set();
  for (let i = 0; i + 2 <= flat.length; i += 1) set.add(flat.slice(i, i + 2));
  return set;
}
export function similarity(a, b) {
  const x = bigrams(a);
  const y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const gram of x) if (y.has(gram)) shared += 1;
  return shared / Math.min(x.size, y.size);
}

const visible = (say) => String(say || '').replace(/\[[^\]]*\]|<\/?[a-z]+>/gi, '').replace(/\s+/g, '');
const keyOf = (text) => String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// 写完检查。返回要重写的原因（给模型看的一句话），没问题回空串。
export function sayProblem(say, { recentSays = [], avoid = [], allowedTitles = [], length = null } = {}) {
  const text = visible(say);
  if (!text) return '口播是空的';
  const cliche = [...CLICHES, ...avoid].find((phrase) => phrase && text.includes(phrase));
  if (cliche) return `用了「${cliche}」这个说法`;
  const close = recentSays.filter(Boolean).find((old) => similarity(say, old) >= 0.55);
  if (close) return '和最近一段口播太像了';
  const allowed = allowedTitles.map(keyOf).filter(Boolean);
  const stray = [...String(say).matchAll(/《([^》]{1,40})》/g)].map((m) => m[1])
    .find((title) => !allowed.some((ok) => ok === keyOf(title) || ok.includes(keyOf(title)) || keyOf(title).includes(ok)));
  if (stray) return `提到了不放的《${stray}》`;
  if (length && (text.length > length.max * 1.5 || text.length < length.min * 0.5)) return `长度不对（要 ${length.min}–${length.max} 字）`;
  return '';
}

// 一首歌的卡片：只写拿到的事实。拿不到的行不写，模型就没得编。
export function songCard(song = {}) {
  const lines = [`《${song.title}》— ${song.artist}`];
  if (song.album && keyOf(song.album) !== keyOf(song.title)) lines.push(`专辑：《${song.album}》`);
  if (song.year) lines.push(`发行：${song.year} 年`);
  if (song.genre) lines.push(`曲风 / 语种：${song.genre}`);
  if (song.durationSec) lines.push(`时长：约 ${Math.round(song.durationSec / 60)} 分钟`);
  if (song.heard) lines.push(song.heard);
  // 选歌那一步大脑自己写的思路，里面的年份、乐器常常不对：只当思路，不当事实
  if (song.bridgeFrom) lines.push(`选它的思路（选歌时随手写的，不算事实；和上面冲突以上面为准）：${song.bridgeFrom}`);
  return lines.join('\n');
}

const QUICK = (event) => Number(event.listenedSec) < 20 || Number(event.listenRatio) < 0.2;
const name = (song) => `《${song?.title || ''}》`;

// 他刚才（30 分钟内）做了什么：只说真发生的。垫场歌、朋友推荐的不算他的口味，跳过。
export function recentActions(events = [], { now = Date.now(), windowMs = 30 * 60_000, ignore = () => false } = {}) {
  const lines = [];
  const recent = events.filter((event) => event?.song?.title && now - Date.parse(event.at) <= windowMs && !ignore(event));
  const skips = recent.filter((event) => event.type === 'skip' && QUICK(event));
  if (skips.length >= 2) lines.push(`他刚才很快切掉了 ${skips.slice(-2).map((e) => name(e.song)).join('、')}`);
  else if (skips.length === 1) lines.push(`他刚才没听几秒就切掉了${name(skips[0].song)}`);
  const liked = recent.filter((event) => ['favorite', 'explicit_like'].includes(event.type));
  if (liked.length) lines.push(`他刚才给${name(liked[liked.length - 1].song)}点了喜欢`);
  const done = recent.filter((event) => event.type === 'play_completed' && Number(event.listenRatio) >= 0.9);
  if (done.length >= 3 && !skips.length) lines.push(`他刚才连着把 ${done.length} 首都完整听完了，一首没切`);
  return lines.slice(0, 2);
}

// 本段口播的指令卡：角度、长短、能不能问好、要不要收尾，都只在这里说一次（以前散在五处，互相打架）。
export function planCard({ angle, length, greet = false, closing = '', drive = false, memory = false } = {}) {
  const size = LENGTHS[length] || LENGTHS.mid;
  return [
    '## 这一段口播（只听这一段的安排）',
    `- 切入角度：${ANGLES[angle]?.label || '听觉切片'}。${ANGLES[angle]?.text || ''}`,
    drive ? '- 长度：一句，20 字以内。' : `- 长度：${size.sentences}，${size.min}–${size.max} 字（不算演出标记）。`,
    greet ? '- 这是这一轮的头一段，可以很短地打个招呼或带一句时段，也可以不打。'
      : '- 不是头一段：不问好，不报时间、时段、星期，直接说。',
    closing ? `- 这是今晚最后一段：说完用这句结束语收尾，一字不改：「${closing}」` : '',
    memory ? '- 「可提往事」里的事可以轻轻提一句，也可以不提；提了就把那条的 id 填进 memoryRef。' : '',
    '- 只说「这一首」，不报下一首，不报菜单。',
  ].filter(Boolean).join('\n');
}

export const SAY_RULES = `只输出一个 JSON：{"say":"中文口播","memoryRef":null}
写法：
- 歌是已经定好的。你的事是在它响起前说一小段话，让人觉得你真的认识这首歌、也认识他。
- 事实只能来自下面的「歌曲卡」和「他刚才」：卡里没有的年份、专辑、创作故事、获奖、写给谁，一律不说；不引用歌词。没有材料就换个角度说（画面、立场、体感），别硬夸。
- 不用空泛的形容（「旋律好听」「很有感觉」「很治愈」），要具体。
- 除了「极简留白」，都要带出这首的歌名（《》）或歌手，让人知道放的是什么。
- 这些说法写油了，一律不用：${CLICHES.join('、')}。
- 数字写阿拉伯数字，歌名用《》，句末用全角句号、问号或感叹号，每句不超过 40 字。
- 不说「算法」「推荐位」「发现位」「冷门」「你没听过的」「热榜里挑的」。`;

// 拼第二步的提示词。不变的放前面（盒子按前缀缓存），每段都变的放后面。
export function buildSayPrompt({
  persona = '', relation = '', tone = '', personaNow = '', moment = '', prev = null, song, actions = [],
  recentSays = [], avoid = [], mentionable = '', card = '', retryNote = '',
} = {}) {
  return [
    persona,
    '## 口播的写法（严格只输出 JSON）\n' + SAY_RULES,
    relation ? '## 你们的关系（决定怎么说话，不要说出来）\n' + relation : '',
    tone,
    personaNow,
    recentSays.length ? '## 最近几段口播（开头、句式、意象都别重复）\n' + recentSays.map((say) => `- ${say}`).join('\n') : '',
    avoid.length ? `## 最近用多了的说法，这次别用\n${avoid.join('、')}` : '',
    '## 此刻\n' + moment,
    prev ? '## 刚才放的（上一首）\n' + songCard(prev) : '',
    actions.length ? '## 他刚才\n' + actions.map((line) => `- ${line}`).join('\n') : '',
    '## 这一首（马上要放的）\n' + songCard(song),
    mentionable ? '## 可提往事（只有这几条能提，挑不到就不提，绝不编）\n' + mentionable : '',
    card,
    retryNote ? `## 重写\n上一版的问题：${retryNote}。换个说法重写。` : '',
  ].filter(Boolean).join('\n\n');
}
