// 手动模式的公开输入读取：支持专用公开收件目录（podcasts/inbox/）里的 .md / .txt / .pdf，或公开 https/http 网址。
// 红线护栏（白名单模式）：
// 1. 本地文件只收专用公开收件目录内的真实文件（realpath 解析符号链接后必须在收件目录内），
//    案件目录、个人目录、user/、cache/、符号链接逃逸等一律拒绝。
// 2. 网址必须为 http/https、主机名非内网、DNS 解析到的全部 IP 均非私网/回环/CGNAT；
//    禁止盲目跟随重定向，逐跳重做 DNS + 私网 IP 校验，防止重定向跳进内网。
import fs from 'node:fs';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from './config.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function defaultInboxDir(dataRoot = config.paths.dataRoot) {
  if (process.env.PODCAST_INBOX_DIR) return path.resolve(process.env.PODCAST_INBOX_DIR);
  return path.join(path.resolve(dataRoot), 'podcasts', 'inbox');
}

export function isPrivateIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  // IPv4-mapped IPv6（如 ::ffff:127.0.0.1 或 ::ffff:7f00:1）
  const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Mapped) ip = v4Mapped[1];
  const v4HexMapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4HexMapped) {
    const hi = parseInt(v4HexMapped[1], 16);
    const lo = parseInt(v4HexMapped[2], 16);
    ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (/^(fc|fd|fe[89ab])[0-9a-f]/i.test(ip)) return true;
    if (/^ff[0-9a-f]{2}:/i.test(ip)) return true;
    return false;
  }
  return true;
}

export function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const tailnetSuffix = `.${'ts'}.${'net'}`;
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith(tailnetSuffix)) {
    return true;
  }
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}

// 白名单校验：只允许位于专用公开收件目录（podcasts/inbox/）内的真实普通文件；先 realpath 防符号链接逃逸。
export function assertPublicFilePath(filePath, { inboxDir = defaultInboxDir() } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) throw new Error('红线拦截：缺少输入文件路径');
  const absInbox = path.resolve(inboxDir);
  if (!fs.existsSync(absInbox)) {
    throw new Error(`红线拦截：本地文件只允许从专用公开收件目录读取（请先创建目录并放入公开材料：${absInbox}）`);
  }
  const inboxReal = fs.realpathSync(absInbox);
  const absTarget = path.resolve(raw);
  if (!fs.existsSync(absTarget)) {
    throw new Error(`文件不存在：${absTarget}`);
  }
  const targetReal = fs.realpathSync(absTarget);
  const prefix = inboxReal.endsWith(path.sep) ? inboxReal : `${inboxReal}${path.sep}`;
  if (!targetReal.startsWith(prefix)) {
    throw new Error(`红线拦截：拒绝读取公开收件目录以外的本地文件（只允许 ${inboxReal} 内的公开文件）`);
  }
  if (!fs.statSync(targetReal).isFile()) {
    throw new Error(`红线拦截：目标不是普通文件（${path.basename(targetReal)}）`);
  }
  const base = path.basename(targetReal).toLowerCase();
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.key') || base.endsWith('.pem')) {
    throw new Error(`红线拦截：拒绝读取密钥或环境文件（${base}）`);
  }
  return targetReal;
}

export function assertPublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`非法网址：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error(`只支持 http/https 公开网址：${rawUrl}`), { code: 'PODCAST_PRIVATE_URL' });
  }
  if (isPrivateHost(parsed.hostname)) {
    throw Object.assign(new Error(`红线拦截：拒绝抓取内网或私有节点网址（${parsed.hostname}）`), { code: 'PODCAST_PRIVATE_URL' });
  }
  return parsed.toString();
}

export async function assertPublicUrlResolved(rawUrl, { lookupFn = dns.promises.lookup } = {}) {
  const safeUrl = assertPublicUrl(rawUrl);
  const { hostname } = new URL(safeUrl);
  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(cleanHost)) {
    if (isPrivateIp(cleanHost)) {
      throw Object.assign(new Error(`红线拦截：目标 IP 属于私有/保留网段（${cleanHost}）`), { code: 'PODCAST_PRIVATE_URL' });
    }
    return safeUrl;
  }
  let records;
  try {
    records = await lookupFn(cleanHost, { all: true });
  } catch (error) {
    throw new Error(`无法解析公开网址域名（${cleanHost}）：${error?.message || error}`);
  }
  const list = Array.isArray(records) ? records : [records];
  if (!list.length) throw new Error(`域名未解析到有效地址（${cleanHost}）`);
  for (const rec of list) {
    const addr = rec?.address || '';
    if (!addr || isPrivateIp(addr)) {
      throw Object.assign(
        new Error(`红线拦截：网址 ${cleanHost} 解析到私有/内网 IP（${addr || 'unknown'}）`),
        { code: 'PODCAST_PRIVATE_URL' },
      );
    }
  }
  return safeUrl;
}

// 安全抓取公开 URL：禁止自动跟随重定向，逐跳重做主机名与 DNS IP 校验，防止跳转进内网。
export async function fetchPublicUrl(rawUrl, {
  fetchFn = fetch,
  lookupFn = dns.promises.lookup,
  headers = { 'User-Agent': 'Claudio-Podcast-Reader/1.0' },
  maxRedirects = 5,
  timeoutMs = 30_000,
} = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safeUrl = await assertPublicUrlResolved(current, { lookupFn });
    const res = await fetchFn(safeUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers?.get?.('location') || '';
      if (!location) throw new Error(`公开网址返回重定向但缺少 Location（${safeUrl}）`);
      if (hop >= maxRedirects) throw new Error(`公开网址重定向次数超过上限（${maxRedirects}）`);
      current = new URL(location, safeUrl).toString();
      continue;
    }
    return { res, finalUrl: safeUrl };
  }
  throw new Error('公开网址重定向次数超过上限');
}

export function htmlToText(html) {
  const titleMatch = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const text = String(html || '')
    .replace(/<(script|style|noscript|svg|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(h[1-6]|p|div|li|br|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&rsquo;|&lsquo;/gi, "'")
    .replace(/&rdquo;|&ldquo;/gi, '"')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { title, text };
}

function extractPdfText(absPath) {
  try {
    return execFileSync('pdftotext', [absPath, '-'], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  } catch { /* 尝试 python3 */ }
  const pyScript = `
import sys
p = sys.argv[1]
try:
    import fitz
    doc = fitz.open(p)
    print("\\n\\n".join(page.get_text("text") for page in doc))
except Exception:
    import pypdf
    reader = pypdf.PdfReader(p)
    print("\\n\\n".join((page.extract_text() or "") for page in reader.pages))
`;
  try {
    return execFileSync('python3', ['-c', pyScript, absPath], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`无法提取 PDF 文本（请安装 pdftotext 或 pypdf）：${error.message}`);
  }
}

export async function loadPublicInput(target, {
  inboxDir = defaultInboxDir(),
  fetchFn = fetch,
  lookupFn = dns.promises.lookup,
} = {}) {
  const input = String(target || '').trim();
  if (!input) throw new Error('缺少 --input 参数');

  if (/^https?:\/\//i.test(input)) {
    const { res, finalUrl } = await fetchPublicUrl(input, { fetchFn, lookupFn });
    if (!res.ok) throw new Error(`抓取公开网页失败 (${res.status}): ${finalUrl}`);
    const body = await res.text();
    const { title, text } = htmlToText(body);
    if (text.length < 100) throw new Error('网页正文过短，无法生成听讲');
    return {
      sourceText: `来源标题：${title || finalUrl}\n来源链接：${finalUrl}\n\n${text}`,
      titleHint: title,
      sources: [{ title: title || finalUrl, url: finalUrl }],
    };
  }

  const abs = assertPublicFilePath(input, { inboxDir });
  const ext = path.extname(abs).toLowerCase();
  let text = '';
  if (ext === '.pdf') {
    text = extractPdfText(abs).trim();
  } else if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
    text = fs.readFileSync(abs, 'utf8').trim();
  } else {
    throw new Error(`暂不支持的文件类型：${ext || '(无扩展名)'}（支持 .md / .txt / .pdf 或公开网址）`);
  }
  if (text.length < 80) throw new Error('输入内容过短，无法生成听讲');
  const h1 = text.match(/^#\s+(.+)$/m)?.[1]?.trim() || path.basename(abs, ext);
  return { sourceText: text, titleHint: h1, sources: [] };
}
