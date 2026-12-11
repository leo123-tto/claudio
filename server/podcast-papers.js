// 学术论文检索与合法开放获取全文抽取：
// 1. 优先走 OpenAlex、Semantic Scholar、arXiv 三个免费开放学术接口。
// 2. 奠基论文硬校验：题目带 seminalHint 时必须命中经典奠基论文（带年份过滤精确查标题，拿不到全文就明说并配权威综述），
//    禁止低引冷门预印本反客为主当主角。
// 3. 拿到 OA PDF 时经 fetchPublicUrl（逐跳 DNS + 私网 IP 校验）安全下载，抽全文直接交给 Gemini 4 读；
//    拿不到全文时按是否有摘要严格区分 readScope='abstract_only' 与 readScope='metadata_only'（仅题录不许挂任何事实）。
import fs from 'node:fs';
import os from 'node:os';
import dns from 'node:dns';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertPublicUrl, fetchPublicUrl, htmlToText } from './podcast-input.js';

const USER_AGENT = 'Claudio-Podcast-Research/1.0 (mailto:opensource@example.com)';
const MAX_PDF_BYTES = 25 * 1024 * 1024;
export const PROMPT_FULLTEXT_CHARS = 60_000;
const MIN_FULLTEXT_CHARS = 1500;
const MIN_ABSTRACT_CHARS = 30;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'what', 'how', 'why',
  'when', 'using', 'based', 'towards', 'toward', 'study', 'paper', 'analysis', 'methods',
  'method', 'approach', 'review', 'survey', 'overview', 'fundamentals', 'introduction', 'large',
  'scale', 'model', 'models', 'system', 'systems', 'machine', 'learning', 'language', 'deep',
  'neural', 'network', 'networks',
]);

// 容易靠蹭单个通用词把主线带偏的细分领域词；只有当题目自身明确提到时才放行，否则在补位论文里降权/拒绝。
const NICHE_DOMAIN_TERMS = [
  'generative', 'variational', 'latent', 'diffusion', 'video', 'speech', 'audio', 'image',
  'vision', 'medical', 'clinical', 'protein', 'molecular', 'biology', 'brain', 'neuroscience',
  'physics', 'reinforcement', 'robotic', 'robotics', 'quantum', 'graph', 'federated',
];

export function reconstructOpenAlexAbstract(invertedIndex) {
  if (!invertedIndex || typeof invertedIndex !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 5000) words[pos] = word;
    }
  }
  return words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

export function normalizeTitleKey(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

function tokenizeKeywords(text) {
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !/^\d{4}$/.test(w) && !STOPWORDS.has(w)),
  )];
}

export function parseSeminalHints(seminalHint) {
  const hints = [];
  for (const raw of String(seminalHint || '').split(/[;；]/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ym = trimmed.match(/\b(19\d\d|20\d\d)\b/);
    const year = ym ? Number(ym[1]) : 0;
    const titleGuess = ym ? trimmed.slice(trimmed.indexOf(ym[0]) + 4).trim() : trimmed;
    const authorGuess = ym ? trimmed.slice(0, trimmed.indexOf(ym[0])).trim() : '';
    const titleTerms = tokenizeKeywords(titleGuess || trimmed);
    const authorTerms = tokenizeKeywords(authorGuess);
    hints.push({ raw: trimmed, year, titleGuess: titleGuess || trimmed, titleTerms, authorTerms });
  }
  return hints;
}

// 硬校验：论文是否命中 seminalHint 中的某一篇经典论文（标题词匹配 + 年份/作者一致性）。
export function matchSeminalHintEntry(paper, hint) {
  const titleLower = String(paper?.title || '').toLowerCase();
  const titleNorm = normalizeTitleKey(paper?.title || '');
  const guessNorm = normalizeTitleKey(hint.titleGuess || '');
  const authorsLower = (paper?.authors || []).join(' ').toLowerCase();

  let titleScore = 0;
  if (guessNorm && (titleNorm === guessNorm || titleNorm.includes(guessNorm))) {
    titleScore = 1.0;
  } else if (hint.titleTerms.length > 0) {
    const hits = hint.titleTerms.filter((t) => titleLower.includes(t)).length;
    titleScore = hits / hint.titleTerms.length;
  }
  if (titleScore < 0.6) return 0;

  // 若线索带年份，年份偏差超过 2 年则不算命中同一篇经典
  if (hint.year > 0 && paper.year > 0 && Math.abs(paper.year - hint.year) > 2) {
    return 0;
  }
  // 若线索带作者姓氏且论文有作者表，至少命中 1 位作者或标题精确全匹配
  if (hint.authorTerms.length > 0 && authorsLower && titleNorm !== guessNorm) {
    const authorHit = hint.authorTerms.some((a) => authorsLower.includes(a));
    if (!authorHit && (paper.citations || 0) < 5000) return 0;
  }
  const yearBonus = hint.year > 0 && Math.abs((paper.year || 0) - hint.year) <= 1 ? 1.5 : 0;
  const exactBonus = titleNorm === guessNorm ? 2.0 : 0;
  return titleScore * 2.5 + yearBonus + exactBonus;
}

export function matchesSeminalHint(paper, seminalHint) {
  const hints = parseSeminalHints(seminalHint);
  if (!hints.length) return false;
  return hints.some((h) => matchSeminalHintEntry(paper, h) > 0);
}

export function scoreTopicRelevance(paper, { query = '', seminalHint = '' } = {}) {
  const titleLower = String(paper?.title || '').toLowerCase();
  const absLower = String(paper?.abstract || '').toLowerCase();
  const queryTerms = tokenizeKeywords(query);
  const hintTerms = tokenizeKeywords(seminalHint);
  const allTerms = [...new Set([...queryTerms, ...hintTerms])];
  if (!allTerms.length) return 1;

  let titleHits = 0;
  let absHits = 0;
  for (const term of allTerms) {
    if (titleLower.includes(term)) titleHits += 1;
    else if (absLower.includes(term)) absHits += 1;
  }

  let hintBonus = 0;
  for (const h of parseSeminalHints(seminalHint)) {
    hintBonus = Math.max(hintBonus, matchSeminalHintEntry(paper, h));
  }

  const denom = Math.max(1, Math.min(allTerms.length, 6));
  return (titleHits * 2.5 + absHits * 0.7) / denom + hintBonus;
}

function isPreprintPaper(paper) {
  return /preprint/i.test(String(paper?.type || '')) || paper?.source === 'arxiv';
}

// 过滤低引冷门预印本，避免 5 引单作者预印本抢占主线篇幅。
export function passesCredibilityFloor(paper, { currentYear = new Date().getFullYear(), isSeminalMatch = false } = {}) {
  if (isSeminalMatch) return true;
  const cites = Number(paper?.citations) || 0;
  const year = Number(paper?.year) || 0;
  const recent = year >= currentYear - 1;
  if (isPreprintPaper(paper)) {
    return recent ? cites >= 15 : cites >= 50;
  }
  return recent ? cites >= 5 : cites >= 20;
}

function mapOpenAlexWork(w) {
  const title = String(w?.title || '').trim();
  if (!title) return null;
  const authors = (w.authorships || []).slice(0, 5).map((a) => a?.author?.display_name).filter(Boolean);
  const bestPdf = w?.best_oa_location?.pdf_url || '';
  const oaUrl = w?.open_access?.oa_url || '';
  const doi = String(w.doi || '').replace(/^https?:\/\/doi\.org\//i, '').toLowerCase();
  const arxivMatch = doi.match(/^10\.48550\/arxiv\.(.+)$/i) || oaUrl.match(/arxiv\.org\/(?:abs|pdf)\/([0-9]+\.[0-9]+)/i);
  const arxivId = arxivMatch ? arxivMatch[1].replace(/\.pdf$/i, '').replace(/v\d+$/, '') : '';
  const pdfUrl = bestPdf
    || (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : '')
    || (oaUrl && /\.pdf(\?|$)|arxiv\.org\/pdf/i.test(oaUrl) ? oaUrl : '');
  const landingUrl = w?.doi || w?.best_oa_location?.landing_page_url || w?.primary_location?.landing_page_url || w?.id || '';
  const abstract = reconstructOpenAlexAbstract(w.abstract_inverted_index);
  const journal = String(w?.primary_location?.source?.display_name || '').trim();
  const volume = String(w?.biblio?.volume || '').trim();
  const issue = String(w?.biblio?.issue || '').trim();
  const pages = [w?.biblio?.first_page, w?.biblio?.last_page].filter(Boolean).join('–');
  return {
    source: 'openalex',
    title,
    authors,
    year: Number(w.publication_year) || 0,
    citations: Number(w.cited_by_count) || 0,
    type: String(w.type || ''),
    doi,
    arxivId,
    ...(journal ? { journal } : {}),
    ...(volume ? { volume } : {}),
    ...(issue ? { issue } : {}),
    ...(pages ? { pages } : {}),
    url: landingUrl,
    pdfUrl,
    isOa: Boolean(w?.open_access?.is_oa || pdfUrl),
    abstract,
  };
}

export async function searchOpenAlex(query, {
  perPage = 12,
  fromYear = 0,
  exactYear = 0,
  sort = 'relevance_score:desc',
  titleOnly = false,
  fetchFn = fetch,
} = {}) {
  const clean = String(query || '').trim();
  if (!clean) return [];
  const params = new URLSearchParams({
    'per-page': String(perPage),
    sort,
    select: 'id,doi,title,publication_year,cited_by_count,authorships,type,abstract_inverted_index,open_access,best_oa_location,primary_location,biblio',
  });
  const filters = [];
  if (titleOnly) filters.push(`title.search:${clean.replace(/[,:]/g, ' ')}`);
  else params.set('search', clean);
  if (exactYear > 0) filters.push(`publication_year:${exactYear}`);
  else if (fromYear > 0) filters.push(`from_publication_date:${fromYear}-01-01`);
  if (filters.length) params.set('filter', filters.join(','));

  const url = `https://api.openalex.org/works?${params.toString()}`;
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data?.results || []).map(mapOpenAlexWork).filter(Boolean);
  } catch {
    return [];
  }
}

export async function searchSemanticScholar(query, { limit = 10, fetchFn = fetch } = {}) {
  const params = new URLSearchParams({
    query: String(query || '').trim(),
    limit: String(limit),
    fields: 'title,authors,year,citationCount,abstract,isOpenAccess,openAccessPdf,url,externalIds,publicationTypes,journal,venue',
  });
  const url = `https://api.semanticscholar.org/graph/v1/paper/search?${params.toString()}`;
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data?.data || []).filter((p) => p?.title).map((p) => {
      const arxivId = p?.externalIds?.ArXiv || '';
      const doi = String(p?.externalIds?.DOI || '').toLowerCase();
      const pdfUrl = p?.openAccessPdf?.url || (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : '');
      const journal = String(p?.journal?.name || p?.venue || '').trim();
      const volume = String(p?.journal?.volume || '').trim();
      const pages = String(p?.journal?.pages || '').trim().replace(/-/g, '–');
      return {
        source: 'semanticscholar',
        title: String(p.title).trim(),
        authors: (p.authors || []).slice(0, 5).map((a) => a?.name).filter(Boolean),
        year: Number(p.year) || 0,
        citations: Number(p.citationCount) || 0,
        type: Array.isArray(p.publicationTypes) ? p.publicationTypes.join(',') : '',
        doi,
        arxivId,
        ...(journal ? { journal } : {}),
        ...(volume ? { volume } : {}),
        ...(pages ? { pages } : {}),
        url: p.url || (doi ? `https://doi.org/${doi}` : (arxivId ? `https://arxiv.org/abs/${arxivId}` : '')),
        pdfUrl,
        isOa: Boolean(p.isOpenAccess || pdfUrl),
        abstract: String(p.abstract || '').replace(/\s+/g, ' ').trim(),
      };
    });
  } catch {
    return [];
  }
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseArxivAtom(xml) {
  const entries = String(xml || '').match(/<entry>[\s\S]*?<\/entry>/g) || [];
  const out = [];
  for (const entry of entries) {
    const idRaw = entry.match(/<id>([\s\S]*?)<\/id>/)?.[1]?.trim() || '';
    const arxivId = idRaw.replace(/^https?:\/\/arxiv\.org\/abs\//i, '').replace(/v\d+$/, '');
    const title = decodeXmlEntities(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '');
    const summary = decodeXmlEntities(entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] || '');
    const published = entry.match(/<published>(\d{4})/)?.[1] || '';
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .slice(0, 5)
      .map((m) => decodeXmlEntities(m[1]));
    if (!title || !arxivId) continue;
    out.push({
      source: 'arxiv',
      title,
      authors,
      year: Number(published) || 0,
      citations: 0,
      type: 'preprint',
      doi: '',
      arxivId,
      url: `https://arxiv.org/abs/${arxivId}`,
      pdfUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
      isOa: true,
      abstract: summary,
    });
  }
  return out;
}

export async function searchArxiv(query, { maxResults = 8, fetchFn = fetch } = {}) {
  const clean = String(query || '').trim().replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`all:${clean}`)}&start=0&max_results=${maxResults}&sortBy=relevance`;
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    return parseArxivAtom(await res.text());
  } catch {
    return [];
  }
}

export function mergePaperCandidates(lists) {
  const byKey = new Map();
  for (const list of lists) {
    for (const p of list || []) {
      const key = p.doi ? `doi:${p.doi}` : p.arxivId ? `arxiv:${p.arxivId}` : `t:${normalizeTitleKey(p.title)}`;
      if (!key || key === 't:') continue;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, { ...p });
      } else {
        byKey.set(key, {
          ...prev,
          authors: prev.authors?.length >= (p.authors?.length || 0) ? prev.authors : p.authors,
          year: prev.year || p.year,
          citations: Math.max(prev.citations || 0, p.citations || 0),
          type: prev.type && prev.type !== 'preprint' ? prev.type : (p.type || prev.type),
          doi: prev.doi || p.doi,
          arxivId: prev.arxivId || p.arxivId,
          journal: prev.journal || p.journal || '',
          volume: prev.volume || p.volume || '',
          issue: prev.issue || p.issue || '',
          pages: prev.pages || p.pages || '',
          url: prev.url || p.url,
          pdfUrl: prev.pdfUrl || p.pdfUrl,
          isOa: Boolean(prev.isOa || p.isOa),
          abstract: (p.abstract?.length || 0) > (prev.abstract?.length || 0) ? p.abstract : prev.abstract,
        });
      }
    }
  }
  return [...byKey.values()];
}

function isReviewLike(paper) {
  return /survey|review|meta-analysis|overview|systematic/i.test(`${paper.title} ${paper.type}`);
}

// 强相关校验（用于补足第 2/3 篇，尤其是全文精读篇）：
// 宁可只留 2 篇紧扣主题的论文，也不让蹭了一个词的偏题细分领域全文（如 VAE 论文蹭进梯度下降题）反客为主。
export function isStronglyOnTopic(paper, { query = '', seminalHint = '' } = {}) {
  const queryTerms = tokenizeKeywords(query);
  if (!queryTerms.length) return true;
  const titleLower = String(paper?.title || '').toLowerCase();
  const absLower = String(paper?.abstract || '').toLowerCase();
  const combined = `${titleLower} ${absLower}`;
  const topicText = `${query} ${seminalHint}`.toLowerCase();

  // 标题出现题目未提及的细分方向词（如 generative/variational/video/speech/diffusion），直接判偏题
  for (const offTerm of NICHE_DOMAIN_TERMS) {
    if (titleLower.includes(offTerm) && !topicText.includes(offTerm)) {
      return false;
    }
  }

  const titleHits = queryTerms.filter((t) => titleLower.includes(t)).length;
  const combinedHits = queryTerms.filter((t) => combined.includes(t)).length;
  const coverage = combinedHits / queryTerms.length;

  if (queryTerms.length >= 3) {
    // 至少标题命中 1 词且正文/标题合起来覆盖 ≥ 50% 题目核心词（或标题直接命中 ≥ 2 词且覆盖 ≥ 40%）
    return (titleHits >= 2 && coverage >= 0.4) || (titleHits >= 1 && coverage >= 0.5);
  }
  return titleHits >= 1 && coverage >= 0.5;
}

// 挑选 1 篇奠基论文 + 1–2 篇权威综述或高引用跟进研究：
// 1. 有 seminalHint 时，必须命中至少 1 篇经典论文（硬校验，绝不拿无关或低引预印本糊弄）。
// 2. 冷门低引预印本被 credibility floor 挡掉，不当主角。
// 3. 补位论文必须通过 isStronglyOnTopic 强相关门槛，宁缺毋滥，防止偏题全文占掉半期篇幅。
export function selectCorePapers(candidates, {
  query = '',
  seminalHint = '',
  recentFromYear = 2016,
  requireSeminalMatch = Boolean(seminalHint),
  currentYear = new Date().getFullYear(),
} = {}) {
  const hints = parseSeminalHints(seminalHint);
  const scored = (candidates || [])
    .filter((p) => p.title)
    .map((p) => {
      const seminalScores = hints.map((h) => matchSeminalHintEntry(p, h));
      const bestHintScore = seminalScores.length ? Math.max(...seminalScores) : 0;
      const isSeminalMatch = bestHintScore > 0;
      return {
        ...p,
        _rel: scoreTopicRelevance(p, { query, seminalHint }),
        _hintScore: bestHintScore,
        _isSeminalMatch: isSeminalMatch,
      };
    })
    .filter((p) => p._isSeminalMatch || p.abstract?.length >= 60 || p.pdfUrl);

  if (!scored.length) return [];

  const picked = [];
  const pickedKeys = new Set();

  // 1. 先按 seminalHint 逐条锁定经典奠基论文（最多取前 2 篇经典，确保奠基脉络完整）
  if (hints.length) {
    for (const hint of hints) {
      if (picked.length >= 2) break;
      const matches = scored
        .filter((p) => !pickedKeys.has(normalizeTitleKey(p.title)) && matchSeminalHintEntry(p, hint) > 0)
        .sort((a, b) => {
          const sa = matchSeminalHintEntry(a, hint) * Math.log10((a.citations || 0) + 10);
          const sb = matchSeminalHintEntry(b, hint) * Math.log10((b.citations || 0) + 10);
          return sb - sa;
        });
      if (matches[0]) {
        picked.push({ ...matches[0], role: picked.length === 0 ? 'seminal' : 'classic_review' });
        pickedKeys.add(normalizeTitleKey(matches[0].title));
      }
    }
    if (requireSeminalMatch && picked.length === 0) {
      throw Object.assign(
        new Error(`论文检索未命中主题奠基论文（线索：${seminalHint}），已中止生成以防内容跑偏`),
        { code: 'PODCAST_SEMINAL_MISS' },
      );
    }
  }

  // 无 seminalHint 时选综合分最高的相关高引论文作奠基
  if (picked.length === 0) {
    const pool = scored.filter((p) => p._rel >= 0.65 && isStronglyOnTopic(p, { query, seminalHint }) && passesCredibilityFloor(p, { currentYear }));
    const fallbackPool = pool.length ? pool : scored.filter((p) => p._rel >= 0.45);
    const first = [...fallbackPool].sort((a, b) => {
      const score = (p) => (p._rel + 0.2) * Math.log10((p.citations || 0) + 10) * (p.pdfUrl ? 1.12 : 1.0);
      return score(b) - score(a);
    })[0];
    if (!first) return [];
    picked.push({ ...first, role: 'seminal' });
    pickedKeys.add(normalizeTitleKey(first.title));
  }

  // 2. 补足到最多 3 篇：必须强相关（isStronglyOnTopic）+ 过可信度门槛，宁可 2 篇也不塞偏题全文
  const rest = scored.filter((p) => !pickedKeys.has(normalizeTitleKey(p.title))
    && (p.abstract?.length >= 60 || p.pdfUrl)
    && isStronglyOnTopic(p, { query, seminalHint })
    && p._rel >= 0.75
    && passesCredibilityFloor(p, { currentYear, isSeminalMatch: p._isSeminalMatch }));

  const recentSorted = [...rest].sort((a, b) => {
    const score = (p) => {
      const relScore = Math.min(1.4, p._rel) * 260;
      const recency = p.year >= recentFromYear ? 180 : 0;
      const reviewBonus = isReviewLike(p) ? 280 : 0;
      const oaBonus = p.pdfUrl ? 260 : 0;
      const citeScore = Math.min(900, Math.log10((p.citations || 0) + 1) * 250);
      return relScore + recency + reviewBonus + oaBonus + citeScore;
    };
    return score(b) - score(a);
  });

  for (const p of recentSorted) {
    if (picked.length >= 3) break;
    picked.push({ ...p, role: isReviewLike(p) ? 'review' : 'followup' });
    pickedKeys.add(normalizeTitleKey(p.title));
  }
  return picked.map(({ _rel, _hintScore, _isSeminalMatch, ...restFields }) => restFields);
}

function extractPdfViaTool(pdfPath) {
  try {
    return execFileSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 });
  } catch { /* fallback python */ }
  try {
    return execFileSync('python3', ['-c', `
import sys
p = sys.argv[1]
try:
    import fitz
    doc = fitz.open(p)
    print("\\n\\n".join(page.get_text("text") for page in doc))
except Exception:
    import pypdf
    r = pypdf.PdfReader(p)
    print("\\n\\n".join((pg.extract_text() or "") for pg in r.pages))
`, pdfPath], { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 });
  } catch {
    return '';
  }
}

export function cleanExtractedPdfText(raw) {
  return String(raw || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\ufb01/g, 'fi')
    .replace(/\ufb02/g, 'fl')
    .replace(/([a-zA-Z])-\s*\n\s*([a-zA-Z])/g, '$1$2')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function inferFallbackReadScope(paper) {
  const abs = String(paper?.abstract || '').replace(/\s+/g, ' ').trim();
  return abs.length >= MIN_ABSTRACT_CHARS ? 'abstract_only' : 'metadata_only';
}

function isSecurityUrlError(error) {
  if (!error) return false;
  if (error.code === 'PODCAST_PRIVATE_URL') return true;
  return /红线拦截|私有\/内网 IP|只支持 http\/https/.test(String(error.message || ''));
}

export async function fetchPinnedSources(pinnedSources, {
  workDir = '',
  fetchFn = fetch,
  lookupFn = dns.promises.lookup,
  extractPdfFn = extractPdfViaTool,
  onProgress = () => {},
} = {}) {
  const list = Array.isArray(pinnedSources) ? pinnedSources : [];
  if (!list.length) return [];

  const createdTempDir = !workDir ? fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-pinned-')) : '';
  const effectiveWorkDir = workDir || createdTempDir;
  const out = [];

  try {
    for (const item of list) {
      const fetchUrl = String(item?.fulltextUrl || item?.url || '').trim();
      const displayUrl = String(item?.url || item?.fulltextUrl || '').trim();
      const sourceKind = item?.kind === 'background' ? 'background' : 'paper';
      const baseTitle = String(item?.title || '').trim();
      const baseRecord = {
        source: 'pinned',
        sourceType: 'paper',
        pinned: true,
        kind: sourceKind,
        role: 'pinned',
        title: baseTitle || displayUrl,
        authors: Array.isArray(item?.authors) ? item.authors : String(item?.authors || '').trim(),
        year: Number(item?.year) > 1900 ? Number(item.year) : 0,
        citations: Number(item?.citations) || 0,
        ...(item?.journal ? { journal: String(item.journal).trim() } : {}),
        ...(item?.volume ? { volume: String(item.volume).trim() } : {}),
        ...(item?.issue ? { issue: String(item.issue).trim() } : {}),
        ...(item?.pages ? { pages: String(item.pages).trim() } : {}),
        ...(item?.citation ? { citation: String(item.citation).trim() } : {}),
        ...(item?.doi ? { doi: String(item.doi).trim() } : {}),
        url: displayUrl,
        ...(item?.fulltextUrl ? { fulltextUrl: String(item.fulltextUrl).trim() } : {}),
        abstract: String(item?.abstract || '').trim(),
        readScope: 'metadata_only',
        fullText: '',
        searchableText: '',
      };

      // 先做公开 URL 校验：私网/内网/非法协议直接拒绝抛错，不降级成 metadata_only
      assertPublicUrl(fetchUrl);

      try {
        onProgress(`获取钉住来源（${sourceKind === 'background' ? '背景史料' : '论文'}）：${baseRecord.title.slice(0, 60)}…`);
        const { res, finalUrl } = await fetchPublicUrl(fetchUrl, {
          fetchFn,
          lookupFn,
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/pdf,text/html,text/plain;q=0.9,*/*;q=0.8' },
          timeoutMs: 45_000,
        });
        if (!res.ok) {
          onProgress(`钉住来源未能取得全文（HTTP ${res.status}，记为 metadata_only）：${baseRecord.title} (${displayUrl})`);
          out.push(baseRecord);
          continue;
        }

        const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
        const buf = typeof res.arrayBuffer === 'function'
          ? Buffer.from(await res.arrayBuffer())
          : Buffer.from(await res.text(), 'utf8');
        const isPdf = buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';

        let rawText = '';
        let detectedTitle = '';
        if (isPdf) {
          if (buf.length > MAX_PDF_BYTES) {
            onProgress(`钉住 PDF 体积超限（记为 metadata_only）：${baseRecord.title}`);
            out.push(baseRecord);
            continue;
          }
          fs.mkdirSync(effectiveWorkDir, { recursive: true });
          const pdfPath = path.join(effectiveWorkDir, `pinned-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.pdf`);
          try {
            fs.writeFileSync(pdfPath, buf);
            rawText = cleanExtractedPdfText(extractPdfFn(pdfPath));
          } finally {
            fs.rmSync(pdfPath, { force: true });
          }
        } else {
          const decoded = buf.toString('utf8');
          if (contentType.includes('text/plain') && !/<html|<body|<p\b/i.test(decoded)) {
            rawText = cleanExtractedPdfText(decoded);
          } else {
            const parsed = htmlToText(decoded);
            detectedTitle = parsed.title;
            rawText = cleanExtractedPdfText(parsed.text);
          }
        }

        if (rawText.length >= MIN_FULLTEXT_CHARS) {
          const finalTitle = baseTitle || detectedTitle || finalUrl || displayUrl;
          onProgress(`已抽取钉住来源全文：${finalTitle.slice(0, 50)}（${rawText.length} 字）`);
          out.push({
            ...baseRecord,
            title: finalTitle,
            readScope: 'fulltext',
            fullText: rawText.slice(0, PROMPT_FULLTEXT_CHARS),
            searchableText: rawText,
          });
        } else {
          onProgress(`钉住来源正文不足 ${MIN_FULLTEXT_CHARS} 字（实际 ${rawText.length} 字，记为 metadata_only）：${baseRecord.title}`);
          out.push(baseRecord);
        }
      } catch (error) {
        if (isSecurityUrlError(error)) throw error;
        onProgress(`钉住来源抓取失败（记为 metadata_only）：${baseRecord.title} — ${error?.message || error}`);
        out.push(baseRecord);
      }
    }
  } finally {
    if (createdTempDir) fs.rmSync(createdTempDir, { recursive: true, force: true });
  }
  return out;
}

export async function hydratePaperFullText(paper, { workDir, fetchFn = fetch, lookupFn = dns.promises.lookup, onProgress = () => {} } = {}) {
  const fallbackScope = inferFallbackReadScope(paper);
  const base = { ...paper, sourceType: 'paper', kind: paper.kind || 'paper', readScope: fallbackScope, fullText: '', searchableText: '' };
  if (!paper.pdfUrl) return base;
  try {
    onProgress(`尝试下载开放获取全文：${paper.title.slice(0, 60)}…`);
    const { res } = await fetchPublicUrl(paper.pdfUrl, {
      fetchFn,
      lookupFn,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/pdf,*/*' },
      timeoutMs: 45_000,
    });
    if (!res.ok) return base;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 2048 || buf.length > MAX_PDF_BYTES) return base;
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return base;
    fs.mkdirSync(workDir, { recursive: true });
    const pdfPath = path.join(workDir, `paper-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.pdf`);
    try {
      fs.writeFileSync(pdfPath, buf);
      const rawText = cleanExtractedPdfText(extractPdfViaTool(pdfPath));
      if (rawText.length >= MIN_FULLTEXT_CHARS) {
        onProgress(`已抽取全文：${paper.title.slice(0, 50)}（${rawText.length} 字）`);
        return {
          ...base,
          readScope: 'fulltext',
          fullText: rawText.slice(0, PROMPT_FULLTEXT_CHARS),
          searchableText: rawText,
        };
      }
    } finally {
      fs.rmSync(pdfPath, { force: true });
    }
  } catch {
    // 下载失败则诚实退回仅读摘要或仅题录
  }
  return base;
}

export function formatAuthorsShort(authors) {
  if (!Array.isArray(authors) || !authors.length) return '未知作者';
  if (authors.length <= 3) return authors.join(', ');
  return `${authors.slice(0, 3).join(', ')} et al.`;
}

export async function gatherTopicPapers(topic, {
  workDir,
  fetchFn = fetch,
  lookupFn = dns.promises.lookup,
  extractPdfFn = extractPdfViaTool,
  onProgress = () => {},
} = {}) {
  const pinnedList = Array.isArray(topic?.pinnedSources) ? topic.pinnedSources : [];
  const pinned = pinnedList.length
    ? await fetchPinnedSources(pinnedList, { workDir, fetchFn, lookupFn, extractPdfFn, onProgress })
    : [];

  if (topic?.pinnedOnly === true) {
    const fullTextCount = pinned.filter((p) => p.readScope === 'fulltext').length;
    const metaOnlyCount = pinned.filter((p) => p.readScope === 'metadata_only').length;
    onProgress(`使用钉住来源 ${pinned.length} 份（全文 ${fullTextCount} 份，仅题录 ${metaOnlyCount} 份；pinnedOnly=true 跳过学术库检索）`);
    return pinned;
  }

  const query = String(topic.query || topic.title || '').trim();
  const hints = parseSeminalHints(topic.seminalHint || '');
  const isArxivDomain = topic.domain === 'AI' || topic.domain === '金融';

  onProgress(`检索免费学术库（OpenAlex / Semantic Scholar${isArxivDomain ? ' / arXiv' : ''}）：${query}`);
  const hintTasks = [];
  for (const h of hints) {
    if (h.titleGuess.length >= 4) {
      hintTasks.push(searchOpenAlex(h.titleGuess, {
        perPage: 5,
        exactYear: h.year || 0,
        sort: 'cited_by_count:desc',
        titleOnly: true,
        fetchFn,
      }));
    }
    hintTasks.push(searchOpenAlex(h.raw, { perPage: 5, sort: 'relevance_score:desc', fetchFn }));
  }
  const tasks = [
    ...hintTasks,
    searchOpenAlex(query, { perPage: 12, sort: 'relevance_score:desc', fetchFn }),
    searchOpenAlex(`${query} survey overview`, { perPage: 10, fromYear: 2015, sort: 'relevance_score:desc', fetchFn }),
    searchSemanticScholar(query, { limit: 10, fetchFn }),
    ...(isArxivDomain ? [searchArxiv(query, { maxResults: 8, fetchFn })] : []),
  ];
  const results = await Promise.all(tasks);
  const merged = mergePaperCandidates(results);
  const selected = selectCorePapers(merged, { query, seminalHint: topic.seminalHint || '' });

  const pinnedUrls = new Set(pinned.map((p) => String(p.url || '').trim()).filter(Boolean));
  const pinnedTitles = new Set(pinned.map((p) => normalizeTitleKey(p.title)).filter(Boolean));
  const hydrated = [...pinned];
  for (const paper of selected) {
    const pUrl = String(paper.url || paper.pdfUrl || '').trim();
    const pTitleKey = normalizeTitleKey(paper.title);
    if ((pUrl && pinnedUrls.has(pUrl)) || (pTitleKey && pinnedTitles.has(pTitleKey))) continue;
    hydrated.push(await hydratePaperFullText(paper, { workDir, fetchFn, lookupFn, onProgress }));
  }

  const fullTextCount = hydrated.filter((p) => p.readScope === 'fulltext').length;
  const abstractCount = hydrated.filter((p) => p.readScope === 'abstract_only').length;
  const metaOnlyCount = hydrated.filter((p) => p.readScope === 'metadata_only').length;
  onProgress(`论文选定 ${hydrated.length} 篇（全文 ${fullTextCount} 篇，仅摘要 ${abstractCount} 篇，仅题录 ${metaOnlyCount} 篇）`);
  return hydrated;
}

// 统一构造带 1-based 编号与真实 readScope 的来源列表，供代码引文核对与事实复核共用（readScope 一律以管线为准）。
export function buildSourceRecords({ papers = [], deepResearchReport = '' } = {}) {
  const records = [];
  for (const p of papers || []) {
    const scope = p.readScope === 'fulltext'
      ? 'fulltext'
      : p.readScope === 'abstract_only' || p.readScope === 'metadata_only'
        ? p.readScope
        : inferFallbackReadScope(p);
    const fullUnclipped = String(p.searchableText || p.fullText || '').trim();
    const promptExcerpt = scope === 'fulltext'
      ? String(p.fullText || fullUnclipped).trim().slice(0, PROMPT_FULLTEXT_CHARS)
      : '';
    const searchableText = scope === 'fulltext'
      ? [fullUnclipped, p.abstract || ''].filter(Boolean).join('\n\n')
      : scope === 'abstract_only'
        ? String(p.abstract || '')
        : '';
    const kind = p.kind === 'background' ? 'background' : 'paper';
    records.push({
      index: records.length + 1,
      sourceType: 'paper',
      kind,
      pinned: Boolean(p.pinned),
      label: '',
      title: String(p.title || '').trim(),
      authors: Array.isArray(p.authors) ? formatAuthorsShort(p.authors) : String(p.authors || '').trim(),
      year: Number(p.year) > 1900 ? Number(p.year) : 0,
      ...(p.journal ? { journal: String(p.journal).trim() } : {}),
      ...(p.volume ? { volume: String(p.volume).trim() } : {}),
      ...(p.issue ? { issue: String(p.issue).trim() } : {}),
      ...(p.pages ? { pages: String(p.pages).trim() } : {}),
      ...(p.citation ? { citation: String(p.citation).trim() } : {}),
      ...(p.doi ? { doi: String(p.doi).trim() } : {}),
      citations: Number(p.citations) || 0,
      role: p.role || 'followup',
      url: String(p.url || p.pdfUrl || '').trim(),
      readScope: scope,
      abstract: String(p.abstract || '').trim(),
      fullText: promptExcerpt,
      searchableText,
    });
  }
  const drText = String(deepResearchReport || '').trim();
  if (drText) {
    records.push({
      index: records.length + 1,
      sourceType: 'secondary',
      kind: 'secondary',
      pinned: false,
      label: '二级调研梳理（非论文原文）',
      title: 'Deep Research 学术背景补充报告',
      authors: '',
      year: 0,
      citations: 0,
      role: 'secondary',
      url: '',
      readScope: 'secondary',
      abstract: '',
      fullText: drText,
      searchableText: drText,
    });
  }
  return records;
}

export function formatSourceRecordsForPrompt(records) {
  return (records || []).map((r) => {
    if (r.sourceType === 'secondary') {
      return [
        `--- 来源 ${r.index}（二级调研梳理，非论文原文）---`,
        '类型：二级调研补充报告（readScope=secondary；口播中只能说「有梳理提到」，严禁说成「论文里写了」，严禁带具体数字）',
        `【调研补充正文】\n${r.fullText}`,
      ].join('\n');
    }
    const isBackground = r.kind === 'background';
    const roleLabel = r.role === 'seminal' ? '奠基代表论文'
      : r.role === 'classic_review' ? '经典权威综述'
      : r.role === 'review' ? '权威综述'
      : r.role === 'pinned' ? '指定原文'
      : '高引用跟进研究';
    const scopeLabel = r.readScope === 'fulltext'
      ? '已获取并阅读开放获取全文 (fulltext)'
      : r.readScope === 'abstract_only'
        ? '仅获取到摘要 (abstract_only，未读全文；所有引文必须严格出自下方摘要)'
        : '仅获取到题录与引用元数据 (metadata_only，无全文且无摘要；除这篇论文存在、作者与发表年份外，严禁挂载任何事实条目)';
    const body = r.readScope === 'fulltext'
      ? `【开放获取全文摘录】\n${r.fullText}`
      : r.readScope === 'abstract_only'
        ? `【论文摘要】\n${r.abstract}`
        : '【无正文/无摘要】仅核对了题录与引用元数据，未读全文。';
    return [
      isBackground
        ? `--- 来源 ${r.index}（背景史料）---`
        : `--- 来源 ${r.index}（论文 · ${roleLabel}）---`,
      ...(isBackground ? ['类型：背景史料（本人自述或官方文件，不是论文）'] : []),
      `标题：${r.title}`,
      `作者：${r.authors || '未知作者'}`,
      `年份：${r.year || '未知'}`,
      ...(isBackground ? [] : [`被引次数：${r.citations || 0}`]),
      `链接：${r.url || '无'}`,
      `阅读范围：${scopeLabel}`,
      body,
    ].join('\n');
  }).join('\n\n');
}

export function formatPapersForPrompt(papers, { deepResearchReport = '' } = {}) {
  return formatSourceRecordsForPrompt(buildSourceRecords({ papers, deepResearchReport }));
}
