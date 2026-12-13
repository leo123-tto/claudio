#!/usr/bin/env node
// 离线预合成 26 条通用 Vera 语音短句（5090 Fish Drama 3，claudio 音色），输出到 web/voice-pack/*.mp3。
// 规矩：走 gpuctl ensure tts --no-preempt（不抢卡、绝不关 Windows 动态壁纸 wallpaper64.exe），
// 经 ffmpeg 统一响度（-16 LUFS）并压成 64 kbps 单声道 MP3（每条约 15–25 KB）。
// 用法：node scripts/gen-voice-pack.mjs [--force] [--base-url http://127.0.0.1:18081]
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VOICE_PACK_LINES, VOICE_PACK_VERSION } from '../server/voice-pack.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'web', 'voice-pack');
const force = process.argv.includes('--force');
const voice = process.env.PC5090_VOICE || 'claudio';
const sshHost = process.env.PC5090_SSH_HOST || '';
const jumpHost = process.env.PC5090_JUMP_HOST || '';
const tunnelTarget = process.env.PC5090_TUNNEL_TARGET || '';

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

async function checkHealth(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    return await res.json().catch(() => ({ ok: true }));
  } catch {
    return null;
  }
}

function ensureTtsLane() {
  if (!sshHost) throw new Error('缺 PC5090_SSH_HOST，无法远程拉起语音档（请先配环境变量或传入 --base-url）');
  console.log('[voice-pack] 检查并拉起语音档（--no-preempt，不抢卡）...');
  try {
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', sshHost, 'gpuctl', 'ensure', 'tts', '--no-preempt', '--wait', '10'], { stdio: 'inherit', timeout: 240_000 });
    return;
  } catch (err) {
    if (!jumpHost) throw err;
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-J', jumpHost, sshHost, 'gpuctl', 'ensure', 'tts', '--no-preempt', '--wait', '10'], { stdio: 'inherit', timeout: 240_000 });
  }
}

async function openTunnel(port) {
  if (!jumpHost || !tunnelTarget) throw new Error('缺 PC5090_JUMP_HOST / PC5090_TUNNEL_TARGET，无法建立临时隧道');
  const child = spawn('ssh', [
    '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8',
    '-L', `127.0.0.1:${port}:${tunnelTarget}`, jumpHost,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  for (let i = 0; i < 30; i += 1) {
    if (child.exitCode !== null) break;
    if (await checkHealth(`http://127.0.0.1:${port}`)) return child;
    await new Promise((r) => setTimeout(r, 300));
  }
  child.kill();
  throw new Error(`经 ${jumpHost} 的 TTS 隧道未就绪`);
}

async function synthClip(baseUrl, item) {
  const text = item.style ? `${item.style} ${item.text}` : item.text;
  const res = await fetch(`${baseUrl}/v1/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, reference_id: voice, format: 'mp3' }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`TTS ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) throw new Error(`TTS 返回音频过短 (${buf.length} bytes)`);
  return buf;
}

function normalizeClip(rawBuf, destPath, tmpDir) {
  const rawFile = path.join(tmpDir, `${path.basename(destPath)}.raw.mp3`);
  fs.writeFileSync(rawFile, rawBuf);
  try {
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-y',
      '-i', rawFile,
      '-ar', '44100', '-ac', '1',
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
      '-c:a', 'libmp3lame', '-b:a', '64k', '-write_xing', '1',
      destPath,
    ], { stdio: 'pipe' });
  } finally {
    fs.rmSync(rawFile, { force: true });
  }
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const todo = VOICE_PACK_LINES.filter((item) => force || !fs.existsSync(path.join(outDir, `${item.id}.mp3`)));
  if (!todo.length) {
    console.log(`[voice-pack] 全部 ${VOICE_PACK_LINES.length} 条已存在（加 --force 可重合成）`);
    return;
  }

  let baseUrl = argValue('--base-url') || process.env.PC5090_TTS_URL || 'http://127.0.0.1:18081';
  let tunnel = null;
  let health = await checkHealth(baseUrl);
  if (!health) {
    ensureTtsLane();
    health = await checkHealth(baseUrl);
  }
  if (!health) {
    const localPort = 18089;
    console.log(`[voice-pack] 直连不通，经 ${jumpHost} 开临时隧道 127.0.0.1:${localPort}...`);
    tunnel = await openTunnel(localPort);
    baseUrl = `http://127.0.0.1:${localPort}`;
    health = await checkHealth(baseUrl);
  }
  if (!health) throw new Error('5090 语音服务健康检查失败');
  if (health.degraded === true || /fallback|s2pro/i.test(String(health.engine || ''))) {
    throw new Error(`5090 语音当前处于降级状态 (${health.engine || 'degraded'})，中止预合成以保证 Drama 3 音质`);
  }
  console.log(`[voice-pack] 5090 Drama 3 就绪 (${baseUrl})，开始合成 ${todo.length} / ${VOICE_PACK_LINES.length} 条...`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-vpack-'));
  try {
    let totalBytes = 0;
    for (let i = 0; i < todo.length; i += 1) {
      const item = todo[i];
      const dest = path.join(outDir, `${item.id}.mp3`);
      const t0 = Date.now();
      const raw = await synthClip(baseUrl, item);
      normalizeClip(raw, dest, tmpDir);
      const size = fs.statSync(dest).size;
      totalBytes += size;
      console.log(`  [${i + 1}/${todo.length}] ${item.id}.mp3  ${(size / 1024).toFixed(1)} KB  (${Date.now() - t0} ms)  ${item.text}`);
    }
    const manifest = {
      version: VOICE_PACK_VERSION,
      voice,
      generatedAt: new Date().toISOString(),
      clips: VOICE_PACK_LINES.map(({ id, category, text }) => {
        const file = path.join(outDir, `${id}.mp3`);
        return { id, category, text, file: `${id}.mp3`, bytes: fs.existsSync(file) ? fs.statSync(file).size : 0 };
      }),
    };
    fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`[voice-pack] 完成：本次合成 ${todo.length} 条，共 ${(totalBytes / 1024).toFixed(1)} KB -> ${outDir}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tunnel?.kill();
  }
}

main().catch((err) => {
  console.error('[voice-pack] 失败:', err.message || err);
  process.exit(1);
});
