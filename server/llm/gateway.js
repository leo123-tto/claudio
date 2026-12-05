// 自配的 OpenAI 兼容网关（个人版专用）。地址、模型名在设置里；key 只从 GATEWAY_LLM_KEY_FILE 指向的文件读，
// 运行时读、不缓存、不进日志。失败明确报错，绝不回退到其他供应商。
import fs from 'node:fs';
import { config } from '../config.js';
import { getSettings } from '../settings.js';
import { callLocalRaw, callLocalStream } from './local.js';
import { samplingFields } from './openai-chat.js';

function readKey() {
  const file = config.llm.gateway.keyFile;
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

export function gatewayReady() {
  const { llm } = getSettings();
  return Boolean(process.env.CLAUDIO_MODE !== 'public' && readKey() && llm.gateway?.baseUrl && llm.models.gateway);
}

// 短活默认关思考（顶层 reasoning_effort 要写 none，不认 off）；要思考时传 thinking: true
export function buildGatewayBody(prompt, { model, stream = false, thinking = false, maxTokens = 1600, sampling = null } = {}) {
  return {
    model,
    messages: [
      { role: 'system', content: 'Return only one valid json object.' },
      { role: 'user', content: prompt },
    ],
    max_tokens: maxTokens,
    ...(thinking ? {} : { reasoning_effort: 'none' }),
    ...(stream ? { stream: true } : {}),
    ...samplingFields(sampling),
  };
}

function target(model) {
  if (process.env.CLAUDIO_MODE === 'public') throw new Error('gateway llm 不对公用版开放');
  const { llm } = getSettings();
  const baseUrl = llm.gateway?.baseUrl;
  const name = model || llm.models.gateway;
  if (!baseUrl || !name) throw new Error('gateway llm 还没配置服务地址或模型名');
  if (!readKey()) throw new Error('gateway llm api key missing');
  return { baseUrl, model: name, getApiKey: readKey, buildBody: buildGatewayBody };
}

export const callGatewayRaw = (prompt, { model, ...options } = {}) =>
  callLocalRaw(prompt, { ...options, ...target(model) });
export const callGatewayStream = (prompt, { model, ...options } = {}) =>
  callLocalStream(prompt, { ...options, ...target(model) });
