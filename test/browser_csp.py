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
    ok('所有頁面都沒有違反 CSP 的訊息', not viol, ' | '.join(viol[:3]))
    b.close()
print(f"\n{sum(res)}/{len(res)} 通過"); sys.exit(0 if all(res) else 1)
