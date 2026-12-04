// 开合 / 分屏适配（iPhone Duo 等可变窗口），两版共用，只管界面：
// 1. 矮屏（合上竖屏、合上横屏）里对话条不占行，输入框左边一枚气泡键点开 / 收起；
// 2. 矮屏下口播小卡默认收成一行（点一下展开，用户展开后这次进矮屏不再替他收）。
export const SHORT_QUERY = '(max-height: 620px) and (max-aspect-ratio: 5/4), (max-height: 440px)';

export function initViewport(doc = document, win = window) {
  const peek = doc.getElementById('chatPeek');
  const toggle = doc.getElementById('chatToggle');
  const chat = doc.getElementById('chat');
  const card = doc.getElementById('sayCard');
  const query = win.matchMedia?.(SHORT_QUERY);

  const paint = () => peek?.setAttribute('aria-expanded', String(Boolean(chat?.classList.contains('open'))));
  peek?.addEventListener('click', () => { toggle?.click(); paint(); });
  if (chat && typeof MutationObserver !== 'undefined') new MutationObserver(paint).observe(chat, { attributes: true, attributeFilter: ['class'] });

  const foldCard = () => {
    if (!query?.matches || !card) return;
    card.classList.add('folded');
    card.setAttribute('aria-expanded', 'false');
  };
  query?.addEventListener?.('change', foldCard);
  foldCard();
  return { foldCard };
}
