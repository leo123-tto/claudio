// 口味标签：统计页底部的一张小卡（最偏爱 / 最不爱几枚），和「调整口味」面板（每枚标签四态胶囊）。
// 数据来自 GET /api/taste/tags，改动走 POST；手动偏置只是可撤销的偏置，不动听歌记录。
export const STATES = [['more', '多来点'], ['auto', '照旧'], ['less', '少来点'], ['block', '别推']];
const LOVE = 4;
const AVOID = 3;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const allTags = (data) => Object.values(data?.dims || {}).flatMap((dim) => dim.tags || []);

// 最偏爱：有效分为正、分高的前几枚；最不爱：屏蔽的、再加有效分为负的，最低的前几枚
export function pickTaste(data) {
  const tags = allTags(data).filter((t) => t.override !== 'auto' || t.evidence > 0 || Math.abs(t.auto) >= 8);
  const love = tags.filter((t) => t.effective !== null && t.effective > 0).sort((a, b) => b.effective - a.effective).slice(0, LOVE);
  const avoid = tags.filter((t) => t.effective === null || t.effective < 0)
    .sort((a, b) => (a.effective ?? -999) - (b.effective ?? -999)).slice(0, AVOID);
  return { love, avoid };
}

export function renderTasteCard(root, data, { onEdit } = {}) {
  root.replaceChildren();
  if (!data?.ok) return;
  const { love, avoid } = pickTaste(data);
  const card = el('section', 'stat-card taste-card');
  const head = el('div', 'taste-head');
  const edit = el('button', 'taste-edit', '调整口味 ›');
  edit.type = 'button';
  edit.addEventListener('click', () => onEdit?.());
  head.append(el('div', 'stat-label', '你的口味'), edit);
  card.append(head);
  const line = (cls, label, list) => {
    if (!list.length) return;
    const row = el('div', 'taste-line');
    const chips = el('div', 'taste-chips');
    for (const t of list) chips.append(el('span', `taste-chip ${cls}`, t.word));
    row.append(el('span', 'taste-tag', label), chips);
    card.append(row);
  };
  line('love', '偏爱', love);
  line('avoid', '躲开', avoid);
  root.append(card);
}

// 调整口味：按维度分组，每枚标签一排四态胶囊。点一下就生效（onSet 负责 POST），页面上先变。
export function renderTasteEditor(root, data, { onBack, onSet } = {}) {
  root.replaceChildren();
  const bar = el('div', 'taste-bar');
  const back = el('button', 'taste-edit', '‹ 统计');
  back.type = 'button';
  back.addEventListener('click', () => onBack?.());
  bar.append(back, el('h3', '', '调整口味'));
  root.append(bar);
  if (!data?.ok) { root.append(el('p', 'dim side-empty', '口味暂时读不到')); return; }
  for (const dim of Object.values(data.dims)) {
    const group = el('section', 'taste-group');
    group.append(el('div', 'stat-label', dim.name));
    for (const t of dim.tags) {
      const row = el('div', 'taste-row');
      const seg = el('div', 'taste-seg');
      seg.setAttribute('role', 'radiogroup');
      seg.setAttribute('aria-label', t.word);
      for (const [state, label] of STATES) {
        const btn = el('button', '', label);
        btn.type = 'button';
        btn.dataset.state = state;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(t.override === state));
        btn.addEventListener('click', () => {
          if (t.override === state) return;
          const before = t.override;
          t.override = state;
          seg.dataset.state = state;
          seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.state === state)));
          Promise.resolve(onSet?.(t.tag, state)).then((ok) => {
            if (ok !== false) return;
            t.override = before; // 没存上就退回去
            seg.dataset.state = before;
            seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.state === before)));
          });
        });
        seg.append(btn);
      }
      seg.dataset.state = t.override;
      row.append(el('span', 'taste-word', t.word), seg);
      group.append(row);
    }
    root.append(group);
  }
}
