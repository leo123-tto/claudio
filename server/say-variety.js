// 口播不千篇一律：问好、结束语、听众的话、最近口播的开头结尾，由程序判断，不全靠大模型自觉。
// 自动节目的切入角度和长短在 say-plan.js（2026-12 起口播是歌定了以后单独写的）。
// 实测的毛病：连着 5 段都用同一句开头（照抄听众几小时前的一句问候）、每段都念睡前结束语、
// 几乎每段都是「先放一首 A……再一首你没听过的 B」、连着几段「这个点还醒着」。只在提示词里写「说法每次都换」压不住。
// 这里只做判断，不读文件：context.js 把结果拼进提示词末尾（不动前面的缓存前缀）。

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
