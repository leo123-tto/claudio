// 设置页纯逻辑（个人版设置首页 + 大脑 / 语音 / 曲库 / 记忆子页 + 外观主题；无 DOM 副作用，可直接单测）

export const THEME_STORAGE_KEY = 'claudio-theme';
export const THEME_PREFS = ['dark', 'light', 'auto'];

export const PROVIDER_NAMES = Object.freeze({
  local: '本地盒子',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  gateway: '网关',
});

export const VOICE_NAMES = Object.freeze({
  pc5090: '5090',
  fish: 'Fish',
});

export function normalizeThemePref(raw) {
  return raw === 'light' || raw === 'auto' ? raw : 'dark';
}

export function resolveEffectiveTheme(pref, prefersLight = false) {
  const clean = normalizeThemePref(pref);
  if (clean === 'light') return 'light';
  if (clean === 'auto') return prefersLight ? 'light' : 'dark';
  return 'dark';
}

export function brainDotStatus(provider, availability = {}) {
  if (!provider || !availability || typeof availability !== 'object') return 'unknown';
  if (availability[provider] === false) return 'offline';
  if (availability[provider] === true) return 'ok';
  return 'unknown';
}

// 语音状态点：对应 5090 lane 状态（好 / 启动中 / 掉线），Fish 看凭证是否已配置
export function voiceDotStatus({ provider = 'pc5090', laneState = '', degraded = false, cooldown = false, fishReady = null } = {}) {
  if (provider === 'fish') {
    if (fishReady === true) return 'ok';
    if (fishReady === false) return 'offline';
    return 'unknown';
  }
  if (laneState === 'starting') return 'starting';
  if (laneState === 'offline' || laneState === 'error' || cooldown) return 'offline';
  if (laneState === 'ready' && degraded) return 'starting';
  if (laneState === 'ready' || laneState === 'busy') return 'ok';
  return 'unknown';
}

export function formatLibSummary(favCount, banCount) {
  const hasFav = Number.isFinite(favCount) && favCount >= 0;
  const hasBan = Number.isFinite(banCount) && banCount >= 0;
  if (hasFav && hasBan) return `${favCount} 首 · 不放 ${banCount}`;
  if (hasFav) return `${favCount} 首`;
  if (hasBan) return `不放 ${banCount}`;
  return '—';
}

const trimStr = (v) => String(v ?? '').trim();

export function isBrainDirty(draft, saved) {
  if (!draft || !saved?.llm) return false;
  const llm = saved.llm;
  if (draft.provider !== llm.provider) return true;
  if (trimStr(draft.localBaseUrl) !== trimStr(llm.local?.baseUrl)) return true;
  if (trimStr(draft.localModel) !== trimStr(llm.models?.local)) return true;
  if (String(draft.claudeModel ?? '') !== String(llm.models?.claude ?? '')) return true;
  if (String(draft.deepseekModel ?? '') !== String(llm.models?.deepseek ?? '')) return true;
  if (trimStr(draft.gatewayBaseUrl) !== trimStr(llm.gateway?.baseUrl)) return true;
  if (trimStr(draft.gatewayModel) !== trimStr(llm.models?.gateway)) return true;
  if (trimStr(draft.localApiKey) || trimStr(draft.deepseekApiKey)) return true;
  return false;
}

export function isVoiceDirty(draft, saved) {
  if (!draft || !saved?.tts) return false;
  const tts = saved.tts;
  if (draft.provider !== tts.provider) return true;
  if (trimStr(draft.pc5090BaseUrl) !== trimStr(tts.pc5090?.baseUrl)) return true;
  if (trimStr(draft.pc5090Voice) !== trimStr(tts.pc5090?.voice)) return true;
  if (String(draft.fishModel ?? '') !== String(tts.fish?.model ?? '')) return true;
  if (trimStr(draft.fishVoiceId) !== trimStr(tts.fish?.referenceId)) return true;
  if (trimStr(draft.fishApiKey)) return true;
  return false;
}

export function buildBrainPatch(draft) {
  return {
    llm: {
      provider: draft.provider,
      models: {
        local: draft.localModel,
        claude: draft.claudeModel,
        deepseek: draft.deepseekModel,
        gateway: draft.gatewayModel,
      },
      local: { baseUrl: draft.localBaseUrl },
      gateway: { baseUrl: draft.gatewayBaseUrl },
    },
  };
}

export function buildBrainCredsPatch(draft) {
  const patch = {};
  if (trimStr(draft?.localApiKey)) patch.localLlmApiKey = draft.localApiKey;
  if (trimStr(draft?.deepseekApiKey)) patch.deepseekApiKey = draft.deepseekApiKey;
  return Object.keys(patch).length ? patch : null;
}

export function buildVoicePatch(draft) {
  return {
    tts: {
      provider: draft.provider,
      fish: { model: draft.fishModel, referenceId: draft.fishVoiceId },
      pc5090: { baseUrl: draft.pc5090BaseUrl, voice: draft.pc5090Voice },
    },
  };
}

export function buildVoiceCredsPatch(draft) {
  if (!trimStr(draft?.fishApiKey)) return null;
  return { fishApiKey: draft.fishApiKey };
}

export function resolveSettingsBack({ page = 'home', dirty = false, askOpen = false } = {}) {
  if (askOpen) return 'dismiss-ask';
  if (page === 'home') return 'close';
  if ((page === 'brain' || page === 'voice') && dirty) return 'ask';
  return 'home';
}

export function mergeSettingPatches(patches) {
  const out = {};
  for (const p of patches || []) {
    if (!p || typeof p !== 'object') continue;
    for (const [k, v] of Object.entries(p)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
        out[k] = { ...out[k], ...v };
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = { ...v };
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

// 首页即点即生效串行保存队列：同一时刻只有一个 PATCH 在途，后续改动按键合并成下一轮一次发出；
// 返回时只更新未被新改动覆盖的项，失败时只回滚仍是最新序号的那一项。
export function createHomePatchQueue({ send, onApplied, onError } = {}) {
  const seqByKey = new Map();
  const pending = new Map();
  let inFlightKeys = new Set();
  let running = false;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.size > 0) {
        const batch = [...pending.values()];
        pending.clear();
        inFlightKeys = new Set(batch.map((entry) => entry.key));
        const mergedPatch = mergeSettingPatches(batch.map((entry) => entry.patch));
        try {
          const data = await send(mergedPatch);
          inFlightKeys = new Set();
          const stillPending = new Set(pending.keys());
          onApplied?.(data, stillPending, mergedPatch);
          for (const entry of batch) {
            for (const resolve of entry.resolvers) resolve(true);
          }
        } catch (error) {
          inFlightKeys = new Set();
          const rolledBack = [];
          for (const entry of batch) {
            if (seqByKey.get(entry.key) === entry.seq) {
              entry.rollback?.();
              rolledBack.push(entry.key);
            }
          }
          onError?.(error, rolledBack);
          for (const entry of batch) {
            for (const resolve of entry.resolvers) resolve(false);
          }
        }
      }
    } finally {
      inFlightKeys = new Set();
      running = false;
    }
  }

  return {
    enqueue({ key, patch, rollback }) {
      const seq = (seqByKey.get(key) || 0) + 1;
      seqByKey.set(key, seq);
      const prev = pending.get(key);
      const resolvers = prev ? prev.resolvers : [];
      return new Promise((resolve) => {
        resolvers.push(resolve);
        pending.set(key, { key, seq, patch, rollback, resolvers });
        void drain();
      });
    },
    isBusy: () => running || pending.size > 0,
    activeKeys: () => new Set([...inFlightKeys, ...pending.keys()]),
    pendingKeys: () => new Set(pending.keys()),
  };
}

// 公用版 /api/me?fresh=1 迟到时不覆盖用户刚刚改过的口播档、本地语气开关或已清空记忆
export function mergeFreshAccount(fresh, current, dirty = {}) {
  if (!fresh || typeof fresh !== 'object') return current;
  const merged = { ...fresh };
  if (dirty.talk && current) merged.talk = current.talk;
  if (dirty.adult && current) merged.adult = current.adult;
  if (dirty.memory && current) {
    merged.prefs = current.prefs;
    merged.notesCount = current.notesCount;
  }
  return merged;
}
