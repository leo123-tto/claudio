// iPhone：网页的歌被别的 App 的声音打断（看视频、来电、Siri、闹钟）。
// 规范（W3C Audio Session、MDN AudioSession.state）说：打断时浏览器自动暂停在响的媒体，打断结束（state 回到 active）自动恢复。
// 实际 iOS 上常见的是另一种：回到 Safari 时网页「显示在播、进度在走、没有声音」，要手动暂停再播放才出声
// （WebKit bug 283419 / 276016 是 Web Audio 的同类问题：状态说在跑、其实没声，suspend + resume 才好）。
// 这里只做判断，不碰 DOM：app.js 按结果暂停 / 恢复 / 「踢一下」（pause + play）。

// 这次 pause 是不是系统打断的（不是我们自己停的）。
// 只认：iPhone、页面在后台或音频会话报了 interrupted、停的是正在响的那一路、我们自己没在暂停 / 停止 / 换歌 / 为口播让路、歌没放完。
export function isSystemPause({
  ios, hidden, interrupted, isActive, paused, stopped, switching, heldForVoice, ended, loading,
}) {
  if (!ios || !isActive || paused || stopped || switching || heldForVoice || ended || loading) return false;
  return Boolean(hidden || interrupted);
}

// 回到页面（visibilitychange → visible / pageshow）或音频会话回到 active 时怎么办：
//   resume：我们记下了系统暂停 → 接着放（从被打断的位置）；
//   kick：没记下暂停，但后台期间有打断的迹象，现在显示在播 → 停一下再放，并退回被打断的位置（免得进度白走）；
//   wait：音频会话还在 interrupted，play() 多半会失败，等它自己回到 active；
//   none：什么都不做。
export function planOnReturn({ systemPause, evidence, playing, interrupted }) {
  if (interrupted) return 'wait';
  if (systemPause) return 'resume';
  if (evidence && playing) return 'kick';
  return 'none';
}

// 被打断的位置：进度白走了就退回去（差 1 秒以内不动，免得一回来就跳一下）。
export function rewindTarget(evidencePos, currentTime) {
  const pos = Number(evidencePos);
  if (!Number.isFinite(pos) || pos < 0) return null;
  return Math.abs((Number(currentTime) || 0) - pos) > 1 ? pos : null;
}
