// 零依赖 HTTP 压缩中间件（node:zlib）：对 HTML / JS / CSS / JSON / SVG 按请求头选 br 或 gzip。
// 跳过已压缩格式（mp3 / m4a / png / webp）、SSE（text/event-stream）、小响应（< 1024 字节）与 HEAD/204/304。
import zlib from 'node:zlib';

const COMPRESSIBLE_RE = /^(?:text\/(?:html|css|javascript|plain)|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)\b/i;
const DEFAULT_THRESHOLD = 1024;

export function pickEncoding(acceptEncoding) {
  const raw = String(acceptEncoding || '').toLowerCase();
  if (!raw) return '';
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const [encRaw, ...params] = part.trim().split(';');
    const enc = encRaw.trim();
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (Number.isNaN(q) || q <= 0) continue;
    if (enc === 'br') brQ = Math.max(brQ, q);
    else if (enc === 'gzip') gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  if (brQ > 0) return 'br';
  return '';
}

function appendVary(res, field) {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', field);
    return;
  }
  const text = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (text.split(',').some((item) => item.trim().toLowerCase() === field.toLowerCase())) return;
  res.setHeader('Vary', `${text}, ${field}`);
}

function isCompressibleType(contentType) {
  const ct = String(contentType || '').trim();
  if (!ct || /^text\/event-stream\b/i.test(ct)) return false;
  return COMPRESSIBLE_RE.test(ct);
}

function weakenEtag(res) {
  const etag = res.getHeader('ETag');
  if (typeof etag === 'string' && etag.startsWith('"')) {
    res.setHeader('ETag', `W/${etag}`);
  }
}

export function createCompressionMiddleware({ threshold = DEFAULT_THRESHOLD } = {}) {
  return function compress(req, res, next) {
    if (req.method === 'HEAD') {
      appendVary(res, 'Accept-Encoding');
      return next();
    }
    const encoding = pickEncoding(req.headers['accept-encoding']);
    if (!encoding) return next();

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origWriteHead = res.writeHead.bind(res);
    const origFlushHeaders = typeof res.flushHeaders === 'function' ? res.flushHeaders.bind(res) : null;

    let decided = false;
    let stream = null;
    let pendingWriteHead = null;

    function shouldCompress(chunkLen = 0) {
      if (res.statusCode < 200 || res.statusCode === 204 || res.statusCode === 206 || res.statusCode === 304) return false;
      if (res.getHeader('Content-Encoding') || res.getHeader('Content-Range')) return false;
      const cc = String(res.getHeader('Cache-Control') || '');
      if (/\bno-transform\b/i.test(cc)) return false;
      if (!isCompressibleType(res.getHeader('Content-Type'))) return false;
      appendVary(res, 'Accept-Encoding');
      const lenHeader = res.getHeader('Content-Length');
      const knownLen = lenHeader !== undefined && lenHeader !== null ? Number(lenHeader) : null;
      if (Number.isFinite(knownLen) && knownLen < threshold) return false;
      if (knownLen === null && chunkLen > 0 && chunkLen < threshold) return false;
      return true;
    }

    function startCompression() {
      res.removeHeader('Content-Length');
      weakenEtag(res);
      res.setHeader('Content-Encoding', encoding);
      stream = encoding === 'br'
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
        : zlib.createGzip({ level: 6 });

      let socketPaused = false;
      stream.on('data', (buf) => {
        if (!origWrite(buf)) {
          socketPaused = true;
          stream.pause();
        }
      });
      res.on('drain', () => {
        if (socketPaused) {
          socketPaused = false;
          stream?.resume();
        }
      });
      stream.on('drain', () => {
        if (!socketPaused) res.emit('drain');
      });
      stream.on('end', () => origEnd());
      stream.on('error', () => {
        if (!res.headersSent) res.statusCode = 500;
        res.destroy();
      });
      res.once('close', () => {
        if (stream && !stream.destroyed) stream.destroy();
      });
    }

    function applyPendingHeaders() {
      if (!pendingWriteHead) return;
      const { statusCode, statusMessage, headers } = pendingWriteHead;
      pendingWriteHead = null;
      if (headers && typeof headers === 'object') {
        if (Array.isArray(headers)) {
          for (let i = 0; i < headers.length; i += 2) res.setHeader(headers[i], headers[i + 1]);
        } else {
          for (const [k, v] of Object.entries(headers)) if (v !== undefined) res.setHeader(k, v);
        }
      }
      res.statusCode = statusCode;
      if (statusMessage) res.statusMessage = statusMessage;
    }

    function decide(firstChunkLen = 0, isFinal = false) {
      if (decided) return;
      decided = true;
      applyPendingHeaders();
      const lenForCheck = isFinal ? firstChunkLen : 0;
      if (shouldCompress(lenForCheck)) startCompression();
    }

    res.writeHead = function patchedWriteHead(statusCode, statusMessage, headers) {
      let msg = statusMessage;
      let hdrs = headers;
      if (typeof statusMessage === 'object' && statusMessage !== null) {
        hdrs = statusMessage;
        msg = undefined;
      }
      if (!decided) {
        pendingWriteHead = { statusCode, statusMessage: msg, headers: hdrs };
        const ctHeader = hdrs && !Array.isArray(hdrs)
          ? (hdrs['Content-Type'] ?? hdrs['content-type'])
          : null;
        const ct = String(ctHeader || res.getHeader('Content-Type') || '');
        if (/^text\/event-stream\b/i.test(ct) || statusCode === 204 || statusCode === 304) {
          decide(0, false);
          return origWriteHead(res.statusCode, res.statusMessage);
        }
        return res;
      }
      return origWriteHead(statusCode, statusMessage, headers);
    };

    if (origFlushHeaders) {
      res.flushHeaders = function patchedFlushHeaders() {
        decide(0, false);
        return origFlushHeaders();
      };
    }

    res.write = function patchedWrite(chunk, enc, cb) {
      const len = chunk ? (Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), typeof enc === 'string' ? enc : 'utf8')) : 0;
      decide(len, false);
      if (stream) return stream.write(chunk, enc, cb);
      return origWrite(chunk, enc, cb);
    };

    res.end = function patchedEnd(chunk, enc, cb) {
      let actualChunk = chunk;
      let actualEnc = enc;
      let actualCb = cb;
      if (typeof chunk === 'function') {
        actualCb = chunk;
        actualChunk = undefined;
        actualEnc = undefined;
      } else if (typeof enc === 'function') {
        actualCb = enc;
        actualEnc = undefined;
      }
      const len = actualChunk
        ? (Buffer.isBuffer(actualChunk) ? actualChunk.length : Buffer.byteLength(String(actualChunk), actualEnc || 'utf8'))
        : 0;
      decide(len, true);
      if (stream) {
        if (actualCb) res.once('finish', actualCb);
        if (actualChunk !== undefined) stream.end(actualChunk, actualEnc);
        else stream.end();
        return res;
      }
      if (actualChunk !== undefined) return origEnd(actualChunk, actualEnc, actualCb);
      return origEnd(actualCb);
    };

    next();
  };
}
