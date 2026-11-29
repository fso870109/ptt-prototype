# Opus（語音壓縮）第三方檔案

- `opusscript_native_wasm.js` / `.wasm`：取自 npm 套件 opusscript 0.1.1（MIT，見 LICENSE.opusscript），內含 libopus（BSD，見 COPYING.libopus）。
- **修改**：`opusscript_native_wasm.js` 裡 embind 的 `rb`（craftInvokerFunction）原本用 `new Function` 動態產生程式碼，
  會違反網站的 CSP（不允許 `unsafe-eval`）。已改成行為相同的一般閉包。更新版本時要重新套用這個修改，
  並跑 `node test/security-unit.js` 與 `python3 test/browser_opus.py`。
- 伺服器端用的是 node_modules 裡未修改的 opusscript（Node 沒有 CSP 限制）。
