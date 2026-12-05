import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildGatewayBody } from '../server/llm/gateway.js';
import { DEFAULT_SETTINGS, mergeSettings } from '../server/settings.js';

test('网关请求默认关思考（reasoning_effort: none），要思考才不带', () => {
  const off = buildGatewayBody('x', { model: 'm', stream: true, sampling: { temperature: 0.7 } });
  assert.equal(off.reasoning_effort, 'none');
  assert.equal(off.stream, true);
  assert.equal(off.temperature, 0.7);
  assert.equal(off.chat_template_kwargs, undefined);
  assert.equal(buildGatewayBody('x', { model: 'm', thinking: true }).reasoning_effort, undefined);
});

test('网关地址和模型名可设可清空，默认不带任何地址', () => {
  assert.equal(DEFAULT_SETTINGS.llm.gateway.baseUrl, process.env.GATEWAY_LLM_BASE_URL?.replace(/\/+$/, '') || '');
  const next = mergeSettings(DEFAULT_SETTINGS, {
    llm: { provider: 'gateway', gateway: { baseUrl: 'https://gw.example/v1/' }, models: { gateway: 'some-model' } },
  });
  assert.equal(next.llm.provider, 'gateway');
  assert.equal(next.llm.gateway.baseUrl, 'https://gw.example/v1');
  assert.equal(next.llm.models.gateway, 'some-model');
  const cleared = mergeSettings(next, { llm: { gateway: { baseUrl: '' }, models: { gateway: '' } } });
  assert.equal(cleared.llm.gateway.baseUrl, '');
  assert.equal(cleared.llm.models.gateway, '');
  assert.throws(() => mergeSettings(DEFAULT_SETTINGS, { llm: { gateway: { baseUrl: 'ftp://x' } } }));
  assert.throws(() => mergeSettings(DEFAULT_SETTINGS, { llm: { models: { gateway: 'bad name' } } }));
});

test('网关 key 从文件读、用请求头发出，缺文件明确报错，公用版直接拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  const keyFile = path.join(dir, 'k');
  fs.writeFileSync(keyFile, 'mock-gateway-key\n');
  const script = `
    import('./server/llm/gateway.js').then(async (m) => {
      const calls = [];
      globalThis.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, async json() { return { choices: [{ message: { content: '{"say":"ok"}' } }] }; } }; };
      const { mergeSettings, DEFAULT_SETTINGS } = await import('./server/settings.js');
      void mergeSettings; void DEFAULT_SETTINGS;
      const out = await m.callGatewayRaw('hi', { timeout: 5000 });
      console.log(JSON.stringify({ out, url: calls[0].url, auth: calls[0].init.headers.Authorization, body: JSON.parse(calls[0].init.body), ready: m.gatewayReady() }));
    }).catch((e) => console.log(JSON.stringify({ error: String(e.message) })));
  `;
  const { execFileSync } = await import('node:child_process');
  const run = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { PATH: process.env.PATH, CLAUDIO_DATA_DIR: dir, ...env },
  }).toString().trim().split('\n').pop());

  const ok = run({ GATEWAY_LLM_KEY_FILE: keyFile, GATEWAY_LLM_BASE_URL: 'https://gw.example/v1', GATEWAY_LLM_MODEL: 'some-model' });
  assert.equal(ok.url, 'https://gw.example/v1/chat/completions');
  assert.equal(ok.auth, 'Bearer mock-gateway-key');
  assert.equal(ok.body.model, 'some-model');
  assert.equal(ok.body.reasoning_effort, 'none');
  assert.equal(ok.ready, true);
  assert.match(run({ GATEWAY_LLM_KEY_FILE: path.join(dir, 'none'), GATEWAY_LLM_BASE_URL: 'https://gw.example/v1', GATEWAY_LLM_MODEL: 'm' }).error, /key missing/);
  assert.match(run({ CLAUDIO_MODE: 'public', GATEWAY_LLM_KEY_FILE: keyFile, GATEWAY_LLM_BASE_URL: 'https://gw.example/v1', GATEWAY_LLM_MODEL: 'm' }).error, /公用版/);
  fs.rmSync(dir, { recursive: true, force: true });
});
