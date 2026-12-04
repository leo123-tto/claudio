// 操作回响条：喜欢 / 不喜欢按下去之后冒一下，可带一个按钮（撤销）。同一时间只留一条。
let node = null;
let timer = null;

export function hideToast() {
  clearTimeout(timer);
  node?.remove();
  node = null;
}

export function showToast({ text, ms = 2800, action = null } = {}) {
  hideToast();
  node = document.createElement('div');
  node.className = 'toast';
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
