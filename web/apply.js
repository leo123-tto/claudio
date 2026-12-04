// 申请页：同一份表单也可以放在别的站点上（跨域提交到本站 /api/apply，来源要在 PUBLIC_APPLY_ORIGINS 里）。
const $ = (id) => document.getElementById(id);
const API = window.CLAUDIO_APPLY_API || '/api/apply';
let token = '';

async function setupCaptcha() {
  const cfg = await fetch(`${API}/config`).then((r) => r.json()).catch(() => ({}));
  if (!cfg.turnstileSiteKey) return;
  window.onTurnstileLoad = () => {
    window.turnstile.render('#captcha', { sitekey: cfg.turnstileSiteKey, callback: (t) => { token = t; } });
  };
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstileLoad&render=explicit';
  s.async = true;
  document.head.appendChild(s);
}

$('apply-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('name').value, note: $('note').value, wechat: $('wechat').value, turnstileToken: token }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || '没提交成功');
    $('apply-form').classList.add('hidden');
    // pending：凭据存在这个浏览器里，通过后刷新就能进；跨站提交的没有凭据，照旧等邀请链接
    $('msg').textContent = data.pending ? '已提交，等待审核。通过后在这个浏览器刷新网页就能进。' : '收到了。通过后会把邀请链接发给你。';
  } catch (error) {
    $('msg').textContent = error.message;
    window.turnstile?.reset();
    token = '';
    button.disabled = false;
  }
});

// 申请过的人回到申请页：按审核结果显示，批准了直接进
async function checkClaim() {
  if (window.CLAUDIO_APPLY_API) return; // 放在别的站点上的表单没有本站凭据
  const claim = await fetch('/api/claim', { method: 'POST', credentials: 'same-origin' })
    .then((r) => r.json()).catch(() => ({ status: 'none' }));
  if (claim.status === 'entered') { location.replace('/'); return; }
  const text = { pending: '已提交，等待审核。通过后在这个浏览器刷新网页就能进。', rejected: '未通过' }[claim.status];
  if (!text) return;
  $('apply-form').classList.add('hidden');
  $('msg').textContent = text;
}

checkClaim();
setupCaptcha();
