// 從 HTML 內嵌移出，讓網站可以啟用嚴格的內容安全政策（CSP）
(function () {
  // 新連結：/join#code=XXXX（# 後面不會送到伺服器）；舊連結 /join?code=XXXX 也能用，讀到後改成新格式
  const fromHash = new URLSearchParams(location.hash.replace(/^#/, '')).get('code');
  const fromQuery = new URLSearchParams(location.search).get('code');
  const raw = (fromHash || fromQuery || '').trim();
  const code = /^[A-Za-z0-9_-]{8,24}$/.test(raw) ? raw : '';
  if (fromQuery && code) { try { history.replaceState(null, '', '/join#code=' + encodeURIComponent(code)); } catch {} }
  const token = GeeloToken.get();
  const $ = (id) => document.getElementById(id);
  if (!code) { $('status').textContent = '缺少邀請代碼。'; return; }
  const post = (path, body, auth) => fetch(path, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth ? { Authorization: 'Bearer ' + token } : {}), body: JSON.stringify(body) });
  post('/api/invites/qr', { code }).then(async (r) => { if (r.ok) $('qr').src = URL.createObjectURL(await r.blob()); }).catch(() => {});
  post('/api/invites/lookup', { code }).then(async (r) => {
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
      const r = await post('/api/invites/accept', { code }, true);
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
      const r = await post('/api/invites/register', Object.assign({ code }, body));
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { $('regErr').textContent = j.message || '註冊失敗'; return; }
      const org = (j.org && j.org.code) || '';
      const login = await fetch('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: body.username, password: body.password, org })
      });
      const lj = await login.json().catch(() => ({}));
      if (login.ok && lj.token) {
        await GeeloToken.set(lj.token);
        if (org) localStorage.setItem('ptt_org', org);
      }
      location.href = '/';
    } catch { $('regErr').textContent = '無法連線到伺服器'; }
  };
})();
