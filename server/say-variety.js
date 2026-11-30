// 口播不千篇一律：自动节目每一段的说法由程序轮换，不全靠大模型自觉。
// 实测的毛病：连着 5 段都用同一句开头（照抄听众几小时前的一句问候）、每段都念睡前结束语、
// 几乎每段都是「先放一首 A……再一首你没听过的 B」、连着几段「这个点还醒着」。只在提示词里写「说法每次都换」压不住。
// 这里只做判断，不读文件：context.js 把结果拼进提示词末尾（不动前面的缓存前缀）。

// 这一段从哪个角度说。每段换一个，最近用过的两个不再选。
export const SAY_ANGLES = Object.freeze({
  song: '只讲第一首的声音：嗓子、编曲、节奏给人的感觉；年份、曲风只用上面「最近听过」或候选里写明的，别的背景一概不说。第二首不提。',
  moment: '从此刻切入：他这会儿大概在做什么、天气或这一天走到哪儿了，歌名一笔带过、只提一首。',
  stance: '说你的立场：为什么偏偏这会儿推这首，喜欢就说喜欢，不太爱但他需要也直说。只提一首。',
  link: '用一句话讲两首歌之间的联系或反差，不用「先……再……」报顺序。',
  picture: '只讲第一首给人的一个具体画面或感觉，像形容一个场景，不堆形容词。',
});
// 夜里、准备睡、上班这些要安静的场景不聊闲话、不讲反差
const QUIET_SCENES = new Set(['work', 'late', 'sleep']);
const QUIET_ANGLES = ['song', 'moment', 'stance'];

export function createAnglePicker({ rng = Math.random, keep = 2 } = {}) {
  const recent = [];
  return {
    next({ sceneKey = '', single = false } = {}) {
      const pool = (QUIET_SCENES.has(sceneKey) ? QUIET_ANGLES : Object.keys(SAY_ANGLES)).filter((key) => !single || key !== 'link');
      const fresh = pool.filter((key) => !recent.includes(key));
      const choices = fresh.length ? fresh : pool;
      const key = choices[Math.floor(rng() * choices.length)] || choices[0];
      recent.push(key);
      while (recent.length > keep) recent.shift();
      return key;
    },
    get recent() { return [...recent]; },
  };
}

export function angleText(key) {
  return SAY_ANGLES[key] ? `## 这一段的说法\n${SAY_ANGLES[key]}` : '';
}

// 能不能问好、报时段：只有这一轮的头一段（30 分钟没开过口），或者时段档换了（比如过了 23 点）。
// 其余段一律不问好、不报「这个点」「周一晚上」，直接说事。
export const GREET_GAP_MS = 30 * 60_000;
// held：已经备好、还没开声的口播（还没进对话记录）。有的话这一期不是头一段：缓冲一口气备两期，不然两期都会问好。
export function greetingAllowed(messages = [], { now = Date.now(), tierOf = () => '', currentTier = '', held = [] } = {}) {
  if (held.some(Boolean)) return false;
  const last = [...messages].reverse().find((item) => item?.role === 'claudio' && Number(item.at));
  if (!last) return true;
  if (now - Number(last.at) > GREET_GAP_MS) return true;
  return Boolean(currentTier) && tierOf(new Date(Number(last.at))) !== currentTier;
}
export const NO_GREETING = '这段不是开头：不要问好，不要报时间、时段或星期（「早」「这个点」「周一晚上」这类都不要），直接说事。';

// 听众自己说过的话：只给最近 2 小时的；已经回过的标出来，免得每段都接同一句（同一句问候连接 5 次）。
export const USER_LINE_MAX_AGE_MS = 2 * 3600_000;
// skipAnswered：自动节目只要还没回过的（回过的那句该说的已经说了，场景另有记录）
export function freshUserLines(messages = [], { now = Date.now(), maxAgeMs = USER_LINE_MAX_AGE_MS, limit = 6, skipAnswered = false } = {}) {
  const lines = [];
  messages.forEach((item, index) => {
    if (item?.role !== 'user') return;
    const text = String(item.content || '').replace(/\s+/g, ' ').trim();
    if (!text || !(now - Number(item.at || 0) <= maxAgeMs)) return;
    const answered = messages.slice(index + 1).some((next) => next?.role === 'claudio');
    if (answered && skipAnswered) return;
    lines.push(answered ? `${text}（已经回过）` : text);
  });
  return lines.slice(-limit);
}

// 最近几段口播的开头分句和最后一句：开头和结束语都不许重复（以前只给开头，结束语连念 5 遍没人管）。
const CLAUSES = /[，。！？!?；;…]+/;
const SENTENCES = /[。！？!?…]+/;
export function recentSayShapes(says = [], { limit = 4 } = {}) {
  return says.filter(Boolean).slice(-limit).map((text) => {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    const head = flat.split(CLAUSES).map((p) => p.trim()).find(Boolean) || '';
    const sentences = flat.split(SENTENCES).map((p) => p.trim()).filter(Boolean);
    const tail = sentences.length > 1 ? sentences[sentences.length - 1] : '';
    if (!head) return '';
    return tail && tail !== head ? `- 开头「${head}」… 结尾「${tail}」` : `- 「${head}」`;
  }).filter(Boolean);
}

// 结束语一晚只说一次：睡眠定时剩 5 分钟内；或者听众说了要睡之后的头一段（只给这一次机会，没念也不再追着要，
// 免得「这是今晚最后一段」这句提示每段都在，口播段段都说「今晚最后一段」）。
// 以前「准备睡」场景里每一段都带结束语（实测一晚连念 5 遍）。
// chat：只有回他「要睡了」那句话时才算（后台节目提前备好、开声才进对话记录，靠记录判断会连着两期都带）。
export function closingDue({ sleep = null, scene = {}, messages = [], closing = '', chat = false } = {}) {
  if (!closing) return false;
  if (sleep?.remainingMin != null && sleep.remainingMin <= 5) return true;
  if (scene.key !== 'sleep' || !chat) return false;
  const since = Date.parse(scene.declared?.at || '') || 0;
  return !messages.some((item) => item?.role === 'claudio' && Number(item.at || 0) >= since);
}
