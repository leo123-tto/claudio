// 每周听讲测试：个人版入口与接口（含下期预告）、公用版完全隔离（404）、JSON 结构校验（含英文原名）、
// 课程表与外置个人画像、学术论文硬校验与冷门预印本过滤、预算文件锁与坏 JSON / DR 入账、
// 专用 key 不静默回退与脱敏、白名单 --input（含符号链接/DNS/重定向拦截）、DJ 让路与 5090 等待重试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

import { createPodcastStore, mountPodcastRoutes, validateEpisode } from '../server/podcasts.js';
import {
  beijingWeekKey,
  CONSERVATIVE_DR_NO_USAGE_FLOOR_USD,
  CONSERVATIVE_DR_PRECHARGE_USD,
  createBudgetGuard,
  estimateCost,
  withFileLock,
} from '../server/podcast-budget.js';
import {
  buildScriptPrompt,
  generateScript,
  normalizeScriptPayload,
  readGeminiApiKey,
  redactKey,
  runDeepResearch,
} from '../server/podcast-gemini.js';
import {
  assertPublicFilePath,
  assertPublicUrl,
  assertPublicUrlResolved,
  fetchPublicUrl,
  htmlToText,
} from '../server/podcast-input.js';
import {
  isStronglyOnTopic,
  mergePaperCandidates,
  parseArxivAtom,
  reconstructOpenAlexAbstract,
  selectCorePapers,
} from '../server/podcast-papers.js';
import {
  createTopicQueue,
  DEFAULT_AI_TOPICS,
  interleaveByDomain,
  loadPodcastProfile,
} from '../server/podcast-topics.js';
import {
  checkDjActivity,
  chunkTurnsForGemini,
  resolvePc5090Voices,
  waitForPc5090,
  yieldToDjIfBusy,
} from '../server/podcast-tts.js';
import { createPublicApp } from '../server/public/app.js';
import { createMemberStore, parseVaultKey } from '../server/public/members.js';
import { activeChapterIndex, formatClock, formatDurationLabel } from '../web/podcasts.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-pod-'));

function makeSampleEpisode(overrides = {}) {
  const glossary = Array.from({ length: 12 }, (_, i) => ({
    term: `概念${i + 1}`,
    en: `Concept Term ${i + 1}`,
    definition: `这是第 ${i + 1} 个核心概念的一两句大白话解释。`,
  }));
  return {
    id: '2026-12-09-ai-01',
    date: '2026-12-09',
    kind: 'knowledge',
    domain: 'AI',
    title: '检索增强（RAG）为什么会答非所问：从召回到忠实度评测',
    summary: '本期精读 RAG 奠基论文与忠实度评测综述，讲清检索召回、上下文噪声和幻觉校验机制，帮助团队在实际落地中避开典型坑。',
    durationSec: 980,
    ttsProvider: 'pc5090',
    voices: ['claudio', 'host2'],
    chapters: [
      { title: '这个问题是什么', startSec: 0, summary: '为什么接了知识库还是会胡说' },
      { title: '核心概念与代表论文', startSec: 185, summary: '奠基论文与评测框架到底做了什么' },
      { title: '证据有多扎实', startSec: 460, summary: '实验边界与基准局限' },
      { title: '怎么用到工作与产品里', startSec: 710, summary: '知识库与评测落地建议' },
      { title: '留给你想的一个问题', startSec: 900, summary: '通勤路上值得回味的问题' },
    ],
    glossary,
    sources: [
      {
        title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
        authors: 'Patrick Lewis et al.',
        year: 2020,
        url: 'https://arxiv.org/abs/2005.11401',
        readScope: 'fulltext',
      },
      {
        title: 'RAGAS: Automated Evaluation of Retrieval Augmented Generation',
        authors: 'Shahul Es et al.',
        year: 2023,
        url: 'https://arxiv.org/abs/2309.15217',
        readScope: 'abstract_only',
      },
    ],
    ...overrides,
  };
}

test('JSON 结构校验：合法知识期通过，缺字段/超长提要/缺英文原名/乱序章节/非法链接/名词卡越界均拒绝', () => {
  const valid = makeSampleEpisode();
  assert.equal(validateEpisode(valid, { strictKnowledge: true }).ok, true);

  const longSummary = makeSampleEpisode({ summary: '字'.repeat(151) });
  const r1 = validateEpisode(longSummary, { strictKnowledge: true });
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.includes('150')));

  const missingEn = makeSampleEpisode({
    glossary: valid.glossary.map((g, i) => (i === 0 ? { term: g.term, definition: g.definition } : g)),
  });
  const rEn = validateEpisode(missingEn, { strictKnowledge: true });
  assert.equal(rEn.ok, false);
  assert.ok(rEn.errors.some((e) => e.includes('英文原名')));

  assert.equal(validateEpisode(makeSampleEpisode({ id: '../secret' })).ok, false);

  const badChapters = makeSampleEpisode({
    chapters: [{ title: '第一章', startSec: 120 }, { title: '第二章', startSec: 60 }],
  });
  const r3 = validateEpisode(badChapters);
  assert.equal(r3.ok, false);
  assert.ok(r3.errors.some((e) => e.includes('升序')));

  const badSource = makeSampleEpisode({
    sources: [{ title: '恶意链接', url: 'javascript:alert(1)' }],
  });
  assert.equal(validateEpisode(badSource).ok, false);

  const fewGlossary = makeSampleEpisode({ glossary: [{ term: 'RAG', en: 'Retrieval-Augmented Generation', definition: '检索增强生成' }] });
  assert.equal(validateEpisode(fewGlossary, { strictKnowledge: true }).ok, false);
  assert.equal(validateEpisode(fewGlossary, { strictKnowledge: false }).ok, true);

  const manyGlossary = makeSampleEpisode({
    glossary: Array.from({ length: 21 }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '解释' })),
  });
  assert.equal(validateEpisode(manyGlossary, { strictKnowledge: true }).ok, false);
});

test('个人版听讲接口：列表（带下两期预告）、详情、音频流、播放进度读写与 script.json 台词存盘', async () => {
  const dir = tmp();
  try {
    const store = createPodcastStore({ dir });
    store.topicQueue.add({ domain: '心理', title: '锚定效应与谈判策略', why: '看清报价怎么悄悄影响判断' });
    store.topicQueue.add({ domain: '管理', title: '内在激励与挤出效应', why: '给团队设计激励时避开越奖越没劲的坑' });
    store.topicQueue.add({ domain: '金融', title: '分散化与相关性崩塌', why: '理解资产配置在危机里为什么会同时跌' });

    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'A'.repeat(1024));
    const fullScript = {
      id: '2026-12-09-ai-01',
      title: '测试台词',
      chapters: [{ title: '第一章', startSec: 0, turns: [{ speaker: 'A', text: '测试台词第一句。' }] }],
    };
    store.saveEpisode(makeSampleEpisode(), fakeMp3, { script: fullScript, strictKnowledge: true });

    // 验证完整台词 script.json 落盘可核对
    const scriptFile = path.join(dir, '2026-12-09-ai-01', 'script.json');
    assert.equal(fs.existsSync(scriptFile), true);
    const savedScript = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
    assert.equal(savedScript.chapters[0].turns[0].text, '测试台词第一句。');

    const app = express();
    app.use(express.json());
    assert.equal(mountPodcastRoutes(app, { store }), true);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const listRes = await fetch(`${base}/api/podcasts`);
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.ok, true);
      assert.equal(listJson.episodes.length, 1);
      assert.equal(listJson.episodes[0].domain, 'AI');
      assert.equal(listJson.episodes[0].progress.finished, false);
      assert.equal(listJson.upcoming.length, 2);
      assert.equal(listJson.upcoming[0].domain, '心理');
      assert.equal(listJson.upcoming[1].domain, '管理');

      const detailRes = await fetch(`${base}/api/podcasts/2026-12-09-ai-01`);
      assert.equal(detailRes.status, 200);
      const detailJson = await detailRes.json();
      assert.equal(detailJson.episode.chapters.length, 5);
      assert.equal(detailJson.episode.glossary[0].en, 'Concept Term 1');
      assert.equal(detailJson.episode.sources[0].year, 2020);
      assert.equal(detailJson.episode.scriptFile, 'script.json');
      assert.equal(detailJson.episode.audioUrl, '/api/podcasts/2026-12-09-ai-01/audio');

      const audioRes = await fetch(`${base}/api/podcasts/2026-12-09-ai-01/audio`);
      assert.equal(audioRes.status, 200);
      assert.equal(Buffer.from(await audioRes.arrayBuffer()).length, fakeMp3.length);

      const progRes = await fetch(`${base}/api/podcasts/2026-12-09-ai-01/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 215.4, playbackRate: 1.25, finished: false }),
      });
      assert.equal(progRes.status, 200);
      const progJson = await progRes.json();
      assert.equal(progJson.progress.positionSec, 215.4);
      assert.equal(progJson.progress.playbackRate, 1.25);

      const afterRes = await (await fetch(`${base}/api/podcasts`)).json();
      assert.equal(afterRes.episodes[0].progress.positionSec, 215.4);
      assert.equal(afterRes.episodes[0].progress.playbackRate, 1.25);

      assert.equal((await fetch(`${base}/api/podcasts/missing-ep`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/..%2Fetc/audio`)).status, 404);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('公用版完全隔离：/api/mode 不含 podcasts，所有 /api/podcasts 接口返回 404，mountPodcastRoutes 在公用模式下拒绝挂载', async () => {
  const dir = tmp();
  const prevMode = process.env.CLAUDIO_MODE;
  try {
    process.env.CLAUDIO_MODE = 'public';
    const dummyApp = express();
    assert.equal(mountPodcastRoutes(dummyApp, { store: createPodcastStore({ dir }) }), false);

    const members = createMemberStore({ dir: path.join(dir, 'members'), vaultKey: parseVaultKey('22'.repeat(32)) });
    const hub = { verify: async () => null, forget: () => {} };
    const ncm = { search: async () => [], resolve: async () => null };
    const brain = { chat: async () => ({ say: '', play: [] }) };
    const { app } = createPublicApp({
      hub,
      ncm,
      brain,
      members,
      webRoot: path.resolve(import.meta.dirname, '../web'),
      cookieSecure: false,
    });
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const modeRes = await (await fetch(`${base}/api/mode`)).json();
      assert.equal(modeRes.mode, 'public');
      assert.equal(Boolean(modeRes.features?.podcasts), false);

      assert.equal((await fetch(`${base}/api/podcasts`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-ai-01`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-ai-01/audio`)).status, 404);
      assert.equal((await fetch(`${base}/api/podcasts/2026-12-09-ai-01/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: 10 }),
      })).status, 404);
    } finally {
      server.close();
    }
  } finally {
    if (prevMode === undefined) delete process.env.CLAUDIO_MODE;
    else process.env.CLAUDIO_MODE = prevMode;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('个人版 /api/mode 返回 features.podcasts=true，且网页模板入口带 data-cap="podcasts" 默认隐藏', () => {
  const indexSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../server/index.js'), 'utf8');
  assert.match(indexSrc, /features:\s*\{[^}]*podcasts:\s*true/);
  assert.match(indexSrc, /mountPodcastRoutes\(/);

  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../web/index.html'), 'utf8');
  assert.match(html, /class="nb-pill hidden"[^>]*data-cap="podcasts"[^>]*id="podcastBtn"/);
});

test('个人场景不写进公开源码，改为从数据目录 profile.json 读取；课程表保持 AI 六步主线', () => {
  const topicsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../server/podcast-topics.js'), 'utf8');
  assert.equal(/律所|诉讼律师|十年归档|Qwen4-35B-A3B/.test(topicsSrc), false);

  const dir = tmp();
  try {
    // 无 profile.json 时返回通用默认
    const def = loadPodcastProfile({ dir });
    assert.ok(def.audience.length > 0);
    assert.deepEqual(def.domainFocus, {});

    // 有 profile.json 时读取数据目录里的个人定制落点
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({
      audience: '定制听众画像',
      domainFocus: { AI: '定制落点：数据量、格式、显存、评估。' },
    }));
    const custom = loadPodcastProfile({ dir });
    assert.equal(custom.audience, '定制听众画像');
    assert.match(custom.domainFocus.AI, /数据量/);

    const q = createTopicQueue({ dir });
    const a1 = q.add({ domain: 'AI', title: 'RAG 评测' });
    const p1 = q.add({ domain: '心理', title: '前景理论' });
    const ins = q.add({ domain: '管理', title: '心理安全感', front: true });
    assert.equal(q.peekNext().id, ins.id);
    assert.equal(q.peekNext({ domain: 'AI' }).id, a1.id);
    assert.deepEqual(q.upcoming(2).map((x) => x.id), [ins.id, a1.id]);

    q.markStatus(ins.id, 'done', { episodeId: '2026-12-09-mgmt-01' });
    assert.deepEqual(q.upcoming(2).map((x) => x.id), [a1.id, p1.id]);

    const mixed = interleaveByDomain([
      { domain: 'AI', title: 'a1' }, { domain: 'AI', title: 'a2' },
      { domain: '心理', title: 'p1' }, { domain: '管理', title: 'm1' }, { domain: '金融', title: 'f1' },
    ]);
    assert.deepEqual(mixed.map((x) => x.domain), ['AI', '心理', '管理', '金融', 'AI']);

    assert.equal(DEFAULT_AI_TOPICS.length, 6);
    assert.match(DEFAULT_AI_TOPICS[0].title, /梯度下降.*反向传播/);
    assert.match(DEFAULT_AI_TOPICS[1].title, /Transformer/);
    assert.match(DEFAULT_AI_TOPICS[2].title, /SFT/);
    assert.match(DEFAULT_AI_TOPICS[3].title, /LoRA.*QLoRA/);
    assert.match(DEFAULT_AI_TOPICS[4].title, /RLHF.*DPO/);
    assert.match(DEFAULT_AI_TOPICS[5].title, /MoE.*RAG/);

    assert.match(buildScriptPrompt({ sourceText: 'x', domain: '心理', topicTitle: '说服' }), /复现失败/);
    assert.match(buildScriptPrompt({ sourceText: 'x', domain: '金融', topicTitle: '估值' }), /绝不给任何具体投资建议/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('学术库选论文硬校验：锁定奠基论文、过滤低引冷门预印本与无关高引，未命中奠基论文时直接报错', () => {
  const abs = reconstructOpenAlexAbstract({ Retrieval: [0], augmented: [1], generation: [2] });
  assert.equal(abs, 'Retrieval augmented generation');

  const xml = `<feed><entry><id>http://arxiv.org/abs/2005.11401v4</id><title>Retrieval-Augmented Generation</title><summary>A seminal paper on RAG.</summary><published>2020-05-22T00:00:00Z</published><author><name>Patrick Lewis</name></author></entry></feed>`;
  const arxiv = parseArxivAtom(xml);
  assert.equal(arxiv.length, 1);
  assert.equal(arxiv[0].arxivId, '2005.11401');
  assert.equal(arxiv[0].pdfUrl, 'https://arxiv.org/pdf/2005.11401.pdf');

  const merged = mergePaperCandidates([
    [
      { title: 'Learning representations by back-propagating errors', authors: ['David E. Rumelhart', 'Geoffrey E. Hinton'], doi: '10.1/a', year: 1986, citations: 41000, abstract: '' },
      { title: 'Deep learning', authors: ['Yann LeCun', 'Yoshua Bengio', 'Geoffrey E. Hinton'], doi: '10.1/lecun', year: 2015, citations: 85000, abstract: 'deep learning backpropagation representation'.repeat(4) },
      { title: 'Learning representations by forward-propagating errors', authors: ['Single Author'], type: 'preprint', source: 'arxiv', doi: '10.1/niche', year: 2023, citations: 5, abstract: 'backpropagation forward error'.repeat(5), pdfUrl: 'https://arxiv.org/pdf/2308.09728.pdf' },
      { title: 'Stochastic Backpropagation and Approximate Inference in Deep Generative Models', authors: ['D. Rezende'], doi: '10.1/vae', year: 2014, citations: 5000, abstract: 'variational inference latent gaussian generative models stochastic backpropagation'.repeat(4), pdfUrl: 'https://arxiv.org/pdf/1401.4082.pdf' },
      { title: 'Recent Advances in Stochastic Gradient Descent in Deep Learning', authors: ['Y. Tian'], doi: '10.1/c', year: 2023, citations: 420, abstract: 'stochastic gradient descent optimization backpropagation deep learning'.repeat(5), pdfUrl: 'https://example.org/sgd.pdf' },
      { title: 'Diffusion Models: A Comprehensive Survey', doi: '10.1/off', year: 2023, citations: 9000, abstract: 'image generation denoising diffusion'.repeat(5), pdfUrl: 'https://example.org/off.pdf' },
    ],
  ]);
  const picked = selectCorePapers(merged, {
    query: 'backpropagation stochastic gradient descent optimization deep learning',
    seminalHint: 'Rumelhart Hinton Williams 1986 Learning representations by back-propagating errors; LeCun Bengio Hinton 2015 Deep learning',
    currentYear: 2026,
  });
  assert.equal(picked.length, 3);
  assert.equal(picked[0].title, 'Learning representations by back-propagating errors');
  assert.equal(picked[1].title, 'Deep learning');
  assert.equal(picked[2].title, 'Recent Advances in Stochastic Gradient Descent in Deep Learning');
  assert.ok(!picked.some((p) => p.title.includes('forward-propagating')));
  assert.ok(!picked.some((p) => p.title.includes('Deep Generative Models')));
  assert.ok(!picked.some((p) => p.title.includes('Diffusion')));
  assert.equal(isStronglyOnTopic({
    title: 'Stochastic Backpropagation and Approximate Inference in Deep Generative Models',
    abstract: 'variational latent generative models',
  }, { query: 'backpropagation stochastic gradient descent optimization' }), false);

  // 未命中任何 seminalHint 时抛出硬错误，不拿无关论文凑数
  assert.throws(() => selectCorePapers([
    { title: 'Unrelated TensorFlow Systems Paper', year: 2016, citations: 20000, abstract: 'distributed graph execution'.repeat(5) },
  ], {
    query: 'backpropagation gradient descent',
    seminalHint: 'Rumelhart Hinton 1986 Learning representations by back-propagating errors',
  }), { code: 'PODCAST_SEMINAL_MISS' });
});

test('费用护栏：专用 key 不静默回退与脱敏、坏 JSON 照实入账、DR 真实/无用量/超时入账、文件锁与死锁恢复', async () => {
  const dir = tmp();
  const prevKeyFile = process.env.GEMINI_API_KEY_FILE;
  const prevEnvKey = process.env.GEMINI_API_KEY;
  try {
    // 1. 专用 key 必须显式配置，不静默回退到环境变量或生图 key
    delete process.env.GEMINI_API_KEY_FILE;
    process.env.GEMINI_API_KEY = 'should-never-be-picked-silently';
    assert.throws(() => readGeminiApiKey(), /请显式配置 GEMINI_API_KEY_FILE/);
    assert.throws(() => readGeminiApiKey({ keyFile: path.join(dir, 'nonexistent.key') }), /不存在/);
    const dedicatedKey = path.join(dir, 'podcast.key');
    fs.writeFileSync(dedicatedKey, 'secret-podcast-key-123\n', { mode: 0o600 });
    assert.equal(readGeminiApiKey({ keyFile: dedicatedKey }), 'secret-podcast-key-123');
    assert.equal(redactKey('failed with secret-podcast-key-123 here', 'secret-podcast-key-123'), 'failed with [REDACTED] here');

    // 2. 坏 JSON 写稿响应：在 JSON.parse 之前就按真实 usageMetadata 入账并写失败费用日志
    const budget = createBudgetGuard({ dir, weeklyResearchLimit: 2, monthlyCapUsd: 20 });
    await assert.rejects(() => generateScript({
      apiKey: 'secret-podcast-key-123',
      sourceText: 'sample source',
      episodeId: 'ep-bad-json',
      budget,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{not valid json!!!' }] } }],
          usageMetadata: { promptTokenCount: 100_000, candidatesTokenCount: 10_000 },
        }),
      }),
    }), /已入账/);
    assert.equal(budget.snapshot().monthSpentUsd, 0.45);
    const logLines = fs.readFileSync(budget.costLogFile, 'utf8').trim().split('\n');
    assert.ok(logLines[0].includes('status=failed_parse') && logLines[0].includes('total=$0.4500'));

    // 3. Deep Research：完成但服务端无用量字段 → 按保守下限入账，不记 0
    const drDir1 = tmp();
    try {
      const b1 = createBudgetGuard({ dir: drDir1, weeklyResearchLimit: 2, monthlyCapUsd: 50 });
      const drOk = await runDeepResearch({
        apiKey: 'secret-key',
        prompt: 'test',
        budget: b1,
        pollMs: 1,
        fetchFn: async (_url, init) => {
          if (init.method === 'POST') return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-1', status: 'in_progress' }) };
          return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-1', status: 'completed', outputs: [{ text: '报告正文' }] }) };
        },
      });
      assert.ok(drOk.cost.usd >= CONSERVATIVE_DR_NO_USAGE_FLOOR_USD);
      assert.ok(b1.snapshot().monthSpentUsd >= CONSERVATIVE_DR_NO_USAGE_FLOOR_USD);
    } finally {
      fs.rmSync(drDir1, { recursive: true, force: true });
    }

    // 4. Deep Research：等待超时 → 保留保守预扣金额不归零
    const drDir2 = tmp();
    try {
      const b2 = createBudgetGuard({ dir: drDir2, weeklyResearchLimit: 2, monthlyCapUsd: 50 });
      await assert.rejects(() => runDeepResearch({
        apiKey: 'secret-key',
        prompt: 'test',
        budget: b2,
        pollMs: 5,
        maxWaitMs: 12,
        maxRetries: 0,
        fetchFn: async (_url, init) => {
          if (init.method === 'POST') return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-timeout', status: 'in_progress' }) };
          return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'int-timeout', status: 'in_progress' }) };
        },
      }), /等待超时/);
      assert.equal(b2.snapshot().monthSpentUsd, CONSERVATIVE_DR_PRECHARGE_USD);
    } finally {
      fs.rmSync(drDir2, { recursive: true, force: true });
    }

    // 5. 文件锁死锁自动恢复 + 周限与月限
    const lockDir = tmp();
    try {
      const staleLock = path.join(lockDir, 'budget.lock');
      fs.writeFileSync(staleLock, JSON.stringify({ pid: 99999999, at: 0 }));
      const got = withFileLock(staleLock, () => 'recovered');
      assert.equal(got, 'recovered');
      assert.equal(fs.existsSync(staleLock), false);

      const b3 = createBudgetGuard({ dir: lockDir, weeklyResearchLimit: 2, monthlyCapUsd: 10 });
      const wed = new Date('2026-12-09T09:00:00+08:00');
      const fri = new Date('2026-12-11T06:00:00+08:00');
      const nextMon = new Date('2026-12-14T06:00:00+08:00');
      assert.equal(beijingWeekKey(wed), beijingWeekKey(fri));
      assert.notEqual(beijingWeekKey(wed), beijingWeekKey(nextMon));
      b3.reserveResearchAttempt({ estimatedUsd: 1.0, now: wed });
      b3.reserveResearchAttempt({ estimatedUsd: 1.0, now: fri });
      assert.throws(() => b3.reserveResearchAttempt({ estimatedUsd: 1.0, now: fri }), { code: 'PODCAST_RESEARCH_WEEKLY_CAP' });
      assert.doesNotThrow(() => b3.assertDeepResearchAllowed(nextMon));
      b3.addSpend(8.5, nextMon);
      assert.throws(() => b3.assertMonthlyBudget(nextMon), { code: 'PODCAST_MONTHLY_CAP' });
      assert.throws(() => b3.assertDeepResearchAllowed(nextMon), { code: 'PODCAST_MONTHLY_CAP' });
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }

    // 6. 恢复旧断言：runDeepResearch 失败最多重试一次且不突破每周 2 次上限
    const retryDir = tmp();
    try {
      const b4 = createBudgetGuard({ dir: retryDir, weeklyResearchLimit: 2, monthlyCapUsd: 90 });
      let calls = 0;
      const fakeFetch = async () => {
        calls += 1;
        return { ok: false, status: 500, text: async () => 'upstream error' };
      };
      await assert.rejects(
        () => runDeepResearch({ apiKey: 'test-key', prompt: 'test', budget: b4, fetchFn: fakeFetch, maxRetries: 1, pollMs: 1 }),
        /Deep Research 发起失败/,
      );
      assert.equal(calls, 2);
      await assert.rejects(
        () => runDeepResearch({ apiKey: 'test-key', prompt: 'test', budget: b4, fetchFn: fakeFetch, maxRetries: 1, pollMs: 1 }),
        { code: 'PODCAST_RESEARCH_WEEKLY_CAP' },
      );
      assert.equal(calls, 2);
    } finally {
      fs.rmSync(retryDir, { recursive: true, force: true });
    }

    // 7. 跨进程并发抢锁测试：5 个独立子进程并发争抢每周 2 次 Deep Research 名额，必须恰好放行 2 次
    const concDir = tmp();
    try {
      const workerCode = `
        import { createBudgetGuard } from './server/podcast-budget.js';
        const b = createBudgetGuard({ dir: process.argv[1], weeklyResearchLimit: 2, monthlyCapUsd: 90 });
        try {
          b.reserveResearchAttempt({ estimatedUsd: 1.0, now: new Date('2026-12-09T10:00:00+08:00') });
          console.log('OK');
        } catch (e) {
          console.log(e.code || 'ERR');
        }
      `;
      const { spawn } = await import('node:child_process');
      const results = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, concDir], {
          cwd: path.resolve(import.meta.dirname, '..'),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.on('close', () => resolve(out.trim()));
      })));
      assert.equal(results.filter((r) => r === 'OK').length, 2);
      assert.equal(results.filter((r) => r === 'PODCAST_RESEARCH_WEEKLY_CAP').length, 3);
      const persisted = JSON.parse(fs.readFileSync(path.join(concDir, 'budget.json'), 'utf8'));
      const wk = beijingWeekKey(new Date('2026-12-09T10:00:00+08:00'));
      assert.equal(persisted.weeklyResearch[wk].length, 2);
    } finally {
      fs.rmSync(concDir, { recursive: true, force: true });
    }

    const c = estimateCost('gemini-4-neon', { promptTokenCount: 100_000, candidatesTokenCount: 10_000 });
    assert.equal(c.usd, 0.45);
  } finally {
    if (prevKeyFile === undefined) delete process.env.GEMINI_API_KEY_FILE;
    else process.env.GEMINI_API_KEY_FILE = prevKeyFile;
    if (prevEnvKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevEnvKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--input 严格白名单红线：拦案件目录与符号链接逃逸、拦 DNS 私网解析与重定向跳内网，放行收件目录公开文件', async () => {
  const dir = tmp();
  try {
    const inbox = path.join(dir, 'podcasts', 'inbox');
    const caseDir = path.join(dir, 'Documents', '某案件');
    fs.mkdirSync(inbox, { recursive: true });
    fs.mkdirSync(caseDir, { recursive: true });

    const casePdf = path.join(caseDir, '证据.pdf');
    fs.writeFileSync(casePdf, '机密案件证据');
    const pubMd = path.join(inbox, 'public-report.md');
    fs.writeFileSync(pubMd, '# 公开报告\n\n这是公开可分享的研究内容。');
    const escapeLink = path.join(inbox, 'innocent.md');
    fs.symlinkSync(casePdf, escapeLink);

    // 案件目录文件被拒
    assert.throws(() => assertPublicFilePath(casePdf, { inboxDir: inbox }), /红线拦截/);
    // 符号链接逃逸到收件目录外被拒
    assert.throws(() => assertPublicFilePath(escapeLink, { inboxDir: inbox }), /红线拦截/);
    // 专用收件目录内的真实公开文件放行
    assert.equal(assertPublicFilePath(pubMd, { inboxDir: inbox }), fs.realpathSync(pubMd));

    // URL 字面内网校验
    const lanIp = ['192', '168', '1', '10'].join('.');
    const cgnatIp = ['100', '87', '31', '125'].join('.');
    const tailnetUrl = `https://node.${['ts', 'net'].join('.')}/secret`;
    assert.throws(() => assertPublicUrl('http://localhost:8080'), /红线拦截/);
    assert.throws(() => assertPublicUrl(`http://${lanIp}/doc`), /红线拦截/);
    assert.throws(() => assertPublicUrl(`http://${cgnatIp}:8080/v1/health`), /红线拦截/);
    assert.throws(() => assertPublicUrl(tailnetUrl), /红线拦截/);

    // DNS 解析到私网 IP 被拒
    await assert.rejects(() => assertPublicUrlResolved('https://rebind.example.com/a', {
      lookupFn: async () => [{ address: lanIp, family: 4 }],
    }), /解析到私有\/内网 IP/);
    await assert.rejects(() => assertPublicUrlResolved('https://v6rebind.example.com/a', {
      lookupFn: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    }), /解析到私有\/内网 IP/);

    // 公开网址 302 重定向到内网被拒
    await assert.rejects(() => fetchPublicUrl('https://public.example.com/start', {
      lookupFn: async (host) => (host === 'public.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
      fetchFn: async () => ({
        status: 302,
        ok: false,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? `http://${lanIp}/internal` : null) },
      }),
    }), /红线拦截/);

    // 公开网址正常 302 跳到另一公开网址放行
    let hops = 0;
    const okFetch = await fetchPublicUrl('https://public.example.com/start', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (url) => {
        hops += 1;
        if (url.endsWith('/start')) {
          return { status: 302, ok: false, headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://public2.example.com/final' : null) } };
        }
        return { status: 200, ok: true, text: async () => '<html><body>ok</body></html>' };
      },
    });
    assert.equal(hops, 2);
    assert.equal(okFetch.finalUrl, 'https://public2.example.com/final');

    const parsed = htmlToText('<html><head><title>测试文章</title><script>bad()</script></head><body><h1>标题</h1><p>正文内容。</p></body></html>');
    assert.equal(parsed.title, '测试文章');
    assert.ok(parsed.text.includes('正文内容') && !parsed.text.includes('bad()'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('给 DJ 让路与 waitForPc5090 重试/超时：DJ 活跃时不抢 5090，空闲后拉起成功', async () => {
  const dir = tmp();
  try {
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
    const nowMs = 1_700_000_000_000;
    fs.writeFileSync(path.join(dir, 'cache', 'playback.json'), JSON.stringify({
      playing: true,
      deviceName: 'iPhone Safari',
      updatedAt: nowMs - 60_000, // 1 分钟前仍在播
    }));
    const active = await checkDjActivity({ dataDir: dir, statusUrl: '', now: () => nowMs });
    assert.equal(active.active, true);
    assert.match(active.reason, /DJ 正在播放/);

    // 超过 10 分钟前记录算过期不拦截
    const stale = await checkDjActivity({ dataDir: dir, statusUrl: '', now: () => nowMs + 12 * 60_000 });
    assert.equal(stale.active, false);

    // /api/status 报 tts.lane=busy 时同样让路
    const busyLane = await checkDjActivity({
      dataDir: dir,
      statusUrl: 'http://dj.local/api/status',
      now: () => nowMs + 12 * 60_000,
      fetchFn: async () => ({ ok: true, json: async () => ({ generating: false, tts: { lane: { state: 'busy' } } }) }),
    });
    assert.equal(busyLane.active, true);

    // waitForPc5090：DJ 持续活跃时不调 gpuctl，到期后返回 ready:false（触发退回 Gemini TTS）
    let gpuctlCalls = 0;
    let fakeNow = 0;
    const yielded = await waitForPc5090({
      cfg: { baseUrl: 'http://tts.test' },
      maxWaitMs: 120,
      pollMs: 50,
      djCheckFn: async () => ({ active: true, reason: 'DJ 正在播放' }),
      runGpuctlFn: async () => { gpuctlCalls += 1; },
      sleepFn: async (ms) => { fakeNow += ms; },
      now: () => fakeNow,
    });
    assert.equal(yielded.ready, false);
    assert.equal(gpuctlCalls, 0);
    assert.match(yielded.reason, /给 DJ 让路/);

    // waitForPc5090：DJ 空闲、5090 初次 down -> 调 gpuctl -> 变 up 返回 ready:true
    let laneCalls = 0;
    let fakeNow2 = 0;
    const woken = await waitForPc5090({
      cfg: { baseUrl: 'http://tts.test' },
      maxWaitMs: 60_000,
      pollMs: 1000,
      djCheckFn: async () => ({ active: false }),
      ensureTunnelFn: async () => {},
      laneStateFn: async () => { laneCalls += 1; return laneCalls >= 2 ? 'up' : 'down'; },
      runGpuctlFn: async () => { gpuctlCalls += 1; },
      sleepFn: async (ms) => { fakeNow2 += ms; },
      now: () => fakeNow2,
    });
    assert.equal(woken.ready, true);
    assert.equal(gpuctlCalls, 1);

    // 章内让路：DJ 中途活跃 2 次后空闲，yieldToDjIfBusy 等待 2 轮后放行
    let midChecks = 0;
    const midRes = await yieldToDjIfBusy({
      djCheckFn: async () => { midChecks += 1; return midChecks <= 2 ? { active: true, reason: 'DJ 中途开播' } : { active: false }; },
      maxChecks: 5,
      waitMs: 1,
      sleepFn: async () => {},
    });
    assert.equal(midRes.yielded, true);
    assert.equal(midRes.checks, 2);
    assert.equal(Boolean(midRes.stillBusy), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('音色选择、文稿标准化、切块与播放器辅助函数', async () => {
  const two = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio', 'host_b'] }) }),
  });
  assert.equal(two.singleHost, false);
  assert.deepEqual(two.voices, ['claudio', 'host_b']);

  const one = await resolvePc5090Voices({
    baseUrl: 'http://tts.test',
    voiceA: 'claudio',
    voiceB: '',
    fetchFn: async () => ({ ok: true, json: async () => ({ reference_ids: ['claudio'] }) }),
  });
  assert.equal(one.singleHost, true);
  assert.deepEqual(one.voices, ['claudio']);

  const chunks = chunkTurnsForGemini([
    { speaker: 'A', text: '甲'.repeat(400) },
    { speaker: 'B', text: '乙'.repeat(400) },
    { speaker: 'A', text: '丙'.repeat(200) },
  ], 700);
  assert.equal(chunks.length, 2);

  const normalized = normalizeScriptPayload({
    title: '测试知识期',
    summary: '摘'.repeat(160),
    chapters: [{ title: '第一章', approxStartSec: 0, turns: [{ speaker: 'A', text: '你好' }, { speaker: 'B', text: '欢迎' }] }],
    glossary: Array.from({ length: 10 }, (_, i) => ({ term: `词${i}`, en: `Term ${i}`, definition: '释义' })),
    sources: [{ title: '合法', authors: 'A. Author', year: 2024, url: 'https://example.com/a', readScope: 'fulltext' }, { title: '非法', url: 'javascript:void(0)' }],
  }, { kind: 'knowledge' });
  assert.ok([...normalized.summary].length <= 150);
  assert.equal(normalized.glossary[0].en, 'Term 0');
  assert.equal(normalized.sources.length, 1);
  assert.equal(normalized.sources[0].year, 2024);

  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(125), '02:05');
  assert.equal(formatClock(3661), '1:01:01');
  assert.equal(formatDurationLabel(960), '16 分钟');
  assert.equal(activeChapterIndex([{ startSec: 0 }, { startSec: 120 }, { startSec: 300 }], 150), 1);
});
