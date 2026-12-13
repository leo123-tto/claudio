// 暂停太久（个人版，默认 10 分钟没在放任何一路）发一次 POST /api/sleep，
// 让服务端不再白备节目；之后播放 / 领取节目 / 点歌会自动唤醒服务端（wakePlayer）。
// 听讲 / 有声剧在响时不算暂停。
export const IDLE_SLEEP_MS = 10 * 60 * 1000;

export function createIdleSleepState() {
  return { armed: false, idleSince: null, sent: false };
}

/**
 * 纯函数：根据当前各路是否在放，计算下一步状态及此刻是否应发送 POST /api/sleep。
 *
 * @param {{ armed?: boolean, idleSince: number | null, sent: boolean }} [state]
 * @param {object} [input]
 * @param {number} [input.now]            当前时间戳（ms）
 * @param {boolean} [input.musicPlaying]  音乐 / 口播是否在放（未暂停且未停止）
 * @param {boolean} [input.podcastPlaying] 听讲是否在响
 * @param {boolean} [input.dramaPlaying]  有声剧是否在响
 * @param {boolean} [input.remotePlaying] 另一台设备正在播放（remoteOwner 存在）
 * @param {boolean} [input.alreadyDormant] 外部已经发过 /api/sleep（如定时停播或语音「停止」）
 * @param {number} [input.thresholdMs]    触发休眠的连续空闲时长，默认 10 分钟
 * @returns {{ armed: boolean, idleSince: number | null, sent: boolean, shouldSleep: boolean, waitMs: number }}
 */
export function stepIdleSleep(
  state = createIdleSleepState(),
  {
    now = Date.now(),
    musicPlaying = false,
    podcastPlaying = false,
    dramaPlaying = false,
    remotePlaying = false,
    alreadyDormant = false,
    thresholdMs = IDLE_SLEEP_MS,
  } = {},
) {
  const limit = Math.max(0, Number(thresholdMs) || 0);
  const anyPlaying = Boolean(musicPlaying || podcastPlaying || dramaPlaying);
  const armed = Boolean(state?.armed || anyPlaying);
  if (anyPlaying) {
    return { armed: true, idleSince: null, sent: false, shouldSleep: false, waitMs: limit };
  }
  if (alreadyDormant || state?.sent) {
    return {
      armed,
      idleSince: typeof state?.idleSince === 'number' ? state.idleSince : now,
      sent: true,
      shouldSleep: false,
      waitMs: 0,
    };
  }
  if (!armed || remotePlaying) {
    return { armed, idleSince: null, sent: false, shouldSleep: false, waitMs: 0 };
  }
  const idleSince = typeof state?.idleSince === 'number' ? state.idleSince : now;
  const elapsed = Math.max(0, now - idleSince);
  if (elapsed >= limit) {
    return { armed: true, idleSince, sent: true, shouldSleep: true, waitMs: 0 };
  }
  return { armed: true, idleSince, sent: false, shouldSleep: false, waitMs: limit - elapsed };
}
