// 实听秒表：只算耳朵真听到的秒数，按进度条位置的增量记账。
// 暂停、缓冲卡住：位置不动，增量为 0。往回拖、重听：位置变小，不算也不扣。
// 往前拖：位置跳得比墙钟还快，整段不算。锁屏后台定时器被降频，回来时位置和墙钟走得一样多，照实算。
const SLACK = 1.25; // 位置增量和墙钟增量允许差 25%
const GRACE = 1.5; // 另给一点定时器抖动

export function createMeter() {
  let lastPos = null;
  let lastWall = null;
  return {
    // 返回这次新增的秒数。playing=false（暂停、缓冲、打断）只更新基准
    tick({ pos, playing, now }) {
      const position = Number(pos);
      if (!Number.isFinite(position)) return 0;
      const prevPos = lastPos;
      const prevWall = lastWall;
      lastPos = position;
      lastWall = now;
      if (!playing || prevPos === null) return 0;
      const dt = position - prevPos;
      const wall = Math.max(0, (now - prevWall) / 1000);
      if (dt <= 0 || dt > wall * SLACK + GRACE) return 0;
      return Math.min(dt, wall + GRACE);
    },
    reset() { lastPos = null; lastWall = null; },
  };
}

// 一首歌的收听记录：累计、没发出去的零头、每满 30 秒发一次心跳
export function createListenLog({ heartbeatSec = 30, newId = () => crypto.randomUUID() } = {}) {
  const meter = createMeter();
  let actual = 0;
  let pending = 0;
  let sent = 0;
  return {
    playId: newId(),
    meter,
    add(sec) { actual += sec; pending += sec; },
    get actualSec() { return actual; },
    get pendingSec() { return pending; },
    due() { return pending >= heartbeatSec; },
    // 取走零头；返回要发的秒数（没有就 0）
    take() { const sec = Math.round(pending * 10) / 10; sent += pending; pending = 0; return sec; },
    get sentSec() { return sent; },
  };
}
