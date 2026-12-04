// 统计页签：今天 / 本周 / 总共听了多久，加几项有趣但不打扰的。克制：没数据的块不出现，不做图表。
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export function formatDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const minutes = Math.floor(total / 60);
  if (minutes < 1) return { big: total > 0 ? '不到 1' : '0', unit: '分' };
  if (minutes < 60) return { big: String(minutes), unit: '分' };
  const hours = Math.floor(minutes / 60);
  if (hours >= 100) return { big: String(hours), unit: '小时' };
  return { big: String(hours), unit: '时', rest: String(minutes % 60), restUnit: '分' };
}

export function durationText(sec) {
  const d = formatDuration(sec);
  return `${d.big}${d.unit}${d.rest !== undefined ? `${d.rest}${d.restUnit}` : ''}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function stat(label, sec, sub) {
  const box = el('div', 'stat');
  const d = formatDuration(sec);
  const value = el('div', 'stat-value');
  value.append(el('b', '', d.big), el('small', '', d.unit));
  if (d.rest !== undefined) value.append(el('b', '', d.rest), el('small', '', d.restUnit));
  box.append(el('div', 'stat-label', label), value, el('div', 'stat-sub', sub));
  return box;
}

export function renderStats(root, data) {
  root.replaceChildren();
  if (!data?.ok) { root.append(el('p', 'dim side-empty', '统计暂时读不到')); return; }
  const head = el('section', 'stat-card');
  const row = el('div', 'stat-row');
  row.append(
    stat('今天听了', data.today.sec, `${data.today.plays} 首`),
    stat('本周累计', data.week.sec, '周一至今'),
    stat('总共听了', data.total.sec, data.total.days > 0 ? `陪伴 ${data.total.days} 天` : ''),
  );
  head.append(row);
  const bars = el('div', 'stat-bars');
  const max = Math.max(1, ...data.week.bars.map((b) => b.sec));
  data.week.bars.forEach((b, i) => {
    const col = el('div', `stat-bar${b.today ? ' today' : ''}${b.future ? ' future' : ''}`);
    const fill = el('i');
    fill.style.height = `${b.sec > 0 ? Math.max(8, Math.round((b.sec / max) * 100)) : 0}%`;
    fill.title = b.sec > 0 ? durationText(b.sec) : '';
    const track = el('span');
    track.append(fill);
    col.append(track, el('em', '', WEEKDAYS[i]));
    bars.append(col);
  });
  head.append(bars);
  root.append(head);

  const small = el('div', 'stat-pair');
  if (data.discoveries.count > 0) {
    const card = el('section', 'stat-card');
    card.append(el('div', 'stat-label', '本周新发现'), el('div', 'stat-mid', `${data.discoveries.count} 首`),
      el('div', 'stat-sub', `其中 ${data.discoveries.liked} 首点了喜欢`));
    small.append(card);
  }
  if (data.likeRate.rate !== null) {
    const card = el('section', 'stat-card');
    const diff = data.likeRate.prev === null ? '' : data.likeRate.rate - data.likeRate.prev;
    card.append(el('div', 'stat-label', '近期喜欢率'), el('div', 'stat-mid', `${data.likeRate.rate}%`),
      el('div', 'stat-sub', diff === '' ? '仅算新推的歌' : `比上周 ${diff >= 0 ? '+' : ''}${diff}%`));
    small.append(card);
  }
  if (small.children.length) root.append(small);

  if (data.topArtists.length) {
    const card = el('section', 'stat-card');
    card.append(el('div', 'stat-label', '本周最常听的歌手'));
    data.topArtists.forEach((a, i) => {
      const line = el('div', 'stat-artist');
      line.append(el('span', 'rank', String(i + 1).padStart(2, '0')), el('span', 'name', a.artist), el('span', 'time', durationText(a.sec)));
      card.append(line);
    });
    root.append(card);
  }
  if (data.busyHours) {
    root.append(el('p', 'stat-note', `最近常在 ${data.busyHours.name} ${data.busyHours.label} 听歌（占 ${data.busyHours.share}%）。`));
  }
  root.append(el('div', 'stat-extra')); // 口味标签卡（包 3）挂在这里
}
