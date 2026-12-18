# my-t3-frontend

這份 T3 Code 自訂前端沿用桌面版隨附的 Web 前端，在預設主題套用 Codex 的深淺配色、對話與輸入框字體。Windows 預設優先使用 Segoe UI，中文字形由瀏覽器依頁面語言和本機字體選擇。對話和輸入框使用 600 字重強調重點，仍可在 T3 外觀設定中指定字體與大小。切換到 Ocean 等其他主題時，會保留該主題的設定。

## 對話用量

模型選單左側的圓環表示目前對話已使用的 Context 比例。旁邊優先顯示 5h 額度，沒有 5h 才顯示 7d。百分比跟隨 T3 的用量設定，預設顯示剩餘額度。未回報資料時保留空心圓環，不推測百分比。收到資料後會自動更新。

點擊圓環或數字即可在浮窗查看 T3 原有的 Context 和用量區塊。按 Esc 或點擊外側即可關閉。右上角的資訊卡也會保留。

## Agents

在搜尋列下方按 **Agents → +** 建立工作區。可使用新資料夾（預設在主機的 `~/.t3/agents/` 下）或既有的 T3 專案。設定名稱、頭像、**What it’s for**、可選的 **Project notes**、關聯專案及預設模型服務。按 **Create agent** 後開啟空白的原生草稿。介面跟隨 T3 已套用的語言，簡體中文使用中文，其餘使用英文。

- **Home folder**。建立時可手動填入絕對路徑，例如 `D:\Agents\project-agent`。新主目錄的各層名稱只接受英文字母、數字、`-`、`_` 和 `.`，不接受保留名稱或結尾的點。顯示名稱、既有 T3 專案與關聯專案仍可使用中文。只有按下 **Create agent** 或 `Ctrl+Enter` 才會建立缺少的目錄，拼字正確性需自行確認。若關聯資料夾已搬移，T3 可能先建立空的主目錄。可在原表單中移除失效的關聯後重試，無須換主目錄。設定完成後主目錄唯讀。表單編輯後可按 **Cancel** 或 **×** 放棄變更。
- **側欄**。點 **Agents** 或個別 Agent 的整列可展開或收合，右側的 `+` 和 `…` 各自獨立。右鍵與 `…` 共用 T3 原生選單，可新增對話、開啟 Main、查看 `AGENTS.md`、開啟資料夾或調整設定。收合後一般對話仍留在原群組。若要使用其他原生對話操作，可從 T3 搜尋結果開啟右鍵選單。子代理與委派沿用 **Thread details → Lineage**。
- **對話**。Main 只決定預設入口和排序，沒有額外權限。其他對話可選 **Make main**。若要封存或刪除目前的 Main，先指定另一個 Main。**Archive** 僅適用於已建立的 T3 對話，從 **Settings → Archive** 還原後會回到原 Agent。**Delete…** 會依狀態丟棄未送出的草稿或永久刪除 T3 對話，確認提示沿用 T3 設定。草稿與封存可使用 T3 的短暫復原提示。舊版透過 **Hide from Agents** 隱藏的對話會重新顯示。
- **右側面板**。在 Agent 對話或草稿中按 T3 原生的 **Toggle right panel**。**Tasks** 與 **Memory** 固定在分頁列前端，無法個別關閉或拖曳。未選取其他分頁時預設顯示 **Tasks**，同一視窗會記住每個對話上次看的固定分頁。用 `+` 新增 Files、Terminal、Diff 等原生分頁。關閉最後一個原生分頁會回到固定分頁。仍可收合、拉寬或最大化整個面板。一般對話保留 **Open a surface**。
- **指令**。用途及專案筆記寫在工作區根目錄的 `AGENTS.md`。已有內容會先預覽，改動既有檔案需明確勾選。閱讀面板的 **Edit** 開啟原生 Files，編輯與自動儲存沿用 T3。若對話位於不同的 worktree，請從主目錄對話編輯。關聯路徑由 T3 的 `trackedFolders` 提供。前端不加開場訊息或逐輪提示詞，也不建立 `CLAUDE.md` 或共用記憶檔。指令檔載入時機、優先順序和原生記憶寫入由各自的執行環境決定。
- **Memory**。依目前對話讀取 Codex 的 `memories/MEMORY.md` 或 Claude 的 `projects/<目錄識別碼>/memory/`。先看 **Just learned** 和 **Updated**，再進入來源搜尋。無日期的舊資料可從來源查看。Codex 依任務或群組標明的工作目錄歸類。Claude 路徑有歧義時不混合內容。無法辨識記憶目錄時不猜測其他帳號。
- **Pending**。Codex 在 `memories/extensions/ad_hoc/notes/` 中明確標有 `cwd` 的本機筆記可先行顯示。面板會依同一專案的索引來源或相同內容排除已整併的項目。若 Codex 改寫內容且未註明來源，面板無法確認對應關係。已讀與整併狀態分開記錄，前端不修改原生記憶或觸發整併。
- **已讀與通知**。首次使用或從舊版升級時，現有記憶預設已讀。之後新增或修改的記憶會讓 **Memory** 分頁亮點。進入來源可保留未讀狀態，打開單筆或用 `@` 引用時標為已讀，引用只會將摘要與來源加入草稿。右鍵點來源或 **Memory** 分頁可選 **Mark all as read**，分別套用至單一來源或目前 Agent 的所有來源，可在通知中按 **Undo**。已讀狀態依環境、Agent、提供者實例及可辨識的帳號區分。
- **背景更新**。視窗可見時，每分鐘檢查目前 Agent 使用的記憶來源，回到前景時也會檢查。面板收合、切換分頁或在同一 Agent 的相同帳號下換對話，會共用同一輪讀取。可隨時在 **Memory** 按重新整理。**Tasks** 保留待決定與待驗收總數，窄版圖示最多顯示 `9+`，滑鼠提示保留完整數量。
- **Tasks**。點回覆旁的書籤或從面板手動追蹤。可連結同一對話的新版回覆，舊版驗收不會自動套用。驗收與取消追蹤只更新本機紀錄。透過 **Follow up in chat** 回到原對話，沒有排程或背景派工。
- **儲存範圍**。目前使用 T3 的主要環境。工作區索引、Main、任務連結及已讀標記存在此前端的本機 `localStorage`（`my-t3:agents:v1:`），不跨裝置同步。清除前端資料會遺失這些索引。移除 Agent 會保留 T3 專案、原生對話及磁碟檔案。兩家模型的記憶不互相複製。

[建置接點](scripts/agents.cjs) 接上 T3 的 Sidebar、原生草稿和專案指令。使用 [src/agents](src/agents) 下的獨立模組，不需要另啟服務。上游若改變打包結構而無法辨識，請先更新接點再重新建置。測試時可指定 `MY_T3_OUTPUT` 將產物寫到獨立目錄。

## 在 Windows 使用

1. 安裝 T3 Code 桌面版和 Node.js 22 以上版本。在本專案執行 `npm run build`，無須安裝 npm 套件。
2. 先儲存尚未送出的內容。在 T3 按 `Alt`，開啟 **View → Use Custom Frontend…**，選取建置完成時印出的 `dist` 資料夾，確認來源後按 **Trust and Use**。
3. 選用 **T3 Code** 預設主題。外觀可選深色、淺色或跟隨系統。

要切回官方前端，選 **View → Restore Bundled Frontend**。

## 修改與更新

編輯 [src/codex.css](src/codex.css) 後重新執行 `npm run build`。T3 桌面版升級後也要重新建置，讓 `dist` 使用對應版本。若 T3 正在載入此資料夾，重建會讓視窗重新載入。建置時會依修改過的 JavaScript 內容產生版本網址，避免桌面版沿用舊快取。

內嵌圖表有自己的文件，無法直接繼承對話的 CSS。[scripts/render-theme.cjs](scripts/render-theme.cjs) 會從樣式表取出兩組色票，建置時在前端副本的 `useHtmlRenderTheme` 套用到預設主題。`html_render`、HTML 預覽與 MCP App 可讀取這些變數。內容自行寫死的顏色會保留。

[scripts/composer-usage.cjs](scripts/composer-usage.cjs) 在建置時接上 T3 的 ChatView 與 ComposerControlsBar。[src/composer-usage.cjs](src/composer-usage.cjs) 沿用 ThreadDetailsUsage 的額度資料和原生浮窗，無須額外查詢帳號。

可用 `npm test` 檢查主題、用量、Agents 與打包相容性。若新版 T3 的預覽或對話元件無法辨識，建置會在寫入 `dist` 前停止。請對照該版 `apps/web/src/hooks/useHtmlRenderTheme.ts` 或 `apps/web/src/components/chat` 與實際打包結果更新匹配規則。

建置腳本從 Windows 預設安裝位置讀取官方前端，僅寫入本專案的 `dist`。已有相容的 T3 Web 建置產物時，也可以直接指定來源資料夾。

```powershell
npm run build -- ..\t3code\apps\web\dist
```
