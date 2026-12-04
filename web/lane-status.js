// 语音通道（5090）的状态点：口播出不来时不再悄悄的。
// 输入是服务端推的 ttsLane（state + message + degraded），输出顶栏那个小点怎么显示：
//   label：收起时的几个字；detail：点开看到的原因；sticky：一直挂着（问题没解决前不自己消失）；holdMs：不常驻时多久藏起来；
//   note：播放区那一行字（只有冷启动有）。
const SHORT = 40;

function reasonOf(message = '') {
  const text = String(message || '');
  if (/显存|已用|MiB|上限|拒绝启动/.test(text)) return { label: '5090 显存被占', why: '5090 的显卡被桌面或别的程序占着，语音档起不来' };
  if (/占着|占用|arbiter|不抢/.test(text)) return { label: '5090 被占用', why: '5090 正被别的任务登记占用，语音暂时用不了' };
  if (/游戏模式/.test(text)) return { label: '5090 游戏模式', why: '5090 开着游戏模式，语音档不会启动' };
  if (/连不上|隧道|离线|timed out|refused|ssh/i.test(text)) return { label: '5090 不在线', why: '连不上 5090（可能关机、睡眠或网络不通）' };
  if (/超时/.test(text)) return { label: '语音启动超时', why: '5090 语音档启动超时' };
  return { label: '语音出错', why: '' };
}

export function laneView({ state, message = '', degraded = false } = {}) {
  const raw = String(message || '').trim();
  if (state === 'starting') {
    return { label: '5090 语音启动中', detail: '5090 语音档冷启动，约 1–2 分钟；这期先放歌，起来后口播自动回来', sticky: true, holdMs: 240000,
      note: '语音在启动，约 1 分半' };
  }
  if (state === 'busy') {
    return { label: '5090 在忙 · 排队', detail: '5090 正在给别的任务合成，口播在排队', sticky: false, holdMs: 8000 };
  }
  if (state === 'offline' || state === 'error') {
    const { label, why } = reasonOf(raw);
    const detail = [why, raw && raw !== why ? raw.slice(0, 160) : '', '这段时间只放歌，5090 回来后口播自动恢复'].filter(Boolean).join('。');
    return { label: state === 'offline' && label === '语音出错' ? '5090 不在线' : label, detail, sticky: true, holdMs: 0 };
  }
  if (state === 'ready' && degraded) {
    return { label: '降级语音', detail: '5090 显存不够跑 Drama 3，临时用 S2-Pro 念：有声，但没有演出效果、开口慢几秒', sticky: true, holdMs: 0 };
  }
  if (state === 'ready') return { label: '语音就绪', detail: '', sticky: false, holdMs: 2500 };
  return null;
}

export const shortText = (text) => String(text || '').slice(0, SHORT);
