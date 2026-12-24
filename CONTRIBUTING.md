# 參與開發

歡迎回報問題或送出修改。這個擴充功能能讀寫所有網站的內容，也會保存帳號密碼，所以每一項修改都會先經過檢視才合併。

## 回報問題

到 [Issues](../../issues) 開一則，寫清楚：

- 擴充功能版本（`chrome://extensions` 上看得到）與瀏覽器版本。
- 做了哪些步驟、預期看到什麼、實際看到什麼。
- 有錯誤訊息的話，附上 `chrome://extensions` →「錯誤」裡的內容。

**不要貼出真實的帳號、密碼、內部網址或客戶資料**，截圖也請先遮掉。發現安全性問題時，先開一則不含細節的 issue 說明需要私下聯絡。

## 送出修改

1. Fork 這個儲存庫（協作者可以直接開分支），從 `main` 開一個分支。
2. 修改並補上測試。
3. 確認測試通過後，發 Pull Request 到 `main`，說明改了什麼、為什麼改、怎麼測的。

`main` 不接受直接推送，必須經過 Pull Request 並由維護者檢視。版本號、`CHANGELOG.md` 與發布由維護者處理。

## 環境與測試

需要 Node.js 20 以上與 pnpm。

```bash
pnpm install
```

瀏覽器測試要用 Chrome for Testing 或 Playwright 的 Chromium。正式版 Google Chrome 不接受測試用的載入參數，不能拿來跑。還沒有的話可以這樣安裝：

```bash
pnpm exec playwright-core install chromium
```

用 `CHROMIUM` 指定執行檔的位置來跑測試：

```bash
CHROMIUM="/path/to/Google Chrome for Testing" pnpm test
```

測試分兩部分：`test/cookies.test.mjs` 是不需要瀏覽器的單元測試，`test/e2e.mjs` 會開真的瀏覽器載入擴充功能，對 `test/server.mjs` 這個刻意刁鑽的假網站操作。修正錯誤時，請先加一個會失敗的測試，再修到它通過。

手動試用可以執行 `pnpm demo`，再到 `chrome://extensions` 載入 `extension` 資料夾。

## 修改時請注意

- **不要提交任何真實資料**：帳號、密碼、驗證碼、內部或客戶的網址與名稱、匯出的備份檔。測試資料一律用虛構的。
- **隔離不能有空窗**：角色分頁的請求在確定歸屬之前不能送出，角色的登入狀態不能寫進瀏覽器共用的 cookie。改到 `background.js`、`content/isolate.js` 或 `lib/cookies.js` 時，請特別補上這方面的測試。
- **帳密只留在背景程式**：注入網頁的程式與網頁內的視窗都不應該拿到已存的密碼。
- **不要增加不必要的權限**。需要新權限時，請在 PR 裡說明用途。
- **樣式使用 token**：數值定義在 `extension/styles/design-token.css`（REF、SYS）與 `comp-tokens.css`（COMP），元件樣式只引用 token，不寫死顏色或尺寸。
- 介面文字與註解使用繁體中文。註解說明「為什麼」，不重述程式在做什麼。
- `manifest.json` 裡的 `key` 決定擴充功能的識別碼，請不要修改。

## 授權

送出的修改會以 [MIT](LICENSE) 授權釋出。
