# 語音壓縮（Opus）真實瀏覽器測試：嚴格 CSP 下載入 WASM、新版（壓縮）與強制 PCM 的頁面互通、流量比較
# 用法：ADMIN_USERNAME=... ADMIN_PASSWORD=... python3 test/browser_opus.py [baseUrl]
import sys, os, time, json, urllib.request
from playwright.sync_api import sync_playwright
BASE = (sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:8800').rstrip('/')
AU, AP = os.environ['ADMIN_USERNAME'], os.environ['ADMIN_PASSWORD']
res = []
def ok(n, c, x=''): res.append(bool(c)); print('PASS' if c else 'FAIL', n, x)
def api(method, path, body=None, token=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None, headers={'Content-Type': 'application/json', **({'Authorization': 'Bearer ' + token} if token else {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b'{}')
sfx = hex(int(time.time()))[-5:]
_, j = api('POST', '/api/login', {'username': AU, 'password': AP, 'org': 'DEMO'}); ADM = j['token']
users = {}
for key, name in [('oa', '壓縮阿明'), ('ob', '原音阿華')]:
    s, j = api('POST', '/api/admin/users', {'username': f't_{key}_{sfx}', 'displayName': name, 'password': f'{key}-Pass-1234'}, ADM)
    users[name] = {'id': j['user']['id'], 'username': j['user']['username'], 'password': f'{key}-Pass-1234'}
HOOK = "window.__pcm = 0; (function(){ const o = playPcm; window.playPcm = (s, a) => { window.__pcm += a.length; return o(s, a); }; })();"
try:
  with sync_playwright() as p:
    b = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'])
    pages, stat, viol = {}, {}, []
    for name in users:
        ctx = b.new_context(permissions=['microphone'], viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
        if name == '原音阿華': ctx.add_init_script("localStorage.setItem('ptt_codec', 'pcm')")  # 模擬關掉壓縮／不支援的瀏覽器
        pg = ctx.new_page(); stat[name] = {'out': 0, 'in': 0}
        def onws(ws, name=name):
            def add(k, f):
                if not isinstance(f, str): stat[name][k] += max(0, len(f) - (4 if k == 'in' else 0))
            ws.on('framereceived', lambda f: add('in', f)); ws.on('framesent', lambda f: add('out', f))
        pg.on('websocket', onws); pg.on('dialog', lambda d: d.accept())
        pg.on('console', lambda m: viol.append(m.text) if 'Content Security Policy' in m.text else None)
        pg.goto(BASE)
        pg.fill('#org', 'DEMO'); pg.fill('#username', users[name]['username']); pg.fill('#password', users[name]['password']); pg.click('#enter')
        pg.wait_for_selector('#connText:has-text("已連線")', timeout=20000)
        pages[name] = pg
    A, B = pages['壓縮阿明'], pages['原音阿華']
    time.sleep(1)
    ca = A.evaluate("({api: !!Codec.api, rx: Codec.rx, tx: Codec.tx})"); cb = B.evaluate("({api: !!Codec.api, rx: Codec.rx, tx: Codec.tx})")
    ok('嚴格 CSP 下壓縮模組（WASM）能載入並啟用', ca == {'api': True, 'rx': True, 'tx': True}, json.dumps(ca))
    ok('關掉省流量的頁面維持原本 PCM（相容舊版）', cb['rx'] is False and cb['tx'] is False, json.dumps(cb))
    for pg in (A, B): pg.evaluate(HOOK)
    def hold(pg, secs):
        bx = pg.locator('#ptt').bounding_box(); pg.mouse.move(bx['x'] + bx['width'] / 2, bx['y'] + bx['height'] / 2)
        pg.mouse.down(); pg.wait_for_selector('#ptt.talking', timeout=8000); time.sleep(secs); pg.mouse.up(); time.sleep(1.5)
    for s in stat.values(): s['out'] = 0; s['in'] = 0
    hold(A, 2.5)
    pcmB = B.evaluate('window.__pcm')
    ok('壓縮的人講話：PCM 的人聽得到（伺服器轉回 PCM）', pcmB >= 16000 * 1.5, f'{pcmB} 取樣 ≈ {pcmB / 16000:.1f} 秒')
    ratio = (pcmB * 2) / max(1, stat['壓縮阿明']['out'])
    ok('壓縮的人上傳流量不到原本的 1/8', ratio > 8, f"上傳 {stat['壓縮阿明']['out']} bytes，原本約 {pcmB * 2}（{ratio:.1f} 倍）")
    for s in stat.values(): s['out'] = 0; s['in'] = 0
    A.evaluate('window.__pcm = 0')
    hold(B, 2.5)
    pcmA = A.evaluate('window.__pcm')
    ok('PCM 的人講話：壓縮的人聽得到（伺服器壓縮後送出、瀏覽器解開）', pcmA >= 16000 * 1.5, f'{pcmA} 取樣 ≈ {pcmA / 16000:.1f} 秒')
    ok('壓縮的人下載流量不到原本的 1/8', stat['壓縮阿明']['in'] * 8 < pcmA * 2, f"下載 {stat['壓縮阿明']['in']} bytes / 原本約 {pcmA * 2}")
    A.click('.tabs button[data-tab="settings"]'); time.sleep(0.3)
    st1 = A.inner_text('#codecStatus')
    ok('設定裡顯示「已壓縮」且預設開啟省流量', A.is_checked('#saveData') and '已壓縮' in st1, st1)
    A.uncheck('#saveData'); A.wait_for_selector('#connText:has-text("已連線")', timeout=15000); time.sleep(1.5)
    off = A.evaluate("({rx: Codec.rx, tx: Codec.tx})"); st2 = A.inner_text('#codecStatus')
    A.check('#saveData'); time.sleep(3)
    on = A.evaluate("({rx: Codec.rx, tx: Codec.tx})")
    ok('關掉省流量後改用 PCM，再打開又恢復壓縮', off == {'rx': False, 'tx': False} and '未壓縮' in st2 and on == {'rx': True, 'tx': True}, f'{off} {st2} {on}')
    ok('過程中沒有違反 CSP 的訊息', not viol, ' | '.join(viol[:3]))
    b.close()
finally:
    for k, u in users.items(): api('DELETE', f"/api/admin/users/{u['id']}", None, ADM)
    _, ul = api('GET', '/api/admin/users', None, ADM)
    left = [u['username'] for u in ul['users'] if sfx in u['username']]
    api('POST', '/api/logout', {}, ADM)
    ok('清理測試帳號', not left)
print(f"\n{sum(res)}/{len(res)} 通過"); sys.exit(0 if all(res) else 1)
