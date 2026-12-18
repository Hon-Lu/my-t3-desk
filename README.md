# my-t3-frontend

這份 T3 Code 自訂前端沿用桌面版隨附的 Web 前端，在預設主題套用 Codex 的深淺配色、對話與輸入框字體。Windows 預設優先使用 Segoe UI，中文字形由瀏覽器依頁面語言和本機字體選擇。對話和輸入框使用 600 字重強調重點，仍可在 T3 外觀設定中指定字體與大小。切換到 Ocean 等其他主題時，會保留該主題的設定。

## 對話用量

模型選單左側的圓環表示目前對話已使用的 Context 比例。旁邊優先顯示 5h 額度，沒有 5h 才顯示 7d。百分比跟隨 T3 的用量設定，預設顯示剩餘額度。未回報資料時保留空心圓環，不推測百分比。收到資料後會自動更新。

點擊圓環或數字即可在浮窗查看 T3 原有的 Context 和用量區塊。按 Esc 或點擊外側即可關閉。右上角的資訊卡也會保留。

## 在 Windows 使用

1. 安裝 T3 Code 桌面版和 Node.js 22 以上版本。在本專案執行 `npm run build`，無須安裝 npm 套件。
2. 先儲存尚未送出的內容。在 T3 按 `Alt`，開啟 **View → Use Custom Frontend…**，選取建置完成時印出的 `dist` 資料夾，確認來源後按 **Trust and Use**。
3. 選用 **T3 Code** 預設主題。外觀可選深色、淺色或跟隨系統。

要切回官方前端，選 **View → Restore Bundled Frontend**。

## 修改與更新

編輯 [src/codex.css](src/codex.css) 後重新執行 `npm run build`。T3 桌面版升級後也要重新建置，讓 `dist` 使用對應版本。若 T3 正在載入此資料夾，重建會讓視窗重新載入。建置時會依修改過的 JavaScript 內容產生版本網址，避免桌面版沿用舊快取。

內嵌圖表有自己的文件，無法直接繼承對話的 CSS。[scripts/render-theme.cjs](scripts/render-theme.cjs) 會從樣式表取出兩組色票，建置時在前端副本的 `useHtmlRenderTheme` 套用到預設主題。`html_render`、HTML 預覽與 MCP App 可讀取這些變數。內容自行寫死的顏色會保留。

[scripts/composer-usage.cjs](scripts/composer-usage.cjs) 在建置時接上 T3 的 ChatView 與 ComposerControlsBar。[src/composer-usage.cjs](src/composer-usage.cjs) 沿用 ThreadDetailsUsage 的額度資料和原生浮窗，無須額外查詢帳號。

可用 `npm test` 檢查主題、用量選擇與相容性。若新版 T3 的預覽或對話元件無法辨識，建置會在寫入 `dist` 前停止。請對照該版 `apps/web/src/hooks/useHtmlRenderTheme.ts` 或 `apps/web/src/components/chat` 與實際打包結果更新匹配規則。

建置腳本從 Windows 預設安裝位置讀取官方前端，僅寫入本專案的 `dist`。已有相容的 T3 Web 建置產物時，也可以直接指定來源資料夾。

```powershell
npm run build -- ..\t3code\apps\web\dist
```
