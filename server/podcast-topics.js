// 每周听讲课程表（topics.json）与听众画像配置（profile.json），均存数据目录 podcasts/，不进仓库。
// 源码中只保留通用领域课程与默认画像；个人职业背景、业务场景与领域定制落点放在数据目录 profile.json / topics.json 中。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { estimateCost } from './podcast-budget.js';

export const DOMAINS = ['AI', '心理', '管理', '金融'];
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_AUDIENCE = '一位希望系统掌握 AI、心理学、管理学与金融学核心知识的职场专业人士与团队管理者。';
export const DEFAULT_LISTENER_BLOCK = '听众是一位不写代码的专业人士，下面用「你」称呼。除此之外对他一无所知，不要写任何关于他个人的话。';

// 片尾接上下期预告（原样来自课程表下一题的 hook 字段；没有 hook 就不追加；前面停 0.9 秒 beat）。
export function appendNextHook(script, hookText = '') {
  const cleanHook = String(hookText || '').trim();
  if (!cleanHook || !Array.isArray(script?.chapters) || script.chapters.length === 0) {
    return script;
  }
  const chapters = script.chapters.map((ch) => ({
    ...ch,
    turns: Array.isArray(ch.turns) ? ch.turns.map((t) => ({ ...t })) : [],
  }));
  const lastChapter = chapters[chapters.length - 1];
  const turns = lastChapter.turns;
  if (turns.length && turns[turns.length - 1]?.kind === 'next') {
    turns[turns.length - 1] = { speaker: 'A', text: cleanHook, kind: 'next' };
  } else {
    if (turns.length && !turns[turns.length - 1].pause) {
      turns[turns.length - 1].pause = 'beat';
    }
    turns.push({ speaker: 'A', text: cleanHook, kind: 'next' });
  }
  return { ...script, chapters };
}

// 通用 AI 进阶主线 6 题（零个人或特定机构信息，可进公开仓）；个人定制落点由数据目录 profile.json 注入。
export const DEFAULT_AI_TOPICS = [
  {
    domain: 'AI',
    title: '深度学习基础：神经网络怎么学（梯度下降与反向传播）',
    why: '看懂模型参数到底怎么通过误差一步步更新，才能明白训练和微调到底在改什么、为什么会过拟合。',
    query: 'backpropagation stochastic gradient descent optimization deep learning',
    seminalHint: 'Rumelhart Hinton Williams 1986 Learning representations by back-propagating errors; LeCun Bengio Hinton 2015 Deep learning',
  },
  {
    domain: 'AI',
    title: 'Transformer 与注意力机制：大模型为什么能读懂长文档',
    why: '搞清注意力计算与上下文窗口的显存开销，才能判断超长文档该如何切分与喂给模型。',
    query: 'Transformer self-attention mechanism long context scaling laws survey',
    seminalHint: 'Vaswani 2017 Attention Is All You Need',
  },
  {
    domain: 'AI',
    title: '预训练与微调的区别：SFT 和指令微调到底改了什么',
    why: '分清「注入新知识」与「调整输出格式和风格」，避免拿历史文档盲目全量微调却收效甚微。',
    query: 'supervised fine-tuning instruction tuning LIMA pretrained language models',
    seminalHint: 'Wei 2022 Finetuned Language Models Are Zero-Shot Learners; Zhou 2023 LIMA Less Is More for Alignment',
  },
  {
    domain: 'AI',
    title: '参数高效微调：LoRA 与 QLoRA 怎么把微调装进单卡',
    why: '弄清低秩适配与 4-bit 量化微调的显存账，算清楚中等规模开源模型单卡或双卡能不能跑得动。',
    query: 'LoRA low-rank adaptation QLoRA quantized fine-tuning large language models',
    seminalHint: 'Hu 2021 LoRA Low-Rank Adaptation; Dettmers 2023 QLoRA Efficient Finetuning of Quantized LLMs',
  },
  {
    domain: 'AI',
    title: '偏好对齐：从 RLHF 到 DPO，怎么让模型按你的标准写东西',
    why: '理解怎么用「好样本 vs 差样本」成对反馈教会模型风格和分寸，而不是只靠写死规则。',
    query: 'RLHF InstructGPT direct preference optimization DPO language model alignment',
    seminalHint: 'Ouyang 2022 Training language models to follow instructions with human feedback; Rafailov 2023 Direct Preference Optimization',
  },
  {
    domain: 'AI',
    title: '混合专家模型（MoE）与路径抉择：什么时候微调、什么时候用 RAG',
    why: '看懂 MoE 稀疏激活的硬件与微调特点，做出「微调开源模型 vs 知识库 RAG」的务实取舍。',
    query: 'mixture of experts MoE fine-tuning vs retrieval augmented generation RAG knowledge injection',
    seminalHint: 'Jiang 2024 Mixtral of Experts; Lewis 2020 Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
  },
];

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function parseListenerMarkdown(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const bodyLines = [];
  const terms = [];
  for (const line of lines) {
    const m = line.trim().match(/^关键词[:：]\s*(.+)$/);
    if (m) {
      for (const piece of m[1].split(/[,，、]+/)) {
        const clean = piece.trim();
        if (clean) terms.push(clean);
      }
    } else {
      bodyLines.push(line);
    }
  }
  const listenerBlock = bodyLines.join('\n').trim();
  return {
    listenerBlock: listenerBlock || DEFAULT_LISTENER_BLOCK,
    profileTerms: [...new Set(terms)],
  };
}

// 从数据目录读取听众个人画像、领域落点、音色偏好（podcasts/profile.json）与 v3 画像（podcasts/listener.md，不进仓库）；不存在时回落通用默认。
export function loadPodcastProfile({ dir = config.paths.podcasts } = {}) {
  const file = path.join(dir, 'profile.json');
  const listenerFile = path.join(dir, 'listener.md');
  const raw = readJsonSafe(file, null);
  const audience = String(raw?.audience || '').trim() || DEFAULT_AUDIENCE;
  const domainFocus = {};
  if (raw?.domainFocus && typeof raw.domainFocus === 'object') {
    for (const [k, v] of Object.entries(raw.domainFocus)) {
      const text = String(v || '').trim();
      if (text) domainFocus[k] = text;
    }
  }
  const rawVoices = raw?.voices && typeof raw.voices === 'object' ? raw.voices : {};
  const voices = {
    voiceA: String(rawVoices.voiceA || '').trim(),
    voiceB: String(rawVoices.voiceB || '').trim(),
    exclude: Array.isArray(rawVoices.exclude)
      ? rawVoices.exclude.map((s) => String(s || '').trim()).filter(Boolean)
      : [],
  };
  let listenerRaw = '';
  try {
    listenerRaw = fs.readFileSync(listenerFile, 'utf8');
  } catch { /* 无 listener.md 时回落通用默认 */ }
  const { listenerBlock, profileTerms } = listenerRaw.trim()
    ? parseListenerMarkdown(listenerRaw)
    : { listenerBlock: DEFAULT_LISTENER_BLOCK, profileTerms: [] };
  return { file, listenerFile, audience, domainFocus, voices, listenerBlock, profileTerms };
}

export function normalizeDomain(input) {
  const s = String(input || '').trim();
  if (/^ai$/i.test(s) || s === '人工智能') return 'AI';
  if (s === '心理' || s === '心理学') return '心理';
  if (s === '管理' || s === '管理学') return '管理';
  if (s === '金融' || s === '理财' || s === '财务') return '金融';
  throw new Error(`领域必须是 ${DOMAINS.join(' / ')} 之一（收到：${s || '空'}）`);
}

function slugifyId(domain, index, existingIds) {
  const prefix = { AI: 'ai', 心理: 'psy', 管理: 'mgmt', 金融: 'fin' }[domain] || 'topic';
  let n = index;
  while (true) {
    const id = `${prefix}-${String(n).padStart(2, '0')}`;
    if (!existingIds.has(id)) {
      existingIds.add(id);
      return id;
    }
    n += 1;
  }
}

// 四个领域轮播交错排布，避免连续几期都是同一领域。
export function interleaveByDomain(items) {
  const buckets = new Map(DOMAINS.map((d) => [d, []]));
  for (const item of items) {
    const d = normalizeDomain(item.domain);
    buckets.get(d).push({ ...item, domain: d });
  }
  const out = [];
  let added = true;
  while (added) {
    added = false;
    for (const d of DOMAINS) {
      const next = buckets.get(d).shift();
      if (next) {
        out.push(next);
        added = true;
      }
    }
  }
  return out;
}

export function createTopicQueue({ dir = config.paths.podcasts } = {}) {
  const file = path.join(dir, 'topics.json');

  function load() {
    const raw = readJsonSafe(file, null);
    if (!raw || !Array.isArray(raw.topics)) return [];
    return raw.topics;
  }

  function save(topics) {
    writeJsonAtomic(file, {
      version: 1,
      updatedAt: new Date().toISOString(),
      topics,
    });
  }

  function list() {
    return load();
  }

  function upcoming(limit = 2) {
    return load()
      .filter((t) => t.status === 'pending')
      .slice(0, limit)
      .map((t) => ({
        id: t.id,
        domain: t.domain,
        title: t.title,
        why: t.why || '',
      }));
  }

  function peekNext({ domain = '' } = {}) {
    const want = domain ? normalizeDomain(domain) : '';
    return load().find((t) => t.status === 'pending' && (!want || t.domain === want)) || null;
  }

  function findById(id) {
    return load().find((t) => t.id === id) || null;
  }

  // 返回课程表里指定题目 id 之后的第一个待讲（pending）题目，用于片尾接下期预告。
  function nextAfter(id) {
    const topics = load();
    const idx = topics.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    return topics.slice(idx + 1).find((t) => t.status === 'pending') || null;
  }

  function normalizeExtraFields(item = {}) {
    const out = {};
    if (item.form) out.form = String(item.form).trim();
    if (item.mechanism) out.mechanism = String(item.mechanism).trim();
    if (Array.isArray(item.pinnedSources) && item.pinnedSources.length) {
      out.pinnedSources = item.pinnedSources.map((s) => ({
        url: String(s?.url || '').trim(),
        ...(s?.fulltextUrl ? { fulltextUrl: String(s.fulltextUrl).trim() } : {}),
        kind: s?.kind === 'background' ? 'background' : 'paper',
        ...(s?.title ? { title: String(s.title).trim() } : {}),
        ...(s?.authors ? { authors: s.authors } : {}),
        ...(s?.journal ? { journal: String(s.journal).trim() } : {}),
        ...(s?.volume ? { volume: String(s.volume).trim() } : {}),
        ...(s?.issue ? { issue: String(s.issue).trim() } : {}),
        ...(s?.pages ? { pages: String(s.pages).trim() } : {}),
        ...(s?.citation ? { citation: String(s.citation).trim() } : {}),
        ...(s?.doi ? { doi: String(s.doi).trim() } : {}),
        ...(Number(s?.year) > 1900 ? { year: Number(s.year) } : {}),
      })).filter((s) => s.url || s.fulltextUrl);
    }
    if (typeof item.pinnedOnly === 'boolean') out.pinnedOnly = item.pinnedOnly;
    if (item.hook) out.hook = String(item.hook).trim();
    if (Array.isArray(item.callbacks)) out.callbacks = item.callbacks.map((c) => String(c || '').trim()).filter(Boolean);
    return out;
  }

  function add({
    domain,
    title,
    why = '',
    query = '',
    seminalHint = '',
    practiceFocus = '',
    form = '',
    mechanism = '',
    pinnedSources = null,
    pinnedOnly,
    hook = '',
    callbacks = null,
    front = false,
  }) {
    const d = normalizeDomain(domain);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new Error('题目不能为空');
    const topics = load();
    const existingIds = new Set(topics.map((t) => t.id));
    const entry = {
      id: slugifyId(d, topics.filter((t) => t.domain === d).length + 1, existingIds),
      domain: d,
      title: cleanTitle,
      why: String(why || '').trim() || '听众主动点播的专题知识。',
      query: String(query || '').trim() || cleanTitle,
      seminalHint: String(seminalHint || '').trim(),
      ...(practiceFocus ? { practiceFocus: String(practiceFocus).trim() } : {}),
      ...normalizeExtraFields({ form, mechanism, pinnedSources, pinnedOnly, hook, callbacks }),
      status: 'pending',
      episodeId: '',
      addedAt: new Date().toISOString(),
    };
    if (front) {
      const firstPendingIdx = topics.findIndex((t) => t.status === 'pending');
      if (firstPendingIdx >= 0) topics.splice(firstPendingIdx, 0, entry);
      else topics.unshift(entry);
    } else {
      topics.push(entry);
    }
    save(topics);
    return entry;
  }

  // 导入新一季课程表：保留所有 done 条目；同 id 的 done 条目只更新新字段；其余传入题目按顺序作为新的 pending 列表；写前自动备份。
  function importSeason(rawInput) {
    const incoming = Array.isArray(rawInput)
      ? rawInput
      : (Array.isArray(rawInput?.topics) ? rawInput.topics : null);
    if (!incoming || incoming.length === 0) {
      throw new Error('季表不能为空（需为题目数组或 { topics: [...] }）');
    }

    let backupFile = '';
    if (fs.existsSync(file)) {
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      backupFile = `${file}.bak-${stamp}`;
      fs.copyFileSync(file, backupFile);
      try { fs.chmodSync(backupFile, 0o600); } catch { /* ignore */ }
    }

    const existing = load();
    const doneList = existing.filter((t) => t.status === 'done').map((t) => ({ ...t }));
    const doneById = new Map(doneList.map((t) => [t.id, t]));
    const usedIds = new Set(doneList.map((t) => t.id));
    const now = new Date().toISOString();
    const pendingList = [];

    for (const raw of incoming) {
      const domain = normalizeDomain(raw?.domain);
      const cleanTitle = String(raw?.title || '').trim();
      if (!cleanTitle) throw new Error('季表存在空标题条目');
      const reqId = String(raw?.id || '').trim();
      const extra = normalizeExtraFields(raw);

      if (reqId && doneById.has(reqId)) {
        const doneItem = doneById.get(reqId);
        Object.assign(doneItem, {
          domain,
          title: cleanTitle,
          ...(raw.why ? { why: String(raw.why).trim() } : {}),
          ...(raw.query ? { query: String(raw.query).trim() } : {}),
          ...(raw.seminalHint !== undefined ? { seminalHint: String(raw.seminalHint || '').trim() } : {}),
          ...extra,
          updatedAt: now,
        });
        continue;
      }

      const id = reqId && !usedIds.has(reqId)
        ? (usedIds.add(reqId), reqId)
        : slugifyId(domain, pendingList.filter((t) => t.domain === domain).length + 1, usedIds);
      pendingList.push({
        id,
        domain,
        title: cleanTitle,
        why: String(raw?.why || raw?.mechanism || '').trim(),
        query: String(raw?.query || cleanTitle).trim(),
        seminalHint: String(raw?.seminalHint || '').trim(),
        ...extra,
        status: 'pending',
        episodeId: '',
        addedAt: now,
      });
    }

    const merged = [...doneList, ...pendingList];
    save(merged);
    return { topics: merged, backupFile, keptDone: doneList.length, addedPending: pendingList.length };
  }

  function markStatus(id, status, { episodeId = '' } = {}) {
    const topics = load();
    const item = topics.find((t) => t.id === id);
    if (!item) return null;
    item.status = status;
    if (episodeId) item.episodeId = episodeId;
    item.updatedAt = new Date().toISOString();
    save(topics);
    return item;
  }

  return { file, list, save, upcoming, peekNext, findById, nextAfter, add, importSeason, markStatus };
}

export async function generateInitialCurriculum({
  apiKey,
  dir = config.paths.podcasts,
  profile = loadPodcastProfile({ dir }),
  model = process.env.PODCAST_SCRIPT_MODEL || 'gemini-4-neon',
  budget,
  fetchFn = fetch,
} = {}) {
  budget?.assertMonthlyBudget();
  const otherDomains = ['心理', '管理', '金融'];
  const prompt = [
    `请为「${profile.audience}」设计一份高质量的「学知识」音频听讲课程表（非 AI 三个领域）。`,
    '',
    '核心要求：',
    '1. 严格 18 个题目，三个领域各 6 个：心理、管理、金融。',
    '2. 经典好用、经得起时间检验的硬核知识优先，绝不追短期热点或新闻八卦。',
    '3. 每个题目都要有扎实的学术论文脉络（能查到 1 篇奠基论文 + 1–2 篇近年综述或高引用跟进研究）：',
    '   - 心理（6 题）：如判断与决策偏差（前景理论/锚定/过度自信）、说服与说理机制、谈判心理学、记忆重构与可靠性、习惯养成与自我控制、群体极化与决策盲点等。',
    '   - 管理（6 题）：如内在激励与挤出效应、授权与心理安全感、知识型团队的目标设定与反馈、组织变革与技术采纳阻力、专业团队协作分工、绩效考核的古德哈特定律等。',
    '   - 金融（6 题）：如现代投资组合与分散化风险、行为金融与处置效应、资产估值基础与现金流折现局限、指数化投资与主动管理的实证证据、通胀/利率与久期风险、回撤控制等（只讲通用金融学知识，不涉具体投资建议）。',
    '4. 每条输出字段：',
    '   - domain：必须是 "心理"、"管理"、"金融" 之一',
    '   - title：中文题目，28 字以内，一眼看懂学什么问题',
    '   - why：一句大白话说明为什么对听众有用（40 字以内）',
    '   - query：用于 OpenAlex / Semantic Scholar 检索的精准英文学术关键词（5–10 个英文词）',
    '   - seminalHint：1 篇代表性奠基论文的英文作者年份与关键词（如 "Kahneman Tversky 1979 Prospect Theory"）',
    '',
    '请直接输出 JSON 对象：{"topics": [...]}，共 18 条，三个领域严格各 6 条。',
  ].join('\n');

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
        temperature: 0.5,
        maxOutputTokens: 16384,
      },
    }),
  });
  const rawText = await res.text();
  if (!res.ok) throw new Error(`生成课程表失败 (${res.status}): ${rawText.slice(0, 300)}`);
  const data = JSON.parse(rawText);
  const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
  const cost = estimateCost(model, data?.usageMetadata || {}, {
    fallbackInputChars: prompt.length,
    fallbackOutputChars: text.length,
  });
  // 拿到响应后立即入账（在 JSON.parse 之前）
  budget?.addSpend(cost.usd);

  const parsed = JSON.parse(text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
  const rawList = Array.isArray(parsed?.topics) ? parsed.topics : [];
  const counts = Object.fromEntries(otherDomains.map((d) => [d, 0]));
  const cleaned = [];
  for (const item of rawList) {
    let domain;
    try { domain = normalizeDomain(item?.domain); } catch { continue; }
    if (!otherDomains.includes(domain) || counts[domain] >= 6) continue;
    const title = String(item?.title || '').trim();
    const why = String(item?.why || '').trim();
    const query = String(item?.query || '').trim();
    if (!title || !why || !query) continue;
    counts[domain] += 1;
    cleaned.push({
      domain,
      title,
      why,
      query,
      seminalHint: String(item?.seminalHint || '').trim(),
    });
  }
  for (const d of otherDomains) {
    if (counts[d] !== 6) {
      throw new Error(`课程表领域分布不均：${d} 只有 ${counts[d]} 题（需 6 题）`);
    }
  }
  const aiTopics = DEFAULT_AI_TOPICS.map((t) => ({
    ...t,
    ...(profile.domainFocus?.AI ? { practiceFocus: profile.domainFocus.AI } : {}),
  }));
  const ordered = [...aiTopics, ...interleaveByDomain(cleaned)];
  const ids = new Set();
  const now = new Date().toISOString();
  const domainCounters = Object.fromEntries(DOMAINS.map((d) => [d, 0]));
  const topics = ordered.map((t) => {
    domainCounters[t.domain] += 1;
    return {
      id: slugifyId(t.domain, domainCounters[t.domain], ids),
      domain: t.domain,
      title: t.title,
      why: t.why,
      query: t.query,
      seminalHint: t.seminalHint,
      ...(t.practiceFocus ? { practiceFocus: t.practiceFocus } : {}),
      status: 'pending',
      episodeId: '',
      addedAt: now,
    };
  });
  return { topics, cost, model };
}
