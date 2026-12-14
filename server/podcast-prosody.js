// 听讲送 Fish Drama 3 配音前的「朗读断句」与气口处理：
// 1. 只使用经 5090 实测确认有效的停顿与断句手段：自然中文标点、去句内引号/人名间隔号、意群边界切分，以及实测安全不编字的 [pause]。
//    绝不使用 <slow>（实测会编字），不传无效的 speed 字段。
// 2. 确定性规则层（prepareSpokenTextForDrama3 / splitSpokenTextForDrama3）始终生效，不依赖外部模型、离线重配同样受益。
// 3. 可选模型朗读断句层（annotateScriptProsody，走 gemini-4-hydrogen 低温 0.1）只调整标点与稀疏 [pause] 气口；
//    程序逐轮做严格字符一致性校验（去标点与 [pause] 后必须一字不差），任何增删改字立刻回退确定性规则，绝不改动核实事实或原文声字面。
import { estimateCost } from './podcast-budget.js';
import { stripTags } from './tts/tags.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_PROSODY_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_DRAMA3_MAX_CHARS = 64;
// 单句不可再按句号拆开时，只要不超过 fishgw 的 80 字上限（留出导演提示与安全余量），优先整句一次合成，避免把一句从中间劈成两半。
export const DEFAULT_DRAMA3_SINGLE_SENTENCE_MAX = 74;

const PAUSE_TOKEN_PLACEHOLDER = '\uE000';
const PAUSE_TAG_RE = /\[(?:pause|停顿|停一下)\]/gi;
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const CHAR_CHECK_STRIP_RE = /[\s\u3000.,，。！？!?;；:：、'"“”‘’「」『』《》〈〉（）()[\]【】—–\-…·~～/\\|]+/g;
const NUM_SEP_PROTECT_MAP = new Map([
  ['.', '\uE010'],
  [':', '\uE011'],
  ['：', '\uE012'],
  ['/', '\uE013'],
  ['-', '\uE014'],
  [',', '\uE015'],
  ['，', '\uE016'],
  ['、', '\uE017'],
]);
const NUM_SEP_RESTORE_MAP = new Map([...NUM_SEP_PROTECT_MAP.entries()].map(([k, v]) => [v, k]));
const NUM_TOKEN_RE = /\d+(?:[.:：/\-,，、]\d+)*/g;

export function spokenCharLen(text) {
  const clean = String(text || '').replace(PAUSE_TAG_RE, '');
  let n = 0;
  for (const ch of clean) {
    if (CJK_RE.test(ch)) n += 1;
    else if (/[A-Za-z0-9]/.test(ch)) n += 0.5;
    else if (/\S/.test(ch)) n += 0.35;
  }
  return n;
}

function countCjk(text) {
  const m = String(text || '').match(/[\u4e00-\u9fff\u3400-\u4dbf]/g);
  return m ? m.length : 0;
}

// 提取原文/候选文本中所有数字串（保留数字两侧的 . : ： / - , ， 、，且不剥空白与标记，防拆分合并数字）。
export function extractNumericTokens(text) {
  const cleaned = String(text || '').replace(/<\/?[A-Za-z][^>]*>/g, '');
  return cleaned.match(NUM_TOKEN_RE) || [];
}

// 严格字面一致性基准：剥离一般标点、空白、[pause] 以及尖括号标记，但保留数字两侧的 . : ： / - , ， 、。
export function canonicalSpeechChars(text) {
  const protectedNums = String(text || '')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(PAUSE_TAG_RE, '')
    .replace(/(?<=\d)([.:：/\-,，、])(?=\d)/g, (_, sep) => NUM_SEP_PROTECT_MAP.get(sep) || sep);
  return protectedNums
    .replace(CHAR_CHECK_STRIP_RE, '')
    .replace(/[\uE010-\uE017]/g, (tok) => NUM_SEP_RESTORE_MAP.get(tok) || '')
    .toLowerCase();
}

// 校验模型产出的朗读断句稿 ttsText 与原台词 text 是否一字不差（只允许非数字内标点/空白/[pause] 变化，数字串必须逐个完全一致）。
export function validateProsodyText(originalText, candidateText) {
  const orig = String(originalText || '').trim();
  const cand = String(candidateText || '').trim();
  if (!orig || !cand) return { ok: false, reason: 'empty' };
  // 禁止出现任何非 [pause] 的标签（尤其 <slow> 等会编字的尖括号标签）
  if (/<[^>]*>/.test(cand)) return { ok: false, reason: 'disallowed_angle_tag' };
  const strippedOtherBrackets = cand.replace(PAUSE_TAG_RE, '');
  if (/[[［【][^\]］】]*[\]］】]/.test(strippedOtherBrackets)) {
    return { ok: false, reason: 'disallowed_bracket_tag' };
  }
  const origNums = extractNumericTokens(orig);
  const candNums = extractNumericTokens(cand);
  if (origNums.length !== candNums.length || origNums.some((n, i) => n !== candNums[i])) {
    return { ok: false, reason: 'number_mismatch' };
  }
  if (canonicalSpeechChars(orig) !== canonicalSpeechChars(cand)) {
    return { ok: false, reason: 'text_mismatch' };
  }
  return { ok: true, reason: 'ok' };
}

// 修正最常让 Drama 3 断错气口的「把/将」字句短宾语后多余逗号，前提是合并后的分句不超过 16 个汉字。
function removeHarmfulBaCommas(text) {
  return String(text || '').replace(
    /([把将])([\u4e00-\u9fff]{2,7})[，,]\s*(都|全|悄悄|直接|彻底|立刻|马上|一下|慢慢|轻轻|暗暗|压|瞒|藏|派|叫|叫做|称为|建成|建造成|写|放|说|看|当|当成|算|扔|丢|拆|拉|推|留)/g,
    (full, prep, obj, verb, offset, str) => {
      const prevPunct = Math.max(
        str.lastIndexOf('，', offset),
        str.lastIndexOf('。', offset),
        str.lastIndexOf('！', offset),
        str.lastIndexOf('？', offset),
        str.lastIndexOf('；', offset),
        str.lastIndexOf('：', offset),
      );
      const nextSlice = str.slice(offset + full.length);
      const nextRel = nextSlice.search(/[，,。！？!?；;：:]/);
      const clause = str.slice(prevPunct + 1, offset) + prep + obj + verb + (nextRel >= 0 ? nextSlice.slice(0, nextRel) : nextSlice);
      if (countCjk(clause) <= 16) return `${prep}${obj}${verb}`;
      return full;
    },
  );
}

// 对超过 16 个汉字且完全没有内部标点的长分句，只在明确的多字意群边界补一个逗号（绝不使用单字边界，避免把「上市 / 后来 / 下午班 / 中层 / 克里斯」等词从中间劈开）。
const SAFE_AFTER_BOUNDARY_RE = /(?:的时候|以后|之后呢|之后|之前|来说|而言|里面|当中|上面|下面|以内|以外|期间)/g;
const SAFE_BEFORE_BOUNDARY_RE = /(?:但是|可是|然而|所以|因此|而是|并且|而且|然后|接着|反而|其实|因为|如果|只要|只有|不过|否则|结果|最后|同时|另外|也就是说|换句话说)/g;

function insertSenseCommaInLongClause(clause) {
  const cjkTotal = countCjk(clause);
  if (cjkTotal <= 16) return clause;

  const target = Math.floor(clause.length * 0.48);
  const candidates = [];

  const addCandidate = (idx, priority) => {
    if (idx <= 0 || idx >= clause.length) return;
    const left = clause.slice(0, idx);
    const right = clause.slice(idx);
    const leftCjk = countCjk(left);
    const rightCjk = countCjk(right);
    if (leftCjk < 5 || rightCjk < 5) return;
    // 绝不拆在「的/了/着/地/得」之前，也不拆在紧跟「的/之」之后把定语和中心词劈开
    if (/^[的了着地得之]/.test(right)) return;
    if (/[的之]$/.test(left)) return;
    // 绝不拆在「把/将/被/给/向/对/从/跟/和/与」之后
    if (/[把将被给向对从跟和与]$/.test(left)) return;
    const dist = Math.abs(idx - target);
    candidates.push({ idx, score: priority * 100 - dist });
  };

  for (const m of clause.matchAll(SAFE_BEFORE_BOUNDARY_RE)) {
    addCandidate(m.index, 3);
  }
  for (const m of clause.matchAll(SAFE_AFTER_BOUNDARY_RE)) {
    addCandidate(m.index + m[0].length, 2.5);
  }

  if (!candidates.length) return clause;
  candidates.sort((a, b) => b.score - a.score);
  const cut = candidates[0].idx;
  const left = clause.slice(0, cut);
  const right = clause.slice(cut);
  return `${insertSenseCommaInLongClause(left)}，${insertSenseCommaInLongClause(right)}`;
}

function addSenseGroupCommas(text) {
  // 按已有标点与 [pause] 占位符分段，只对过长无标点片段做安全补逗
  const parts = String(text || '').split(/([，,。！？!?；;：:、\uE000]+)/);
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i] && countCjk(parts[i]) > 16) {
      parts[i] = insertSenseCommaInLongClause(parts[i]);
    }
  }
  return parts.join('');
}

// 送 Fish Drama 3 之前的确定性朗读清洗：
// - 保留唯一实测有效的句内停顿标记 [pause]（其余所有演出标记一律剥离，绝不放行 <slow>）；
// - 去掉句内引号（“”""「」『』）与中文人名间隔号（·），避免 Drama 3 在引号/间隔号处硬停顿；
// - 把句中破折号 —— / 省略号 …… 规范成自然停顿（，[pause] ）；
// - 清理「把」字句里的多余逗号，并为超长无标点意群补安全逗号；
// - 末尾弱标点收成句号，防止 Drama 3 EOS 拖静。
export function prepareSpokenTextForDrama3(text, { allowPauseTag = true, maxPauseTags = 2 } = {}) {
  let s = String(text || '').trim();
  if (!s) return '';

  // 先用占位符护住白名单 [pause]，再用 stripTags 彻底清掉所有其它方括号/尖括号标签（含 <slow>）
  if (allowPauseTag) {
    s = s.replace(PAUSE_TAG_RE, PAUSE_TOKEN_PLACEHOLDER);
  }
  s = stripTags(s);

  // 中文人名/词中间的间隔号（如「丹尼尔·卡尼曼」）会让 Drama 3 在名字中间断气，直接连读
  s = s.replace(/([\u4e00-\u9fff])\s*[·•・]\s*([\u4e00-\u9fff])/g, '$1$2');

  // 去掉会诱发 Drama 3 异常停顿的句内引号，保留里面的文字和标点
  s = s.replace(/[“”「」『』"]/g, '');

  // 句中破折号 —— 和省略号 …… 换成自然气口（末尾的留给收口规则）
  const dashPause = allowPauseTag ? `，${PAUSE_TOKEN_PLACEHOLDER} ` : '，';
  s = s.replace(/\s*(?:——+|……+|\.{3,})\s*(?=[^\s，,。！？!?；;：:])/g, dashPause);
  s = s.replace(/\s*(?:——+|……+|\.{3,})\s*$/g, '。');

  // 清理多余的「把/将」字句短宾语逗号，并对超长无标点片段补安全逗号
  s = removeHarmfulBaCommas(s);
  s = addSenseGroupCommas(s);

  // 规范空白与连续标点
  s = s
    .replace(/\s+/g, ' ')
    .replace(/([，,；;：:])\s*([，,；;：:])+/g, '$1')
    .replace(new RegExp(`${PAUSE_TOKEN_PLACEHOLDER}(?:\\s*${PAUSE_TOKEN_PLACEHOLDER})+`, 'g'), PAUSE_TOKEN_PLACEHOLDER)
    .replace(new RegExp(`^\\s*${PAUSE_TOKEN_PLACEHOLDER}\\s*`, 'g'), '')
    .replace(new RegExp(`\\s*${PAUSE_TOKEN_PLACEHOLDER}\\s*$`, 'g'), '')
    .replace(new RegExp(`\\s*${PAUSE_TOKEN_PLACEHOLDER}\\s*([。！？!?])`, 'g'), '$1')
    .trim();

  // 限制单段 [pause] 数量并放回标准形态
  if (allowPauseTag) {
    let seen = 0;
    s = s.replace(new RegExp(`\\s*${PAUSE_TOKEN_PLACEHOLDER}\\s*`, 'g'), () => {
      if (seen >= maxPauseTags) return ' ';
      seen += 1;
      return ' [pause] ';
    });
  } else {
    s = s.replace(new RegExp(`\\s*${PAUSE_TOKEN_PLACEHOLDER}\\s*`, 'g'), ' ');
  }

  s = s
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([，。！？；：、,.!?;:])/g, '$1')
    .replace(/([，。！？；：、])\s*\[pause\]/g, '$1 [pause]')
    .trim();

  // 末尾弱标点收成句号，防止 Drama 3 EOS 卡死拖静
  s = s.replace(/[,，:：;；、—–-]+(?=[”」』）》\]"']*$)/, '。');
  return s;
}

function splitKeepingDelim(str, re) {
  const raw = str.split(re);
  const out = [];
  for (let i = 0; i < raw.length; i += 2) {
    const piece = `${raw[i] || ''}${raw[i + 1] || ''}`.trim();
    if (piece) out.push(piece);
  }
  return out;
}

function finalizeDrama3Chunk(piece, { allowPauseTag = true } = {}) {
  let s = String(piece || '').trim();
  // 去掉段首或段尾残留的 [pause]
  s = s.replace(/^(?:\[pause\]\s*)+/gi, '').replace(/(?:\s*\[pause\])+$/gi, '').trim();
  if (!allowPauseTag) s = s.replace(PAUSE_TAG_RE, '').replace(/\s+/g, ' ').trim();
  s = s.replace(/[,，:：;；、—–-]+(?=[”」』）》\]"']*$)/, '。');
  return s.trim();
}

// 在若干原子单位（句子或大意群）之间做最优均衡分组：在段数最少且每段 ≤ maxChars 的前提下，最小化各段长度方差，彻底杜绝「前满后碎（如 58 + 13）」。
function packBalanced(units, maxChars) {
  const n = units.length;
  const lengths = units.map((u) => spokenCharLen(u));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (total <= maxChars || n <= 1) return [units.join('')];

  // 计算最少需要的段数 greedyCount
  let greedyCount = 1;
  let cur = 0;
  for (const l of lengths) {
    if (cur > 0 && cur + l > maxChars) {
      greedyCount += 1;
      cur = l;
    } else {
      cur += l;
    }
  }
  const ideal = total / greedyCount;

  // 前缀和
  const pref = [0];
  for (let i = 0; i < n; i += 1) pref.push(pref[i] + lengths[i]);

  // dp[k][i] = 将前 i 个单位分成 k 段的最小代价；回溯 split[k][i]
  const INF = Number.POSITIVE_INFINITY;
  const dp = Array.from({ length: greedyCount + 1 }, () => Array(n + 1).fill(INF));
  const prevIdx = Array.from({ length: greedyCount + 1 }, () => Array(n + 1).fill(-1));
  dp[0][0] = 0;

  for (let k = 1; k <= greedyCount; k += 1) {
    for (let i = k; i <= n; i += 1) {
      for (let j = k - 1; j < i; j += 1) {
        if (dp[k - 1][j] === INF) continue;
        const segLen = pref[i] - pref[j];
        // 允许单元素超过 maxChars 的兜底（仅 j === i - 1）
        if (segLen > maxChars && j < i - 1) continue;
        const shortPenalty = segLen < 12 ? (12 - segLen) * 8 : 0;
        const cost = dp[k - 1][j] + (segLen - ideal) ** 2 + shortPenalty;
        if (cost < dp[k][i]) {
          dp[k][i] = cost;
          prevIdx[k][i] = j;
        }
      }
    }
  }

  if (dp[greedyCount][n] < INF) {
    const groups = [];
    let idx = n;
    for (let k = greedyCount; k >= 1; k -= 1) {
      const start = prevIdx[k][idx];
      groups.push(units.slice(start, idx).join(''));
      idx = start;
    }
    return groups.reverse();
  }

  // 极端兜底：贪心切分
  const chunks = [];
  let buf = [];
  let bufLen = 0;
  for (let i = 0; i < n; i += 1) {
    if (buf.length > 0 && bufLen + lengths[i] > maxChars) {
      chunks.push(buf.join(''));
      buf = [units[i]];
      bufLen = lengths[i];
    } else {
      buf.push(units[i]);
      bufLen += lengths[i];
    }
  }
  if (buf.length) chunks.push(buf.join(''));
  return chunks;
}

// 送 Fish Drama 3 的意群安全分段器：
// 1. 优先整轮一次合成（默认上限 64 等效字；单句无句号时放宽到 74 字，不把一句原文/长句从中间劈开）；
// 2. 多句超长时只在句末标点（。！？；）处做均衡切分，绝不留 7 字孤尾；
// 3. 仅当单个完整句子本身超过 singleSentenceMax 时，才在逗号/冒号/[pause] 意群边界切分，绝不在顿号（、）或词中间切分。
export function splitSpokenTextForDrama3(text, {
  maxChars = DEFAULT_DRAMA3_MAX_CHARS,
  singleSentenceMax = DEFAULT_DRAMA3_SINGLE_SENTENCE_MAX,
  allowPauseTag = true,
  alreadyPrepared = false,
} = {}) {
  const clean = alreadyPrepared ? String(text || '').trim() : prepareSpokenTextForDrama3(text, { allowPauseTag });
  if (!clean) return [];
  if (!maxChars || maxChars <= 0) return [finalizeDrama3Chunk(clean, { allowPauseTag })].filter(Boolean);

  const effSingleMax = Math.max(maxChars, singleSentenceMax);
  const totalLen = spokenCharLen(clean);
  if (totalLen <= maxChars) return [finalizeDrama3Chunk(clean, { allowPauseTag })].filter(Boolean);

  // 先按句末标点拆句（保留引号闭合与可选紧随 [pause]）
  const sentences = splitKeepingDelim(clean, /([。！？!?；;]+[”」』）》\]"']*(?:\s*\[pause\])?)/);
  if (sentences.length === 1 && totalLen <= effSingleMax) {
    return [finalizeDrama3Chunk(clean, { allowPauseTag })].filter(Boolean);
  }

  // 检查是否存在单句超长：只在超过 effSingleMax（或显式调用者传了更小上限如 48 且单句超长）时才按逗号/冒号/[pause] 切分，绝不按顿号 `、` 切！
  const clauseLimit = maxChars < DEFAULT_DRAMA3_MAX_CHARS ? maxChars : effSingleMax;
  const units = [];
  for (const sent of sentences) {
    if (spokenCharLen(sent) <= clauseLimit) {
      units.push(sent);
    } else {
      // 只按逗号、冒号或 [pause] 切，严禁按顿号（、）切断并列短语！
      const clauses = splitKeepingDelim(sent, /((?:[，,：:]+(?:\s*\[pause\])?)|(?:\[pause\]))/);
      if (clauses.length > 1) {
        units.push(...clauses);
      } else {
        units.push(sent);
      }
    }
  }

  const rawChunks = packBalanced(units, maxChars);
  return rawChunks
    .map((p) => finalizeDrama3Chunk(p, { allowPauseTag }))
    .filter(Boolean);
}

// 构建低成本「朗读断句」模型提示词（仅对标点与 [pause] 做气口打磨，严禁改任何字）。
export function buildProsodyPolishPrompt(chapters = []) {
  const items = [];
  for (let ci = 0; ci < chapters.length; ci += 1) {
    const ch = chapters[ci] || {};
    for (let ti = 0; ti < (ch.turns || []).length; ti += 1) {
      const t = ch.turns[ti] || {};
      if (!String(t.text || '').trim()) continue;
      items.push({
        id: `${ci}.${ti}`,
        speaker: t.speaker === 'B' ? 'B' : 'A',
        kind: t.kind || '',
        text: String(t.text || '').trim(),
      });
    }
  }

  return [
    '你是一位中文有声书配音导演，正在给 Fish Drama 3 中文语音合成模型做「朗读断句与气口标注」。',
    '下面是一期已经核实过的播客台词列表（每条含 id、speaker、text）。你的任务只做一件事：为每一条产出最适合朗读的 ttsText。',
    '',
    '【绝对铁律（程序会逐字校验，违规该条直接作废）】',
    '1. 严禁增加、删除、替换或调换任何一个汉字、数字、英文字母！只允许调整标点符号和插入稀疏的 [pause]。',
    '2. 只允许使用中文标点（，。！？；：、）和唯一确认安全的停顿标记 [pause]。严禁使用 <slow>、<fast>、<whisper>、<soft>、[sigh] 或任何其他尖括号/方括号标签。',
    '3. 不要保留句内引号（“”「」""）和人名间隔号（·），因为语音模型会在引号和间隔号处生硬停顿，直接去掉引号和间隔号、保留里面的文字即可。',
    '',
    '【断句与气口打磨原则】',
    '1. 去掉拆散语法意群的多余逗号：绝不在「把/将」字句短宾语后加逗号（错：「把用药错误，悄悄瞒在心里」→ 对：「把用药错误悄悄瞒在心里」），也不要在简短主谓之间硬加逗号（错：「团队学习行为，对绩效解释力最大」→ 对：「团队学习行为对绩效解释力最大」）。',
    '2. 补齐过长无标点分句的自然气口：凡是超过 14 个汉字还没有标点的分句，在最自然的意群边界（如时间/地点/条件状语后，或转折/因果连词前）补一个逗号，但绝不把一个完整词语劈开。',
    '3. 修复把一句没说完的话砸断的假句号：如「假如你带团队。碰上有人报错。」改为「假如你带团队，碰上有人报错。」；反过来，太长的逗号连串可在语义完结处收成句号。',
    '4. 稀疏放置 [pause]（每条最多 1 处，全篇只在真正需要悬念停顿、反差揭晓或重点转折前的逗号后放，例如「报表上的数字，[pause] 往往不是实际犯的错」）；普通叙述句不要滥用 [pause]，绝不放在句首或句尾。',
    '5. speaker="B" 是原文声，保持平实克制，只清理引号/破折号和明显卡口处，不要加多余 [pause]。',
    '',
    '【输出：严格的 JSON，不要任何额外文字】',
    '{"items": [{"id": "0.0", "ttsText": "..."}]}',
    '',
    '=== 待做朗读断句的台词 ===',
    JSON.stringify(items, null, 2),
  ].join('\n');
}

function extractCandidateTextLocal(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p) => p && p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

function parseJsonLocal(jsonText) {
  try {
    return JSON.parse(jsonText);
  } catch {
    const cleaned = String(jsonText || '').replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    return JSON.parse(cleaned);
  }
}

// 调用低温轻量模型（默认 gemini-4-hydrogen）逐轮生成朗读断句 ttsText，并逐轮跑严格字符一致性核验；
// 任何未通过核验的轮次或请求失败均静默回退确定性规则，不阻断出片、不改变原台词 text。
export async function annotateScriptProsody({
  apiKey,
  chapters,
  model = process.env.PODCAST_PROSODY_MODEL || DEFAULT_PROSODY_MODEL,
  budget = null,
  fetchFn = fetch,
  onProgress = () => {},
} = {}) {
  const safeChapters = (Array.isArray(chapters) ? chapters : []).map((ch) => ({
    ...ch,
    turns: Array.isArray(ch.turns) ? ch.turns.map((t) => ({ ...t })) : [],
  }));

  if (!apiKey || !safeChapters.length) {
    let ruleAdjusted = 0;
    for (const ch of safeChapters) {
      for (const t of ch.turns) {
        const prepared = prepareSpokenTextForDrama3(t.text);
        if (prepared && prepared !== t.text) {
          t.ttsText = prepared;
          ruleAdjusted += 1;
        }
      }
    }
    return {
      chapters: safeChapters,
      usedModel: false,
      model: 'deterministic',
      stats: { total: safeChapters.reduce((n, c) => n + c.turns.length, 0), modelAccepted: 0, modelRejected: 0, ruleAdjusted },
      cost: { usd: 0 },
    };
  }

  budget?.assertMonthlyBudget();
  const prompt = buildProsodyPolishPrompt(safeChapters);
  const res = await fetchFn(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
        maxOutputTokens: 32768,
      },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`朗读断句模型 ${model} 请求失败 (${res.status}): ${rawText.slice(0, 240)}`);
  }
  const data = JSON.parse(rawText);
  const jsonText = extractCandidateTextLocal(data);
  const usage = data?.usageMetadata || {};
  const cost = estimateCost(model, usage, {
    fallbackInputChars: prompt.length,
    fallbackOutputChars: jsonText.length,
  });
  budget?.addSpend(cost.usd);

  let byId = new Map();
  if (jsonText) {
    try {
      const parsed = parseJsonLocal(jsonText);
      const list = Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed) ? parsed : []);
      for (const item of list) {
        if (item?.id && typeof item?.ttsText === 'string') {
          byId.set(String(item.id), item.ttsText);
        }
      }
    } catch (err) {
      onProgress(`朗读断句 JSON 解析失败，全部回退确定性规则（$${cost.usd.toFixed(4)} 已入账）：${err.message}`);
    }
  }

  let total = 0;
  let modelAccepted = 0;
  let modelRejected = 0;
  let ruleAdjusted = 0;

  for (let ci = 0; ci < safeChapters.length; ci += 1) {
    const ch = safeChapters[ci];
    for (let ti = 0; ti < ch.turns.length; ti += 1) {
      const turn = ch.turns[ti];
      total += 1;
      const id = `${ci}.${ti}`;
      const cand = byId.get(id);
      let chosen = '';
      if (cand) {
        const check = validateProsodyText(turn.text, cand);
        if (check.ok) {
          chosen = prepareSpokenTextForDrama3(cand, { allowPauseTag: turn.speaker !== 'B', maxPauseTags: 1 });
          modelAccepted += 1;
        } else {
          modelRejected += 1;
          chosen = prepareSpokenTextForDrama3(turn.text, { allowPauseTag: turn.speaker !== 'B', maxPauseTags: 1 });
          ruleAdjusted += 1;
        }
      } else {
        chosen = prepareSpokenTextForDrama3(turn.text, { allowPauseTag: turn.speaker !== 'B', maxPauseTags: 1 });
        if (chosen !== turn.text) ruleAdjusted += 1;
      }
      if (chosen && chosen !== turn.text) {
        turn.ttsText = chosen;
      } else {
        delete turn.ttsText;
      }
    }
  }

  onProgress(`朗读断句完成（${model}，花费 $${cost.usd.toFixed(4)}）：模型通过 ${modelAccepted}/${total}，字符校验回退 ${modelRejected}，规则修正 ${ruleAdjusted}`);

  return {
    chapters: safeChapters,
    usedModel: true,
    model,
    stats: { total, modelAccepted, modelRejected, ruleAdjusted },
    cost,
  };
}
