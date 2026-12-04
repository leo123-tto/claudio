// 操作回响条：喜欢 / 不喜欢按下去之后冒一下，可带一个按钮（撤销）。同一时间只留一条。
let node = null;
let timer = null;

export function hideToast() {
  clearTimeout(timer);
  node?.remove();
  node = null;
}

// top：停得久的提示（广场新推荐）放顶上，别挡住底下的播放键
export function showToast({ text, ms = 2800, action = null, top = false } = {}) {
  hideToast();
  node = document.createElement('div');
  node.className = top ? 'toast toast-top' : 'toast';
  node.setAttribute('role', 'status');
  const label = document.createElement('span');
  label.textContent = text;
  node.append(label);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    button.addEventListener('click', () => { hideToast(); action.onClick(); });
    node.append(button);
  }
  document.body.append(node);
  timer = setTimeout(hideToast, ms);
  return node;
}

// 回响条冒出来之后才拿到标签名：同一条还在就换字，不重置计时
export function setToastText(target, text) {
  if (!target || target !== node || !text) return;
  const label = target.querySelector('span');
  if (label) label.textContent = text;
}

// 点喜欢 / 不喜欢后服务端回的标签 → 「清澈女声 +，华语抒情 +」；还没打过标签就空
export function tagFeedback(tags, sign) {
  const words = (Array.isArray(tags) ? tags : []).map((t) => t?.word).filter(Boolean);
  return words.length ? words.map((w) => `${w} ${sign}`).join('，') : '';
}
