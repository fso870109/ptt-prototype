# geelo-keepalive (Cloudflare Worker)

- 帳號：Frank 的 fso870109 Gmail Cloudflare 帳號（免費方案），Worker 名稱 `geelo-keepalive`，沒有 route，workers.dev 關閉。
- Cron Trigger（UTC）：`*/10 17-21 * * *` ＝ 台灣時間 01:00–05:50 每 10 分鐘。
- 用途：Render 免費方案閒置 15 分鐘會睡著；這裡負責 01:00 第一次叫醒，之後伺服器自己也會每 10 分鐘戳自己（lib/keepalive.js）。
- GitHub Actions（.github/workflows/keepalive.yml）只是備援。
- 上傳方式：Cloudflare Workers API `PUT /accounts/{account}/workers/scripts/geelo-keepalive`（module worker.js），再 `PUT …/schedules`。
- 關閉：Cloudflare 後台 → Workers & Pages → geelo-keepalive → Settings → Triggers 刪掉 cron（或刪掉整個 Worker）。
- 預算：每天 5 小時，每月最多約 155 小時，和之前一樣；多一個叫醒來源不會讓伺服器醒更久。
