// 從 HTML 內嵌移出，讓網站可以啟用嚴格的內容安全政策（CSP）
(function () {
  const params = new URLSearchParams(location.search);
  const code = (params.get('code') || '').trim();
  const token = localStorage.getItem('ptt_token') || '';
  const $ = (id) => document.getElementById(id);
  if (!code) { $('status').textContent = '缺少邀請代碼。'; return; }
  $('qr').src = '/api/invites/' + encodeURIComponent(code) + '/qr';
  fetch('/api/invites/' + encodeURIComponent(code)).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      $('status').textContent = j.message || '此邀請無效';
      return;
    }
    const inv = j.invite || {};
    $('status').textContent = '邀請有效';
    $('info').classList.remove('hidden');
    $('orgName').textContent = inv.orgName || '';
    $('orgCode').textContent = inv.orgCode || '';
    $('chName').textContent = inv.channelName || '';
    $('kindLine').textContent = inv.kind === 'register'
      ? '這是「邀請註冊」連結：尚未有帳號的人可以在此建立帳號。'
      : '這是「加入頻道」連結：需已有此公司的帳號並已登入。';
    if (inv.kind === 'register') $('regBox').classList.remove('hidden');
    if (token) $('joinBox').classList.remove('hidden');
    else if (inv.kind !== 'register') $('loginHint').classList.remove('hidden');
  }).catch(() => { $('status').textContent = '無法連線到伺服器'; });

  $('acceptBtn').onclick = async () => {
    $('joinErr').textContent = '';
    try {
      const r = await fetch('/api/invites/' + encodeURIComponent(code) + '/accept', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: '{}'
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { $('joinErr').textContent = j.message || '無法加入'; return; }
      location.href = '/';
    } catch { $('joinErr').textContent = '無法連線到伺服器'; }
  };

  $('regForm').onsubmit = async (e) => {
    e.preventDefault();
    $('regErr').textContent = '';
    const body = {
      username: $('regUser').value.trim(),
      displayName: $('regName').value.trim(),
      password: $('regPass').value
    };
    try {
      const r = await fetch('/api/invites/' + encodeURIComponent(code) + '/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { $('regErr').textContent = j.message || '註冊失敗'; return; }
      const org = (j.org && j.org.code) || '';
      const login = await fetch('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: body.username, password: body.password, org })
      });
      const lj = await login.json().catch(() => ({}));
      if (login.ok && lj.token) {
        localStorage.setItem('ptt_token', lj.token);
        if (org) localStorage.setItem('ptt_org', org);
      }
      location.href = '/';
    } catch { $('regErr').textContent = '無法連線到伺服器'; }
  };
})();
