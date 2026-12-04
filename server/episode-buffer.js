import { randomUUID } from 'node:crypto';

const CLAIM_TTL = 15 * 60 * 1000;
const SAY_TTL = 40 * 60 * 1000;
const songItems = (ep) => (ep?.queue || []).filter((item) => item.type === 'song');

// 只有这条调度车道可以调用大脑；领取和语音都不占这条车道。
export function createEpisodeBuffer({
  capacity = 2, build, refresh = async (ep) => ep, commit = () => {},
  synthesize, emit = () => {}, hasClients = () => false, now = Date.now,
  enabled = () => true, offline = () => false, changed = () => {}, listening = () => true,
  speaks = () => true, // 口播频率：领取时问一次这一期说不说（server/talk.js）
  // 安静 / 几乎不说档：多半不开口，备好时先不合成（不白占 5090），领取时定了要说再合成
  deferVoice = () => false,
  setTimer = setTimeout, clearTimer = clearTimeout,
  // 口播每一期的结果（ready / failed / skipped + 原因），给日志用：以前失败是悄悄的
  onVoice = () => {},
  // 口播写的时候依据的「上一首」或时段档变了（插了一期、跨了时段）：planStale 判断，resay 在后台车道重写口播。
  // resay 回 { say, sayTts }，回空就这期不念。
  planStale = () => false, resay = null,
} = {}) {
  capacity = Math.max(1, Number(capacity) || 2);
  const buffer = [];
  const claims = new Map();
  const episodes = new Map();
  const started = new Map();
  const voiceJobs = new Map();
  const bufferedAt = new WeakMap();
  let epoch = 0;
  let current = null;
  let active = null;
  let foreground = null;
  let retryTimer = null;
  let failures = 0;
  let lastError = null;
  let running = false;
  let disposed = false;

  function stale(ep) {
    if (now() - ep.sayWrittenAt > SAY_TTL && ep.voice?.status !== 'skipped') skipVoice(ep, 'stale');
    return ep;
  }
  // 备好了却很久没人听（上次关网页时剩下的两期）：口播稿早过时了（白天说「晚安」），口播也会被跳过。
  // 下次有人来听时直接扔掉重备，垫场歌先顶着；新备的那期顺带把 5090 语音档叫起来。
  function purgeStale() {
    for (let i = buffer.length - 1; i >= 0; i -= 1) {
      const ep = buffer[i];
      // 按进缓冲的时刻算（同一个时钟），刚备好的不会被当成旧的，免得扔了又备、备了又扔
      if (!(now() - (bufferedAt.get(ep) ?? now()) > SAY_TTL)) continue;
      buffer.splice(i, 1);
      episodes.delete(ep.id);
      voiceJobs.get(ep.id)?.abort();
      onVoice({ id: ep.id, status: 'dropped', reason: 'stale-buffer' });
    }
  }
  function skipVoice(ep, reason = '') {
    if (reason && ep.voice?.status !== 'skipped' && ep.say) onVoice({ id: ep.id, status: 'skipped', reason });
    ep.voice = { status: 'skipped' };
    ep.queue = ep.queue.filter((item) => item.type !== 'tts');
    voiceJobs.get(ep.id)?.abort();
  }
  // 领取时定这一期开不开口，只定一次（同一个领取编号重复领取要拿到同样的结果）。
  // 不开口：停掉这期的语音（连在合成的也停，免得 voiceReady 又把口播塞回去），交出去的是去掉口播的副本；
  // 备好的原件的 say 不动（对话记录、避重复靠它），只标 muted。
  function deliver(ep, prev) {
    stale(ep);
    // 口播依据已经不对了（重写还没轮到）：宁可这期不念，也不念错时段、错接上一首
    if (ep.say && !ep.muted && planStale(ep, prev)) { ep.sayBasis = null; skipVoice(ep, 'stale-plan'); ep.say = ''; ep.sayTts = ''; }
    if (ep.muted === undefined) ep.muted = Boolean(ep.say) && !speaks(ep);
    if (!ep.muted) { void voice(ep); return ep; }
    skipVoice(ep, 'muted');
    return { ...ep, say: '', sayTts: '', voice: { status: 'skipped' }, queue: ep.queue.filter((item) => item.type !== 'tts') };
  }
  function expire() {
    for (const [id, claim] of claims) {
      if (now() - claim.at >= CLAIM_TTL) release(id);
    }
  }
  function held() {
    expire();
    return [current, ...buffer, ...[...claims.values()].filter((c) => !c.invalid).map((c) => c.episode)].filter(Boolean);
  }
  function exclusions() { return held().flatMap((ep) => songItems(ep).map((item) => item.meta)); }
  function valid(ep) { return !disposed && episodes.get(ep.id) === ep && ep.epoch === epoch; }
  function stamp(ep) {
    if (ep.epoch != null && ep.epoch !== epoch) throw new Error('节目已更新，请重试');
    ep.id ||= randomUUID();
    ep.epoch = epoch;
    ep.sayWrittenAt ||= now();
    ep.voice ||= { status: ep.say ? 'pending' : 'skipped' };
    return ep;
  }
  // 这一期现在该不该合成：领取时定了不开口的不合成；还没领取、又是多半不开口的档，等领取再说
  function wantVoice(ep) {
    if (ep.muted !== undefined) return !ep.muted;
    return !deferVoice(ep);
  }
  async function voice(ep) {
    stale(ep);
    if (!synthesize || !valid(ep) || ep.voice.status !== 'pending' || voiceJobs.has(ep.id) || !wantVoice(ep)) return;
    if (offline()) { skipVoice(ep, 'offline'); return; }
    const controller = new AbortController();
    voiceJobs.set(ep.id, controller);
    const startedAt = now();
    try {
      // sayTts：带时段语气和演出标记、只给语音念的版本（server/tone.js）；页面和记录用 say
      const audio = await synthesize(ep.sayTts || ep.say, { signal: controller.signal });
      if (controller.signal.aborted || !valid(ep) || ep.voice.status !== 'pending') return;
      stale(ep);
      if (ep.voice.status !== 'pending') return;
      ep.voice = { status: 'ready' };
      onVoice({ id: ep.id, status: 'ready', ms: now() - startedAt });
      ep.queue.unshift({ type: 'tts', url: audio.url, text: ep.say });
      emit({ kind: 'voiceReady', episodeId: ep.id, url: audio.url, text: ep.say });
    } catch (error) {
      if (controller.signal.aborted || !valid(ep)) return;
      ep.voiceFailures = (ep.voiceFailures || 0) + 1;
      onVoice({ id: ep.id, status: 'failed', ms: now() - startedAt, reason: String(error?.message || error).slice(0, 160) });
      if (offline() || ep.voiceFailures >= 3 || /离线|offline|未连接|占用|busy/i.test(error.message)) skipVoice(ep, 'failed');
    } finally {
      if (voiceJobs.get(ep.id) === controller) voiceJobs.delete(ep.id);
    }
  }
  function retryVoices() {
    for (const ep of held()) if (ep !== current) void voice(ep);
  }
  function notifyChange() { changed(held()); }
  const lastSong = (ep) => songItems(ep).at(-1)?.meta || null;
  // 这一期前面会放的那首：缓冲里的前一期；排第一的就看最后领走的那期，再没有就看正在放的。
  function prevOf(ep) {
    const index = buffer.indexOf(ep);
    if (index > 0) return lastSong(buffer[index - 1]);
    const claimed = [...claims.values()].filter((c) => !c.invalid && c.episode !== ep).map((c) => c.episode);
    return lastSong(claimed.at(-1)) || lastSong(current);
  }
  function needsResay() {
    if (!resay) return null;
    return buffer.find((ep) => ep.say && !ep.muted && ep.sayBasis && planStale(ep, prevOf(ep))) || null;
  }
  // 连着切歌纠偏：缓冲里从第一期对不上的起往后都扔掉（后面那期的「上一首」也跟着不对了），重备。
  // 不动 epoch：不打断正在说的话，也不一口气重备一串（网易云搜索有上限）。
  // 正在备的那期（还没带纠偏）也停掉重来，哪怕缓冲里没有要扔的。
  function drop(match, reason = 'dropped') {
    if (active?.kind === 'background') active.controller.abort(new Error('缓冲已作废'));
    const index = buffer.findIndex((ep) => match(ep));
    if (index < 0) { schedulePump(); return 0; }
    const removed = buffer.splice(index);
    for (const ep of removed) {
      episodes.delete(ep.id);
      voiceJobs.get(ep.id)?.abort();
      onVoice({ id: ep.id, status: 'dropped', reason });
    }
    notifyChange();
    schedulePump();
    return removed.length;
  }
  function retry() {
    if (retryTimer || !hasClients() || disposed) return;
    const delay = Math.min(120000, 30000 * (2 ** Math.max(0, failures - 1)));
    retryTimer = setTimer(() => { retryTimer = null; ensure(); }, delay);
    retryTimer?.unref?.();
  }
  function schedulePump() { queueMicrotask(pump); }
  function pump() {
    if (disposed || active) return;
    if (foreground) {
      const task = foreground;
      foreground = null;
      active = task;
      Promise.resolve().then(() => { task.controller.signal.throwIfAborted(); return task.run(task.controller.signal); })
        .then((value) => {
          task.controller.signal.throwIfAborted();
          if (active === task) task.resolve(value);
        }, task.reject)
        .catch(task.reject)
        .finally(() => {
          if (active !== task) return;
          active = null;
          schedulePump();
        });
      return;
    }
    // 没人在听（没有网页连着）就不备节目；有网页连上时 ensure 会重新开始。
    if (running && listening()) purgeStale();
    const stalePlan = running && listening() && enabled() ? needsResay() : null;
    if (stalePlan) {
      const task = { controller: new AbortController(), epoch, kind: 'background' };
      active = task;
      const ep = stalePlan;
      Promise.resolve().then(() => resay(ep, { signal: task.controller.signal, prev: prevOf(ep) })).then((next) => {
        if (active !== task || task.controller.signal.aborted || !valid(ep) || !buffer.includes(ep)) return;
        voiceJobs.get(ep.id)?.abort();
        voiceJobs.delete(ep.id);
        ep.queue = ep.queue.filter((item) => item.type !== 'tts');
        if (!next?.say) { ep.sayBasis = null; skipVoice(ep, 'stale-plan'); ep.say = ''; ep.sayTts = ''; return; }
        Object.assign(ep, { say: next.say, sayTts: next.sayTts || next.say, sayBasis: next.sayBasis || null, sayWrittenAt: now() });
        ep.voice = { status: 'pending' };
        ep.voiceFailures = 0;
        emit({ kind: 'sayRevised', episodeId: ep.id, say: ep.say, voice: ep.voice.status });
        notifyChange();
        void voice(ep);
      }).catch(() => {
        if (active === task && !task.controller.signal.aborted && valid(ep)) { ep.sayBasis = null; skipVoice(ep, 'stale-plan'); ep.say = ''; ep.sayTts = ''; }
      }).finally(() => {
        if (active !== task) return;
        active = null;
        schedulePump();
      });
      return;
    }
    if (!running || !enabled() || !listening() || buffer.length >= capacity || retryTimer) return;
    const task = { controller: new AbortController(), epoch, kind: 'background' };
    active = task;
    Promise.resolve().then(() => build({
      signal: task.controller.signal, epoch: task.epoch,
      excludeSongs: exclusions(), recentSays: held().map((ep) => ep.say),
    })).then((ep) => {
      if (active !== task || task.controller.signal.aborted || task.epoch !== epoch) return;
      stamp(ep);
      episodes.set(ep.id, ep);
      buffer.push(ep);
      bufferedAt.set(ep, now());
      failures = 0;
      lastError = null;
      notifyChange();
      emit({ kind: 'nextReady', buffered: buffer.length, epoch });
      void voice(ep);
    }).catch((error) => {
      if (active !== task || task.controller.signal.aborted || task.epoch !== epoch) return;
      lastError = error;
      failures += 1;
      retry();
    }).finally(() => {
      if (active !== task) return;
      active = null;
      if (!lastError) schedulePump();
    });
  }
  function ensure() {
    running = true;
    if (lastError && !retryTimer) lastError = null;
    schedulePump();
  }
  // 睡眠定时到点：不再补备节目，停掉在做的后台节目和备节目的口播；下次领取（ensure）自动恢复。
  function idle() {
    running = false;
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    if (active?.kind === 'background') active.controller.abort(new Error('睡眠定时已停'));
    for (const ep of buffer) voiceJobs.get(ep.id)?.abort();
  }
  function runForeground(run) {
    const error = new Error('这次请求已被新的请求替换');
    if (foreground) { foreground.controller.abort(error); foreground.reject(error); }
    if (active) active.controller.abort(error);
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    const controller = new AbortController();
    const promise = new Promise((resolve, reject) => {
      foreground = { kind: 'foreground', run, controller, resolve, reject };
    });
    schedulePump();
    return promise;
  }
  function invalidate() {
    epoch += 1;
    buffer.splice(0).forEach((ep) => { episodes.delete(ep.id); voiceJobs.get(ep.id)?.abort(); });
    for (const claim of claims.values()) { claim.invalid = true; claim.controller?.abort(new Error('节目已更新，请重试')); voiceJobs.get(claim.episode.id)?.abort(); }
    active?.controller.abort(new Error('节目已更新，请重试'));
    if (foreground) { foreground.controller.abort(); foreground.reject(new Error('节目已更新，请重试')); foreground = null; }
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    lastError = null;
    failures = 0;
    emit({ kind: 'episodesInvalidated', epoch });
    notifyChange();
    ensure();
    return epoch;
  }
  // 驾驶模式开关变了：备好的节目照常放，只改口播（改短后重新合成；来不及合成时开播会跳过口播）。
  // 不作废节目，免得一进驾驶模式按「下一首」就得等现场重新生成。正在放的不动。
  // voiceText：改短后的口播怎么念（驾驶档的语气提示）；不给就念干净的 say。
  function reviseSays(rewrite, voiceText = null) {
    const pending = [...buffer, ...[...claims.values()].filter((c) => !c.invalid).map((c) => c.episode)];
    let revised = 0;
    for (const ep of pending) {
      if (!ep?.say || ep.muted || ep === current) continue;
      const say = String(rewrite(ep.say, ep) || '').trim();
      if (!say || say === ep.say) continue;
      voiceJobs.get(ep.id)?.abort();
      voiceJobs.delete(ep.id);
      ep.say = say;
      ep.sayTts = voiceText ? voiceText(say) : say;
      ep.queue = ep.queue.filter((item) => item.type !== 'tts');
      ep.voice = { status: ep.voice?.status === 'skipped' ? 'skipped' : 'pending' };
      ep.voiceFailures = 0;
      revised += 1;
      emit({ kind: 'sayRevised', episodeId: ep.id, say, voice: ep.voice.status });
      void voice(ep);
    }
    if (revised) notifyChange();
    return revised;
  }
  async function claim(claimId) {
    expire();
    if (!claimId) throw new Error('缺少领取编号');
    const old = claims.get(claimId);
    if (old) {
      if (old.invalid) throw new Error('节目已更新，请重新领取');
      await old.ready;
      return deliver(old.episode);
    }
    const prior = started.get(claimId);
    if (prior) {
      if (prior.episode.epoch !== epoch || now() - prior.at >= CLAIM_TTL) throw new Error('节目已失效，请重新领取');
      return deliver(prior.episode);
    }
    purgeStale();
    const prev = buffer[0] ? prevOf(buffer[0]) : null;
    const ep = buffer.shift();
    if (!ep) {
      const error = lastError;
      ensure();
      if (error) throw error;
      return null;
    }
    const entry = { at: now(), episode: ep, invalid: false, controller: new AbortController() };
    entry.timer = setTimer(() => { if (claims.get(claimId) === entry) release(claimId); }, CLAIM_TTL);
    entry.timer?.unref?.();
    claims.set(claimId, entry);
    entry.ready = Promise.resolve().then(() => refresh(ep, { signal: entry.controller.signal })).then(() => {
      if (entry.invalid || claims.get(claimId) !== entry) throw new Error('节目已失效，请重新领取');
    });
    notifyChange();
    ensure();
    await entry.ready;
    return deliver(ep, prev);
  }
  function release(claimId) {
    const entry = claims.get(claimId);
    if (!entry) return false;
    claims.delete(claimId);
    if (entry.timer) clearTimer(entry.timer);
    entry.controller?.abort(new Error('节目已失效，请重新领取'));
    episodes.delete(entry.episode.id);
    voiceJobs.get(entry.episode.id)?.abort();
    notifyChange();
    return true;
  }
  function start(id, claimId) {
    expire();
    const previous = started.get(claimId);
    if (previous?.episode.id === id) return previous.episode;
    const entry = claims.get(claimId);
    if (!entry || entry.invalid || entry.episode.id !== id || entry.episode.epoch !== epoch) throw new Error('节目已失效，请重新领取');
    const ep = stale(entry.episode);
    if (ep.voice.status === 'pending') skipVoice(ep, 'late');
    if (current && current !== ep) episodes.delete(current.id);
    current = ep;
    claims.delete(claimId);
    if (entry.timer) clearTimer(entry.timer);
    started.set(claimId, { episode: ep, at: entry.at });
    if (started.size > 500) started.delete(started.keys().next().value);
    commit(ep);
    notifyChange();
    ensure();
    return ep;
  }
  function getVoice(id) {
    const ep = episodes.get(id);
    if (!ep || !valid(ep)) return { status: 'skipped' };
    stale(ep);
    const item = ep.queue.find((q) => q.type === 'tts');
    return { ...ep.voice, ...(item ? { url: item.url, text: ep.say } : {}) };
  }
  return {
    ensure, idle, claim, release, start, invalidate, reviseSays, runForeground, retryVoices, exclusions, held, drop,
    // 下一期前面会放的那首（写口播时当「上一首」）
    tailSong() { return lastSong(buffer.at(-1)) || prevOf(null); },
    // 聊天模式里 Vera 推的歌：插到最前面当下一期（当前这首放完再接）。口播已经在聊天里念过，这期不再念。
    // 超出容量就把最后一期挤掉。
    enqueueNext(ep) {
      stamp(ep); episodes.set(ep.id, ep);
      buffer.unshift(ep);
      while (buffer.length > capacity) {
        const dropped = buffer.pop();
        episodes.delete(dropped.id); voiceJobs.get(dropped.id)?.abort();
      }
      notifyChange();
      emit({ kind: 'nextReady', buffered: buffer.length, epoch });
      return ep;
    },
    adopt(ep, claimId) {
      stamp(ep); episodes.set(ep.id, ep);
      const entry = { at: now(), episode: ep, invalid: false, ready: Promise.resolve() };
      entry.timer = setTimer(() => release(claimId), CLAIM_TTL); entry.timer?.unref?.();
      claims.set(claimId, entry);
      notifyChange();
      return ep;
    },
    setCurrent(ep) {
      stamp(ep);
      if (current && current !== ep) episodes.delete(current.id);
      current = ep;
      episodes.set(ep.id, ep);
      notifyChange();
    },
    getVoice, snapshot: () => ({ epoch, buffered: buffer.length, generating: Boolean(active), foreground: active?.kind === 'foreground', next: buffer[0] || null }),
    dispose() {
      disposed = true;
      active?.controller.abort();
      if (foreground) foreground.reject(new Error('电台已停止'));
      for (const controller of voiceJobs.values()) controller.abort();
      for (const claim of claims.values()) { if (claim.timer) clearTimer(claim.timer); claim.controller?.abort(); }
      if (retryTimer) clearTimer(retryTimer);
    },
  };
}
