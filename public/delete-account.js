// 從 HTML 內嵌移出，讓網站可以啟用嚴格的內容安全政策（CSP）
  document.getElementById('delForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = document.getElementById('delErr');
    const ok = document.getElementById('delOk');
    err.textContent = ''; ok.classList.add('hidden');
    if (!document.getElementById('sure').checked) { err.textContent = '請先勾選確認'; return; }
    const org = document.getElementById('org').value.trim();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;
    if (!org || !username || !password) { err.textContent = '請輸入公司代碼、帳號與密碼'; return; }
    document.getElementById('delBtn').disabled = true;
    try {
      const login = await fetch('/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ org, username, password }) });
      const lj = await login.json().catch(() => ({}));
      if (!login.ok) { err.textContent = lj.message || '登入失敗，無法刪除'; return; }
      const del = await fetch('/api/me/delete', { method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+lj.token}, body: JSON.stringify({ password }) });
      const dj = await del.json().catch(() => ({}));
      if (!del.ok) { err.textContent = dj.message || '刪除失敗'; return; }
      try { GeeloToken.clear(); localStorage.removeItem('ptt_token'); } catch {}
      ok.classList.remove('hidden');
      document.getElementById('password').value = '';
    } catch { err.textContent = '無法連線到伺服器'; }
    finally { document.getElementById('delBtn').disabled = false; }
  });
