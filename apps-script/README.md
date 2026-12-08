# Apps Script 端程式碼（部署來源）

> 🚦 **這裡是真相，不是鏡像。** push 到 `main` 之後，CI 會把這個資料夾的內容
> `clasp push` 上線並 `clasp deploy -i` 成新版本。`main` 裡有什麼，線上就是什麼。
>
> **編輯器只讀不寫。** Apps Script 編輯器裡直接改的東西，會在下一次 CI 部署時
> 被**靜默覆蓋**——不會有警告，不會有衝突提示，就是無聲消失。
>
> **緊急通道仍然保留**（LINE 掛了、人在外面時，編輯器是唯一能三分鐘內止血的
> 路徑），但代價要記住：**改完必須 `npm run pull` 回 repo 補 commit**，否則
> 下一次 merge 會把它抹掉。

（2026-09-14 起生效。此前的做法是手動貼回編輯器再按部署，已停用。）

## 為什麼不從本機 push

本機 push 是從**工作目錄**送出的，而工作目錄可能有沒 commit 的東西——結果就是
「線上跑的程式不在 repo 裡」，正是這套管道要消滅的問題本身。走 Actions 才能
成立那條硬保證。所以 `package.json` 裡**刻意沒有 push 指令**，本機只留 `pull`。

| 檔案 | 用途 |
|---|---|
| `Code.gs` | PWA ↔ Sheets 同步：所有 PWA 請求經 `handlePwaSync_` → `routePwaSync_`（讀寫都要裝置 token，`doGet` 已於 ADR-010 關閉）；身份與權限、開機與 Widget 摘要、記帳分類與分期、效能紀錄、封存寄信。動作清單見 [`docs/API.md`](../docs/API.md) |
| `line-router.gs` | LINE 快速輸入 → Sheets 路由，並持有統一入口 `doPost` |
| `sheet-guide.gs` | `_guide` 導覽分頁：分頁登記表＋每天自動重新產生（`refreshGuide()`） |
| `stock.gs` | 股票（ADR-015）：報價層 `quote_()`（富果 → MIS → GOOGLEFINANCE；非交易時段讀 `stock_daily`）、持股（移動平均）、交易／自選的寫入把關、LINE「買/」「賣/」「股/」的處理、建表 `installStock_()`（併入「初始化」）。再平衡試算 `computeRebalance_()`、提醒規則 `evaluateRule_()`（儀表板亮燈與推播共用）、排程 `checkStockRules`（每 5 分鐘，盤中）與 `fetchStockDaily`（交易日 14～19 點每小時，拿到當天收盤就停）。資料源探針 `probeStockSources()` 也在這裡，編輯器手動執行 |
| `gmail.gs` | Gmail 控制員（ADR-016）。排程 `runGmailController_`（排程總管每天 7 點、16 點後第一輪呼叫）：依 `gmail_rules` 掃最近 3 天 → Gmail 貼標籤（規則標籤＋`NeilOS/已處理`；不已讀／不刪除。封存自 ADR-026 起由規則決定、預設預演，正式封存開關是指令碼屬性 `gmail_archive_live`，只由管理者在 App 切換）→ 帳單 PDF 原封不動存 Drive `Neil OS/Gmail 附件/{信種}/{YYYY-MM}/` → 寫 `gmail_log`。去重看 `msg_id`、不看標籤（標籤是整串的）。「初始化」的 `installGmail_()` 建兩張表、補 `feat_gmail`／`cmd_gmail`／`notify_gmail`、建 Drive 資料夾；排程由 `scheduler.gs` 的排程總管每天 7 點、16 點後各第一輪執行（ADR-019，不再自己裝觸發器）。部署後在編輯器執行一次 `authorizeGmailController` 同意 Gmail＋Drive 權限。規則探針 `probeGmail()`（只讀，編輯器手動執行）。解析器對照表 `GMAIL_PARSERS`（純函式，規則有填才讀內文；抓不到標 ⚠️ 待確認、不猜值）；掃完推一則彙總給「啟用＋`notify_gmail`」的群組（0 封不推）。App 用的管理員 API：`gmailView`（規則／郵件列表）、`gmailRuleSet`（新增／編輯／停用規則）、`gmailRunRule`（▶️ 立即執行一條規則，ADR-031：走排程同一條處理路徑 `gmailScanRules_`、共用排程 user lock、近 3／7／30 天或全部歷史；全部歷史由 `gmailScanAllHistory_` 依時間窗切分、一批最多 180 秒、回 `complete`／`next_before` 讓 App 分批續跑，游標不存雲端；跑完只掃這條規則的封存候選列、有處理才推一則手動彙報、不寫 `gmail_last_run`），只限管理者＋`feat_gmail` |
| `scheduler.gs` | 排程總管（ADR-019 D-1／D-2）：整個專案**唯一的時間觸發器** `runScheduler`（每 5 分鐘），依登記表 `schedulerJobs_()` **依序**派工——股票提醒規則（盤中）→ 到期提醒（9 點後第一輪）→ Gmail 控制員（7 點、16 點後）→ `_guide`（6 點後）→ 未驗證彙總（每小時）→ 盤後收盤價（交易日 14～19 點每小時、拿到就停）→ 收藏搜集（每輪）→ 圖書館文字辨識（每 10 分鐘，`runClipOcrJob_`）→ Apify 用量（8 點後第一輪）→ 效能紀錄落地（每 10 分鐘）。「該不該跑」是純函式 `schedulerDue_()`，上次執行存指令碼屬性 `sched_state`；整輪包 user lock（上一輪沒跑完就結束）、用超過 4 分鐘不再開始新工作（下一輪優先）、單一工作失敗／超過 30 秒寫 `logs`、每天第一輪寫一筆心跳。由「初始化」的 `installScheduler_()` 安裝（刪掉所有舊觸發器、只裝它；可重複執行）。要新增排程工作就往登記表加一項 |
| `clips.gs` | 閱讀收藏搜集器（ADR-020 RD-1）。ADR-030 起 LINE 收藏只在**圖書館群組**（開了 `cmd_clips` 的群組；`line-router.gs` 的 `groupClipReply_` 過門後呼叫 `clipLineReply_`，門不過不回、不寫 logs），一對一貼網址只回「📚 收藏請丟到圖書館群組」。原本（ADR-020）是 LINE **一對一**貼 IG 網址（不屬於任何指令的訊息才攔，`clipLineReply_`）→ 只登記一列 `pending`、回「收到 ✅」，不呼叫 Apify；排程總管的 `clips` 工作（`runClipsJob_`，每輪最多 5 篇）合併同一篇 → Apify（啟動＋輪詢、只認代碼配對）→ 圖片並行下載存 Drive `Neil OS/收藏/YYYY-MM/YYYYMMDD_作者_代碼/`（`01.jpg`…＋私人的 `raw.json`、`content.md`（開頭 UTF-8 BOM，RD-HF1）；Reels 另存私人的 `video.mp4`，太大記「影片過大未保存」仍算 done；只有圖片檔開「知道連結可檢視」）→ `done`；失敗重試下一輪／30 分／2 小時，之後 `partial`／`failed`，不推播。PWA：`readMany`／`read` 只回自己的列，寫入只走 `clipRetry`／`clipDelete`（只限擁有者，非擁有者回永久拒絕）。權限 `feat_clips`（「初始化」的 `installClips_` 補欄、只替管理員打勾）。`APIFY_TOKEN` 只讀指令碼屬性、只放 Authorization header。共用的 Apify 呼叫與欄位解析也給 `lab-clip.gs` 用。RD-HF1：「初始化」兩步補救（用 `raw.json` 重產舊 `content.md`、沒影片的 Reels 排回重抓）；總管的 `apifyUsage` 每天讀一次 `GET /v2/users/me/limits`，金額＋近 3 天成功率存指令碼屬性 `clips_usage`，開機帶給管理員（系統設定卡，超過 US$3 或低於 80% 變紅）。ADR-021 PR-E：IG 以外的網址（含 Threads／FB／X）只存連結（`kind`／`status`＝`link`，不抓取、不進排程；同一人同網址不重複）；筆記 `clipNote`（帶 `revision`，鎖內比對，不一致回 `conflict`＋新版）、AI 整理 `clipAi`（沿用 ai.gs 的 `callAi_`，結果另存 `ai_output`，不動 `caption` 與 `note`；`discard` 清空）、PWA 加網址 `clipAdd`。ADR-024 PR-A：📝 文字辨識 `clipOcr`（只限擁有者；圖片依檔名排序、每張一段 `## 01.jpg`，讀不到寫「（無文字）」、單張失敗寫原因，全部失敗才算失敗、舊結果留著；結果另存 `ocr_output`／`ocr_at`；`discard` 清空 `ocr_output`、`ocr_at` 記捨棄時間；外部呼叫記成 `drive_ocr`，一張 3 個請求；一次最多跑約 4 分鐘，沒跑完的張數寫在結果末尾）。ADR-024 PR-B：🤖 AI 辨識 `clipVision`（只限擁有者；用 ai.gs 的 `callAiVision_`＝目前選定的那一家、失敗不換家；最多送 10 張、超過註明；只送 jpeg／png／webp，其餘略過並註明；結果另存 `vision_output`／`vision_provider`／`vision_at`；feature `clip_vision` 照 per-token 記帳）。ADR-024 PR-C：AI 整理 `clipAiPrompt_` 在原文後面依序接「圖片文字（文字辨識）」「圖片內容（AI 辨識）」（有就放），有任一個就改成「圖片只依辨識結果」、都沒有才標「（圖片內容未辨識）」；總長仍受 `CLIP_AI_INPUT_MAX`，截斷順序原文 → AI 辨識 → 文字辨識；只有辨識結果的篇也能整理。2026-11-12：排程總管的 `clipsOcr` 工作（`runClipOcrJob_`，每 10 分鐘、新收的先、最多 3 篇、剩不到 1 分鐘不開新的）替「收齊（done／partial）、有圖、沒刪、`ocr_at` 空白」的篇自動跑 📝 文字辨識——手動跑過或捨棄過（`ocr_at` 有值）的不碰；寫回在鎖內重看 `ocr_at`，途中被手動跑／捨棄以手動為準；整篇失敗不寫、次數記指令碼屬性 `clip_ocr_auto_fails`，同一篇滿 3 次不再自動試（App 照樣能手動按） |
| `modules.gs` | 模組登記表＋總開關（ADR-021 D-9 ①）。`_module_registry` 一模組一列（記帳、分期、股票、任務、提醒、白板、雜記、郵件、圖書館）；`enabled` 關掉＝對所有人、1.0／2.0 都停用，**連資料都碰不到**：有自己一張表的模組接在 `canUse_` 上（PWA 讀寫、LINE、「查/」、排程一處擋住）；提醒（tasks 的 `kind=reminder`）、白板（`board` 欄）、分期（`plan*` 動作與計畫）欄位級擋。被擋的寫入回 `{ error:'forbidden', permanent:true, reason:'module_off', module }`。誰能用仍看 `feat_*`，表上的 `permission` 欄只是登記、程式不讀。讀不到表＝全開；5 分鐘快取，`moduleSet`（只限管理者）改完立刻清。「初始化」的 `ensureModuleRegistry_()` 建表、補缺的列（已關的不會被打開）。排程登記表的 `module` 欄＝模組關掉時那個工作不跑 |
| `widgets.gs` | 2.0 總覽 Widget 的個人設定與天氣（ADR-021 D-8、D-15）。`widget_config` 一人一列（Widget 順序／隱藏／釘選、Apps 常用／隱藏、天氣地點），只走 boot（帶自己那列）與 `widgetConfigSet`（鍵用驗證出來的 line_id，只收認得的值）。天氣：中央氣象署鄉鎮預報 F-D0047（3 天、依縣市一個資料集），授權碼放指令碼屬性 `WEATHER_API`；排程總管 `weather` 工作每小時依縣市抓一次（同縣市只打一次），摘要（概況、高低溫、最高降雨機率、≥50% 帶傘）存指令碼屬性 `weather_cache`，Widget 只讀存好的；換地點當場抓一次。API 失敗（氣象署會間歇擋 Google 的機器）改讀氣象署官方 AWS 鏡像（同一份 F-D0047、不用授權碼），並暫停 API 6 小時（屬性 `weather_api_paused_until`）；兩邊都失敗保留上一份成功的摘要（標 `stale`）、寫 logs，從沒成功過才記 error。欄位照官方說明文件，靠值的欄位名（Temperature／ProbabilityOfPrecipitation／Weather）認因子。編輯器探針 `probeWeather()`（只讀，API 與鏡像各試一次）。財務摘要在 Code.gs（`financeWidget_`）、郵件摘要在 gmail.gs（`mailWidget_`） |
| `search.gs` | 2.0 搜尋（ADR-021 D-5）。`action=search { q }`：關鍵字在雲端比對（空白分開＝全部都要有、不分大小寫），範圍＝任務、提醒、雜記、圖書館（標題／全文／筆記、只存連結比網址）、記帳備註；郵件、股票不納入。只搜自己的列，白板例外（白板關掉就不算）；權限照 `canUseSheet_`（含模組總開關）、已刪除不出現。依模組分組、新的在前、每組最多 20 筆＋總數。按了才跑，不進開機、不輪詢 |
| `lab-clip.gs` | **實驗用探針，不是功能**（RD 收藏搜集器 MVP 階段 0）。只有 `probeClipSources()`：編輯器手動執行，測 Apify 能否拿到 IG 貼文全文＋每一張圖、GAS 能否把圖下載進 Drive 測試資料夾「Neil OS 探針｜收藏 MVP（驗完可整個刪）」、Jina 退路、成本與網址正規化（交棒頁 V1～V7）。不接 LINE、不寫 Sheet、不改任何既有函式。金鑰讀指令碼屬性 `APIFY_TOKEN`（必填）／`JINA_API_KEY`（選填）；選填 `APIFY_ACTOR`、`APIFY_INPUT_FIELD`、`CLIP_PROBE_URLS`（一行一篇：網址\|預期張數\|備註）。grill-me 定案後整支刪掉或改寫。ADR-024 PR-0 另加 `probeClipOcr()`：讀指令碼屬性 `CLIP_OCR_PROBE_ID`（收藏 id 或 Drive 資料夾 id），對那一篇的圖片跑 Drive 文字辨識（共用 `clips.gs` 的 `clipOcrImage_`：`files.copy` 轉 Google 文件＋`ocrLanguage=zh-TW` → `export` 純文字 → 永久刪除暫存），只印每張字數、耗時與暫存是否殘留。ADR-027 PR-0 另加 `probeClipThreads()`：讀指令碼屬性 `CLIP_THREADS_PROBE_URLS`（逗號、全形逗號、頓號或空白分隔，最多 3 篇；LINE 分享的 `/share/` 短網址先用 `followRedirects: false` 讀 Location 轉成 `/@帳號/post/代碼`，並印出 GAS 轉址成不成功），用 Apify `architekture~threads-replies-scraper` 一次抓主文與回覆，只留作者自己的接續串文（`replyType=author_thread`，照 `parentCode` 排順序），下載圖片確認 GAS 拿得到（不存 Drive），印每篇字數、圖片、影片、串文、混入的別人留言、耗時與費用推估，最後一行結論：可行／只能抓主文／不可行 |
| `build-info.gs` | **不在 repo**：CI 部署時產生的發行號（`BUILD_INFO`），LINE 回「沒有這個前綴」時附在最後一行。`npm run pull` 會把它帶回來，已列入 `.gitignore` |

⚠️ **兩個密鑰一律讀指令碼屬性，不可寫回原始碼**（見下）。線上版原本把
`CLOUD_SECRET` 與 LINE userId 白名單寫死在裡面——這個 repo 是公開的，寫死等於
公開，而且 git history 洗不掉。`npm run pull` 後面掛了掃描閘門，CI 也會掃，
就是為了防止哪次 pull 把它們帶回來。

### 🛠️ 部署後只要做一件事：LINE 傳「初始化」（2026-10-08 起）

原則：**部署後要跑的東西都收進「初始化」**，不用進 Apps Script 編輯器。管理者在 LINE 一對一傳「初始化」
（或在編輯器跑 `installAll`，結果一樣），依序執行、逐步回報 ✅／⚠️／❌，一步失敗就停，全部可重複執行：

1. 欄位（ADR-009／014）　2. 記帳分類 `installAdr013`　3. 股票建表　4. 全部排程（先刪同名再建，不會累積）
5. `reviews` 重複列清理（有重複才先備份再刪；沒有就不動）　6. 封存寄信：回報授權狀態、今日額度與收件人

**唯一的例外**是寄信權限的**第一次同意**：Google 規定要部署者本人在編輯器按（見下方「封存寄信」）。
初始化會告訴你授權了沒。其餘留在編輯器的只有 `diagnose*`／`probeStockSources`／`testLinePush` 這類
「LINE 本身壞掉時」才用得到的健檢工具。

### ⚠️ 記帳分類設定：部署後執行一次 `installAdr013`（ADR-013，2026-10-06 起）

分類、細項、對象改由分頁 `_expense_config` 維護（取代前後端各寫死一份的清單）。merge 後在
Apps Script 編輯器選 `installAdr013` 按「執行」一次——**或由管理者在 LINE 傳「初始化」**
（它會跑 `installAdr013` 再跑 `refreshGuide`，逐步回報 ✅／⚠️／❌，一步失敗就停；非管理者會被拒絕）。
`installAdr013` 會（全部可重複執行）：

1. `expenses` 往右補 `subcategory`／`targets`／`plan_id`／`plan_seq` 四欄——**沒跑之前細項與對象寫不進 Sheet**
2. `_expense_config` 不存在就建表寫初版；已存在不覆蓋
3. 把舊的「餐飲」改成「飲食」（只改 category 那一格，寫 logs）

之後直接在 Sheet 上改分類，最多 5 分鐘生效（快取）。改名＝新增一列＋把舊的 `is_active` 取消，
不要改字（舊資料存的是名稱）。設定有問題（細項重複、大類不存在、顏色重複）會標在 `_guide` 的「狀態」欄，
也可以跑 `diagnoseExpenseConfig` 看。設定整張讀不到時記帳**照常**，退回內建初版並寫 logs。

### 分期（ADR-013 D-6～D-8，2026-10-06 起）

PWA 編輯任一筆支出 →「轉成分期」→ 填期數（必填）、頭期款與卡片（選填）→「預覽」→「確認」。
雲端一次做完：寫 `installments` 計畫列、原本那筆軟刪除（並記下 `plan_id`）、預先產生各期
（頭期在原日期；其餘從下個月起每月 1 號、取整數、零頭放最後一期）。各期就是普通的記帳列，
月小計、甜甜圈、「查/」都照舊算。

- 拆期算法只在雲端（`planSchedule_`），PWA 的預覽也是問雲端（`planCreate` 的 `dry_run`）
- `plan_seq` 存成全形斜線「3／12」：半形「3/12」寫進 Sheet 會被轉成 3 月 12 日
- 修改範圍只有三種（D-8）：`planDelete`（全部期數軟刪除、原本那筆恢復）、`planEnd`（今天之後的期數軟刪除）、
  改某一期（一般 upsert，不回寫計畫）。改計畫金額／期數同步到各期、信用卡連動是保留方向，沒有做
- `installments` 只走這三個專用 action，PWA 一般 upsert 寫不進去（`NO_PWA_WRITE`）
- 部署後要先跑過一次「初始化」（`expenses` 才有 `plan_id`／`plan_seq` 欄、`installments` 才有表頭）

### LINE 群組入口（ADR-013 D-13～D-15，2026-10-06 起）

1. 邀 bot 進群組 → `line_groups` 自動多一列**待審**（`is_active` 空白，`cmd_expense`／`cmd_tasks`／`cmd_query` 預設 TRUE）
2. Neil 在 Sheet 上把 `is_active` 打勾 → 群組裡就能 `記帳/…`、`收入/…`、`任務/…`、`查/…`、`分類`
3. 不想開放某類指令就把對應的 `cmd_*` 取消勾選

群組裡的指令過**三道門**：群組啟用（且 `left_at` 空白）→ 群組開放這類指令 → 發話者本人在白名單＋有功能權限。
未註冊的人會收到「私訊我傳 whoami 就能開始」。`whoami` 在所有門之前；`配對`／`驗證裝置`／`初始化` 只限一對一。
**不是指令的訊息一律不回**（家族群組裡大多是聊天）。一對一的行為不變（不看 `line_groups`）。

**圖書館群組（ADR-030）**：`cmd_clips`／`notify_clips` 兩欄新列與既有列都預設關（「初始化」的「圖書館群組」步驟補欄）。圖書館群組那一列勾 `is_active`、`cmd_clips`、`notify_clips` 後：群組丟網址 → 收藏在發話者名下、回「收到 ✅」；打「週報」→ 回最近一期成功週報短版；週五週報通知推這裡（只推管理者的週報）、不推一對一。

- bot 被移出群組（`leave`）→ 寫 `left_at`＝停用；重新邀回沿用原本的設定
- 加入 1 分鐘內就離開 → logs 標 ⚠️「疑似群組已有其他官方帳號」（LINE 一個群組只能有一個官方帳號）
- 這個功能上線前 bot 就已經在的群組：第一次有人下指令時自動補一列待審
- ⚠️ LINE Developers 後台要開著「允許加入群組或多人聊天室」，bot 才邀得進去

**Quick Reply 記帳**：只打 `記帳/金額`（或 `收入/金額`）→ 跳大類按鈕 →（有細項的大類）細項按鈕＋「略過」→ 記下。
無狀態（資料都在按鈕的 postback data 裡）；按鈕一樣過上面的門；同一組按鈕只會記一筆（一次性 nonce，10 分鐘）；
群組裡只有叫出按鈕的那個人按得動。LINE 上限一則 13 顆按鈕，超過時第 13 顆換成「其他」（請打完整格式）。

### ⚠️ 封存寄信：部署後先授權一次（2026-10-01 起）

封存改成用 `MailApp` 把備份寄給管理者，專案因此多了「代表你寄信」的權限範圍。web app 以部署者身份
執行，這個權限要由**部署者本人**在 Apps Script 編輯器同意一次：

1. 編輯器選 `authorizeArchiveMail` → 按「執行」→ 依畫面同意授權
2. 執行記錄印出「✅ 寄信權限已授權」與收件管理者即完成

沒授權之前寄信一定失敗，**而且可能連帶其他請求一起報授權錯誤**（Google 對 web app 的權限檢查以整個專案為單位，
未實測）。所以 merge 後請盡快執行；更保險的做法是 merge 前先在編輯器開一個暫存函式
`function auth(){ MailApp.getRemainingDailyQuota(); }` 執行並授權——授權跟著帳號與專案走，CI 的
`clasp push` 蓋掉這個暫存函式也不影響。

### 指令碼屬性一覽

| 屬性 | 用途 | 沒設定會怎樣 |
|---|---|---|
| ~~`CLOUD_SECRET`~~ | **已退場**（ADR-010 關門，2026-10-01），身份改由裝置 token 證明 | 不再被讀取，可以刪掉 |
| ~~`ALLOWED_USER_IDS`~~ | **已退場**（ADR-008 F-2），白名單改查 `line_users` 分頁 | 不再被讀取，可以刪掉 |
| `LINE_CHANNEL_ACCESS_TOKEN` | LINE 回覆用長期權杖 | 寫入照常，但 bot 不會回話 |
| `GEMINI_API_KEY` | 「查」前綴用 | 只有查詢不能用，其他前綴照常 |
| `GEMINI_MODEL` | 覆寫預設模型 ID（選填） | 用程式內建預設值 |
| ~~`AUTH_MODE`~~ | **已退場**（2026-10-01 直接關門，不留過渡期） | 不再被讀取，可以刪掉 |
| `LINE_OA_ID` | LINE 官方帳號 ID（例如 `@123abcde`），續期畫面的「開啟 LINE 傳送」按鈕用（選填） | 按鈕不出現，只剩「複製指令」 |
| `FUGLE_API_KEY` | 富果行情 API key（股票即時報價，ADR-015） | 報價直接改走證交所 MIS（再不行 GOOGLEFINANCE）；探針略過富果、明講沒測 |

> ⚠️ 這個 repo 會整包發布到 GitHub Pages，此資料夾也會公開。
> **任何權杖、SECRET 一律放 Apps Script 的「指令碼屬性」，不要寫進這裡的檔案。**

## clasp 同步

### ⚠️ 動手前必讀：push 是整包覆蓋

`clasp push` **不是增量合併**——它會把線上專案的檔案集合換成 `apps-script/` 的內容。
`apps-script/` 裡沒有的檔案，線上就會被刪掉。

這件事在本專案特別致命，因為 `line-router.gs` 會呼叫 `handlePwaSync_()`，
而該函式定義在**只存在於線上、尚未鏡像進 repo 的 `Code.gs`** 裡。
一旦在鏡像不完整時 push：

```
Code.gs 被刪 → handlePwaSync_ undefined → PWA 同步與 LINE 路由同時失效
```

所以規則只有一條：**永遠 pull-first**。同一道閘門（`scripts/clasp-preflight.mjs`）
本機與 CI 共用——偵測到 `apps-script/appsscript.json` 不存在就直接擋下，
不讓任何人有機會手滑。

### 首次設定（已完成，2026-09-14；重建或換帳號時才需要重跑）

授權必須本人在瀏覽器點同意，這一步代不了。

```bash
# ① 啟用 API（沒開的話後面每一步都會 403，這是最常見的卡點）
#    https://script.google.com/home/usersettings

# ② 授權（憑證會寫進 ~/.clasprc.json）
npx @google/clasp login

# ③ 把線上專案完整拉到「另一個乾淨資料夾」，切勿覆蓋 repo
mkdir ~/apps-script-baseline && cd ~/apps-script-baseline
npx @google/clasp clone <scriptId>
#    scriptId：Apps Script 編輯器 → 專案設定 → 「指令碼 ID」

# ④ 查出既有部署的 deploymentId（要沿用它，網址才不會變）
npx @google/clasp list-deployments
```

接著設三個 Repository secret
（Repo → Settings → Secrets and variables → Actions）：

| Secret | 內容 | 怎麼取得 |
|---|---|---|
| `CLASPRC_JSON` | `~/.clasprc.json` **整份內容** | `cat ~/.clasprc.json` |
| `SCRIPT_ID` | 只要 scriptId 本身 | Apps Script 編輯器 → 專案設定 → 「指令碼 ID」 |
| `CLASP_DEPLOYMENT_ID` | ④ 查到的**正式部署** id（不是 `@HEAD` 那筆） | `list-deployments` 的輸出 |

`.clasp.json` 由 CI 用 `SCRIPT_ID` 現組（`rootDir` 固定是 `apps-script`）。
整包當 Secret 等於把一個常數也藏起來，反而多一個會過期的東西要維護。

`CLASP_DEPLOYMENT_ID` 沒設時，CI **會推程式碼但不部署**，並把 `list-deployments`
的輸出印在記錄裡讓你直接複製——紅燈不該只是紅燈。

> 🔑 `.clasprc.json` 的 refresh token 等於 Apps Script 專案的鑰匙。
> **只能貼進 GitHub Secrets，絕不可 commit**——這個 repo 是公開的。

最後把 ③ clone 下來的檔案（兩個 `.gs` + `appsscript.json`）**原樣**覆蓋進
`apps-script/`，**檔名一個字都不要改**，看過 diff 後 commit。
檔名就是 clasp 的對應鍵，改名不會報錯，而是在線上生出孤兒檔。

這一筆進 `main` 的瞬間，CI 的 Apps Script job 就不再跳過了。
（實際首次部署：2026-09-14，`Deployed @13`，exec 網址未變。）

### CI 做了什麼（`.github/workflows/deploy.yml`）

| 步驟 | 行為 |
|---|---|
| 鏡像檢查 | `apps-script/appsscript.json` 不在 → 整個 job 跳過（休眠） |
| Secret 防呆 | 三個 Secret 任一為空 → **紅燈 exit 1**，絕不靜默略過 |
| 認證檢查 | clasp 未登入時仍會 exit 0，所以改比對輸出字串，憑證失效就紅燈 |
| preflight | 與本機同一支腳本，同一個判斷只有一份實作 |
| `clasp push --force` | `--force` 只是免掉 CI 沒有 TTY 可回答的互動確認 |
| `clasp deploy -i` | 指定既有 deployment：版本換新、**exec 網址不變** |

認證檔寫在 `$RUNNER_TEMP`、**不在 checkout 目錄裡**——這個 repo 會整包發布到
Pages，token 只要落進工作目錄就等同公開。Apps Script 與 Pages 也刻意分成兩個
job：一邊掛了不會連坐另一邊，密鑰也完全不會進到 Pages 的 artifact。

### ⚠️ deploymentId 為什麼一定要指定

PWA 端的 `CLOUD_URL` 是寫死在 GitHub Secrets、建置時注入 `index.html` 的，
LINE 的 Webhook URL 也指著同一條 exec 網址。

`clasp deploy` **不帶 `-i`** 會建立**新部署**＝**新的 exec 網址**，
於是兩份程式各寫各的，而且**兩邊都不報錯**。所以 CI 在 `CLASP_DEPLOYMENT_ID`
為空時寧可紅燈擋下，也不賭那一把。

### 日常指令（本機只讀，不寫）

| 指令 | 作用 |
|---|---|
| `npm run pull` | 從線上抓下最新版（緊急改動後的回收路徑） |
| `npm run status` | 列出會送出哪些檔案（乾跑） |
| `npm run preflight` | 只跑安全檢查 |
| `npm run deployments` | 列出既有部署與其 deploymentId |
| `npm run whoami` | 確認目前的 clasp 授權身分 |
| `npm run open` | 用瀏覽器開啟 Apps Script 編輯器 |

### 緊急通道仍然保留

真的出事時（LINE 掛了、人在外面），Apps Script 編輯器是唯一能三分鐘內止血的
路徑，所以**不做技術性封鎖**——紀律靠文件，不靠鎖門。代價要記住：

> **緊急改完若沒有 `npm run pull` 回來補 commit，下次 CI 部署會靜默抹掉它。**

回收的步驟：`npm run pull` → `git diff` 確認就是你改的那些 → commit → 推上
`main`。掃描閘門會順便確認你沒有把密鑰一起帶回來。

### 認證檔安全

`clasp login` 的憑證（OAuth refresh token）會寫進家目錄的 `~/.clasprc.json`。
本 repo 的 `.gitignore` 已擋掉 `.clasprc.json` 與 `.clasp.json`——**不要移除這兩條**。
這個 repo 會整包發布到 GitHub Pages，任何進版控的檔案都等同公開。

## 分頁命名規則與 `_guide` 導覽分頁

所有分頁都在同一個試算表裡。每張分頁是做什麼的，登記在 `sheet-guide.gs` 的
`guideRegistry_()`；`refreshGuide()` 依登記表把 `_guide` **整張重新產生**，
每天約 6 點自動跑一次。

- **說明改 repo，不改 Sheet**：`_guide` 上只有「備註」欄會被保留（以分頁名稱對應），
  其他欄位在 Sheet 上改了，下次更新會被蓋回登記表的內容
- **自動偵測落差**：Sheet 上有、登記表沒有 → ⚠️ 未登記；登記表有、Sheet 上沒有 → ⚠️ 找不到分頁
- **只寫表頭與筆數**，不寫任何資料內容；也不做「各分頁最後更新時間」（`SpreadsheetApp` 拿不到，推測只會誤導）
- **PWA 寫不進 `_guide`**：任何 action 都回 `sheet_not_writable`（`Code.gs` 的 `NO_PWA_WRITE`）
- `_guide` 的讀取跟其他分頁一樣要裝置 token（`doGet` 已於 ADR-010 關閉）；它不含資料內容，只有結構與筆數

**命名規則：**

| 類別 | 規則 | 例子 |
|---|---|---|
| 資料 | 直接用名稱 | `tasks`、`expenses` |
| 系統 | 新分頁加底線前綴 | `_guide`（既有的 `logs`、`line_users` **不改名**：前端、LINE 路由、測試全要跟著改，不值得） |
| 功能模組 | 功能前綴＋底線 | `gmail_etag`、`gmail_bills` |

**硬性規定：任何新增分頁的 PR，都必須同時更新 `guideRegistry_()`。** 漏了也不會壞，`_guide` 會標 ⚠️ 未登記。

**排程：** 由排程總管（`scheduler.gs`，ADR-019）每天 6 點後第一輪呼叫 `refreshGuide()`；
LINE 傳「初始化」時也會立刻產生一次。舊的 `installGuideTrigger`／`uninstallGuideTrigger` 已刪除。

## line-router.gs 安裝

1. 既有 `Code.gs` 裡，把 `function doPost(e)` 改名為 `function handlePwaSync_(e)`
   （只改名稱，內容不動）
2. Apps Script 新增檔案，貼上 `line-router.gs` 全文
3. 專案設定 → 指令碼屬性 → `LINE_CHANNEL_ACCESS_TOKEN` = LINE 長期存取權杖
4. Google Sheet 新增 `logs` 分頁，第一列貼上表頭（見下方 schema）
5. 指令碼屬性 → `GEMINI_API_KEY` = Google AI Studio 的 API key（查詢功能用；不設就只是「查」不能用，其他前綴照常）
6. 部署 → 管理部署作業 → 編輯 → 版本選「新版本」→ 部署
   （**網址不變**，PWA 端不需任何改動）
7. LINE Developers → Messaging API → Webhook URL 填 exec 網址、啟用 Webhook、
   **關閉「自動回覆訊息」與「歡迎訊息」**（否則官方罐頭訊息會蓋掉路由的回覆）

## 訊息格式

```
whoami                      → 回覆你自己的 LINE userId（用來填白名單）
                              在群組／多人聊天室裡傳，會多回 groupId／roomId
（bot 被邀進群組時會自動回報 groupId，並在 logs 記一筆「加入群組」）

任務/內容[/優先度]
任務/買牛奶                 → 🟡 M（預設）
任務/報表開發/H             → 🔴 H
任務/整理桌面/l             → 🟢 L（大小寫皆可）
任務/寫 A/B 測試報告        → 內容含斜線不會被切壞

記帳/金額/分類[/備註]
記帳/120/餐飲               → 支出 120
記帳/120/餐飲/星巴克        → 加備註
記帳/80/餐飲/買 A/B 兩份    → 備註含斜線不會被切壞

收入/金額/分類[/備註]
收入/50000/其他/九月薪水    → 同格式，只是 type 記成 income

幫我記/內容                 → 存進雜記（notes），不給分類；之後在 App 雜記按 🏷️ 再分
幫我記/看 A/B 那篇          → 整串都是內容，斜線不切；限一對一（群組不回）；logs 的 source 記「雜記」

查/你想問的問題
查/這個月花多少             → AI 讀近 30 天資料後用自然語言回答
查/我還有什麼沒做完
```

**任務**的解析規則：只有最後一段剛好是 H / M / L 才視為優先度，其餘一律算內容。
所以 `任務/交報告/M/H` 的內容是「交報告/M」、優先度 H。

**記帳／收入**不套這條規則——記帳沒有優先度，`記帳/60/交通/H` 的備註就是字面的「H」。
第三段之後的內容全部算備註（含斜線）。

分類必須是這 7 類其中之一，與 `index.html` 的 `EXPENSE_CATEGORIES` 一致：

```
餐飲、交通、日常用品、家庭、醫療、娛樂、其他
```

打錯字時**一律打回並附上可用清單，不會自動歸進「其他」**（ADR-006 §A）。
被靜靜歸錯類比當場被退回難發現得多，而且月結時對不出來。

## 查詢（`查` 前綴）

讀近 30 天的資料，組成文字上下文丟給 Gemini，用自然語言回答。**唯讀，不寫任何資料列。**

`查` 刻意不進 `ROUTE_TABLE`：路由表處理的是「解析成固定欄位 → 寫入一列」，查詢是「讀取 → 外部 AI → 回覆」，性質不同，混在一起只會讓路由邏輯誰都看不懂。

### 送給 AI 的資料怎麼組

| 類別 | 形式 | 為什麼 |
|---|---|---|
| `expenses` | **分類彙總**，且**本月與近 30 天各一組** | 見下方 |
| `tasks` 未完成 | 逐筆，依優先度排序 | 「還有什麼沒做完」是最常問的 |
| `tasks` 已完成 | 逐筆，最多 5 筆 | 「最近做了什麼」的素材 |
| `reviews` | 逐筆，吃剩餘額度 | 內容長，佔額度 |
| `moods` | 平均分數 + 筆數 | 逐筆沒有意義，趨勢才有 |

**記帳為什麼送彙總而不是逐筆**——這是本功能最重要的一個設計決定：

逐筆一旦被筆數上限截斷，AI 會拿到半個月的資料卻不知道自己拿的是半個月，然後自信地回答「這個月花了 X 元」。那個數字是錯的，而且看起來很像對的。**答錯比答不出來更糟。**

彙總在 Apps Script 端算完再送，總額永遠精確、完整不截斷，也只佔十來行。代價是問不了「上週四那筆 120 是什麼」這種單筆細節——這是已知且接受的取捨。

### 為什麼記帳要給「兩組」期間

**「這個月」不等於「近 30 天」。** 這條踩過一次：只給近 30 天的合計時，使用者問「這個月花多少」，AI 就把近 30 天的數字報出來——那裡面含著上個月下旬的支出，而且跟 App 首頁的「本月支出」對不起來。使用者會拿兩邊對照，然後發現數字不合。

所以彙總同時給兩組，並在規則裡明文禁止混用或相加：

```
▍本月（2026-09-01 ~ 2026-09-10）
▍近 30 天（2026-08-11 ~ 2026-09-10）
```

問法沒指明期間時預設用本月，並要求 AI 在回答中說明。本月的起算日是月曆月 1 號，與前端 `monthKey()` 的定義一字不差——**兩邊對得起來，才是這組數字有用的前提**。

逐筆的區塊（任務、複盤、心情）標題都明寫「近 30 天」，免得被誤當本月。

### 兩個可調參數

```javascript
var QUERY_WINDOW_DAYS = 30;         // 資料窗口
var QUERY_MAX_TOTAL_RECORDS = 30;   // 逐筆部分的總筆數上限（彙總不受此限）
```

**未完成任務刻意不受窗口限制**：未完成是一種持續狀態，不是時點事件。三個月前沒做完的事，今天問「還有什麼沒做完」時仍然算數。窗口只套用在已完成的任務上。

### 模型設定

模型 ID 會隨 Google 改版而變動，所以做成可覆寫：

| 指令碼屬性 | 用途 |
|---|---|
| `GEMINI_API_KEY` | **必填**，Google AI Studio 的 API key |
| `GEMINI_MODEL` | 選填，覆寫程式裡的預設模型；不確定填什麼就跑 `diagnoseGemini` |

> ⚠️ **key 存指令碼屬性，不要進 GitHub。** 這支程式在 Google 伺服器端跑，key 永遠不會出現在瀏覽器。
> 若比照 `CLOUD_SECRET` 走 GitHub Secrets，反而會讓 key 出現在部署後的頁面原始碼裡——那是為「前端必須拿得到」才付的代價，這裡沒有這個必要。

### 輸出上限與「回一半」

`GEMINI_MAX_OUTPUT_TOKENS = 2048`，給得比實際需要寬很多，這是刻意的。

Gemini 2.5／3 系列的 **thinking tokens 也計入 `maxOutputTokens`**，而思考往往吃掉數百個。上限抓太緊時，模型會在還沒寫完答案就撞到天花板，使用者收到半截話。我們只要 5 行回覆，2048 綽綽有餘，多出來的額度是留給思考的。

更重要的是**截斷不再是靜默的**：程式會檢查 `finishReason`。

| 情況 | 行為 |
|---|---|
| 有文字 + `MAX_TOKENS` | 照樣送出，但附上「⚠️ 回應太長被截斷了」，`logs` 標記為「已回覆（被截斷）」 |
| 沒文字 + `MAX_TOKENS` | 走失敗路徑，原因記為「回應被 token 上限截斷且無內容」（與單純的「回應沒有內容」區分） |

半截答案仍比沒答案有用，但**悄悄把截斷的內容當成完整答案送出去，是這裡最不該犯的錯**。

### 失敗時的行為

對外一律回「AI 暫時無法回應，請稍後再試」，**但對內留完整證據**：`console.log` 記 HTTP 狀態碼與 Google 回傳的原文，`logs` 的 `detail` 欄同步留一份。

沒有這些，「額度用完」「模型名稱過期」「key 是別的專案的」從外面看起來全都是同一種安靜的失敗。

唯一的例外是 `GEMINI_API_KEY` 根本沒設：那回的是「AI 查詢還沒設定完成（缺 GEMINI_API_KEY）」，因為那不是暫時性問題，講清楚才知道要去哪裡修。

## logs 分頁

任務／記帳／收入／查詢四種前綴，**每次交易無論成功失敗都寫一列**。
認不得的前綴（打錯字、閒聊、貼到的網址）刻意不寫——logs 是拿來回頭查
「我那筆到底記到哪去了」的，灌進雜訊等於自廢武功。

| 欄位 | 說明 |
|---|---|
| `id` | `Date.now()` |
| `ts` | 建立時間（Date 物件，供時間篩選） |
| `source` | `任務`／`記帳`／`收入`／`查詢`（注意：查詢的**前綴**是「查」，但 source 寫「查詢」——前端 LOG 頁的篩選鈕認的是後者） |
| `status` | `成功`／`失敗` |
| `input` | 使用者原始 LINE 訊息文字 |
| `result` | 簡短結果摘要（成功：寫入內容一句話；失敗：失敗原因一句話） |
| `detail` | 詳細資訊，選填（如完整錯誤堆疊、API 狀態碼） |
| `target_row` | 成功寫入時對應 `tasks`／`expenses` 的實際列號；失敗或查詢類留空 |
| `user_id` | LINE userId |

寫 log 整支包在 try/catch 裡，**失敗只記 console、絕不拋出**。
log 是事後回頭查的東西，不是交易本身：`logs` 分頁沒建、表頭被改壞、寫入超時，
任何一種都不該讓一筆已經成功的記帳變成失敗，也不該害使用者收不到回覆。

代價是「log 沒出現」在外面看起來什麼事都沒發生——這正是 `diagnoseLogSheet`
存在的理由（見下方除錯）。

> **已知假設邊界**：`target_row` 取 `sheet.getLastRow()`，多筆並發寫同一張表時
> 理論上有競態風險。以目前單人使用、LINE webhook 序列處理的情況不會發生，暫不加鎖。

列數上限本輪不處理（未來票：超過 500 列自動修剪）。

## 之後要加新分頁

只在 `ROUTE_TABLE` 加一筆，其他邏輯不用動。每筆的欄位：

```javascript
'心情': {
  sheetName: 'moods',
  usage: '心情/1到5[/備註]',
  parse: parseMood_,      // 回 { 欄位... }，不合法時回 { error: '給使用者看的訊息' }
  build: buildMoodRow_,   // 回 { 欄位名: 值 }
  format: formatMoodSuccess_,  // 成功時回給 LINE 的訊息
  summary: summarizeMood_      // 成功時寫進 logs 的 result 摘要（一句話）
}
```

寫入是依 Sheet **實際表頭列**對位，欄序沒有寫死，之後調欄位順序不必回頭改程式。
log 由 `routeLineMessage_` 統一寫，新分頁不必自己處理。

## 白名單（`line_users` 分頁，ADR-008）

PWA 同步與 LINE Bot **共用同一張表、同一道閘門**（`Code.gs` 的 `writeGate_`）。
同一批人、同一個 `line_id`，維護兩份名單遲早會有一邊忘了改。

新增一個人（**建議走自行註冊，不必手動貼 userId**）：

1. 請他在 LINE 傳 `whoami`，bot 會回他的 userId
2. 請他把 ID 整串貼回來：`Line_ID/U1234abcd…` → 名單上自動出現一列**待審**資料
3. 你在 App 首頁的「成員與權限」點開他，按「✅ 可寫入」放行
4. 需要哪些功能就勾哪幾個 `feat_*`（**空白 = 不開放**，核准不會自動開功能）
5. 不需要重新部署；其他裝置最多等 5 分鐘（快取 TTL），你自己這端即時生效

也可以直接在 Sheet 上手動加一列，欄位如下表。兩條路寫的是同一張表。

> ⚠️ **名單空的時候，第一個用 `Line_ID` 註冊的人直接啟用為管理者、功能全開。**
> 沒有這個例外沒人能核准第一個人。部署後請立刻註冊，別把這個空窗留著。
> 分頁不存在時，註冊會自動建表並寫入完整表頭（只寫表頭，不放行任何人）。

欄位：

| 欄位 | 說明 |
|---|---|
| `line_id` | LINE userId，鍵值。`whoami` 取得，或由 `Line_ID` 註冊自動填入 |
| `display_name` | PWA 的「選身份」畫面顯示的稱呼 |
| `is_active` | **這欄本身就是白名單**。不是 TRUE 就拒絕寫入。**留白 = 待審**（剛註冊、沒被看過），**`FALSE` = 核准過又關掉**；對閘門一樣是擋，差別只在管理頁的標籤 |
| `is_admin` | 能在 PWA 首頁看到「成員與權限」卡，勾選他人的白名單與功能權限 |
| `feat_expense` / `feat_tasks` / `feat_review` / `feat_notes` / `feat_mood` / `feat_log` | 功能矩陣。**只控制 PWA 導覽顯不顯示，不影響 LINE 寫入** |
| `created_at` / `updated_at` | 加入時間／最後異動時間 |

> ⚠️ **語意已改為 fail-closed**：改版前「`ALLOWED_USER_IDS` 沒設 = 不限制任何人」，
> 現在「白名單查不到 = 拒絕」。`line_users` 還沒建好之前，LINE 這端會全部擋下來。
> 這是刻意的——一出狀況就自動變回全開的門，跟沒有門是同一件事。

`whoami` 刻意排在白名單檢查之前——它是取得 ID 的來源，也是填錯時把自己
鎖在門外的救援途徑。它只回傳發話者自己的 ID，問不到別人的。

> ⚠️ 不要填 `/v2/bot/info` 回傳的 userId，那是 bot 自己的，填了等於放行 bot、
> 擋掉自己。

被擋下來的每一次都會寫一列 `logs`（`source` 是「同步」，`input` 開頭會標
`LINE` 或 `PWA`），`detail` 帶 `code=`，可以直接對應：

| code | 意思 | 怎麼修 |
|---|---|---|
| `whitelist_unavailable` | 分頁不見了／沒有 `line_id` 欄／讀取丟例外 | 跑 `diagnoseLineUsers()` 看它實際讀到什麼 |
| `whitelist_empty` | 表在、讀得到，但沒有任何一列 `is_active` | 去勾 `is_active` |
| `missing_line_id` | 寫入沒帶 `line_id` | PWA 還沒選身份，或跑的是舊版快取頁面 |
| `not_on_whitelist` | 這個 id 不在表上 | 請他傳 `Line_ID/<自己的userId>` 註冊，或手動加一列 |
| `inactive` | 在表上但被停用 | 勾回 `is_active` |

## 除錯

健檢函式都**不需要重新部署**：編輯器上方的函式下拉選單選它 → 按「執行」→
看「執行記錄」。編輯器執行的是「目前存檔的程式碼」，網頁應用程式服務的是
「已部署的版本」，兩者分開，所以可以在不動部署的情況下直接問。

### `diagnoseLineToken` — LINE 有寫進 Sheet 但沒回訊息時

| 記錄顯示 | 意思 |
|---|---|
| 找不到指令碼屬性 | 屬性沒設成功，或名稱拼錯（注意大小寫） |
| HTTP 401 | 權杖無效——多半誤貼了 Channel secret，或複製不完整 |
| HTTP 200 | 權杖沒問題，去檢查官方帳號的「回應設定」（回應模式要是「聊天機器人」、自動回應關閉、Webhook 開啟） |

正常運作時，每次 LINE 訊息的執行記錄都會留下 `LINE 回覆成功`；
失敗則會留下 `LINE 回覆失敗 HTTP <code>` 與 LINE 回傳的原文。

### `diagnoseLogSheet` — 記帳成功了，但 logs 分頁沒東西時

檢查 `logs` 分頁存不存在、表頭有沒有缺欄位、目前幾列。
因為寫 log 的失敗是**刻意被吞掉**的，這支就是把那個安靜的失敗叫出來講話。

### 註冊被退回時

| 回覆 | 意思 |
|---|---|
| 「這串 ID 不是你的」 | 貼上的 userId 與發話者不符。只能註冊自己——重傳 `whoami` 拿自己的 |
| 「取不到你的 userId」 | 訊息來自群組。要在跟 bot 的一對一聊天室裡傳 |
| 「你已經註冊過了，還在等核准」 | 已經有一列待審資料，重傳不會再建一列。等管理者放行 |
| 「名單暫時讀不到」 | `line_users` 讀取失敗，跑 `diagnoseLineUsers()` 看原因 |

不符的註冊嘗試會寫進 `logs`（`source` 是「註冊」），LOG 頁的篩選鈕看得到。

### `diagnoseLineUsers` — 寫入被擋、或想確認名單讀得到時

印出 `line_users` 實際被讀成什麼：啟用中幾人、每個人開了哪些功能、誰是管理者。
會先清掉快取再讀，所以剛改完表就跑得出新結果。讀不到時會直接說是哪一種失敗
（分頁不存在／沒有 `line_id` 欄／讀取丟例外），對得上 `logs` 裡的 `code=`。

### `diagnoseGemini` — 查詢一直回「AI 暫時無法回應」時

直接問 Google 兩件事：這把 key 有效嗎、這把 key 現在能用哪些模型。

模型 ID 會隨 Google 改版而變動，而查詢失敗時使用者只看得到統一的那句話。這支把清單列出來，**不用猜**——若目前設定的模型不在清單裡，它會直接說「這個模型不存在，查詢一定會失敗」並告訴你怎麼換。

換模型只要改指令碼屬性 `GEMINI_MODEL`，不必改程式碼、也不必重新部署。

> **一律用 `console.log`，不要用 `Logger.log`。**
> 編輯器手動執行時兩者都看得到，但 **webhook 觸發的執行只看得到 `console.log`**——
> `Logger.log` 的輸出不會出現在「執行項目」裡，等於白寫。

## 已知限制

- **無法驗證 LINE 官方簽章**：Apps Script 的 `doPost` 讀不到 HTTP Header。
  exec 網址一旦外流，任何人都能往 Sheet 寫入。
  防線是 `line_users` 白名單——第一次傳訊息後，到 Apps Script
  「執行項目」找 `LINE userId: Uxxxx`，或直接請對方傳 `whoami`，填進分頁即可鎖定。
- **`line_users` 的寫入權限只到「能不能寫」這一層**：後端不驗「能不能寫 `line_users`」，
  所以任何一個白名單內的人，繞過前端就能改權限表。這在「家庭成員、彼此熟識、非公開」
  的前提下是刻意接受的取捨（ADR-008 D-4／E-2）；前提一變，這裡是第一個要補的地方。
- **`logs` 是單向寫入，PWA 不可回推**：前端存檔是整包 `replaceAll`。
  若 LOG 頁面把 logs 讀進 `state` 又跟著推回雲端，Apps Script 寫的記錄會被整包洗掉。
  logs 一律**唯讀、即時抓、不進 `state`、不進 `pushAllToCloud`**。
