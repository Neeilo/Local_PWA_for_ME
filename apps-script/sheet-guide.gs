/**
 * _guide 導覽分頁：試算表裡每張分頁是做什麼的（2026-09-23 交棒票，Neil 拍板選項 1）
 *
 * 說明寫在這個檔案的登記表裡，Sheet 上的 _guide 是「產生出來的結果」——
 * refreshGuide() 每次都依登記表整張重寫。理由跟 CI 部署同一條：GitHub 是唯一
 * 真相，說明如果只活在 Sheet 上，改了程式沒人會記得回去改它。
 *
 * 只有「備註」欄會被保留（以分頁名稱對應，不是列號），讓 Neil 還是能在手機上
 * 隨手記。其他欄位在 Sheet 上改了，下次更新就會被蓋回登記表的內容。
 *
 * 分頁命名規則見 apps-script/README.md。新增分頁的 PR 要同時更新下面的登記表；
 * 漏了也不會壞，_guide 會標 ⚠️ 未登記。
 */

/** 類別的排序。未登記的分頁沒有類別，一律排在最後 */
var GUIDE_CATEGORIES = ['資料', '系統', '功能模組'];

/**
 * 登記表。寫成函式而不是頂層陣列：GUIDE_SHEET 定義在 Code.gs，而 Apps Script
 * 各檔案頂層程式碼的執行順序跟檔案順序走——這個檔案若先載入，頂層陣列裡的
 * GUIDE_SHEET 會是 undefined，而且不會報錯。放進函式就是呼叫當下才讀，跟順序無關。
 */
function guideRegistry_() {
  return [
    { sheet: 'tasks', category: '資料', purpose: '待辦與提醒（kind＝todo／reminder，空白當待辦；含到期日、週期、提醒旗標；origin_chat＝在哪個群組交代的，提醒推回那裡）',
      writers: 'PWA、LINE「任務/」「提醒/」與日期／重複按鈕、到期檢查（寫 notified；提醒翻頁改 due_date、過期 30 天的單次提醒設 del）；origin_chat 只有 LINE 寫', readers: 'PWA、「查/」、到期檢查',
      key: 'id', adr: '004、009、014' },
    { sheet: 'expenses', category: '資料', purpose: '收支記帳（大類＋細項＋對象）',
      writers: 'PWA、LINE「記帳/」「收入/」', readers: 'PWA、「查/」',
      key: 'id', adr: '004、006、013' },
    { sheet: INSTALLMENTS_SHEET, category: '資料', purpose: '分期計畫（各期本身是 expenses 裡帶 plan_id 的列）',
      writers: 'PWA「轉成分期」「結束計畫」「刪除計畫」（只走專用 action，不收一般 upsert）', readers: 'PWA（boot／輪詢帶回）',
      key: 'plan_id', adr: '013' },
    { sheet: 'reviews', category: '資料', purpose: '每日複盤（ADR-018 退場：介面已移除，資料保留）',
      writers: '（已停用）', readers: '（已停用；封存流程仍會處理已刪除的列）',
      key: 'review_date＋line_id', adr: '008、018' },
    { sheet: 'moods', category: '資料', purpose: '心情紀錄（ADR-018 退場：介面已移除，資料保留）',
      writers: '（已停用）', readers: '（已停用；封存流程仍會處理已刪除的列）',
      key: 'id', adr: '018' },
    { sheet: SELF_NOTES_SHEET, category: '資料', purpose: '給自己的一段話（一人一列，只有本人讀得到）',
      writers: 'PWA 首頁（只走 selfNoteSet）', readers: 'PWA 開機（boot 只帶自己那一列；PWA 一般讀寫碰不到）',
      key: 'line_id', adr: '018' },
    { sheet: CLIPS_SHEET, category: '資料', purpose: 'IG 與 Threads 收藏，一篇一列（全文、Drive 資料夾與圖片檔 ID；status＝pending／done／partial／failed，只存連結的 kind／status＝link；Threads 的 kind＝threads，caption＝主文＋作者串文（「── 串文 i／N ──」分段），done 列的 error 可能是說明「串文可能不完整」，ADR-027；category＝圖書館分類（單選、存名稱，清單在 _clip_categories，ADR-023 D-7）；read_status＝空白＝未讀／reading＝閱讀中／read＝已讀（2.0 開閱讀頁未讀→閱讀中，手動可改，ADR-025）、last_read_at＝最後開啟時間，ADR-021 D-13；note／note_revision／note_updated_at＝筆記、ai_output／ai_provider／ai_at＝AI 整理，ADR-021 D-10／D-11；ocr_output／ocr_at＝📝 文字辨識（每張圖一段；排程每 10 分鐘自動替 ocr_at 空白的篇跑，捨棄＝清 ocr_output、ocr_at 記捨棄時間）、vision_output／vision_provider／vision_at＝🤖 AI 辨識，ADR-024 D-4；report_verdict（recommend／normal／skip）／report_reason／report_id／report_at＝圖書館週報的 AI 判斷，只留最新一次，ADR-028）',
      writers: 'LINE 一對一貼網址（IG 登記 pending、其他只存連結）、排程總管 clips 工作（抓取、存 Drive、重試、合併）、PWA clipRetry／clipDelete／clipRead／clipReadState／clipNote／clipAi／clipAdd／clipCategory／clipOcr／clipVision（只限擁有者）',
      readers: 'PWA（只回自己的列）', key: 'id', adr: '020' },
    { sheet: 'notes', category: '資料', purpose: '雜記（[類別] 內容；類別可空白，之後在 App 按 🏷️ 補）',
      writers: 'PWA（新增、刪除、🏷️ 事後分類）、LINE「幫我記/」（一對一；群組只限部署端指定、且本人在 App 綁定的唯一群組＋唯一本人＋cmd_memo，不帶類別、text 欄純文字、事件鍵寫在 src_event 欄）', readers: 'PWA、「查/」、搜尋',
      key: 'id', adr: '' },
    { sheet: WIDGET_CONFIG_SHEET, category: '資料', purpose: '2.0 總覽的個人設定，一人一列：Widget 順序／隱藏／釘選、Apps 常用／隱藏、天氣地點（縣市＋鄉鎮）、首頁股票 pin（stock_pins，最多 4 檔，ADR-023）',
      writers: 'PWA 2.0（只走 widgetConfigSet，只能改自己那列）；「初始化」建表', readers: 'PWA 開機（boot 只帶自己那列）、天氣排程（彙整要抓哪些地點）',
      key: 'line_id', adr: '021' },
    { sheet: MODULE_REGISTRY_SHEET, category: '系統', purpose: '模組登記表＋總開關（enabled：關掉＝所有人、1.0／2.0 都停用，連資料都碰不到）；permission 只是登記給人看，誰能用看 line_users 的 feat_*',
      writers: '「初始化」補預設列；管理者 App 改總開關（只走 moduleSet）', readers: 'GAS 各讀寫出口、PWA 開機（boot 帶回，PWA 一般讀寫碰不到）',
      key: 'module_id', adr: '021' },
    { sheet: 'logs', category: '系統', purpose: 'LINE 與系統的交易記錄，唯讀',
      writers: '只有 GAS', readers: '設定頁 ▸ 管理 ▸ LOG（只限管理員）',
      key: 'id', adr: '006、014' },
    { sheet: 'line_users', category: '系統', purpose: '白名單＋功能權限矩陣＋email（管理者收封存備份信）＋member（股票持有者對應的家人）',
      writers: '註冊指令、管理頁', readers: 'GAS 閘門、PWA',
      key: 'line_id', adr: '008' },
    { sheet: LINE_GROUPS_SHEET, category: '系統', purpose: 'bot 加入過的 LINE 群組：啟用（is_active）、開放哪些指令（cmd_*）、到期提醒推不推群組（notify_due，預設關）；圖書館群組收不收網址與「週報」（cmd_clips，預設關）、週報推不推（notify_clips，預設關）；群組「幫我記/」（cmd_memo，預設關；App 群組設定按開＝本人綁定這個群組，一次只能一個）',
      writers: 'GAS（join／leave 事件、群組第一次下指令）；管理員在 App 系統設定或 Sheet 上開關', readers: '只有 GAS（PWA 一般讀寫碰不到）',
      key: 'group_id', adr: '013、014、030' },
    { sheet: LINE_DEVICES_SHEET, category: '系統', purpose: '已配對的裝置（token 只存雜湊）',
      writers: 'PWA 配對、LINE「驗證裝置」、管理頁撤銷（皆由 GAS 寫）', readers: '只有 GAS（PWA 不可讀）',
      key: 'device_id', adr: '010' },
    { sheet: PERFORMANCE_SHEET, category: '系統', purpose: '每次請求的耗時（不存 token、不存資料內容）；含排程（schedule）、切區（zone）、未驗證請求每小時彙總（unauth／hourly）；ui＝PWA 1.0／2.0（v1／v2，LINE 與排程留空）',
      writers: '只有 GAS（PWA 請求回應前寫、LINE 回覆後寫、排程每次執行、每小時彙總）', readers: '設定頁 ▸ 管理 ▸ 效能紀錄（雲端算好摘要，PWA 不可讀原始列）',
      key: 'id', adr: '012、014' },
    { sheet: EXPENSE_CONFIG_SHEET, category: '系統', purpose: '記帳的大類、細項、對象（改名＝新增一列＋停用舊的）',
      writers: 'Neil 在 Sheet 上改（PWA 不可寫）；不存在時 GAS 自動建表寫初版', readers: 'GAS（boot 送前端、LINE 記帳、「查/」）',
      key: 'kind＋name', adr: '013' },
    { sheet: CLIP_CATEGORIES_SHEET, category: '系統', purpose: '圖書館分類清單（名稱、圖示、排序、啟用）。停用的不出現在按鈕，已歸類的篇照樣顯示原名',
      writers: '「初始化」第一次建表寫初始 6 個分類；之後 Neil 直接在 Sheet 上改', readers: 'PWA（readMany 讀 clips 時附帶整理好的清單）、clipCategory 檢查分類是否啟用',
      key: 'name', adr: '023' },
    { sheet: CLIP_REPORTS_SHEET, category: '資料', purpose: '圖書館週報，一期一列（擁有者、type＝scheduled 排程／manual 手動預覽、week＝那個週五、期間起訖、AI 供應商、status＝ok／failed＋error、recommended／skippable＝JSON 清單 [id, group, reason]、summary＝數字總覽 JSON、used_focus）。各篇的判斷另寫在 clips 的 report_* 欄，ADR-028',
      writers: '排程總管 clipReport（每週五 19:00 後）、PWA「📊 立即產生」（clipReportRun）；PWA 一般寫入不可寫', readers: 'PWA（clipReport，只回本人的）',
      key: 'id', adr: '028' },
    { sheet: STOCK_TRADES_SHEET, category: '資料', purpose: '股票與黃金交易（symbol 大寫；qty 股票＝股數、GOLD＝公克；owner＝家人名單裡的持有者）',
      writers: 'PWA（後端強制持有者、擋賣超）、LINE「買/」「賣/」', readers: 'PWA（有 feat_stock 看全家）、LINE「股/」',
      key: 'id', adr: '015' },
    { sheet: STOCK_WATCH_SHEET, category: '資料', purpose: '全家共用的自選股（啟用中最多 15 檔）',
      writers: 'PWA（只有管理者）', readers: 'PWA（有 feat_stock）',
      key: 'symbol', adr: '015' },
    { sheet: STOCK_RULES_SHEET, category: '資料', purpose: '股票提醒規則（type＋params JSON；個人的，line_id＝建立者）',
      writers: 'PWA（只能改自己的）；last_fired_at 只有 checkStockRules 排程寫', readers: 'PWA（只看自己的）、checkStockRules（每 5 分鐘，盤中）',
      key: 'id', adr: '015' },
    { sheet: STOCK_DAILY_SHEET, category: '系統', purpose: '每日收盤價（只存自選＋有持股的代號），非交易時段的報價來源',
      writers: 'fetchStockDaily 排程（交易日 14～19 點每小時，拿到當天收盤就停；證交所＋櫃買 OpenAPI）', readers: '只有 GAS（報價層，非交易時段）',
      key: 'date＋symbol', adr: '015' },
    { sheet: STOCK_CONFIG_SHEET, category: '系統', purpose: '00631L 再平衡設定：標的、持有者、現金、目標、門檻',
      writers: '管理者（App 股票 ▸ 設定，stockConfigSet）；初始化寫初版', readers: '只有管理者（readMany 附帶的 rebalance／config）',
      key: 'key', adr: '015' },
    { sheet: STOCK_GF_SHEET, category: '系統', purpose: 'GOOGLEFINANCE 備援報價的公式暫存（每次用到整張重寫）',
      writers: '只有 GAS（報價層第三順位）', readers: '只有 GAS',
      key: 'symbol', adr: '015' },
    { sheet: GMAIL_RULES_SHEET, category: '功能模組', purpose: 'Gmail 控制員的認信規則（寄件者＋主旨關鍵字 → 信種、標籤、存不存附件、推不推、用哪個解析器）。' +
        'ADR-026 加 inbox_action（keep 留在收件匣／archive 封存；空白或打錯＝keep）與 bucket（pay 要付錢的／fyi 知道就好／news 電子報；空白＝依信種）',
      writers: 'Neil 在 Sheet 或 App（郵件頁 ⚙️ 信件規則）改；初始化建表頭、只填空白的 bucket／inbox_action', readers: 'GAS 控制員、探針 probeGmail、App 的管理員',
      key: 'rule_id', adr: '016、026' },
    { sheet: GMAIL_LOG_SHEET, category: '功能模組', purpose: 'Gmail 控制員處理過的信，一封一列（不存卡號、不存內文）；msg_id 是去重的依據。status 是解析狀態。' +
        'ADR-026 加 bucket、requested_inbox_action（寫入當下的規則快照）、inbox_action_status（kept／dry_run 預演／archived／skipped／failed；空白＝舊列，永不封存）、inbox_action_at、inbox_action_note（原因，不含主旨內文）',
      writers: 'runGmailController 排程（每天約 7 點、16 點；去向三欄由同一輪的「掃一遍」寫）；管理者在 App 按 ▶️ 立即執行一條規則（gmailRunRule，同一條處理路徑，接著只掃這條規則的去向三欄，ADR-031）', readers: 'GAS、App 的管理員（郵件列表、整理報告、首頁 Widget）',
      key: 'msg_id', adr: '016、026、031' },
    { sheet: API_REGISTRY_SHEET, category: '功能模組', purpose: 'API 價目表與免費額度（改價＝新增一列帶 effective_from，舊列不改；AI 單價由「重新查價」帶入）',
      writers: '初始化（補還沒登記的 api_id＋model）、Neil 在 Sheet 上改；PWA 讀寫都擋', readers: 'callApi_ 查當下單價、排程收尾算額度百分比',
      key: 'api_id＋model＋effective_from', adr: '022' },
    { sheet: API_USAGE_SHEET, category: '功能模組', purpose: 'AI 呼叫一次一列：model、功能、token、當下單價、費用（priced=N＝當時查不到單價）',
      writers: '只有排程 apiFlush（呼叫當下只排隊）', readers: 'GAS（月結估算；PR-C 起用量與成本卡）',
      key: 'request_id', adr: '022' },
    { sheet: API_DAILY_SHEET, category: '功能模組', purpose: '計次型 API 每天一列：呼叫次數、被擋（429）次數、額度與用量百分比；gas_urlfetch＝所有外部呼叫',
      writers: '只有排程 apiFlush（台北跨日後寫前一天）', readers: 'GAS（PR-C 起額度提醒、用量與成本卡）',
      key: 'date＋api_id', adr: '022' },
    { sheet: API_MONTHLY_SHEET, category: '功能模組', purpose: '每月每個 API 的估算費用（USD）；actual_amount 留給 Neil 對帳，有填才算差額',
      writers: '排程 apiFlush（只更新 est_cost_usd）、Neil（actual_amount／actual_currency／note）', readers: 'GAS（PR-C 起用量與成本卡）',
      key: 'month＋api_id', adr: '022' },
    { sheet: 'ETC_Data', category: '功能模組', purpose: '舊 Gmail 分析程式留下的 eTag 紀錄——歷史（凍結），不再寫入、不搬移（ADR-016）',
      writers: '沒有（程式已遺失）', readers: 'Neil',
      key: '', adr: '016' },
    { sheet: GUIDE_SHEET, category: '系統', purpose: '本導覽表',
      writers: '只有 refreshGuide()', readers: 'Neil',
      key: '分頁名稱', adr: '' }
  ];
}

var GUIDE_HEADERS = ['分頁', '類別', '用途', '誰寫入', '誰讀取', '主鍵', '相關 ADR', '欄位', '筆數', '狀態', '備註'];
var GUIDE_NOTE_HEADER = '備註';
var GUIDE_HEADER_ROW = 2;        // 第 1 列是說明，第 2 列才是表頭
var GUIDE_STATUS_OK = '✅ 正常';
var GUIDE_STATUS_UNREGISTERED = '⚠️ 未登記';
var GUIDE_STATUS_MISSING = '⚠️ 找不到分頁';

var GUIDE_REFRESH_FUNCTION = 'refreshGuide';
var GUIDE_REFRESH_HOUR = 6;      // 在 07:00 的到期檢查之前，早上打開就是新的

/**
 * 依登記表重新產生整張 _guide。可重複執行：不存在就建，存在就整張重寫。
 *
 * ⚠️ 不做「各分頁最後更新時間」：SpreadsheetApp 拿不到單一分頁的修改時間，
 * 用 created_at 推測又不準（有些表沒這欄、更新資料不會改它），寫了反而誤導。
 * 也不寫任何資料內容，只寫表頭與筆數。
 */
function refreshGuide() {
  var started = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var guide = ss.getSheetByName(GUIDE_SHEET) || ss.insertSheet(GUIDE_SHEET);
  var rows = guideRows_(ss, guideNotes_(guide));

  var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  var banner = '本分頁由 refreshGuide() 自動產生（最後更新：' + stamp + '）。' +
    '要改說明請改 repo 的 apps-script/sheet-guide.gs，只有「備註」欄會被保留。';

  guide.clearContents();
  guide.getRange(1, 1, 1, 1).setValues([[banner]]);
  guide.getRange(GUIDE_HEADER_ROW, 1, 1 + rows.length, GUIDE_HEADERS.length)
    .setValues([GUIDE_HEADERS].concat(rows));

  console.log('✅ _guide 已更新：' + rows.length + ' 張分頁');
  // 每次執行都留紀錄（ADR-014 D-16），跟到期檢查同一套：排程有沒有在跑，看 logs 就知道
  logCleanup_('_guide 更新', rows.length + ' 張分頁', '');
  recordSchedulePerf_('guideRefresh', rows.length, Date.now() - started);
  return { sheets: rows.length };
}

/**
 * 導覽表的每一列（依 GUIDE_HEADERS 的欄序）。refreshGuide 寫進 Sheet、首頁「系統設定」的
 * 導覽分頁現算現給，兩邊共用這一份——不然 App 上看到的說明會跟 Sheet 上的漂移。
 */
function guideRows_(ss, notes) {
  var actual = {};
  ss.getSheets().forEach(function (s) { actual[s.getName()] = s; });

  var registry = guideRegistry_();
  var rows = [];
  var registered = {};
  GUIDE_CATEGORIES.forEach(function (category) {
    registry.forEach(function (entry) {
      if (entry.category !== category) return;
      registered[entry.sheet] = true;
      rows.push(guideRow_(entry.sheet, entry, actual[entry.sheet], notes));
    });
  });
  Object.keys(actual).forEach(function (name) {
    if (!registered[name]) rows.push(guideRow_(name, null, actual[name], notes));
  });
  return rows;
}

/** 一張分頁在 _guide 裡的那一列 */
function guideRow_(name, entry, sheet, notes) {
  var e = entry || {};
  var fields = '';
  var count = '';
  var status = entry ? GUIDE_STATUS_OK : GUIDE_STATUS_UNREGISTERED;

  if (name === GUIDE_SHEET) {
    // _guide 的第 1 列是說明不是表頭，用 sheetHeaders_ 讀會讀到那句話
    fields = GUIDE_HEADERS.join('、');
  } else if (sheet) {
    fields = sheetHeaders_(sheet).filter(function (h) { return h; }).join('、');
    count = Math.max(sheet.getLastRow() - 1, 0);
    // 分類設定的自檢（ADR-013 交棒票 1-1）：細項重複、大類不存在、顏色重複…寫在狀態欄
    if (name === EXPENSE_CONFIG_SHEET) {
      var warnings = readExpenseConfig_().warnings || [];
      if (warnings.length) status = '⚠️ ' + warnings.join('；');
    }
  } else {
    status = GUIDE_STATUS_MISSING;
  }

  return [name, e.category || '', e.purpose || '', e.writers || '', e.readers || '',
          e.key || '', e.adr || '', fields, count, status, notes[name] || ''];
}

/**
 * 讀出舊的備註：{ 分頁名稱: 備註 }。以名稱對應而不是列號——分頁一多一少，
 * 列號就位移，用列號對會把備註貼到別的分頁身上。
 */
function guideNotes_(guide) {
  var notes = {};
  var lastRow = guide.getLastRow();
  var lastCol = guide.getLastColumn();
  if (lastRow <= GUIDE_HEADER_ROW || lastCol === 0) return notes;

  var values = guide.getRange(GUIDE_HEADER_ROW, 1, lastRow - GUIDE_HEADER_ROW + 1, lastCol).getValues();
  var headers = values[0].map(function (h) { return String(h).trim(); });
  var nameCol = headers.indexOf(GUIDE_HEADERS[0]);
  var noteCol = headers.indexOf(GUIDE_NOTE_HEADER);
  if (nameCol === -1 || noteCol === -1) return notes;

  values.slice(1).forEach(function (row) {
    var name = String(row[nameCol]).trim();
    var note = row[noteCol];
    if (name && note !== '' && note != null) notes[name] = note;
  });
  return notes;
}

