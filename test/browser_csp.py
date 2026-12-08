# 內容安全政策（CSP）真實瀏覽器檢查：各頁面在嚴格 CSP 下正常運作、沒有被擋的程式碼或圖片
# 用法：ADMIN_USERNAME=... ADMIN_PASSWORD=... python3 test/browser_csp.py [baseUrl]
import sys, os, time, json
from playwright.sync_api import sync_playwright
BASE = (sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:8800').rstrip('/')
AU, AP = os.environ['ADMIN_USERNAME'], os.environ['ADMIN_PASSWORD']
res = []
def ok(n, c, x=''): res.append(bool(c)); print('PASS' if c else 'FAIL', n, x)
with sync_playwright() as p:
    b = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'])
    ctx = b.new_context(permissions=['microphone', 'geolocation'], geolocation={'latitude': 24.99, 'longitude': 121.30}, viewport={'width': 390, 'height': 844})
    pg = ctx.new_page()
    viol = []
    pg.on('console', lambda m: viol.append(m.text) if 'Content Security Policy' in m.text else None)
    pg.goto(BASE + '/'); pg.fill('#org', 'DEMO'); pg.fill('#username', AU); pg.fill('#password', AP); pg.click('#enter')
    pg.wait_for_selector('#main:not(.hidden)', timeout=60000)
    pg.wait_for_timeout(1500)
    ok('對講主畫面在 CSP 下登入並連線', pg.locator('#main').is_visible())
    enc = pg.evaluate("[localStorage.getItem('ptt_token'), localStorage.getItem('ptt_token_enc')]")
    ok('登入 token 以加密方式保存（localStorage 沒有明文）', enc[0] is None and (enc[1] or '').startswith('v1.'))
    pg.reload(); pg.wait_for_selector('#main:not(.hidden)', timeout=30000)
    ok('重新整理後仍維持登入（能解密 token）', pg.locator('#main').is_visible())
    # 舊版留下的明文 token：開啟時自動轉成加密
    tok = pg.evaluate("GeeloToken.get()")
    pg.evaluate("t => { localStorage.removeItem('ptt_token_enc'); localStorage.setItem('ptt_token', t); }", tok)
    pg.reload(); pg.wait_for_selector('#main:not(.hidden)', timeout=30000); pg.wait_for_timeout(500)
    mig = pg.evaluate("[localStorage.getItem('ptt_token'), (localStorage.getItem('ptt_token_enc')||'').slice(0,3)]")
    ok('舊版明文 token 會自動轉成加密並刪除明文', mig[0] is None and mig[1] == 'v1.', str(mig[1]))
    vp = pg.evaluate("document.querySelector('meta[name=viewport]').content")
    ok('網頁可以雙指放大', 'user-scalable=no' not in vp and 'maximum-scale' not in vp, vp)
    pg.click('.tabs button[data-tab="map"]'); pg.wait_for_timeout(2500)
    tiles = pg.locator('#map img.leaflet-tile').count()
    ok('地圖分頁可載入 OpenStreetMap 圖磚', tiles > 0, f'tiles={tiles}')
    pg.click('.tabs button[data-tab="settings"]'); pg.wait_for_timeout(300)
    pg.check('#bigText'); pg.wait_for_timeout(200)
    big = pg.evaluate("document.documentElement.classList.contains('big') && localStorage.getItem('ptt_big') === '1'")
    pg.uncheck('#bigText')
    ok('設定裡可開關大字模式', big)
    ok('提示音預設開啟', pg.is_checked('#cueTones'))
    for path in ['/admin', '/dispatch', '/platform', '/join?code=abcdefgh', '/delete-account', '/privacy', '/terms']:
        pg.goto(BASE + path); pg.wait_for_timeout(1500)
    pg.goto(BASE + '/join?code=abcdefgh'); pg.wait_for_timeout(800)
    st = pg.text_content('#status') or ''
    ok('邀請頁外部程式碼正常執行（顯示邀請狀態）', '邀請' in st, st)
    ok('舊格式 ?code= 邀請網址會改成 #code=（邀請碼不再留在網址參數）', '?code=' not in pg.url and '#code=abcdefgh' in pg.url, pg.url)
    pg.goto(BASE + '/join#code=abcdefgh'); pg.wait_for_timeout(800)
    st2 = pg.text_content('#status') or ''
    ok('新格式 #code= 邀請網址可以讀到邀請碼', '缺少' not in st2 and '邀請' in st2, st2)
    ok('所有頁面都沒有違反 CSP 的訊息', not viol, ' | '.join(viol[:3]))
    b.close()
print(f"\n{sum(res)}/{len(res)} 通過"); sys.exit(0 if all(res) else 1)
