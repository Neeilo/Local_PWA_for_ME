/**
 * Neil OS — LINE 快速輸入路由（Apps Script 端）
 * ---------------------------------------------------------------------------
 * 這是「加掛」檔，不是完整的 Code.gs。既有的 PWA 同步邏輯完全不動。
 *
 * 【安裝步驟】
 *  1. 在既有 Code.gs 裡，把原本的  function doPost(e)  改名為  function handlePwaSync_(e)
 *     （只改函式名稱，內容一個字都不用動）
 *  2. 新增一個檔案，把本檔全部貼進去
 *  3. 專案設定 → 指令碼屬性 → 新增 LINE_CHANNEL_ACCESS_TOKEN = <LINE 的長期存取權杖>
 *  4. 重新部署（部署 → 管理部署作業 → 編輯 → 版本選「新版本」→ 部署）
 *     ※ 網址不會變，PWA 端不需要改任何東西
 *
 * 【訊息格式】
 *    任務/買牛奶                  → 優先度預設 M
 *    任務/報表開發/H              → 優先度 H
 *    任務/寫 A/B 測試報告         → 內容含「/」也不會被切壞（見 parseMessage_）
 *    記帳/120/飲食                → 支出 120，大類飲食（未細分）
 *    記帳/120/外食/午餐           → 只打細項也行，自動推回大類：飲食＞外食，備註午餐
 *    記帳/120/飲食/外食/午餐      → 同上（第 4 段剛好是該大類的細項才算細項）
 *    收入/50000/其他/九月薪水     → 同格式，只是 type 記成 income
 *    記帳/120                     → 跳大類按鈕（Quick Reply）→ 細項按鈕 → 記下（ADR-013 T6）
 *    分類                         → 回傳整張分類表（大類、細項、對象）
 *    （群組裡同樣的指令要過三道門，見檔尾「群組入口」；不是指令的訊息不回）
 *
 * 【設計約束】
 *  - 純規則式字串切分，不接 AI 判讀（ADR-006：查詢型 AI 為獨立分支，不走 ROUTE_TABLE）
 *  - 與 PWA 同步共用同一部署網址，只多一個判斷分支
 *  - id 用 Date.now()，與 index.html 全站慣例一致（不可用 UUID，
 *    否則 taskFromCloud / expenseFromCloud 的 Number(r.id)||Date.now()
 *    會讓 UUID 轉成 NaN，每次啟動都重複塞一筆）
 *  - 欄位順序以 Sheet 實際表頭列為準，不寫死欄序，日後調欄位不用改這裡
 *  - 四種前綴（任務／記帳／收入／查詢）每次交易無論成敗都寫一列 logs（ADR-006 §D）
 */

var LINE_REPLY_ENDPOINT = 'https://api.line.me/v2/bot/message/reply';

/** 主動推播端點（ADR-009 §四 C5）。與 reply 同一把權杖、同一套權限範圍 */
var LINE_PUSH_ENDPOINT = 'https://api.line.me/v2/bot/message/push';

/** 交易記錄分頁。表頭：id | ts | source | status | input | result | detail | target_row | user_id */
var LOG_SHEET_NAME = 'logs';

/* ========================================================================== */
/* 查詢 MVP 設定（ADR-006 §B）                                                 */
/* ========================================================================== */

/**
 * 「查」前綴刻意不進 ROUTE_TABLE。
 * 路由表處理的是「解析成固定欄位 → 寫入一列」，查詢是「讀取 → 外部 AI → 回覆」，
 * 兩者的性質不同，混在一起只會讓路由邏輯變得誰都看不懂。
 */
var QUERY_PREFIX = '查';
var QUERY_USAGE = '查/你想問的問題';
/**
 * logs 的 source 欄寫「查詢」，不是前綴「查」。
 * 任務／記帳／收入 的前綴剛好等於來源名，只有這個不是——
 * 寫成「查」的話，前端 LOG 頁那顆「查詢」篩選鈕永遠篩不到東西（ADR-006 §D 的欄位定義）。
 */
var QUERY_LOG_SOURCE = '查詢';

/** 資料窗口與逐筆上限，皆為可調參數（ADR-006 §B） */
var QUERY_WINDOW_DAYS = 30;
var QUERY_MAX_TOTAL_RECORDS = 30;
/** 雜記獨立額度（ADR-018 B-1）：不跟任務搶那 30 筆；問題帶 [類別] 時只放那一類、上限 50、不受 30 天窗口 */
var QUERY_NOTES_MAX = 20;
var QUERY_NOTES_CATEGORY_MAX = 50;
/** 提醒也進「查/」（B-1）：今天起未來 30 天內到期的 */
var QUERY_REMINDER_DAYS = 30;

/** 回覆行數上限（寫進提示詞）。ADR-013 D-5：兩層彙總之後先不改，抽成常數方便之後調 */
var QUERY_REPLY_LINES = 5;

/**
 * Gemini 模型與端點。
 *
 * 模型 ID 會隨 Google 改版而變動，所以可用指令碼屬性 GEMINI_MODEL 覆寫，
 * 不必回頭改這支程式。不確定目前有哪些可用時，跑 diagnoseGemini —— 
 * 它會直接問 Google「這把 key 能用哪些模型」，比猜可靠。
 */
var GEMINI_MODEL_DEFAULT = 'gemini-3.5-flash-lite';   // ADR-017 D-6：預設輕量級（與 ai.gs 的 AI_MODELS 第一個相同）
var GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// ADR-017 起失敗訊息帶供應商名：「Claude 暫時無法回應，請稍後再試」（D-4）
var AI_FAIL_REPLY_SUFFIX = '暫時無法回應，請稍後再試';

/**
 * 輸出上限刻意給得寬。
 *
 * Gemini 2.5／3 系列的「thinking tokens」也計入 maxOutputTokens，而思考往往吃掉數百個 ——
 * 上限抓太緊時，模型會在還沒寫完答案就撞到天花板，使用者收到半截話。
 * 我們只要 5 行回覆，2048 綽綽有餘，多出來的額度是留給思考的，不是留給廢話的。
 */
var GEMINI_MAX_OUTPUT_TOKENS = 2048;

/**
 * 白名單改查 line_users 分頁（ADR-008 F-2），不再讀指令碼屬性 ALLOWED_USER_IDS。
 *
 * 同一批人、同一個 line_id，沒道理維護兩份名單——PWA 那邊查 Sheet、LINE 這邊查
 * 指令碼屬性，遲早會有一邊忘了改。實作共用 Code.gs 的 writeGate_（同一個 Apps
 * Script 專案共用全域範圍），連 fail-closed 的判斷與 logs 的寫法都是同一份。
 *
 * ⚠️ 語意變了，明講：改版前「屬性沒設＝不限制任何人」，現在「白名單查不到＝拒絕」
 *    （ADR-008 F-1 fail-closed）。line_users 還沒建好之前，LINE 這端會全部擋下來，
 *    這是刻意的——一出狀況就自動變回全開的門，跟沒有門是同一件事。
 *    卡住時：在編輯器直接跑 diagnoseLineUsers() 看它到底讀到什麼。
 *
 * ⚠️ Apps Script 的 doPost 讀不到 HTTP Header，驗不了 LINE 官方簽章，
 *    所以 exec 網址一旦外流，任何人都能往你的 Sheet 寫東西。白名單是唯一的防線。
 *
 * 讀 Sheet 比讀指令碼屬性慢，而 LINE webhook 有回覆時限——所以 D-3 的 CacheService
 * 快取（TTL 5 分鐘）對這一端尤其關鍵，不是可有可無的最佳化。
 *
 * 舊的 ALLOWED_USER_IDS 指令碼屬性自此不再被讀取，確認新路徑正常後可以刪掉。
 */

/**
 * 記帳分類改讀 _expense_config（ADR-013 D-3，Code.gs 的 expenseConfig_），不再寫死一份。
 *
 * 不在清單內時一律打回並提示可用清單，不自動 fallback 成「其他」（ADR-006 §A）——
 * 打錯字被靜靜歸進「其他」，比當場被退回難發現得多，而且事後對不出來。
 */
var CATEGORY_COMMAND = '分類';

/**
 * 「初始化」：管理者在 LINE 上跑部署後的安裝步驟（欄位、記帳分類、所有排程），
 * 不必打開 Apps Script 編輯器。每一步都可重複執行，已做過的不會重做。
 * 編輯器裡對應的總入口是 installAll()。
 */
var INIT_COMMAND = '初始化';
var INIT_LOCK_MS = 10000;

/**
 * 路由表。要新增分頁時只加一筆，不需動其他邏輯。
 *  sheetName   : 目標分頁名稱
 *  usage       : 前綴用錯時回覆的提示文字
 *  parse       : 把「前綴/」之後的字串拆成欄位物件；不合法時回 { error: '給使用者看的訊息' }
 *  build       : 把解析結果轉成 { 欄位名: 值 }
 *  format      : 成功時回給 LINE 的訊息
 *  summary     : 成功時寫進 logs 的 result 摘要（一句話）
 *  expenseType : 僅記帳/收入使用，決定 expenses.type 欄的值
 *  logSource   : logs 的 source 欄（選填，預設＝前綴）。「幫我記」寫「雜記」，App 的 LOG 頁「雜記」鈕才篩得到
 *
 * 記帳與收入共用 buildExpenseRow_ / parseExpense_，差別只在 expenseType。
 */
var ROUTE_TABLE = {
  '任務': {
    sheetName: 'tasks',
    usage: '任務/內容[/H或M或L]',
    parse: parseMessage_,
    build: buildTaskRow_,
    format: formatTaskSuccess_,
    summary: summarizeTask_
  },
  // ADR-018 A-4：提醒跟任務同一張表（kind=reminder），建好接著問日期、再問重複
  '提醒': {
    sheetName: 'tasks',
    usage: '提醒/內容',
    taskKind: 'reminder',
    parse: parseReminder_,
    build: buildTaskRow_,
    format: formatReminderSuccess_,
    summary: summarizeReminder_
  },
  '記帳': {
    sheetName: 'expenses',
    usage: '記帳/金額/分類[/備註]',
    expenseType: 'expense',
    parse: parseExpense_,
    build: buildExpenseRow_,
    format: formatExpenseSuccess_,
    summary: summarizeExpense_
  },
  '收入': {
    sheetName: 'expenses',
    usage: '收入/金額/分類[/備註]',
    expenseType: 'income',
    parse: parseExpense_,
    build: buildExpenseRow_,
    format: formatExpenseSuccess_,
    summary: summarizeExpense_
  },
  // Neil 2026-11-12：LINE 隨手記一筆雜記，不給分類（之後進 App 用 🏷️ 分）。整串都是內容，含「/」也不切
  '幫我記': {
    sheetName: 'notes',
    usage: '幫我記/內容',
    logSource: '雜記',
    parse: parseNote_,
    build: buildNoteRow_,
    format: formatNoteSuccess_,
    summary: summarizeNote_
  }
};

/**
 * 自行註冊的前綴（ADR-008 Part F 延伸）。
 *
 * 大小寫不拘：這串是要人手打的，`Line_ID` / `line_id` / `LINE_ID` 都該收。
 * 格式 `Line_ID/<自己的 userId>`——userId 從 `whoami` 取得後整串貼回來。
 *
 * 為什麼要人再貼一次自己的 ID：webhook 本來就帶著發話者的 userId，程式其實
 * 不需要這個參數。但它把「註冊」變成一個要先去查、再確認的動作，而不是打錯字
 * 就會誤觸的單字。bot 會比對貼進來的 ID 與發話者本人是否相同，不同一律退回——
 * 沒有這道比對，任何人都能替別人送出註冊。
 */
var REGISTER_PREFIX = 'line_id';
var REGISTER_USAGE = 'Line_ID/你的userId（先傳 whoami 取得）';

/** 股票前綴（ADR-015 T3）。處理在 stock.gs 的 handleStockCommand_；群組一律不收（groupCommandOf_） */
var STOCK_PREFIXES = { '買': 'buy', '賣': 'sell', '股': 'quote' };
var STOCK_TRADE_USAGE = '買/代號/數量/價格[/持有者]（黃金：買/GOLD/公克/每公克價格）';
var STOCK_QUOTE_USAGE = '股/代號';

var PRIORITIES = ['H', 'M', 'L'];
var DEFAULT_PRIORITY = 'M';

/* ========================================================================== */
/* 入口                                                                        */
/* ========================================================================== */

/**
 * 統一入口：依 payload 形狀分流。
 *  - 含 events 陣列 → LINE Webhook
 *  - 其餘           → 原本的 PWA 同步（handlePwaSync_）
 */
function doPost(e) {
  var body = null;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    // 解析不了就交給原邏輯處理，維持既有錯誤回應行為
    return handlePwaSync_(e);
  }

  if (body && Object.prototype.toString.call(body.events) === '[object Array]') {
    return handleLineWebhook_(body);
  }
  return handlePwaSync_(e);
}

/**
 * LINE Webhook 處理。
 * 無論內部成敗，一律回 200 —— LINE 收到非 2xx 會重送，重送會造成重複寫入。
 */
function handleLineWebhook_(body) {
  try {
    var events = body.events || [];
    for (var i = 0; i < events.length; i++) {
      runLineEvent_(events[i]);
    }
  } catch (err) {
    console.log('LINE webhook 例外：' + err);
  }
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 一個事件的外框（2026-10-06 效能調整）：
 *  1. logs 先排隊（LINE_LOG_QUEUE），**回覆送出之後**才一次寫進 logs 分頁——
 *     LINE 的回覆在呼叫回覆 API 的當下就送到手機，不必等程式跑完；
 *     以前每筆記帳要先寫完 logs（讀表頭＋新增一列）才回覆，使用者白等
 *  2. 記一列效能紀錄（action＝line＋事件型別，reply_ms＝使用者等了多久）
 * ⚠️ 已知取捨（Neil 2026-10-06 同意）：回覆之後 GAS 若剛好中斷，logs 可能少一筆；
 *    資料列本身是在回覆之前就寫好的，不受影響。
 */
var LINE_LOG_QUEUE = null;
var LINE_REPLIED_AT = null;
var LINE_PERF = null;          // 這個事件的分段計時（stages）；目前只有「查/」會記（ADR-017）
function runLineEvent_(event) {
  var started = Date.now();
  LINE_LOG_QUEUE = [];
  LINE_REPLIED_AT = null;
  LINE_PERF = {};
  try {
    handleLineEvent_(event);
  } finally {
    var queued = LINE_LOG_QUEUE;
    LINE_LOG_QUEUE = null;
    flushLineLogs_(queued);
    var type = event && event.type ? String(event.type) : '';
    if (/^(message|postback)$/.test(type)) {
      recordLinePerf_('line' + type.charAt(0).toUpperCase() + type.slice(1),
        (event.source && event.source.userId) || '', Date.now() - started,
        LINE_REPLIED_AT === null ? null : LINE_REPLIED_AT - started, LINE_PERF && LINE_PERF.stages);
    }
    LINE_PERF = null;
  }
}

/** 排隊的 logs 一次寫完：表頭只讀一次、整批一個 setValues（以前一筆 log 就要讀一次表頭） */
function flushLineLogs_(queued) {
  if (!queued || !queued.length) return;
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOG_SHEET_NAME);
    if (!sheet) throw new Error('找不到分頁「' + LOG_SHEET_NAME + '」');
    var headers = sheetHeaders_(sheet);
    if (!headers.length) throw new Error('分頁「' + LOG_SHEET_NAME + '」沒有表頭列');
    var rows = queued.map(function (rec) {
      return headers.map(function (h) { return Object.prototype.hasOwnProperty.call(rec, h) ? rec[h] : ''; });
    });
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
  } catch (err) {
    console.log('寫 logs 失敗（主流程不受影響）：' + err + '｜' + JSON.stringify(queued).slice(0, 500));
  }
}

function handleLineEvent_(event) {
  if (!event) return;

  // bot 被邀進群組／多人聊天室：記下 ID 並在群組裡回報。
  // 之後要「依群組開不同功能」或「推播到群組」，第一步都是知道那個群組的 ID——
  // 靠人手動去翻 webhook 記錄不實際，被邀進去的當下就是唯一不費力的時機。
  if (event.type === 'join') {
    handleJoin_(event);
    return;
  }
  // bot 被踢出／離開群組（ADR-013 D-15）
  if (event.type === 'leave') {
    handleLeave_(event);
    return;
  }
  // Quick Reply 按鈕（ADR-013 D-11／T6）：資料全在 postback data 裡，無狀態
  if (event.type === 'postback') {
    handlePostback_(event);
    return;
  }

  if (event.type !== 'message') return;
  if (!event.message || event.message.type !== 'text') return;

  var userId = (event.source && event.source.userId) || '';
  console.log('LINE userId: ' + userId);

  var text = String(event.message.text || '').trim();

  // whoami 刻意排在白名單檢查之前：它就是用來取得要填進 line_users 的值，
  // 也是萬一填錯、把自己擋在門外時唯一的救援途徑。回傳的只有發話者自己的 ID
  // 與「這則訊息所在的聊天室」ID——後者在群組裡本來就人人可問，放在白名單前面
  // 不會擴大攻擊面。
  if (text.toLowerCase() === 'whoami') {
    lineReply_(event.replyToken, whoamiMessage_(event.source));
    return;
  }

  // 註冊跟 whoami 一樣，必須排在白名單檢查**之前**——還沒進名單的人才需要註冊，
  // 排在閘門後面等於「要先有權限才能申請權限」，這個功能就永遠用不到。
  // 它唯一會寫的是 line_users 的一列待審資料（is_active 留白），不放行任何寫入。
  var slash = text.indexOf('/');
  var maybePrefix = (slash === -1 ? text : text.slice(0, slash)).trim().toLowerCase();
  if (maybePrefix === REGISTER_PREFIX) {
    var arg = slash === -1 ? '' : text.slice(slash + 1).trim();
    lineReply_(event.replyToken, handleRegister_(arg, userId, text));
    return;
  }

  // 群組「幫我記/」（NL-1216-GROUP-MEMO）：排在一般群組門之前，含網址也不會被圖書館收走。
  // 只有簽章驗證過＋指定群組＋指定擁有者才寫；其餘一律不回、不寫，跟改版前一樣
  if (isGroupSource_(event.source) && isGroupMemoCommand_(text)) {
    var memoReply = groupMemoReply_(event, text);
    if (memoReply !== null) lineReply_(event.replyToken, memoReply);
    return;
  }

  // 群組／多人聊天室走自己的三道門（ADR-013 D-13）；一對一的行為完全不變
  if (isGroupSource_(event.source)) {
    var groupReply = groupMessageReply_(text, event.source, userId);
    if (groupReply !== null) lineReply_(event.replyToken, groupReply);
    return;
  }

  // 與 PWA 同步共用同一道閘門、同一張表（ADR-008 F-2）
  var gate = writeGate_(userId, 'LINE ' + firstLine_(text));
  if (!gate.allowed) {
    lineReply_(event.replyToken, lineDeniedMessage_(gate.error));
    return;
  }

  // 「✏️ 自己輸入」到期日的 5 分鐘等待（ADR-014 D-21）：這句是日期就收下；是指令就取消等待照常處理
  var waited = taskDateWaitReply_(text, event.source, userId);
  if (waited !== null) {
    lineReply_(event.replyToken, waited);
    return;
  }

  // 裝置配對與續期（ADR-010）。排在閘門**之後**：只有 active 成員拿得到配對碼，
  // 那張碼就是「這個人本人在 LINE 上」的證明，放在閘門前面等於誰都能領鑰匙。
  var deviceReply = handleDeviceCommand_(text, event.source, userId);
  if (deviceReply !== null) {
    lineReply_(event.replyToken, deviceReply);
    return;
  }

  var reply = routeLineMessage_(text, userId, '');
  lineReply_(event.replyToken, reply);
}

/* ========================================================================== */
/* 裝置配對與續期（ADR-010 流程 A／C 的 LINE 端）                                */
/* ========================================================================== */

var PAIR_COMMAND = '配對';
var RENEW_COMMAND = '驗證裝置';
var RENEW_USAGE = '驗證裝置 123456（碼在 App 畫面上）';

/**
 * 「配對」與「驗證裝置 碼」。不是這兩個指令就回 null，交給一般路由。
 *
 * ⚠️ 只接受一對一聊天（source.type === 'user'）。ADR 沒寫明、但不擋就會出事：
 * 在群組裡傳「配對」，bot 回的碼全群都看得到，誰先輸入誰就拿到這個人的鑰匙。
 * 續期碼也一樣擋——續期的意義是「本人在自己的 LINE 上確認」，群組不是那個地方。
 *
 * 無論成敗都寫 logs（source「配對」），前端 LOG 頁有同名的篩選鈕。
 */
function handleDeviceCommand_(rawText, source, userId) {
  var text = String(rawText || '').trim();
  var isPair = text === PAIR_COMMAND;
  var isRenew = text.indexOf(RENEW_COMMAND) === 0;
  if (!isPair && !isRenew) return null;

  if (!source || source.type !== 'user') {
    logTransaction_(DEVICE_LOG_SOURCE, '失敗', text, '不在一對一聊天室，拒絕',
      '來源：' + ((source && source.type) || '(不明)'), '', userId);
    return '這個指令只能在跟 bot 的一對一聊天室傳。\n在群組裡傳的話，碼會被全群看到。';
  }

  if (isPair) {
    var issued = issuePairCode_(userId);
    if (!issued.ok) {
      logTransaction_(DEVICE_LOG_SOURCE, '失敗', text, '配對碼產生失敗', 'reason=' + issued.reason, '', userId);
      return '暫時沒辦法產生配對碼，請稍後再試。';
    }
    logTransaction_(DEVICE_LOG_SOURCE, '成功', text, '已發配對碼', '', '', userId);
    return '🔑 配對碼：' + issued.code + '\n' +
      (PAIR_CODE_TTL / 60) + ' 分鐘內到 App 輸入，只能用一次。\n' +
      '不要把這個碼給別人——拿到碼的人就能用你的身份登入。';
  }

  var code = text.slice(RENEW_COMMAND.length).trim();
  if (!/^\d{6}$/.test(code)) {
    logTransaction_(DEVICE_LOG_SOURCE, '失敗', text, '續期碼格式不對', '', '', userId);
    return '格式：' + RENEW_USAGE;
  }

  var res = confirmRenewCode_(code, userId);
  if (!res.ok) {
    logTransaction_(DEVICE_LOG_SOURCE, '失敗', text, '續期被拒絕', 'reason=' + res.reason, '', userId);
    return renewDeniedMessage_(res.reason);
  }
  logTransaction_(DEVICE_LOG_SOURCE, '成功', text, '已續期：' + res.device.device_label,
    'device_id=' + res.device.device_id, '', userId);
  return '✅ 已續期：' + res.device.device_label + '\nApp 會在幾秒內自己回到畫面。';
}

function renewDeniedMessage_(reason) {
  if (reason === 'not_owner') return '這個碼不是你的裝置，沒辦法幫你續期。';
  if (reason === 'revoked') return '這台裝置已被撤銷，不能續期。\n請在 App 上重新配對。';
  if (reason === 'invalid_code') {
    return '這個碼不對或已過期（' + (PAIR_CODE_TTL / 60) + ' 分鐘）。\n請在 App 上重新產生一個。';
  }
  return '暫時沒辦法續期，請稍後再試。';
}

/* ========================================================================== */
/* 訊息來源：一對一／群組／多人聊天室                                              */
/* ========================================================================== */

var SOURCE_LABELS = { user: '一對一聊天', group: '群組', room: '多人聊天室' };
var JOIN_LOG_SOURCE = '加入群組';

/** 聊天室本身的 ID：群組回 groupId、多人聊天室回 roomId，一對一沒有這一層 */
function chatIdOf_(source) {
  if (!source) return '';
  if (source.type === 'group') return source.groupId || '';
  if (source.type === 'room') return source.roomId || '';
  return '';
}

/**
 * whoami 的回覆。純函式，方便測。
 *
 * 一對一聊天維持原本的格式一字不改：註冊流程教人「先傳 whoami，再把 ID 整串
 * 貼回來」，格式一變，照舊說明操作的人就會貼錯東西。
 *
 * 群組裡取不到 userId 時要講清楚是「這個裝置沒給」而不是「群組一律沒有」——
 * LINE 只保證手機版會附上發話者的 userId，電腦版可能沒有。測的就是這件事。
 */
function whoamiMessage_(source) {
  var src = source || {};
  var userId = src.userId || '';
  var type = src.type || '';

  if (type !== 'group' && type !== 'room') {
    return '你的 userId：\n' + (userId || '(取不到，訊息可能來自群組)');
  }

  var idLabel = type === 'group' ? 'groupId' : 'roomId';
  return [
    '來源：' + SOURCE_LABELS[type] + '（' + type + '）',
    idLabel + '：\n' + (chatIdOf_(src) || '(取不到)'),
    '你的 userId：\n' + (userId || '(取不到，可能是從電腦版 LINE 發的，請改用手機再試一次)')
  ].join('\n');
}

/**
 * join 事件：寫一列 logs，並在群組裡回報 ID。
 * join 事件沒有發話者，所以 logs 的 user_id 留白。
 */
function handleJoin_(event) {
  var src = event.source || {};
  var type = src.type || '';
  var chatId = chatIdOf_(src);
  console.log('LINE join: ' + type + ' ' + chatId);

  logTransaction_(JOIN_LOG_SOURCE, chatId ? '成功' : '失敗',
    type + '/' + (chatId || '(沒有 ID)'),
    chatId ? ('已加入' + (SOURCE_LABELS[type] || type)) : 'join 事件沒有帶聊天室 ID',
    chatId, '', '');

  if (chatId) {
    try {
      registerGroup_(src, chatId);
    } catch (err) {
      console.log('記錄群組失敗：' + err);
      logTransaction_(JOIN_LOG_SOURCE, '失敗', type + '/' + chatId, '寫入 ' + LINE_GROUPS_SHEET + ' 失敗', String(err), '', '');
    }
    lineReply_(event.replyToken,
      '👋 已加入' + (SOURCE_LABELS[type] || '') + '\n' +
      (type === 'group' ? 'groupId' : 'roomId') + '：\n' + chatId + '\n' +
      '要在這裡用 Neil OS，請管理者到 ' + LINE_GROUPS_SHEET + ' 分頁把這個群組的 is_active 打勾。');
  }
}

/* ========================================================================== */
/* 路由                                                                        */
/* ========================================================================== */

/**
 * 規則式路由：查表 → 解析 → 寫入 → 寫 log → 回傳給使用者的訊息字串。
 * 找不到前綴時回覆支援清單，絕不靜默失敗。
 *
 * 認得的前綴無論成敗都會留下一列 logs；認不得的前綴（打錯字、閒聊、貼到的網址）
 * 刻意不寫——logs 是拿來回頭查「我那筆記到哪去了」的，灌進雜訊等於自廢武功。
 */
function routeLineMessage_(rawText, userId, chatId) {
  var text = String(rawText || '').trim();
  if (!text) return supportedPrefixesMessage_();
  // ?／指令（ADR-018 B-3）：一對一走這裡；群組在 groupMessageReply_ 先攔下（要看群組開了哪些）
  if (isHelpCommand_(text)) return handleHelpCommand_(userId);

  var slash = text.indexOf('/');
  var prefix = (slash === -1 ? text : text.slice(0, slash)).trim();

  // 查詢在查表之前攔下：它不寫任何欄位，走不了下面「解析→build→appendRow」那條路
  if (prefix === QUERY_PREFIX) {
    if (slash === -1) {
      logTransaction_(QUERY_LOG_SOURCE, '失敗', text, '缺少問題內容', '', '', userId);
      return '「' + QUERY_PREFIX + '」後面要接問題喔。\n格式：' + QUERY_USAGE;
    }
    return handleQuery_(text.slice(slash + 1).trim(), text, userId);
  }

  // 「分類」：唯讀，回傳整張分類表（ADR-013 D-11）。權限照記帳
  if (text === CATEGORY_COMMAND) return handleCategoryCommand_(text, userId);
  // 「週報」（ADR-030 D-5）：群組回最近一期成功週報；一對一指路到圖書館群組
  if (text === CLIP_REPORT_COMMAND) {
    var reportReply = chatId ? clipReportReply_(text, userId) : clipDmHint_(userId, CLIP_REPORT_DM_HINT);
    if (reportReply !== null) return reportReply;
    return supportedPrefixesMessage_() + '\n' + versionLine_();
  }
  if (text === INIT_COMMAND) return handleInitCommand_(text, userId);

  // 股票（ADR-015 T3）：不走查表那條路——持有者、賣超、代號有效都要另外判斷
  if (slash !== -1 && Object.prototype.hasOwnProperty.call(STOCK_PREFIXES, prefix)) {
    return handleStockCommand_(prefix, text.slice(slash + 1), text, userId);
  }

  var route = ROUTE_TABLE[prefix];

  if (!route) {
    // 不屬於任何指令的訊息才看有沒有網址。ADR-030 D-1、D-2（修訂 ADR-020 B-1）：一對一不再收藏，
    // 有 feat_clips 的人丟網址只回一句指路，不登記、不寫 logs。群組的收藏在 groupMessageReply_ 先攔下
    if (!chatId && clipFoundIn_(text).length) {
      var clipHint = clipDmHint_(userId, CLIP_DM_HINT);
      if (clipHint !== null) return clipHint;
    }
    return supportedPrefixesMessage_() + '\n' + versionLine_();
  }

  var logSrc = route.logSource || prefix;
  // 模組總開關（ADR-021）先講：關掉的模組不是「沒權限」，叫人去開權限只會白跑一趟
  var offModule = sheetModuleOff_(route.sheetName) || (route.taskKind === 'reminder' && !moduleOn_('reminders') ? 'reminders' : '');
  if (offModule) {
    logTransaction_(logSrc, '失敗', text, '「' + moduleName_(offModule) + '」模組已停用', 'code=module_off｜' + offModule, '', userId);
    return moduleOffText_(offModule);
  }
  // 功能權限（ADR-012 D-3）：跟 PWA 同一張對照表、同一個 canUse_
  var feature = FEATURE_BY_SHEET[route.sheetName];
  if (!canUse_(lineUserById_(userId), feature)) {
    var label = FEATURE_LABEL[feature] || feature;
    logTransaction_(logSrc, '失敗', text, '沒有「' + label + '」功能的權限', 'code=forbidden｜' + feature, '', userId);
    return '你沒有「' + label + '」功能的權限。\n需要的話請管理者到 App 的「成員與權限」打開。';
  }
  if (slash === -1) {
    var missing = '「' + prefix + '」後面要接內容喔。\n格式：' + route.usage;
    logTransaction_(logSrc, '失敗', text, '缺少內容', '', '', userId);
    return missing;
  }

  var parsed = route.parse(text.slice(slash + 1), route);
  if (parsed.error) {
    logTransaction_(logSrc, '失敗', text, firstLine_(parsed.error), '', '', userId);
    return parsed.error;
  }

  // 「記帳/金額」沒給分類：跳大類按鈕（ADR-013 T6），不是打回錯誤
  if (parsed.needCategory) return quickCategoryPrompt_(prefix, parsed.amount, userId);

  return recordRoute_(prefix, route, parsed, userId, text, chatId);
}

/**
 * 解析好的一筆寫進分頁、寫 logs、回成功訊息。打字記帳與 Quick Reply 按鈕共用這一份。
 * chatId：群組／多人聊天室的 ID（一對一是空字串）。只有任務會記下來（ADR-014 D-17）。
 */
function recordRoute_(prefix, route, parsed, userId, text, chatId) {
  try {
    var record = route.build(parsed, route);
    // 資料歸屬（ADR-008 C-1）。蓋在這裡而不是各 build 函式裡：路由表每新增一個
    // 前綴都會自動帶上，不必記得補。分頁還沒加 line_id 欄時，appendToSheet_ 是
    // 依實際表頭對位的，這個鍵會被安靜忽略——不會因此寫壞任何一列。
    record.line_id = userId || '';
    // 在哪個群組交代的，到期提醒就推回哪裡（ADR-014 D-17）。白板與這個無關
    if (route.sheetName === 'tasks') record.origin_chat = chatId || '';
    var rowNumber = appendToSheet_(route.sheetName, record);
    logTransaction_(route.logSource || prefix, '成功', text, route.summary(parsed, route), '', rowNumber, userId);
    // 任務建好再問到期日（ADR-014 D-20）：不按也沒關係，任務已經在了
    if (route.sheetName === 'tasks') return taskDatePrompt_(route.format(parsed, route), record.id, userId, record.kind === 'reminder');
    return route.format(parsed, route);
  } catch (err) {
    console.log('寫入失敗：' + err);
    logTransaction_(route.logSource || prefix, '失敗', text, '寫入失敗', String(err && err.stack || err), '', userId);
    return '寫入失敗了：' + err.message;
  }
}

/**
 * 「分類」關鍵字。跟記帳同一個權限（feat_expense）；不寫任何資料列，logs 記在「查詢」底下——
 * 它是查東西，不是記帳，放進「記帳」篩選鈕只會混淆「我那筆帳記到哪去了」。
 */
function handleCategoryCommand_(text, userId) {
  if (!canUse_(lineUserById_(userId), FEATURE_BY_SHEET.expenses)) {
    var label = FEATURE_LABEL[FEATURE_BY_SHEET.expenses];
    logTransaction_(QUERY_LOG_SOURCE, '失敗', text, '沒有「' + label + '」功能的權限', 'code=forbidden｜feat_expense', '', userId);
    return '你沒有「' + label + '」功能的權限。\n需要的話請管理者到 App 的「成員與權限」打開。';
  }
  var cfg = expenseConfig_();
  logTransaction_(QUERY_LOG_SOURCE, '成功', text, '回傳分類表',
    cfg.source === 'builtin' ? '設定分頁讀不到，回的是內建清單' : '', '', userId);
  return '📒 記帳分類\n' + expenseCategoryTable_(cfg, true) +
    '\n\n格式：記帳/金額/大類或細項[/備註]';
}

/**
 * 初始化的步驟。每一步回 { level: 'ok'|'warn', text, changed }；丟例外＝這一步失敗。
 * 新的 ADR 有部署後要跑的安裝函式，就往這裡加一步——它們本來就都要能重複執行。
 * label 只寫「這一步是什麼」，不寫 ADR 編號（會出現在 LINE 回覆）；changed＝這次真的有補／建／改，
 * 回覆只列 changed 與 ⚠️ 的步驟，其餘一句帶過（ADR-022 PR-0，initReplyText_）。
 *
 * ADR-014 D-23：以前這裡沒有到期提醒的排程，安裝函式要人記得去編輯器跑，
 * 結果 9/30 上線後一次都沒跑過。現在「初始化」一次裝好全部排程。
 * ADR-019 D-1：排程只剩一個入口——每 5 分鐘的排程總管（scheduler.gs），各工作的時段寫在它的登記表。
 */
function initSteps_() {
  var adr013 = null;
  return [
    { label: '欄位', run: function () {
      var r = ensureAdr009Columns();
      var lines = [], warn = false, changed = false;
      Object.keys(r).forEach(function (name) {
        var x = r[name];
        if (x.reason) { warn = true; lines.push('⚠️ ' + name + '：' + (x.reason === 'sheet_missing' ? '找不到分頁' : '沒有表頭') + '，沒有補'); }
        else if (x.added.length) { changed = true; lines.push(name + ' 補上：' + x.added.join('、')); }
      });
      var g = ensureColumnsOnSheet_(ensureLineGroupsSheet_(), ['notify_due']);
      if (g.reason) { warn = true; lines.push('⚠️ ' + LINE_GROUPS_SHEET + ' 沒有表頭，沒有補 notify_due'); }
      else if (g.added.length) { changed = true; lines.push(LINE_GROUPS_SHEET + ' 補上：notify_due'); }
      return { level: warn ? 'warn' : 'ok', changed: changed, text: lines.length ? lines.join('\n　') : '欄位已齊備' };
    } },
    { label: '待辦／提醒歸類', run: function () {
      var k = classifyTaskKinds_();
      if (k.reason) return { level: 'warn', text: k.reason === 'sheet_missing' ? '找不到 tasks 分頁，沒有歸類' : 'tasks 還沒有 kind 欄，沒有歸類' };
      return { level: 'ok', changed: k.reminder + k.todo > 0, text: '歸為提醒 ' + k.reminder + ' 筆、待辦 ' + k.todo + ' 筆（已有分類的不動；歸錯的到 App 改）' };
    } },
    { label: '模組登記表', run: function () {
      var r = ensureModuleRegistry_();
      return { level: 'ok', changed: !!r.created || r.added.length > 0, text: (r.created ? '新建 ' : '') + MODULE_REGISTRY_SHEET +
        (r.added.length ? (r.created ? '' : ' 補上') + '：' + r.added.join('、') : ' 已齊備') + '（已關掉的模組不會被打開）' };
    } },
    { label: '總覽 Widget 設定表', run: function () {
      var r = ensureWidgetConfigSheet_();
      var hasKey = !!String(PropertiesService.getScriptProperties().getProperty(WEATHER_KEY_PROP) || '').trim();
      return { level: hasKey ? 'ok' : 'warn', changed: !!r.created, text: (r.created ? '新建 ' : '') + WIDGET_CONFIG_SHEET + (r.created ? '' : ' 已存在') +
        (hasKey ? '；天氣授權碼已設定' : '\n　⚠️ 還沒設 WEATHER_API（專案設定 → 指令碼屬性），天氣 Widget 會一直沒資料') };
    } },
    { label: '2.0 介面權限', run: function () {
      var r = installUiV2Feature_();
      return { level: r.warn ? 'warn' : 'ok', changed: !!r.changed, text: r.text };
    } },
    { label: '給自己的一段話', run: function () {
      var r = ensureSelfNotesSheet_();
      return { level: 'ok', changed: !!r.created, text: r.created ? '新建 ' + SELF_NOTES_SHEET : SELF_NOTES_SHEET + ' 已存在' };
    } },
    { label: '記帳分類', run: function () {
      adr013 = installAdr013();
      var cols = adr013.columns || {};
      var lines = [
        cols.reason === 'sheet_missing' ? '⚠️ 找不到 expenses 分頁，沒有補欄位'
          : cols.reason === 'no_header' ? '⚠️ expenses 沒有表頭，沒有補欄位'
          : (cols.added || []).length ? '補上欄位：' + cols.added.join('、') : '欄位已齊備',
        adr013.config_ok ? '分類設定讀得到（' + adr013.categories + ' 個大類）' : '⚠️ 分類設定讀不到，記帳暫用內建清單',
        EXPENSE_MIGRATE_FROM + '→' + EXPENSE_MIGRATE_TO + '：改了 ' + adr013.migrated + ' 列'
      ];
      (adr013.warnings || []).forEach(function (w) { lines.push('⚠️ ' + w); });
      var warn = !adr013.config_ok || !!cols.reason || (adr013.warnings || []).length > 0;
      return { level: warn ? 'warn' : 'ok', changed: (cols.added || []).length > 0 || adr013.migrated > 0, text: lines.join('\n　') };
    } },
    { label: '股票', run: installStock_ },
    { label: 'Gmail 控制員', run: installGmail_ },
    { label: '收藏搜集器', run: installClips_ },
    { label: '圖書館分類', run: installClipCategories_ },
    { label: '圖書館週報', run: installClipReports_ },
    { label: '圖書館群組', run: installClipGroupColumns_ },
    { label: '用量與成本記帳', run: installApiCost_ },
    // RD-HF1：兩個補救都可重複執行；要在補欄（installClips_ 補 video_saved）之後
    { label: '收藏 content.md 重產', run: function () {
      var r = clipsRebuildContentMd_();
      if (r.already) return { level: 'ok', text: '之前已重產過，略過' };
      var lines = ['用 raw.json 重產 ' + r.fixed + ' 篇（舊檔在垃圾桶，沒有重抓 Apify）'];
      r.failed.forEach(function (f) { lines.push('⚠️ ' + f); });
      if (r.failed.length) lines.push('⚠️ 有沒重產到的，下次初始化會再試');
      return { level: r.failed.length ? 'warn' : 'ok', changed: r.fixed > 0, text: lines.join('\n　') };
    } },
    // ADR-027 D-3：只存連結的 Threads 轉成等待抓取（只跑一次；欄位都保留）
    { label: '收藏 Threads 補抓', run: function () {
      var r = clipsThreadsBackfill_();
      if (r.already) return { level: 'ok', text: 'Threads 已補過，略過' };
      if (r.flag_failed) return { level: 'warn', text: '記不了「已補過」，這次沒有補（下次初始化再試）：' + r.flag_failed };
      return { level: 'ok', changed: r.count > 0, text: r.count ? '補抓 ' + r.count + ' 篇 Threads（排程總管會收齊，閱讀狀態、筆記、分類都保留）' : '沒有要補抓的 Threads' };
    } },
    { label: '收藏 Reels 補存影片', run: function () {
      var r = clipsRequeueReels_();
      return { level: 'ok', changed: r.requeued > 0, text: r.requeued ? '排回重抓 ' + r.requeued + ' 篇（排程總管會整篇重抓、存 video.mp4）' : '沒有要補的' };
    } },
    // ADR-025 D-7：一次性把收藏的閱讀狀態重設成未讀（記旗標，之後不再重設）
    { label: '收藏閱讀狀態重設', run: function () {
      var r = clipsResetReadState_();
      if (r.already) return { level: 'ok', text: '閱讀狀態已重設過，略過' };
      if (r.flag_failed) return { level: 'warn', text: '記不了「已重設」，這次沒有重設（下次初始化再試）：' + r.flag_failed };
      return { level: 'ok', changed: r.reset > 0, text: '閱讀狀態重設 ' + r.reset + ' 篇（全部回未讀，「上次在讀」保留）' };
    } },
    { label: '排程總管', run: function () {
      var r = installScheduler_();      // 刪掉所有舊的時間觸發器，只裝每 5 分鐘的 runScheduler
      refreshGuide();                   // 以前裝 _guide 觸發器時順便更新一次，這裡照舊
      // 登記的工作不放這裡：回覆的排程段與 logs 都另外列（initReplyText_、initJobsLine_）
      return { level: 'ok', changed: r.old > 0, text: (r.old ? '換掉舊觸發器 ' + r.old + ' 個；' : '') + '只留一個觸發器 ' +
        SCHEDULER_FUNCTION + '（每 ' + SCHEDULER_MINUTES + ' 分鐘，依序派工）；_guide 已更新' };
    } },
    // 2026-10-08：原本要進編輯器跑的兩件事也併進來。都可重複執行，排在最後，失敗不擋前面的安裝
    { label: '日誌重複列清理', run: function () {
      var r = dedupeReviewsRun_(false);       // 不另外拿鎖：handleInitCommand_ 已經拿著 ScriptLock
      if (r.error === 'sheet_not_found') return { level: 'ok', text: '沒有 reviews 分頁，略過' };
      if (r.error) return { level: 'warn', text: '沒有清理（' + r.error + '）' };
      var changed = r.deleted > 0;
      var lines = [r.deleted ? '刪除重複 ' + r.deleted + ' 列，先備份到「' + r.backup + '」（確認沒問題後可手動刪掉這張分頁）' : '沒有重複'];
      if (r.ambiguous_dates.length) lines.push('⚠️ 看不出是誰的、原樣留著：' + r.ambiguous_dates.join('、'));
      return { level: r.ambiguous_dates.length ? 'warn' : 'ok', changed: changed, text: lines.join('\n　') };
    } },
    { label: '封存寄信', run: function () {
      var quota;
      try { quota = MailApp.getRemainingDailyQuota(); } catch (err) {
        return { level: 'warn', text: '寄信權限還沒授權：這一步 Google 規定要在編輯器執行一次 authorizeArchiveMail' };
      }
      var to = adminEmails_();
      return to.emails.length
        ? { level: 'ok', text: '已授權，今天還能寄 ' + quota + ' 封；封存信寄給 ' + to.emails.join('、') }
        : { level: 'ok', text: '已授權；還沒有管理者填 email，要用封存前先到 App 設定頁填' };
    } }
  ];
}

/**
 * 每個觸發器什麼時候跑。ScriptApp 的觸發器物件問不到時段，只能由這裡對照。
 * ADR-019 起只該有總管一個；各工作的時段在 scheduler.gs 的登記表（初始化的回覆會列出來）。
 * 還看得到舊函式名，代表「初始化」還沒跑過——列出來時標「舊」，提醒要重跑
 */
function scheduleHours_() {
  var h = {};
  h[SCHEDULER_FUNCTION] = '每 ' + SCHEDULER_MINUTES + ' 分鐘，排程總管';
  schedulerOldHandlers_().forEach(function (fn) { h[fn] = '舊觸發器，傳「初始化」換成排程總管'; });
  return h;
}

/** 目前專案裡有哪些觸發器（函式名＋時段＋幾個）。同名不只一個＝會重複執行，標 ⚠️ */
function triggerSummary_() {
  var count = {};
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var fn = t.getHandlerFunction();
    count[fn] = (count[fn] || 0) + 1;
  });
  var hours = scheduleHours_();
  var names = Object.keys(count).sort();
  if (!names.length) return ['⚠️ 沒有任何觸發器'];
  return names.map(function (fn) {
    return (count[fn] > 1 ? '⚠️ ' : '⏰ ') + fn +
      (hours[fn] !== undefined ? '（' + hours[fn] + '）' : '') + (count[fn] > 1 ? ' ×' + count[fn] : '');
  });
}

/**
 * 依序跑 initSteps_：一步失敗就停，後面的不跑（CLAUDE.md Rule 12；後面的步驟有的依賴前面補的欄位）。
 * steps：每步的結構化結果，給 initReplyText_ 組回覆；lines：完整明細，寫 logs 與編輯器的 console。
 */
function runInstallSteps_() {
  var lines = [], steps = [];
  var failed = false, warned = false;
  initSteps_().forEach(function (step) {
    if (failed) {
      steps.push({ label: step.label, level: 'skip' });
      lines.push('⏭️ ' + step.label + '：前一步失敗，沒有執行');
      return;
    }
    try {
      var r = step.run() || {};
      if (r.level === 'warn') warned = true;
      steps.push({ label: step.label, level: r.level === 'warn' ? 'warn' : 'ok', changed: !!r.changed, text: String(r.text || '') });
      lines.push((r.level === 'warn' ? '⚠️ ' : '✅ ') + step.label + '\n　' + r.text);
    } catch (err) {
      failed = true;
      console.log('初始化失敗（' + step.label + '）：' + (err && err.stack || err));
      steps.push({ label: step.label, level: 'fail', text: String(err && err.message || err) });
      lines.push('❌ ' + step.label + '：' + String(err && err.message || err));
    }
  });
  var triggers = [];
  try { triggers = triggerSummary_(); } catch (err) { triggers = ['⚠️ 讀不到觸發器：' + String(err && err.message || err)]; }
  var head = failed ? '🛑 初始化沒有完成' : warned ? '🛠️ 初始化完成，但有要處理的地方' : '🛠️ 初始化完成';
  return { failed: failed, warned: warned, head: head, lines: lines, steps: steps, triggers: triggers };
}

/** 觸發器裡要處理的：不是「剛好一個 runScheduler」的都算（重複、舊的、沒有） */
function initTriggerIssues_(triggers) {
  var issues = triggers.filter(function (t) { return t.indexOf('⏰ ' + SCHEDULER_FUNCTION + '（') !== 0; })
    .map(function (t) { return t.replace(/^(⚠️|⏰) /, ''); });
  var hasScheduler = triggers.some(function (t) { return t.indexOf(SCHEDULER_FUNCTION) !== -1; });
  if (!hasScheduler && !issues.length) issues.push('沒有 ' + SCHEDULER_FUNCTION);
  return issues;
}

/** 排程總管登記的工作，一行帶完（給 logs 與編輯器 console） */
function initJobsLine_() {
  try { return '登記的工作：' + schedulerJobList_().join('、'); } catch (err) { return '⚠️ 讀不到登記的工作：' + String(err && err.message || err); }
}

/** 一步的明細拆成行（步驟回的 text 用「換行＋全形空白」接） */
function initTextLines_(text) {
  return String(text || '').split('\n').map(function (l) { return l.replace(/^　+/, ''); }).filter(Boolean);
}

/**
 * LINE 回覆（ADR-022 PR-0）：手機一個畫面看完。
 * 第一行結論 → 要處理的（⚠️ 只列那幾行）→ 這次有變的 → 其餘一句帶過 → 排程（一行一個）→ 明細見 LOG。
 * 不寫 ADR 編號、不列沒變的明細；完整明細在 logs（handleInitCommand_ 照寫）。
 */
function initReplyText_(out) {
  var issues = [], changes = [], quiet = 0, failedAt = '', skipped = [];
  out.steps.forEach(function (s) {
    if (s.level === 'skip') { skipped.push(s.label); return; }
    if (s.level === 'fail') { failedAt = s.label; issues.push('❌ ' + s.label + '：' + s.text); return; }
    var lines = initTextLines_(s.text);
    if (s.level === 'warn') {
      var warns = lines.filter(function (l) { return l.indexOf('⚠️') === 0; });
      lines = (warns.length ? warns : lines).map(function (l) { return l.replace(/^⚠️\s*/, ''); });
      issues.push('⚠️ ' + s.label + (lines.length === 1 ? '：' + lines[0] : '\n　' + lines.join('\n　')));
      return;
    }
    if (s.changed) { changes.push('🆕 ' + s.label + (lines.length === 1 ? '：' + lines[0] : '\n　' + lines.join('\n　'))); return; }
    quiet++;
  });
  initTriggerIssues_(out.triggers).forEach(function (t) { issues.push('⚠️ 觸發器：' + t); });

  var todo = issues.filter(function (l) { return l.indexOf('⚠️') === 0; }).length;
  var head = failedAt ? '🛑 初始化沒有完成，停在「' + failedAt + '」'
    : todo ? '⚠️ 初始化完成，' + todo + ' 項要處理' : '✅ 初始化完成，全部正常';
  var body = [head].concat(issues);
  if (skipped.length) body.push('⏭️ 沒有執行：' + skipped.join('、'));
  body = body.concat(changes);
  if (quiet) body.push('其餘 ' + quiet + ' 項已齊備');
  body.push('⏰ 排程（' + SCHEDULER_FUNCTION + ' 每 ' + SCHEDULER_MINUTES + ' 分鐘一輪）：');
  schedulerJobList_().forEach(function (j) { body.push('・' + j); });
  body.push('📄 明細見 LOG（可重複執行，已做過的不會重做）');
  return body.join('\n');
}

/**
 * 總入口（ADR-014 T1）：編輯器裡選這支按「執行」＝在 LINE 傳「初始化」。
 * 原本各支（installAdr013、installStock_…）仍可單獨執行；排程只能從這裡裝（ADR-019：舊的各自安裝函式已刪）。
 */
function installAll() {
  var out = runInstallSteps_();
  console.log(out.head + '\n' + out.lines.join('\n') + '\n目前的觸發器：\n' + out.triggers.join('\n') + '\n' + initJobsLine_());
  return out;
}

/**
 * 「初始化」——只有管理者能跑（會改 Sheet 的欄位）。
 *
 * 一步失敗就停，後面的不跑，回覆講清楚停在哪一步、原因是什麼（CLAUDE.md Rule 12：
 * 「初始化完成」如果有一步沒做到，這句話就是錯的）。同一時間只准一個在跑。
 * 回覆只列結論、要處理的、這次有變的與排程（initReplyText_）；完整明細寫 logs。
 */
function handleInitCommand_(text, userId) {
  if (!truthy_((lineUserById_(userId) || {}).is_admin)) {
    logTransaction_('同步', '失敗', text, '不是管理者，拒絕初始化', 'code=forbidden', '', userId);
    return '只有管理者可以執行「' + INIT_COMMAND + '」。';
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(INIT_LOCK_MS)) return '另一個初始化正在跑，請稍後再試。';

  var out;
  try {
    out = runInstallSteps_();
  } finally {
    lock.releaseLock();
  }

  logTransaction_('同步', out.failed ? '失敗' : '成功', text, out.head.replace(/^\S+ /, ''),
    out.lines.concat(out.triggers, [initJobsLine_()]).join('｜'), '', userId);
  return initReplyText_(out);
}

/**
 * 把「內容[/優先度]」拆成 { content, priority }。
 *
 * 只有「最後一段剛好是 H / M / L」才視為優先度，其餘一律當成內容的一部分，
 * 所以「寫 A/B 測試報告」不會被切壞，「報表開發/H」則正確取到 H。
 * 沒指定優先度時回 null，由 build 函式套用預設值。
 */
function parseMessage_(rest, route) {
  var parts = String(rest).split('/');
  var priority = null;

  if (parts.length > 1) {
    var last = parts[parts.length - 1].trim().toUpperCase();
    if (PRIORITIES.indexOf(last) !== -1) {
      priority = last;
      parts.pop();
    }
  }

  var content = parts.join('/').trim();
  if (!content) {
    return { error: '內容是空的喔。\n格式：' + route.usage };
  }
  return { content: content, priority: priority };
}

/**
 * 把「金額/分類[/備註]」拆成 { amount, category, note }。
 *
 * 備註吃掉第三段之後的全部內容（含斜線），比照任務內容的處理精神——
 * 「記帳/120/餐飲/買 A/B 兩份」的備註是「買 A/B 兩份」，不會被切壞。
 *
 * 這裡不套用 parseMessage_ 的優先度規則：記帳沒有優先度，
 * 「記帳/120/餐飲/H」的備註就是字面上的「H」。
 */
function parseExpense_(rest, route) {
  var parts = String(rest).split('/');
  var cfg = expenseConfig_();

  var rawAmount = String(parts[0] || '').trim();
  var amount = Number(rawAmount);
  if (!rawAmount || !isFinite(amount) || amount <= 0) {
    return {
      error: '金額要是大於 0 的數字喔' + (rawAmount ? '（你打的是「' + rawAmount + '」）' : '') +
        '。\n格式：' + route.usage
    };
  }

  var category = String(parts[1] || '').trim();
  if (!category) {
    // 只打了「記帳/金額」：交給呼叫端跳分類按鈕（T6）。「記帳/120/」這種多打一個斜線的也算
    if (parts.slice(2).join('').trim() === '') return { needCategory: true, amount: amount };
    return { error: '要指定分類喔。\n' + categoryListMessage_(cfg) + '\n格式：' + route.usage };
  }
  // 第 3 段：大類、大類別名、或細項（細項自動推回大類）——ADR-013 D-10
  var hit = resolveExpenseCategory_(cfg, category);
  if (!hit) {
    return { error: '沒有「' + category + '」這個分類喔。\n' + categoryListMessage_(cfg) };
  }

  // 第 4 段：**完整等於**這個大類的某個細項才算細項，否則整段（含斜線）都是備註。
  // 第 3 段已經是細項時不再看第 4 段——「記帳/120/外食/買菜」的備註就是「買菜」。
  var rest3 = parts.slice(2);
  var sub = hit.sub;
  if (!sub && rest3.length) {
    var cat = (cfg.categories || []).filter(function (c) { return c.name === hit.category; })[0];
    var maybe = String(rest3[0] || '').trim();
    if (cat && maybe && cat.subs.indexOf(maybe) !== -1) {
      sub = maybe;
      rest3 = rest3.slice(1);
    }
  }

  return {
    amount: amount,
    category: hit.category,
    subcategory: sub,
    alias: hit.alias,
    note: rest3.join('/').trim()
  };
}

/* ========================================================================== */
/* 各分頁的資料組裝                                                             */
/* ========================================================================== */

/** tasks：id | text | is_completed | created_at | priority */
function buildTaskRow_(parsed, route) {
  return {
    id: Date.now(),
    text: parsed.content,
    is_completed: false,
    created_at: new Date().toISOString(),
    priority: parsed.priority || DEFAULT_PRIORITY,
    kind: (route && route.taskKind) || 'todo'
  };
}

/** 「提醒/」之後整串都是內容（提醒沒有優先度；內容含「/」也不切） */
function parseReminder_(rest, route) {
  var content = String(rest).trim();
  if (!content) return { error: '內容是空的喔。\n格式：' + route.usage };
  return { content: content };
}

/* ---------- 幫我記（雜記，不給分類） ---------- */

/** 「幫我記/」之後整串都是內容；不加 [類別]——分類是之後在 App 補的（Neil 2026-11-12） */
function parseNote_(rest, route) {
  var content = String(rest).trim();
  if (!content) return { error: '內容是空的喔。\n格式：' + route.usage };
  return { content: content };
}

/** notes：id | text | created_at | line_id | del | board（line_id 由 recordRoute_ 蓋上）。id 用 Date.now()，跟 App 寫的同一種 */
function buildNoteRow_(parsed) {
  return { id: Date.now(), text: parsed.content, created_at: new Date().toISOString() };
}

function formatNoteSuccess_(parsed) {
  return '📎 記下來了（未分類，進 App 雜記按 🏷️ 再分）\n' + parsed.content;
}

function summarizeNote_(parsed) {
  return '雜記（未分類）' + parsed.content.length + ' 字';
}

/** expenses：id | expense_date | type | category | subcategory | targets | amount | note | created_at */
function buildExpenseRow_(parsed, route) {
  var now = new Date();
  return {
    id: Date.now(),
    expense_date: dateKey_(now),
    type: route.expenseType,
    category: parsed.category,
    subcategory: parsed.subcategory || '',
    targets: '',
    amount: parsed.amount,
    note: parsed.note || '',
    created_at: now.toISOString()
  };
}

/**
 * YYYY-MM-DD，用指令碼時區而非 UTC。
 *
 * 前端的 todayKey() 走的是裝置本地時區，這裡若用 toISOString().slice(0,10)，
 * 台灣時間半夜 0 點到 8 點記的帳會被算成前一天，月結時對不起來。
 */
function dateKey_(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/* ========================================================================== */
/* Sheet 寫入                                                                  */
/* ========================================================================== */

/**
 * 依分頁「實際的表頭列」對位寫入一列，回傳寫入後的列號。
 * 欄序不寫死，日後在 Sheet 調整欄位順序也不必回頭改這支程式。
 */
function appendToSheet_(sheetName, record) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) {
    throw new Error('找不到分頁「' + sheetName + '」');
  }

  var lastCol = sheet.getLastColumn();
  if (sheet.getLastRow() === 0 || lastCol === 0) {
    throw new Error('分頁「' + sheetName + '」沒有表頭列');
  }

  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var row = headers.map(function (h) {
    var key = String(h).trim();
    return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : '';
  });

  sheet.appendRow(row);
  return sheet.getLastRow();
}

/* ========================================================================== */
/* 交易記錄（logs 分頁）                                                        */
/* ========================================================================== */

/**
 * 寫一列到 logs 分頁：id | ts | source | status | input | result | detail | target_row | user_id
 *
 * 整支包在 try/catch 裡，失敗只記 console 不拋出（ADR-006 §D）。
 * log 是「事後回頭查」的東西，不是交易本身——logs 分頁沒建、表頭被改壞、
 * 寫入超時，任何一種都不該讓一筆已經成功的記帳變成失敗，也不該害使用者收不到回覆。
 *
 * target_row 取 sheet.getLastRow()，理論上多筆並發寫同一張表會有競態；
 * 以目前單人使用、LINE webhook 序列處理的情況不會發生，暫不加鎖（ADR-006 已記錄此假設邊界）。
 */
function logTransaction_(source, status, input, result, detail, targetRow, userId) {
  var rec = {
    id: Date.now(),
    ts: new Date(),
    source: source || '',
    status: status || '',
    input: input || '',
    result: result || '',
    detail: detail || '',
    target_row: (targetRow || targetRow === 0) ? targetRow : '',
    user_id: userId || ''
  };
  // LINE 事件進行中：排隊，回覆送出之後才寫（見 runLineEvent_）
  if (LINE_LOG_QUEUE) { LINE_LOG_QUEUE.push(rec); return; }
  try {
    appendToSheet_(LOG_SHEET_NAME, rec);
  } catch (err) {
    console.log('寫 logs 失敗（主流程不受影響）：' + err);
  }
}

/** 取第一行——錯誤訊息常帶格式提示的第二行，logs 的 result 只要一句話。 */
function firstLine_(text) {
  return String(text || '').split('\n')[0];
}

/* ========================================================================== */
/* 查詢 MVP（ADR-006 §B）                                                      */
/* ========================================================================== */

/**
 * 「查/問題」的完整流程：組上下文 → 呼叫 AI（ADR-017：Gemini／OpenAI／Claude 擇一，見 ai.gs） → 回覆 → 寫 log。
 * 全程不寫任何資料列，所以 logs 的 target_row 一律留空。
 */
function handleQuery_(question, rawText, userId) {
  if (!question) {
    logTransaction_(QUERY_LOG_SOURCE, '失敗', rawText, '缺少問題內容', '', '', userId);
    return '要問什麼呢？\n格式：' + QUERY_USAGE;
  }
  // 效能紀錄（ADR-017 × PR-0）：「查/」本來就有一列 LINE 效能列，在它的 stages 記 query 與兩個子段
  var perf = LINE_PERF;
  return perfStage_(perf, 'query', function () { return answerQuery_(question, rawText, userId, perf); });
}

function answerQuery_(question, rawText, userId, perf) {
  var context;
  try {
    context = perfStage_(perf, 'query.context', function () { return buildQueryContext_(userId, question); });
  } catch (err) {
    console.log('查詢組資料失敗：' + err);
    logTransaction_(QUERY_LOG_SOURCE, '失敗', rawText, '讀取資料失敗',
      String(err && err.stack || err), '', userId);
    return '讀不到資料，請稍後再試。';
  }

  // ADR-017：出口依設定選 Gemini／OpenAI／Claude，只打選定的那一家，失敗不換家（D-4）
  var res = perfStage_(perf, 'query.ai', function () { return callAi_(buildQueryPrompt_(context, question), 'query'); });
  var who = 'provider=' + res.provider + '｜model=' + res.model;
  if (!res.ok && res.reason === 'no_key') {
    // 這不是「暫時無法回應」——是根本還沒設定，講清楚才知道要去哪裡修
    console.log('查詢略過：指令碼屬性 ' + res.missingKey + ' 不存在或是空字串');
    logTransaction_(QUERY_LOG_SOURCE, '失敗', rawText, res.missingKey + ' 未設定', who, '', userId);
    return 'AI 查詢還沒設定完成（缺 ' + res.missingKey + '）。';
  }
  if (!res.ok) {
    // 對外統一口徑（帶供應商名，D-4），對內留完整證據——安靜的失敗是最貴的那種
    logTransaction_(QUERY_LOG_SOURCE, '失敗', rawText, res.reason, who + '｜' + (res.detail || ''), '', userId);
    return res.label + ' ' + AI_FAIL_REPLY_SUFFIX;
  }

  logTransaction_(QUERY_LOG_SOURCE, '成功', rawText,
    (res.truncated ? '已回覆（被截斷）：' : '已回覆：') + truncate_(question, 40),
    who + (res.truncated ? '｜被截斷，輸出上限 ' + GEMINI_MAX_OUTPUT_TOKENS : ''),
    '', userId);
  return res.text + '\n\n（由 ' + res.label + ' 彙整）';      // D-5
}

function geminiModel_() {
  var raw = PropertiesService.getScriptProperties().getProperty('GEMINI_MODEL');
  var model = raw ? String(raw).trim() : '';
  return model || GEMINI_MODEL_DEFAULT;
}

/* -------------------------------------------------------------------------- */
/* 資料組裝                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 把一張分頁讀成物件陣列，欄位名取自實際表頭列。
 * 找不到分頁或只有表頭時回空陣列——查詢少一類資料仍該能回答，不該整個炸掉。
 */
function readSheet_(sheetName) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) return [];

  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2 || lastCol === 0) return [];

  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0].map(function (h) { return String(h).trim(); });

  return values.slice(1).map(function (row) {
    var obj = {};
    for (var i = 0; i < headers.length; i++) obj[headers[i]] = row[i];
    return obj;
  });
}

/** Sheet 的日期欄可能回 Date 物件也可能回字串，兩種都要吃得下 */
function toDateKey_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}

function windowStartKey_() {
  var d = new Date();
  d.setDate(d.getDate() - QUERY_WINDOW_DAYS);
  return dateKey_(d);
}

/**
 * 組出要送給 AI 的上下文。
 *
 * 記帳走「彙總」而非逐筆，這是刻意的：逐筆一旦被筆數上限截斷，AI 會拿到半個月的
 * 資料卻不知道自己拿的是半個月，然後自信地回答「這個月花了 X 元」——那個數字是錯的。
 * 答錯比答不出來更糟。彙總在 Apps Script 端算完再送，總額永遠精確，也只佔十來行。
 * 代價是問不了「上週四那筆 120 是什麼」這種單筆細節，這是已知且接受的取捨。
 *
 * 只組發話者有功能權限的模組（ADR-012 D-3）：沒權限的那張表連讀都不讀，
 * 對應欄位是 null，提示詞那一段整段不出現。
 */
// 複盤與心情已退場（ADR-018 C-3）：資料留著，「查/」不再讀
var QUERY_SHEETS = ['expenses', 'tasks', 'notes'];

function buildQueryContext_(userId, question) {
  var since = windowStartKey_();
  var today = dateKey_(new Date());
  var user = lineUserById_(userId);
  var allowed = {};
  QUERY_SHEETS.forEach(function (name) { allowed[name] = canUseSheet_(user, name); });
  // 軟刪除的列不送給 AI（2026-10-14 補：readSheet_ 不濾 del，刪掉的任務／帳以前也會被拿去回答）
  var expenseRows = allowed.expenses ? withoutTombstones_(readSheet_('expenses')) : [];
  var cfg = allowed.expenses ? expenseConfig_() : null;
  // 提醒模組關掉時提醒不進 AI 的資料（ADR-021）；白板欄「查/」用不到，不另外濾
  var taskRows = allowed.tasks ? moduleVisibleRows_('tasks', withoutTombstones_(readSheet_('tasks'))) : [];

  return {
    since: since,
    today: today,
    monthStart: monthStartKey_(),
    allowed: allowed,
    // 兩組期間都給：使用者最自然的問法是「這個月」，但 ADR 的窗口是「近 30 天」。
    // 只給後者的話，AI 會拿近 30 天的合計去回答「這個月」——數字包含上個月下旬，
    // 而且跟 App 首頁的「本月支出」對不起來。多算一組的成本只有幾行。
    expenses: allowed.expenses ? {
      // 兩組都要有上限（2026-10-14 補）：分期的未來各期早就寫進 expenses（每月 1 號），
      // 只看「≥ 起點」會把明年的分期也算進「本月」，跟 App 的本月支出對不起來
      month: sumExpensesSince_(expenseRows, monthStartKey_(), cfg, monthEndKey_()),
      window: sumExpensesSince_(expenseRows, since, cfg, today)
    } : null,
    // 提醒沒有「完成」（ADR-018 A-2）：不放進未完成任務（不然永遠掛在那裡），另列未來 30 天
    tasks: allowed.tasks ? collectTasks_(taskRows.filter(function (r) { return !isReminder_(r); }), since) : null,
    reminders: allowed.tasks ? collectReminders_(taskRows, today) : null,
    notes: allowed.notes ? collectNotes_(readSheet_('notes'), userId, since, queryNoteCategory_(question)) : null
  };
}

/**
 * 問題裡的 [類別]（ADR-018 B-1）：「[文章] 上次存的那篇講什麼」「最近 [作品] 有哪些」。
 * 半形全形方括號都收；沒有就回空字串。
 */
function queryNoteCategory_(question) {
  var m = String(question || '').match(/[\[［]\s*([^\]］\s][^\]］]{0,9}?)\s*[\]］]/);
  return m ? m[1].trim() : '';
}

/**
 * notes → 逐筆（ADR-018 B-1／B-2）。
 *  - **只讀發問者自己的**（line_id＝發問者）：白板上別人的也不讀——「查/」的回答會出現在 LINE 上，
 *    家人的雜記不該因為問了一句話就被摘要出來
 *  - 有 [類別]：只放那一類（雜記存成「[類別] 內容」）、上限 50、不受 30 天窗口
 *  - 沒有：近 30 天、新的在前、上限 20
 */
function collectNotes_(rows, userId, since, category) {
  var mine = withoutTombstones_(rows).filter(function (r) {
    return String(r.line_id || '').trim() === String(userId || '').trim() && String(r.text || '').trim();
  }).map(function (r) {
    return { text: String(r.text).trim(), created: toDateKey_(r.created_at) };
  });
  var picked;
  if (category) {
    var head = '[' + category + ']';
    picked = mine.filter(function (n) { return n.text.indexOf(head) === 0; });
  } else {
    picked = mine.filter(function (n) { return n.created && n.created >= since; });
  }
  picked.sort(function (a, b) { return String(b.created).localeCompare(String(a.created)); });
  var max = category ? QUERY_NOTES_CATEGORY_MAX : QUERY_NOTES_MAX;
  return { category: category, total: picked.length, items: picked.slice(0, max) };
}

/** 提醒：今天到今天＋30 天內到期的，依日期由近到遠（過期還沒翻頁的週期提醒不放：07:00 排程會翻） */
function collectReminders_(rows, today) {
  var end = addDaysKey_(today, QUERY_REMINDER_DAYS);
  return rows.filter(function (r) { return isReminder_(r); }).map(function (r) {
    return { text: String(r.text || '').trim(), due: toDateKey_(r.due_date),
             recur: r.recur_interval ? (r.recur_interval + String(r.recur_unit || '')) : '' };
  }).filter(function (r) { return r.text && r.due && r.due >= today && r.due <= end; })
    .sort(function (a, b) { return a.due.localeCompare(b.due); });
}

/** 月初 YYYY-MM-01，與前端 monthKey() 的「本月」定義一致 */
function monthStartKey_() {
  return dateKey_(new Date()).slice(0, 7) + '-01';
}

/** 月底 YYYY-MM-31：字串比較用，比當月最後一天大一點也沒關係（下個月的 01 一定比它大） */
function monthEndKey_() {
  return dateKey_(new Date()).slice(0, 7) + '-31';
}

/**
 * expenses → 大類 → 細項兩層小計 + 對象小計 + 總計 + 筆數（完整不截斷，ADR-013 D-5）。
 *
 * 沒填細項的歸「未細分」。大類名先換回正名（遷移前的「餐飲」併進「飲食」），
 * 跟 App 的甜甜圈同一個口徑。cfg 省略時不換名（舊的呼叫端）。
 *
 * 對象可複選：一筆「姐姐,妹妹」的帳**整筆**同時計入兩個人。拆成各半是在替使用者
 * 決定比例，而那正是這個欄位沒記的事。代價是對象小計相加會大於總額——提示詞會講明。
 */
function sumExpensesSince_(rows, since, cfg, until) {
  var acc = {
    expense: { total: 0, count: 0, byCat: {}, byTarget: {} },
    income: { total: 0, count: 0, byCat: {}, byTarget: {} }
  };
  var seen = 0;

  rows.forEach(function (r) {
    var date = toDateKey_(r.expense_date);
    if (!date || date < since) return;
    if (until && date > until) return;      // 還沒到的（分期的未來各期）不算
    var type = String(r.type || '').trim() === 'income' ? 'income' : 'expense';
    var amount = Number(r.amount) || 0;
    var raw = String(r.category || '其他').trim() || '其他';
    var cat = cfg ? (canonicalExpenseCategory_(cfg, raw) || '其他') : raw;
    var sub = String(r.subcategory || '').trim() || EXPENSE_UNSORTED;

    acc[type].total += amount;
    acc[type].count += 1;
    var c = acc[type].byCat[cat] = (acc[type].byCat[cat] || { sum: 0, n: 0, bySub: {} });
    c.sum += amount;
    c.n += 1;
    c.bySub[sub] = (c.bySub[sub] || { sum: 0, n: 0 });
    c.bySub[sub].sum += amount;
    c.bySub[sub].n += 1;
    String(r.targets || '').split(',').forEach(function (t) {
      t = t.trim();
      if (!t) return;
      var g = acc[type].byTarget[t] = (acc[type].byTarget[t] || { sum: 0, n: 0 });
      g.sum += amount;
      g.n += 1;
    });
    seen += 1;
  });

  acc.seen = seen;
  return acc;
}

/**
 * tasks → 逐筆。
 *
 * 未完成的任務刻意不受 30 天窗口限制：ADR 特別標了「含未完成」，而未完成是一種
 * 持續狀態，不是時點事件——三個月前沒做完的事，今天問「還有什麼沒做完」時仍然算數。
 * 窗口只套用在已完成的任務上，那些才是「最近做了什麼」的素材。
 */
function collectTasks_(rows, since) {
  var open = [], done = [];

  rows.forEach(function (r) {
    var text = String(r.text || '').trim();
    if (!text) return;
    var isDone = r.is_completed === true || String(r.is_completed).toLowerCase() === 'true';
    var priority = String(r.priority || 'M').trim().toUpperCase();
    var created = toDateKey_(r.created_at);
    var item = { text: text, priority: PRIORITIES.indexOf(priority) === -1 ? 'M' : priority, created: created };

    if (isDone) {
      if (created && created >= since) done.push(item);
    } else {
      open.push(item);
    }
  });

  // 未完成依優先度排序，額度不夠時先被砍的是低優先度的
  var rank = { H: 0, M: 1, L: 2 };
  open.sort(function (a, b) { return rank[a.priority] - rank[b.priority]; });
  done.sort(function (a, b) { return String(b.created).localeCompare(String(a.created)); });

  return { open: open, done: done };
}

/* -------------------------------------------------------------------------- */
/* Prompt                                                                      */
/* -------------------------------------------------------------------------- */

function buildQueryPrompt_(ctx, question) {
  var lines = [];
  // 舊的呼叫端沒有 allowed：當成全開，提示詞與改版前一字不差
  var allowed = ctx.allowed || { expenses: true, tasks: true, notes: true };
  var visible = QUERY_SHEETS.filter(function (name) { return allowed[name]; })
    .map(function (name) { return FEATURE_LABEL[FEATURE_BY_SHEET[name]]; });

  lines.push('你是 Neil 個人系統的查詢助理。以下是他的資料，請用繁體中文回答最後的問題。');
  lines.push('');
  lines.push('規則：');
  lines.push('- 只根據以下資料回答。資料裡沒有的就直說沒有，絕對不要編造或推估。');
  lines.push('- 回答控制在 ' + QUERY_REPLY_LINES + ' 行以內，這則訊息會顯示在 LINE 上。');
  lines.push('- 金額用阿拉伯數字加千分位，不要加貨幣符號以外的修飾。');
  lines.push('- 不要重複問題本身，直接給答案。');
  if (visible.length < QUERY_SHEETS.length) {
    // 沒權限的模組整段不給。不講清楚的話，AI 會把「沒資料」說成「花了 0 元」
    lines.push('- 你只看得到以下模組：' + (visible.length ? visible.join('、') : '（無）') + '。' +
      '其他模組的資料你看不到；被問到時回答「你沒有權限查看這個模組」，不要說成 0 或沒有記錄。');
  }
  if (allowed.expenses) {
    lines.push('- 記帳有「本月」與「近 30 天」兩組統計，期間不同，絕對不可混用或相加：');
    lines.push('  問「這個月」「本月」「九月」→ 用【本月】那組。');
    lines.push('  問「最近」「這 30 天」「這陣子」→ 用【近 30 天】那組。');
    lines.push('  問法沒有指明期間時，用【本月】那組，並在回答中說明是本月。');
    lines.push('- 記帳彙總分兩層：「・大類」底下縮排的「－細項」是那個大類的細分，細項加起來等於大類；' +
      '「' + EXPENSE_UNSORTED + '」是沒填細項的帳。');
    lines.push('- 【對象】是花在誰／哪台車身上。一筆帳可以同時算給好幾個對象，所以對象小計相加會大於總額，不可相加。');
  }
  lines.push('');
  lines.push('今天是 ' + ctx.today + '。');
  lines.push('');

  if (allowed.expenses) {
    lines.push('【記帳彙總】以下兩組都是完整統計，未經截斷，可直接引用');
    lines.push('');
    lines.push('▍本月（' + ctx.monthStart + ' ~ ' + ctx.today + '）');
    lines.push(expenseBlock_(ctx.expenses.month.expense, '支出'));
    lines.push(expenseBlock_(ctx.expenses.month.income, '收入'));
    lines.push('');
    lines.push('▍近 ' + QUERY_WINDOW_DAYS + ' 天（' + ctx.since + ' ~ ' + ctx.today + '）');
    lines.push(expenseBlock_(ctx.expenses.window.expense, '支出'));
    lines.push(expenseBlock_(ctx.expenses.window.income, '收入'));
    lines.push('');
  }

  // 逐筆的部分共用同一個上限
  var tasks = allowed.tasks ? ctx.tasks : { open: [], done: [] };
  var budget = QUERY_MAX_TOTAL_RECORDS;
  var openTasks = tasks.open.slice(0, budget);
  budget -= openTasks.length;
  var doneTasks = tasks.done.slice(0, Math.max(0, Math.min(budget, 5)));

  if (allowed.tasks) {
    lines.push('【未完成任務】共 ' + tasks.open.length + ' 筆' +
      (tasks.open.length > openTasks.length ? '，以下列出優先度最高的 ' + openTasks.length + ' 筆' : ''));
    lines.push(openTasks.length
      ? openTasks.map(function (t) { return '・[' + t.priority + '] ' + t.text; }).join('\n')
      : '（沒有未完成的任務）');
    lines.push('');
  }

  if (doneTasks.length) {
    lines.push('【近 ' + QUERY_WINDOW_DAYS + ' 天內已完成的任務】');
    lines.push(doneTasks.map(function (t) { return '・' + t.created + ' ' + t.text; }).join('\n'));
    lines.push('');
  }

  // 提醒與雜記各有自己的額度，不跟任務搶（ADR-018 B-1）
  if (allowed.tasks && ctx.reminders) {
    lines.push('【未來 ' + QUERY_REMINDER_DAYS + ' 天的提醒】（提醒沒有「完成」，到期會再推播）');
    lines.push(ctx.reminders.length
      ? ctx.reminders.map(function (r) { return '・' + r.due + ' ' + r.text + (r.recur ? '（每 ' + r.recur + '）' : ''); }).join('\n')
      : '（沒有）');
    lines.push('');
  }
  if (allowed.notes && ctx.notes) {
    var n = ctx.notes;
    lines.push(n.category
      ? '【雜記・只看「' + n.category + '」這一類，不限日期】共 ' + n.total + ' 則' + (n.total > n.items.length ? '，以下列出最新的 ' + n.items.length + ' 則' : '')
      : '【近 ' + QUERY_WINDOW_DAYS + ' 天的雜記】共 ' + n.total + ' 則' + (n.total > n.items.length ? '，以下列出最新的 ' + n.items.length + ' 則' : ''));
    lines.push(n.items.length ? n.items.map(function (x) { return '・' + x.created + ' ' + x.text; }).join('\n') : '（沒有）');
    lines.push('');
  }

  lines.push('問題：' + question);
  return lines.join('\n');
}

function expenseBlock_(side, label) {
  if (!side.count) return label + '合計 0 元（期間內沒有記錄）';

  var cats = Object.keys(side.byCat).sort(function (a, b) {
    return side.byCat[b].sum - side.byCat[a].sum;
  });
  var lines = [label + '合計 ' + formatAmount_(Math.round(side.total)) + ' 元（' + side.count + ' 筆）'];
  var money = function (x) { return formatAmount_(Math.round(x.sum)) + ' 元（' + x.n + ' 筆）'; };
  var bySum = function (map) {
    return Object.keys(map).sort(function (a, b) { return map[b].sum - map[a].sum; });
  };
  cats.forEach(function (c) {
    lines.push('・' + c + ' ' + money(side.byCat[c]));
    var subs = side.byCat[c].bySub || {};
    var names = bySum(subs);
    // 整個大類都沒細分時不展開：多一行「－未細分」跟上一行一模一樣，只是佔版面
    if (names.length === 1 && names[0] === EXPENSE_UNSORTED) return;
    names.forEach(function (s) { lines.push('　－' + s + ' ' + money(subs[s])); });
  });
  var targets = bySum(side.byTarget || {});
  if (targets.length) {
    lines.push('【對象】' + targets.map(function (t) { return t + ' ' + money(side.byTarget[t]); }).join('；'));
  }
  return lines.join('\n');
}

function truncate_(text, max) {
  var s = String(text || '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/* -------------------------------------------------------------------------- */
/* Gemini 呼叫                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * 回 { ok:true, text } 或 { ok:false, reason, detail }。
 *
 * 每一種失敗都留 console.log，不靜默吞掉（ADR-006 §B）——
 * 「額度用完」「模型名稱過期」「key 是別的專案的」從外面看全都是同一種安靜的失敗。
 */
function callGemini_(key, prompt, model, feature, opts) {
  model = model || geminiModel_();     // ADR-017 起由 callAi_ 傳入（GEMINI_MODEL 覆寫照舊），沒傳就照舊自己讀
  var url = GEMINI_API_BASE + '/' + encodeURIComponent(model) + ':generateContent';
  // ADR-024 🤖 AI 辨識：opts.images 接在文字後面（inline_data）、opts.maxTokens 放寬輸出上限；沒帶 opts 跟以前一模一樣
  var parts = [{ text: prompt }].concat(((opts && opts.images) || []).map(function (im) {
    return { inline_data: { mime_type: im.mime, data: im.base64 } };
  }));
  var gen = geminiGenConfig_(model);
  if (opts && opts.maxTokens) gen.maxOutputTokens = opts.maxTokens;

  var res;
  try {
    res = callApi_('gemini', url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({
        contents: [{ parts: parts }],
        generationConfig: gen
      }),
      muteHttpExceptions: true
    }, { feature: feature, model: model });
  } catch (err) {
    console.log('Gemini 連線失敗（model=' + model + '）：' + err);
    return { ok: false, reason: '連線失敗', detail: String(err && err.stack || err) };
  }

  var code = res.getResponseCode();
  var body = res.getContentText();

  if (code !== 200) {
    console.log('Gemini HTTP ' + code + '（model=' + model + '）：' + body);
    // 404 幾乎都是模型名稱過期，指路比只回一句「失敗」有用
    var hint = code === 404 ? '（模型「' + model + '」可能不存在，跑 diagnoseGemini 看可用清單）' : '';
    return { ok: false, reason: 'HTTP ' + code + hint, detail: truncate_(body, 800) };
  }

  var parsed;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    console.log('Gemini 回應不是 JSON：' + truncate_(body, 500));
    return { ok: false, reason: '回應格式錯誤', detail: truncate_(body, 800) };
  }

  var got = extractGeminiText_(parsed);
  var hitCap = got.finishReason === 'MAX_TOKENS';

  if (!got.text) {
    // 三種情況會落在這裡：被安全機制擋掉、思考吃光了額度、回應結構不如預期。
    // 分辨得出來才修得掉，所以 finishReason 要一起記。
    console.log('Gemini 回應沒有可用文字（finishReason=' + (got.finishReason || '未提供') +
      (hitCap ? '，thinking tokens 可能吃光了 maxOutputTokens' : '') + '）：' + truncate_(body, 800));
    return {
      ok: false,
      reason: hitCap ? '回應被 token 上限截斷且無內容' : '回應沒有內容',
      detail: truncate_(body, 800)
    };
  }

  if (hitCap) {
    // 有話但沒說完。半截答案仍比沒答案有用，但使用者必須知道它不完整 ——
    // 悄悄把截斷的內容當成完整答案送出去，是這裡最不該犯的錯。
    console.log('Gemini 回應被 token 上限截斷（maxOutputTokens=' + gen.maxOutputTokens +
      '，thinking tokens 也計入）：' + truncate_(body, 500));
    return {
      ok: true,
      text: got.text + '\n\n⚠️ 回應太長被截斷了，問得更具體一點會比較完整。',
      truncated: true
    };
  }
  return { ok: true, text: got.text };
}

/**
 * Gemini 3 系列（ADR-017 D-6，依 2026-10-14 官方 Gemini 3 開發指南）：temperature 官方強烈建議維持預設 1.0
 * （調低可能鬼打牆），所以不送；思考預設是 high，Pro 會把 2048 的上限吃到只剩半截答案，所以壓在 low——
 * 跟 OpenAI／Claude 的推理強度 low 對齊。清單外手動設的舊型號（2.x）照改版前送 temperature 0.2。
 */
function geminiGenConfig_(model) {
  if (/^gemini-3/.test(String(model))) {
    return { maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS, thinkingConfig: { thinkingLevel: 'low' } };
  }
  return { temperature: 0.2, maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS };
}

/** 回 { text, finishReason }——finishReason 是判斷「有沒有說完」的唯一依據 */
function extractGeminiText_(parsed) {
  var candidates = (parsed && parsed.candidates) || [];
  for (var i = 0; i < candidates.length; i++) {
    var parts = (candidates[i].content && candidates[i].content.parts) || [];
    var chunks = [];
    for (var j = 0; j < parts.length; j++) {
      if (parts[j] && typeof parts[j].text === 'string') chunks.push(parts[j].text);
    }
    var joined = chunks.join('').trim();
    if (joined) return { text: joined, finishReason: candidates[i].finishReason || '' };
  }
  var first = candidates[0] || {};
  return { text: '', finishReason: first.finishReason || '' };
}

/* ========================================================================== */
/* 回覆                                                                        */
/* ========================================================================== */

/* ========================================================================== */
/* 自行註冊（Line_ID 前綴）                                                    */
/* ========================================================================== */

/**
 * 把自己加進 line_users，但**只建立待審資料**（`is_active` 留白）。
 *
 * 這是刻意的：如果註冊就等於啟用，白名單等於「知道這個 bot 的人都能寫」，
 * ADR-008 Part D 那道門就形同虛設。註冊解決的是「Neil 要手動把 32 字元的 userId
 * 貼進 Sheet」這段摩擦，不是解決「誰可以寫」——後者仍然要由人按一下。
 *
 * 唯一的例外是**名單完全空的時候**：第一個註冊的人直接啟用為管理者，並打開全部
 * 功能。沒有這個例外會是死結——沒有人在名單上，就沒有人能核准第一個人。代價是
 * 部署完到 Neil 註冊之間有一個空窗，誰先傳誰就是管理者；這段窗口以分鐘計，而且
 * 要先是這個 bot 的好友才傳得到。
 *
 * `is_active` 留白（而不是寫 FALSE）是有意義的：前端管理頁用「空白＝待審、
 * FALSE＝被停用過」來分辨這兩種人。對閘門而言兩者一樣是擋，只有標籤不同。
 */
function handleRegister_(claimedId, userId, rawText) {
  if (!userId) {
    // 取不到發話者（例如電腦版 LINE 在群組裡可能不附 userId），註冊的對象會是空的。
    // （舊註解說「群組訊息一律沒有 userId」，2026-09-23 實測推翻：手機版會附上）
    return '這裡取不到你的 userId（訊息可能來自群組）。\n請在跟 bot 的一對一聊天室裡再試一次。';
  }
  if (!claimedId) {
    return '格式：' + REGISTER_USAGE + '\n先傳一句 whoami，再把拿到的 ID 整串貼回來。';
  }

  // 只能註冊自己。少了這道比對，任何人都能替別人送出註冊，
  // 管理者看到的待審清單就會混進不是本人申請的資料。
  if (claimedId !== userId) {
    logTransaction_('註冊', '失敗', rawText, '貼上的 userId 與發話者不符', 
      '發話者 ' + userId + '，貼上的是 ' + claimedId, '', userId);
    return '這串 ID 不是你的，沒辦法幫你註冊。\n只能註冊自己——傳 whoami 取得你自己的 ID 再貼過來。';
  }

  // 刻意不走快取：註冊要看到此刻最新的名單，5 分鐘前的快照會讓剛被核准的人
  // 又收到一次「還在待審」，或讓同一個人重複建立兩列。
  var roster = readLineUsers_();
  if (!roster.ok && roster.reason === 'sheet_missing') {
    try {
      ensureLineUsersSheet_();
      roster = readLineUsers_();
    } catch (err) {
      console.log('建立 ' + LINE_USERS_SHEET + ' 失敗：' + err);
    }
  }
  if (!roster.ok) {
    logTransaction_('註冊', '失敗', rawText, '名單讀不到', '原因：' + roster.reason, '', userId);
    return '名單暫時讀不到，沒辦法幫你註冊。\n請稍後再試，或請管理者檢查 line_users 分頁。';
  }

  var existing = roster.users[userId];
  if (existing) {
    if (truthy_(existing.is_active)) {
      return '你已經在名單上了，直接用就可以 👌\n' + supportedPrefixesMessage_();
    }
    // 重複註冊不再寫一列，只把目前狀態講清楚——名單被灌成一堆同 id 的待審資料，
    // 管理者反而看不出誰是誰。
    return '你已經註冊過了，還在等核准。\n請管理者在 App 的「成員與權限」把你打開。';
  }

  var bootstrap = Object.keys(roster.users).length === 0;
  var now = new Date().toISOString();
  var row = {
    line_id: userId,
    display_name: lineDisplayName_(userId),
    // 名單空的時候第一位直接啟用為管理者，否則沒人能核准他（見上方說明）
    is_active: bootstrap ? 'TRUE' : '',
    is_admin: bootstrap ? 'TRUE' : '',
    created_at: now,
    updated_at: now
  };
  // 第一位要把功能全開：矩陣「有欄位但全留白」會被判讀成全部關閉（ADR-008 E-2b），
  // 管理者一進 App 只看得到首頁，連「成員與權限」以外的東西都不見。
  for (var i = 0; i < LINE_USERS_FEATURES.length; i++) {
    row[LINE_USERS_FEATURES[i]] = bootstrap ? 'TRUE' : '';
  }

  var rowNumber;
  try {
    rowNumber = appendToSheet_(LINE_USERS_SHEET, row);
  } catch (err) {
    console.log('註冊寫入失敗：' + err);
    logTransaction_('註冊', '失敗', rawText, '寫入失敗', String(err && err.stack || err), '', userId);
    return '註冊寫入失敗了：' + err.message;
  }

  // 剛寫進去的那一列要立刻算數，不然他還要等最多 5 分鐘才寫得進東西
  invalidateLineUsersCache_();

  if (bootstrap) {
    logTransaction_('註冊', '成功', rawText, '名單原本是空的，第一位成員直接啟用為管理者',
      '已開啟全部功能', rowNumber, userId);
    return '✅ 註冊完成，你是第一位成員\n' +
      '已直接啟用並給了管理權限（名單原本是空的，總得有人能核准後面的人）。\n' +
      '之後在 App 首頁的「成員與權限」可以核准其他人。';
  }
  logTransaction_('註冊', '成功', rawText, '已建立待審資料，等候核准', '', rowNumber, userId);
  return '✅ 收到你的註冊，等管理者核准\n' +
    '核准之前還不能寫入。請管理者到 App 首頁的「成員與權限」把你打開，\n' +
    '順便勾選你可以用哪些功能。';
}

/**
 * 從 LINE 個人資料取顯示名稱，省得使用者自己打一次。
 *
 * 取不到就回空字串，**不讓註冊因此失敗**——稱呼只是給「選身份」畫面看的，
 * 為了一個顯示用的字串把整個註冊擋掉不划算。前端在稱呼空白時會退回顯示 userId。
 */
function lineDisplayName_(userId) {
  var token = lineToken_();
  if (!token || !userId) return '';
  try {
    var res = callApi_('line_api', 'https://api.line.me/v2/bot/profile/' + encodeURIComponent(userId), {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) {
      console.log('取 LINE 個人資料失敗 HTTP ' + res.getResponseCode());
      return '';
    }
    return String(JSON.parse(res.getContentText()).displayName || '').trim();
  } catch (err) {
    console.log('取 LINE 個人資料連線失敗：' + err);
    return '';
  }
}

/**
 * 被擋下來時回給使用者的訊息。
 *
 * 「沒有權限」與「名單根本讀不到」對使用者來說都是「不能用」，但對要修的人來說
 * 是兩件完全不同的事——訊息分開寫，Neil 看一眼就知道要去改 Sheet 還是加人。
 * 細節仍在 logs 裡（denyWrite_ 每次都寫一列），這裡只給一句話。
 */
function lineDeniedMessage_(code) {
  if (code === 'whitelist_unavailable') {
    return '名單暫時讀不到，先擋下來以策安全。\n（請檢查 line_users 分頁是否存在）';
  }
  if (code === 'whitelist_empty') {
    return '名單目前是空的，所有寫入都會被擋。\n（請在 line_users 勾選 is_active）';
  }
  if (code === 'inactive') {
    return '這個帳號目前被停用了。';
  }
  return '這個帳號沒有權限寫入喔。\n輸入 whoami 可以查到自己的 userId。';
}

/**
 * 打錯指令（或空訊息）時的回覆（ADR-018 B-3）：以前列一整串支援清單，一半是手寫、跟真的路由對不上。
 * 現在只回一行，完整清單在 ? 字典（由 COMMANDS 產生）。「沒有這個前綴」那條另外接版本號尾行。
 */
var UNKNOWN_COMMAND_LINE = '看不懂這個指令，傳 ? 看字典';
function supportedPrefixesMessage_() {
  return UNKNOWN_COMMAND_LINE;
}

/* ========================================================================== */
/* 指令登記表（ADR-018 B-3）                                                    */
/*                                                                            */
/* LINE 的 ?／指令 字典、PWA 設定頁「📖 指令字典」都從這一份產生。                   */
/* 路由（ROUTE_TABLE、STOCK_PREFIXES、查／分類／初始化／配對…）沒有從這裡產生——      */
/* 它們各自有處理邏輯——改用測試對齊：任何路由前綴沒登記、用法字串不一致、群組開關對不上， */
/* tests/adr-018-commands.test.mjs 就紅燈。新增指令時兩邊都要改。                    */
/*                                                                            */
/*  key      : 前綴（「任務/」的「任務」）或整句指令（「分類」）                        */
/*  group    : 字典裡的分組                                                     */
/*  scope    : private（只限一對一）｜group（只限群組）｜both                        */
/*  groupCmd : 在群組裡受哪個 line_groups 開關管（cmd_*）；不在群組用就空著              */
/*  feat     : 要有哪個功能權限（空＝人人可用）；adminOnly：只有管理者                   */
/* ========================================================================== */
var HELP_COMMANDS = ['?', '？', '指令'];
var CLIP_COMMAND_KEY = '（傳 IG 網址）';
/** ADR-030：圖書館收藏與週報搬進圖書館群組 */
var CLIP_REPORT_COMMAND = '週報';
var CLIP_DM_HINT = '📚 收藏請丟到圖書館群組';
var CLIP_REPORT_DM_HINT = '📚 請到圖書館群組查看';
var COMMAND_GROUPS = ['任務', '記帳', '雜記', '查詢', '收藏', '股票', '帳號與裝置', '管理', '說明'];
var COMMANDS = [
  { key: '任務', group: '任務', usage: ROUTE_TABLE['任務'].usage, example: '任務/繳電話費/H',
    note: '建好會問到期日', scope: 'both', groupCmd: 'cmd_tasks', feat: 'feat_tasks' },
  { key: '提醒', group: '任務', usage: ROUTE_TABLE['提醒'].usage, example: '提醒/繳房租',
    note: '接著選日期與重複（不重複／每週／每月／每年）', scope: 'both', groupCmd: 'cmd_tasks', feat: 'feat_tasks' },
  { key: '記帳', group: '記帳', usage: ROUTE_TABLE['記帳'].usage, example: '記帳/120/飲食/午餐',
    note: '只打金額會跳出分類按鈕', scope: 'both', groupCmd: 'cmd_expense', feat: 'feat_expense' },
  { key: '收入', group: '記帳', usage: ROUTE_TABLE['收入'].usage, example: '收入/50000/薪資',
    scope: 'both', groupCmd: 'cmd_expense', feat: 'feat_expense' },
  { key: CATEGORY_COMMAND, group: '記帳', usage: CATEGORY_COMMAND, note: '看記帳可用的大類、細項、對象',
    scope: 'both', groupCmd: 'cmd_expense', feat: 'feat_expense' },
  { key: '幫我記', group: '雜記', usage: ROUTE_TABLE['幫我記'].usage, example: '幫我記/週末去看那家書店',
    note: '不用分類，之後進 App 雜記按 🏷️ 再分', scope: 'private', feat: 'feat_notes' },
  { key: QUERY_PREFIX, group: '查詢', usage: QUERY_USAGE, example: '查/這個月花多少',
    note: '問題裡加 [類別] 只查那一類雜記，例：查/[文章] 最近存了什麼', scope: 'both', groupCmd: 'cmd_query', feat: '' },
  // ADR-020：不是前綴、是「訊息裡有網址」。ADR-030：只在開了 cmd_clips 的群組收（groupClipReply_），一對一只回指路
  { key: CLIP_COMMAND_KEY, group: '收藏', usage: CLIP_COMMAND_KEY, example: 'https://www.instagram.com/p/…',
    note: '丟到圖書館群組：自動收藏全文與每一張圖，幾分鐘後在 App 看；其他網址只存連結', scope: 'group', groupCmd: 'cmd_clips', feat: 'feat_clips' },
  { key: CLIP_REPORT_COMMAND, group: '收藏', usage: CLIP_REPORT_COMMAND, note: '看最近一期圖書館週報（短版）',
    scope: 'group', groupCmd: 'cmd_clips', feat: 'feat_clips' },
  { key: '買', group: '股票', usage: STOCK_TRADE_USAGE, example: '買/0050/1000/190.5', scope: 'private', feat: 'feat_stock' },
  { key: '賣', group: '股票', usage: '賣/代號/數量/價格[/持有者]', example: '賣/0050/500/195', scope: 'private', feat: 'feat_stock' },
  { key: '股', group: '股票', usage: STOCK_QUOTE_USAGE, example: '股/0050', note: '現價與你的持股', scope: 'private', feat: 'feat_stock' },
  { key: PAIR_COMMAND, group: '帳號與裝置', usage: PAIR_COMMAND, note: '拿 App 的配對碼', scope: 'private', feat: '' },
  { key: RENEW_COMMAND, group: '帳號與裝置', usage: RENEW_USAGE, note: 'App 閒置太久要續期時', scope: 'private', feat: '' },
  { key: 'whoami', group: '帳號與裝置', usage: 'whoami', note: '查自己的 userId（群組裡會多給群組 ID）', scope: 'both', feat: '' },
  { key: REGISTER_PREFIX, group: '帳號與裝置', usage: REGISTER_USAGE, note: '還沒註冊的人用', scope: 'private', feat: '' },
  { key: INIT_COMMAND, group: '管理', usage: INIT_COMMAND, note: '部署後的安裝步驟，可重複執行', scope: 'private', feat: '', adminOnly: true },
  { key: '?', group: '說明', usage: '? 或 指令', note: '看這份字典', scope: 'both', feat: '' }
];
var COMMAND_SCOPE_LABEL = { private: '限一對一', group: '限群組', both: '一對一、群組都可以' };

function isHelpCommand_(text) {
  return HELP_COMMANDS.indexOf(String(text || '').trim()) !== -1;
}

/**
 * 這個人在這個地方能用哪些指令。
 *  where：'private'（一對一）｜'group'（群組，另看 groupRecord 的 cmd_* 開關）｜'pwa'（App 的字典：不分聊天室）
 * 群組裡的指令還要過本人的白名單與功能權限——跟真的執行時同一套判斷（canUse_）。
 */
function commandsFor_(user, where, groupRecord) {
  var isAdmin = truthy_((user || {}).is_admin);
  return COMMANDS.filter(function (c) {
    if (c.adminOnly && !isAdmin) return false;
    if (c.feat && !canUse_(user, c.feat)) return false;
    if (where === 'private') return c.scope !== 'group';
    if (where === 'group') {
      if (c.scope === 'private') return false;
      return c.groupCmd ? truthy_((groupRecord || {})[c.groupCmd]) : true;
    }
    return true;
  });
}

function commandDictionaryText_(cmds, where) {
  var lines = ['📖 指令字典（' + (where === 'group' ? '這個群組' : '一對一') + '，只列你能用的）'];
  COMMAND_GROUPS.forEach(function (g) {
    var items = cmds.filter(function (c) { return c.group === g; });
    if (!items.length) return;
    lines.push('');
    lines.push('【' + g + '】');
    items.forEach(function (c) {
      lines.push('・' + c.usage + (c.note ? '　' + c.note : ''));
      if (c.example) lines.push('　例：' + c.example);
    });
  });
  return lines.join('\n');
}

/** 一對一的 ?／指令 */
function handleHelpCommand_(userId) {
  return commandDictionaryText_(commandsFor_(lineUserById_(userId), 'private'), 'private');
}

/**
 * 群組裡的 ?／指令。家族群組裡「?」常常只是聊天，所以**沒啟用的群組一律不回**（不插嘴）；
 * 啟用的群組才回，而且只列這個群組開放的、發問者本人能用的。
 */
function groupHelpReply_(text, source, userId) {
  var all = lineGroupsCached_();
  if (!all.ok) return null;
  var g = findGroup_(all, chatIdOf_(source));
  if (!g || !truthy_(g.record.is_active) || String(g.record.left_at == null ? '' : g.record.left_at).trim()) return null;
  if (!userId) return null;
  var w = writeGate_(userId, 'LINE 群組 ' + firstLine_(text));
  if (!w.allowed) return null;
  return commandDictionaryText_(commandsFor_(w.user || lineUserById_(userId), 'group', g.record), 'group');
}

/** PWA 設定頁「📖 指令字典」（action=commandDict，點開才抓）。不分聊天室，標出各指令能在哪裡用 */
function commandDictForPwa_(caller) {
  var cmds = commandsFor_(caller.user, 'pwa');
  return {
    success: true,
    groups: COMMAND_GROUPS.map(function (g) {
      return { group: g, items: cmds.filter(function (c) { return c.group === g; }).map(function (c) {
        return { usage: c.usage, example: c.example || '', note: c.note || '', scope: COMMAND_SCOPE_LABEL[c.scope] };
      }) };
    }).filter(function (x) { return x.items.length; })
  };
}

/**
 * 線上後端的發行號，附在「沒有這個前綴」回覆的最後一行，用來確認部署的是哪一版。
 *
 * BUILD_INFO 由 CI 在 clasp push 前寫進 build-info.gs（不進 git）。GAS 各檔共用
 * 全域，這裡在「呼叫時」才讀，所以跟檔案載入順序無關。讀不到就明講未知：
 * 代表這份程式不是 CI 部署的（例如在編輯器手改過），那正是要被看見的事。
 *
 * 只加在「沒有這個前綴」：它排在白名單之後，陌生人看不到版本資訊。
 */
function versionLine_() {
  var info = typeof BUILD_INFO === 'undefined' ? null : BUILD_INFO;
  if (!info || !info.sha) return '目前版本：未知（不是由 CI 部署的程式）';
  return '目前版本：#' + info.run + ' · main@' + info.sha + '（' + info.builtAt + '）';
}

/** 分類打錯或沒填時的提示。從設定產生，大類＋細項（ADR-013 T3） */
function categoryListMessage_(cfg) {
  return '目前可用分類（細項也可以直接打）：\n' + expenseCategoryTable_(cfg || expenseConfig_(), false);
}

function formatTaskSuccess_(parsed) {
  var priority = parsed.priority || DEFAULT_PRIORITY;
  var lamp = { H: '🔴', M: '🟡', L: '🟢' }[priority] || '🟡';
  return '✅ 已新增任務\n' + lamp + ' ' + parsed.content;
}

function formatExpenseSuccess_(parsed, route) {
  var isIncome = route.expenseType === 'income';
  var head = '✅ 已記錄' + (isIncome ? '收入' : '支出');
  var line = (isIncome ? '+' : '-') + '$' + formatAmount_(parsed.amount) + '　' + parsed.category +
    (parsed.subcategory ? '＞' + parsed.subcategory : '');
  var out = parsed.note ? head + '\n' + line + '\n📝 ' + parsed.note : head + '\n' + line;
  // 用到別名時講一聲：不然打「餐飲」卻看到「飲食」，會以為記錯
  if (parsed.alias) out += '\n（' + parsed.alias + '已記為 ' + parsed.category + '）';
  return out;
}

/** 千分位。小數點後不分節（邊界在「.」是 \b 而非 \B，不會被誤插）。 */
function formatAmount_(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatReminderSuccess_(parsed) {
  return '🔔 已新增提醒\n' + parsed.content;
}

function summarizeReminder_(parsed) {
  return '提醒「' + parsed.content + '」';
}

function summarizeTask_(parsed) {
  return '任務「' + parsed.content + '」／優先度 ' + (parsed.priority || DEFAULT_PRIORITY);
}

function summarizeExpense_(parsed, route) {
  var label = route.expenseType === 'income' ? '收入' : '支出';
  return label + ' ' + parsed.category + (parsed.subcategory ? '＞' + parsed.subcategory : '') + ' ' + parsed.amount +
    (parsed.note ? '（' + parsed.note + '）' : '');
}

/**
 * 回覆使用者。權杖放指令碼屬性，不寫進原始碼。
 *
 * 回覆失敗只記錄不拋出——寫入已經成功了，不該因為回覆失敗讓 LINE 重送。
 * 但一定要把 LINE 的回應碼記進 Log：沒有它，「權杖沒設」「權杖錯了」
 * 「權杖是別的 Channel 的」從外面看起來全都是同一種安靜的失敗。
 */
/** 從網頁複製權杖常會帶到換行或空白，前後修掉，否則 LINE 會回 401 */
function lineToken_() {
  var raw = PropertiesService.getScriptProperties().getProperty('LINE_CHANNEL_ACCESS_TOKEN');
  return raw ? String(raw).trim() : '';
}

function lineReply_(replyToken, text) {
  if (!replyToken) return;

  var token = lineToken_();

  if (!token) {
    console.log('回覆略過：指令碼屬性 LINE_CHANNEL_ACCESS_TOKEN 不存在或是空字串');
    lineReplyFailLog_('權杖沒設', 'LINE_CHANNEL_ACCESS_TOKEN 不存在或是空字串');
    return;
  }
  console.log('權杖長度 ' + token.length + ' 字元');

  try {
    var res = callApi_('line_reply', LINE_REPLY_ENDPOINT, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({
        replyToken: replyToken,
        // 帶按鈕的回覆是 { text, quickReply }（ADR-013 T6），其餘是純文字
        messages: [(text && typeof text === 'object')
          ? { type: 'text', text: text.text, quickReply: text.quickReply }
          : { type: 'text', text: text }]
      }),
      muteHttpExceptions: true
    });

    var code = res.getResponseCode();
    if (LINE_REPLIED_AT === null) LINE_REPLIED_AT = Date.now();
    if (code === 200) {
      console.log('LINE 回覆成功');
    } else {
      console.log('LINE 回覆失敗 HTTP ' + code + '：' + res.getContentText());
      lineReplyFailLog_('HTTP ' + code, res.getContentText());
    }
  } catch (err) {
    console.log('LINE 回覆連線失敗：' + err);
    lineReplyFailLog_('連線失敗', String(err && err.message || err));
  }
}

/**
 * ADR-026 D-8：LINE 回覆失敗寫 logs（以前只進 console，從 Sheet 看不到使用者沒收到回覆）。
 * 事件進行中走 LINE_LOG_QUEUE（logTransaction_ 自己會排隊），回覆之後一次寫。
 * 只記狀態碼與 LINE 回的錯誤說明（截短），不記回覆內容；寫失敗不影響主流程
 */
var LINE_REPLY_LOG_SOURCE = 'LINE';
function lineReplyFailLog_(result, detail) {
  try {
    logTransaction_(LINE_REPLY_LOG_SOURCE, '失敗', 'lineReply', '回覆失敗：' + result,
      String(detail == null ? '' : detail).replace(/\s+/g, ' ').slice(0, 200), '', '');
  } catch (err) {
    console.log('寫 logs 失敗（主流程不受影響）：' + err);
  }
}

/* ========================================================================== */
/* LINE 主動推播（ADR-009 §四 C5，動工前置驗證）                                */
/*                                                                            */
/* ⚠️ 目前沒有任何呼叫端。ADR-009 把通知管道列為「條件式決策」：要先用下面的      */
/* testLinePush() 實測 push 端點通不通，通了才接上到期檢查；不通就整塊移入未來票， */
/* 而 C1-C4（到期日欄位、儀表板區塊視覺化）照常上線，不因為 push 卡住被連帶延後。 */
/* ========================================================================== */

/**
 * 主動推一則訊息給某個 userId。text 是字串（文字訊息）或整則訊息物件（例如到期 Flex 卡片）。
 *
 * 與 lineReply_ 的差別只有兩點：端點不同、以及 push 沒有 replyToken 的時效限制，
 * 換來的是配額限制（免費方案每月有則數上限）。權杖共用同一把，所以權杖有沒有效
 * 可以直接沿用 diagnoseLineToken() 的結論，不必另外查。
 *
 * 一樣不拋出：推播失敗不該讓觸發它的那筆流程跟著失敗。但一定要把回應碼記進
 * 執行記錄——沒有它，「權杖沒設」「配額用完」「對方封鎖了官方帳號」從外面看
 * 起來全都是同一種安靜的失敗。
 */
function linePush_(toUserId, text) {
  if (!toUserId) {
    console.log('推播略過：沒有指定對象 userId');
    return { ok: false, code: 0, reason: 'no_target' };
  }

  var token = lineToken_();
  if (!token) {
    console.log('推播略過：指令碼屬性 LINE_CHANNEL_ACCESS_TOKEN 不存在或是空字串');
    return { ok: false, code: 0, reason: 'no_token' };
  }

  try {
    var res = callApi_('line_push', LINE_PUSH_ENDPOINT, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({
        to: toUserId,
        // 到期卡片（ADR-019 C-1）傳的是整則訊息物件（type:'flex'），其餘是純文字
        messages: [(text && typeof text === 'object') ? text : { type: 'text', text: text }]
      }),
      muteHttpExceptions: true
    });

    var code = res.getResponseCode();
    var body = res.getContentText();
    if (code === 200) {
      console.log('LINE 推播成功');
      return { ok: true, code: code, reason: '' };
    }
    console.log('LINE 推播失敗 HTTP ' + code + '：' + body);
    return { ok: false, code: code, reason: firstLine_(body) };
  } catch (err) {
    console.log('LINE 推播連線失敗：' + err);
    return { ok: false, code: 0, reason: String(err) };
  }
}

/**
 * ADR-009 C5 的動工前置驗證——在編輯器裡選這個函式按「執行」，看執行記錄。
 *
 * 對象的挑法：優先讀指令碼屬性 PUSH_TEST_TO；沒設就從 line_users 抓第一位
 * 啟用中的管理者。後者的用意是「不必為了跑一次測試先去設一個屬性」，而管理者
 * 本來就是會被這件事吵到的人。
 *
 * 判讀：
 *   HTTP 200 → push 可行，C5 通知功能照 ADR 實作
 *   HTTP 400 → 多半是對象 userId 不對，或對方沒有加官方帳號為好友
 *   HTTP 401 → 權杖問題，先跑 diagnoseLineToken()
 *   HTTP 429 → 配額用完，這正是 ADR 說「若則數不敷使用再重新評估 Web Push」的訊號
 */
function testLinePush() {
  var target = PropertiesService.getScriptProperties().getProperty('PUSH_TEST_TO');
  target = target ? String(target).trim() : '';

  if (!target) {
    var roster = readLineUsers_();
    if (!roster.ok) {
      console.log('❌ 沒設指令碼屬性 PUSH_TEST_TO，且讀不到 line_users（' + roster.reason + '）');
      return { ok: false, reason: 'no_target' };
    }
    Object.keys(roster.users).some(function (id) {
      var u = roster.users[id];
      if (truthy_(u.is_active) && truthy_(u.is_admin)) { target = id; return true; }
      return false;
    });
  }

  if (!target) {
    console.log('❌ 找不到推播對象：line_users 裡沒有啟用中的管理者，也沒設 PUSH_TEST_TO');
    return { ok: false, reason: 'no_target' };
  }

  console.log('推播對象：' + target.slice(0, 6) + '…（' + target.length + ' 字元）');
  var result = linePush_(target, '【ADR-009 推播測試】看到這則訊息，代表 push 端點可用，週期提醒的通知管道確定走 LINE Push。');

  if (result.ok) {
    console.log('✅ push 可行。ADR-009 C5 條件式決策的條件成立，通知功能照規格實作。');
  } else {
    console.log('❌ push 不可行（' + (result.code || '連線失敗') + '）。依 ADR-009 C5：');
    console.log('   通知這塊移入未來票，C1-C4 到期追蹤與區塊視覺化照常上線，不連帶延後。');
  }
  return result;
}

/* ========================================================================== */
/* 診斷工具                                                                    */
/* ========================================================================== */

/**
 * 權杖健檢——直接在編輯器裡選這個函式按「執行」，不需要重新部署。
 *
 * 編輯器執行的是「目前存檔的程式碼」，而網頁應用程式服務的是「已部署的版本」，
 * 兩者是分開的。所以這支可以在不動部署的情況下，直接問 LINE：這把權杖有效嗎？
 *
 * 結果看「執行記錄」：
 *   HTTP 200 → 權杖有效，問題不在權杖（多半是官方帳號的回應模式設定）
 *   HTTP 401 → 權杖無效：可能誤貼了 Channel secret、複製不完整，或已被重新發行
 *   找不到屬性 → 指令碼屬性沒設成功，或名稱拼錯
 */
function diagnoseLineToken() {
  var raw = PropertiesService.getScriptProperties()
    .getProperty('LINE_CHANNEL_ACCESS_TOKEN');

  if (raw === null) {
    console.log('❌ 找不到指令碼屬性 LINE_CHANNEL_ACCESS_TOKEN（注意大小寫與前後空白）');
    return;
  }

  var token = String(raw).trim();
  console.log('原始長度 ' + String(raw).length + '，去除前後空白後 ' + token.length);
  if (String(raw).length !== token.length) {
    console.log('⚠️ 權杖前後有多餘空白或換行，已在程式裡自動修掉，但建議回頭重存一次');
  }
  if (!token) {
    console.log('❌ 權杖是空字串');
    return;
  }

  var res = callApi_('line_api', 'https://api.line.me/v2/bot/info', {
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  });

  var code = res.getResponseCode();
  console.log('LINE /v2/bot/info 回應 HTTP ' + code);
  console.log(res.getContentText());

  if (code === 200) {
    console.log('✅ 權杖有效。若 LINE 仍不回訊息，請檢查官方帳號的「回應設定」：');
    console.log('   回應模式要是「聊天機器人」，且「自動回應訊息」關閉、「Webhook」開啟。');
  } else if (code === 401) {
    console.log('❌ 權杖無效。確認貼的是 Messaging API 分頁最下方的');
    console.log('   Channel access token (long-lived)，不是 Channel secret。');
  }
}

/**
 * logs 分頁健檢——同樣在編輯器裡直接執行，不需重新部署。
 *
 * 寫 log 的失敗是刻意被吞掉的（不能拖累主流程），所以「log 沒出現」在外面看起來
 * 什麼事都沒發生。這支就是把那個安靜的失敗叫出來講話。
 */
function diagnoseLogSheet() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOG_SHEET_NAME);
  if (!sheet) {
    console.log('❌ 找不到分頁「' + LOG_SHEET_NAME + '」，請先建立並貼上表頭列');
    return;
  }

  var lastCol = sheet.getLastColumn();
  if (sheet.getLastRow() === 0 || lastCol === 0) {
    console.log('❌ 分頁「' + LOG_SHEET_NAME + '」是空的，缺表頭列');
    return;
  }

  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h).trim();
  });
  console.log('目前表頭：' + headers.join(' | '));

  var expected = ['id', 'ts', 'source', 'status', 'input', 'result', 'detail', 'target_row', 'user_id'];
  var missing = expected.filter(function (k) { return headers.indexOf(k) === -1; });

  if (missing.length) {
    // 欄序不影響寫入（依表頭對位），但欄位缺了就是真的漏記，值得挑明
    console.log('❌ 缺少欄位：' + missing.join('、'));
  } else {
    console.log('✅ 欄位齊全（欄序不影響寫入，依表頭對位）');
  }
  console.log('目前資料列數（不含表頭）：' + (sheet.getLastRow() - 1));
}

/**
 * Gemini 健檢——編輯器裡直接選這支執行，不需要重新部署。
 *
 * 存在的理由：模型 ID 會隨 Google 改版而變動，而查詢失敗時使用者只會看到
 * 「AI 暫時無法回應」這一句統一口徑。這支直接問 Google 兩件事：
 *   1. 這把 key 有效嗎
 *   2. 這把 key 現在能用哪些模型（別猜，看清單）
 *
 * 記錄裡若出現 ✅ 但 LINE 仍回「AI 暫時無法回應」，看「執行項目」的
 * Gemini HTTP 行，那裡有 Google 回傳的完整原文。
 */
function diagnoseGemini() {
  var raw = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

  if (raw === null) {
    console.log('❌ 找不到指令碼屬性 GEMINI_API_KEY（注意大小寫與前後空白）');
    console.log('   到 專案設定 → 指令碼屬性 新增，值取自 Google AI Studio。');
    return;
  }

  var key = String(raw).trim();
  console.log('原始長度 ' + String(raw).length + '，去除前後空白後 ' + key.length);
  if (String(raw).length !== key.length) {
    console.log('⚠️ 權杖前後有多餘空白或換行，已在程式裡自動修掉，但建議回頭重存一次');
  }
  if (!key) {
    console.log('❌ GEMINI_API_KEY 是空字串');
    return;
  }

  var model = geminiModel_();
  console.log('目前設定的模型：' + model +
    (model === GEMINI_MODEL_DEFAULT ? '（程式預設值）' : '（來自指令碼屬性 GEMINI_MODEL）'));

  var res = callApi_('gemini', GEMINI_API_BASE, {
    method: 'get',
    headers: { 'x-goog-api-key': key },
    muteHttpExceptions: true
  }, { feature: 'diagnose', model: '' });

  var code = res.getResponseCode();
  console.log('ListModels 回應 HTTP ' + code);

  if (code !== 200) {
    console.log(res.getContentText());
    if (code === 400 || code === 403) {
      console.log('❌ key 無效或未啟用 Generative Language API。');
      console.log('   確認貼的是 Google AI Studio 的 API key，且該專案已啟用此 API。');
    }
    return;
  }

  var models = [];
  try {
    var parsed = JSON.parse(res.getContentText());
    models = (parsed.models || []).filter(function (m) {
      // 只列真的能拿來生成內容的，避免 embedding 之類的混進來誤導
      return (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1;
    }).map(function (m) {
      return String(m.name || '').replace(/^models\//, '');
    });
  } catch (err) {
    console.log('⚠️ 回應解析失敗：' + err);
    return;
  }

  console.log('✅ key 有效。可用於 generateContent 的模型共 ' + models.length + ' 個：');
  models.forEach(function (m) { console.log('   ・' + m); });

  if (models.indexOf(model) === -1) {
    console.log('');
    console.log('❌ 目前設定的「' + model + '」不在上面的清單裡，查詢一定會失敗。');
    console.log('   從清單挑一個（建議選 flash 類，免費額度較寬），');
    console.log('   到 專案設定 → 指令碼屬性 新增 GEMINI_MODEL = 該模型 ID。');
    console.log('   不需要改程式碼，也不需要重新部署後才生效。');
  } else {
    console.log('');
    console.log('✅ 目前設定的模型在可用清單內，查詢應該可以正常運作。');
  }
}


/* ========================================================================== */
/* 群組入口（ADR-013 D-13～D-15，交棒票 T5）                                     */
/*                                                                            */
/* 群組裡的指令過三道門，依序：                                                  */
/*   1. 群組 is_active 為 TRUE 且 left_at 空白（Neil 在 line_groups 打勾）        */
/*   2. 這個群組有開放這類指令（cmd_expense／cmd_tasks／cmd_query，新列預設全開） */
/*   3. 發話者本人過白名單（writeGate_）＋功能權限（canUse_，在 routeLineMessage_）*/
/* whoami 與註冊在所有門之前（不變）；配對、驗證裝置在群組照樣拒絕（不變）。     */
/*                                                                            */
/* ⚠️ 不是指令的訊息一律不回、不寫 logs：家族群組裡大部分的話是聊天，            */
/* 一對一那套「沒有這個前綴喔」搬進群組，bot 會對每一句話插嘴。                   */
/* ========================================================================== */

var LINE_GROUPS_HEADERS = ['group_id', 'name', 'is_active', 'cmd_expense', 'cmd_tasks', 'cmd_query',
  'joined_at', 'left_at', 'created_at', 'updated_at', 'notify_due', 'cmd_gmail', 'notify_gmail', 'cmd_clips', 'notify_clips', 'cmd_memo'];
/** 圖書館群組（ADR-030 D-6）：比照 notify_due，新列與既有列都預設關——家族群組不能因為初始化就開始收網址 */
var CLIP_GROUP_FIELDS = ['cmd_clips', 'notify_clips'];
var GROUP_CMD_FIELDS = ['cmd_expense', 'cmd_tasks', 'cmd_query'];
/** 前綴 → 群組的指令開關。「分類」是記帳的一部分；初始化不在這裡（只限一對一） */
var GROUP_CMD_BY_PREFIX = { '記帳': 'cmd_expense', '收入': 'cmd_expense', '任務': 'cmd_tasks', '提醒': 'cmd_tasks' };
GROUP_CMD_BY_PREFIX[QUERY_PREFIX] = 'cmd_query';
var GROUP_CMD_LABEL = { cmd_expense: '記帳', cmd_tasks: '任務', cmd_query: '查詢', cmd_clips: '圖書館' };
var GROUP_LOG_SOURCE = '群組';
/** join 之後這麼快就 leave：多半是群組裡已經有別的官方帳號（LINE 一個群組只能有一個） */
var GROUP_QUICK_LEAVE_MS = 60000;

function isGroupSource_(source) {
  return !!source && (source.type === 'group' || source.type === 'room');
}

/** 建表方式比照 ensureLineUsersSheet_：只建表頭 */
function ensureLineGroupsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LINE_GROUPS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(LINE_GROUPS_SHEET);
    sheet.appendRow(LINE_GROUPS_HEADERS);
    return sheet;
  }
  if (sheet.getLastRow() === 0) sheet.appendRow(LINE_GROUPS_HEADERS);
  return sheet;
}

/** 整張讀進來 → { ok, sheet, headers, rows:[{row, record}] }。分頁不存在＝還沒有任何群組（ok） */
function readLineGroups_() {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LINE_GROUPS_SHEET);
    if (!sheet) return { ok: true, sheet: null, headers: [], rows: [] };
    var headers = sheetHeaders_(sheet);
    var lastRow = sheet.getLastRow();
    if (lastRow < 2 || !headers.length) return { ok: true, sheet: sheet, headers: headers, rows: [] };
    var values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
    var rows = [];
    values.forEach(function (line, i) {
      var rec = {};
      headers.forEach(function (h, c) { rec[h] = line[c]; });
      if (String(rec.group_id || '').trim()) rows.push({ row: i + 2, record: rec });
    });
    return { ok: true, sheet: sheet, headers: headers, rows: rows };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * 三道門用的群組設定：先問快取（5 分鐘，比照白名單），沒有才讀 Sheet（2026-10-06 效能調整）。
 * 以前每則群組訊息、每次按按鈕都要讀一次 line_groups。只快取成功的讀取；
 * 改了設定的地方（App 的 groupSet、join、leave、補待審列）都會立刻清掉，不必等 5 分鐘。
 */
var LINE_GROUPS_CACHE_KEY = 'adr013_line_groups_v1';
var LINE_GROUPS_CACHE_TTL = 300;
function lineGroupsCached_() {
  var cache = scriptCache_();
  if (cache) {
    var hit = cacheGetJson_(cache, LINE_GROUPS_CACHE_KEY);
    if (hit) return hit;
  }
  var all = readLineGroups_();
  if (!all.ok) return all;
  var light = { ok: true, rows: all.rows.map(function (r) { return { row: r.row, record: r.record }; }) };
  if (cache) {
    try { cache.put(LINE_GROUPS_CACHE_KEY, JSON.stringify(light), LINE_GROUPS_CACHE_TTL); } catch (err) {}
  }
  return light;
}

function invalidateLineGroupsCache_() {
  var cache = scriptCache_();
  if (cache) { try { cache.remove(LINE_GROUPS_CACHE_KEY); } catch (err) {} }
}

function findGroup_(all, chatId) {
  var hit = null;
  (all.rows || []).some(function (r) {
    if (String(r.record.group_id).trim() === chatId) { hit = r; return true; }
    return false;
  });
  return hit;
}

/** 群組名稱（群組摘要 API）。多人聊天室沒有名稱；取不到就留空，不讓 join 因此失敗 */
function lineGroupName_(source) {
  if (!source || source.type !== 'group' || !source.groupId) return '';
  var token = lineToken_();
  if (!token) return '';
  try {
    var res = callApi_('line_api', 'https://api.line.me/v2/bot/group/' + encodeURIComponent(source.groupId) + '/summary', {
      method: 'get', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return '';
    return String(JSON.parse(res.getContentText()).groupName || '').trim();
  } catch (err) {
    console.log('取群組名稱失敗：' + err);
    return '';
  }
}

/**
 * join（或 bot 已在群組裡、這個功能上線前就加入的群組第一次下指令）：
 * 有這一列 → 清掉 left_at、更新 joined_at，**保留原本的啟用與指令設定**（重新邀回沿用，D-15）；
 * 沒有 → 新增待審列（is_active 空白，cmd_* 預設全開，D-14）。
 */
function registerGroup_(source, chatId) {
  var all = readLineGroups_();
  if (!all.ok) throw new Error('讀不到 ' + LINE_GROUPS_SHEET + '：' + all.error);
  var now = new Date().toISOString();
  var name = lineGroupName_(source);
  var hit = findGroup_(all, chatId);
  if (hit) {
    var patch = { left_at: '', joined_at: now, updated_at: now };
    if (name) patch.name = name;
    setDeviceFields_(all.sheet, all.headers, hit.row, patch);
    invalidateLineGroupsCache_();
    return { created: false };
  }
  var sheet = all.sheet || ensureLineGroupsSheet_();
  var headers = all.headers.length ? all.headers : sheetHeaders_(sheet);
  var row = { group_id: chatId, name: name, is_active: '', joined_at: now, left_at: '', created_at: now, updated_at: now };
  GROUP_CMD_FIELDS.forEach(function (f) { row[f] = 'TRUE'; });
  sheet.appendRow(headers.map(function (h) { return row[h] == null ? '' : row[h]; }));
  invalidateLineGroupsCache_();
  return { created: true };
}

/** leave（D-15）：寫 left_at＋logs。離開＝停用（第一道門看 left_at）；1 分鐘內秒退另外標 ⚠️ */
function handleLeave_(event) {
  var src = event.source || {};
  var chatId = chatIdOf_(src);
  var all = readLineGroups_();
  var hit = all.ok ? findGroup_(all, chatId) : null;
  var now = Date.now();
  var quick = false;
  if (hit) {
    var joined = toTime_(hit.record.joined_at);
    quick = isFinite(joined) && now - joined <= GROUP_QUICK_LEAVE_MS;
    setDeviceFields_(all.sheet, all.headers, hit.row, { left_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString() });
    invalidateLineGroupsCache_();
  }
  logTransaction_(JOIN_LOG_SOURCE, quick ? '失敗' : '成功', (src.type || '') + '/' + (chatId || '(沒有 ID)'),
    quick ? '⚠️ 加入 1 分鐘內就離開：疑似群組已有其他官方帳號（LINE 一個群組只能有一個官方帳號）' : '已離開' + (SOURCE_LABELS[src.type] || ''),
    hit ? '' : '（' + LINE_GROUPS_SHEET + ' 沒有這個群組的紀錄）', '', '');
}

/** 群組裡這句話是哪一類指令：回 cmd_* 欄名；只限一對一的回 ''；不是指令（閒聊）回 null */
function groupCommandOf_(text) {
  var t = String(text || '').trim();
  if (t === CATEGORY_COMMAND) return 'cmd_expense';
  if (t === CLIP_REPORT_COMMAND) return 'cmd_clips';
  if (t === INIT_COMMAND) return '';
  var slash = t.indexOf('/');
  if (slash === -1) return null;
  var prefix = t.slice(0, slash).trim();
  // 股票指令只接受私訊（ADR-015 D-8：持股資訊私密，群組不開 cmd_stock）
  if (Object.prototype.hasOwnProperty.call(STOCK_PREFIXES, prefix)) return '';
  return Object.prototype.hasOwnProperty.call(GROUP_CMD_BY_PREFIX, prefix) ? GROUP_CMD_BY_PREFIX[prefix] : null;
}

/**
 * 三道門。過了回 null；沒過回要給使用者看的那句話（D-13）。
 * 第一、二道擋下來寫 logs；第三道的 logs 由 writeGate_ 自己寫（denyWrite_）。
 */
function groupGate_(source, cmd, text, userId) {
  var chatId = chatIdOf_(source);
  var all = lineGroupsCached_();
  if (!all.ok) {
    logTransaction_(GROUP_LOG_SOURCE, '失敗', text, LINE_GROUPS_SHEET + ' 讀不到，擋下', all.error, '', userId);
    return '群組設定暫時讀不到，先擋下來以策安全。';
  }
  var g = findGroup_(all, chatId);
  if (!g) {
    // 這個功能上線前就加入的群組：補一列待審，Neil 打勾就能用
    try { registerGroup_(source, chatId); } catch (err) { console.log('補群組列失敗：' + err); }
  }
  if (!g || !truthy_(g.record.is_active) || String(g.record.left_at == null ? '' : g.record.left_at).trim()) {
    logTransaction_(GROUP_LOG_SOURCE, '失敗', text, '群組還沒啟用', 'group=' + chatId, '', userId);
    return '這個群組還沒啟用 Neil OS。\n請管理者到 ' + LINE_GROUPS_SHEET + ' 分頁把這個群組的 is_active 打勾。';
  }
  if (!truthy_(g.record[cmd])) {
    logTransaction_(GROUP_LOG_SOURCE, '失敗', text, '群組沒有開放' + GROUP_CMD_LABEL[cmd], 'group=' + chatId + '｜' + cmd, '', userId);
    return '這個群組沒有開放「' + GROUP_CMD_LABEL[cmd] + '」。';
  }
  if (!userId) return '取不到你的 userId（電腦版 LINE 在群組裡可能不會附上），請改用手機再傳一次。';
  var w = writeGate_(userId, 'LINE 群組 ' + firstLine_(text));
  if (!w.allowed) {
    // 未註冊者給一句友善的指路，不是冷冰冰的「沒有權限」（D-13）
    if (w.error === 'not_on_whitelist' || w.error === 'missing_line_id') {
      return '你還沒註冊 Neil OS，私訊我傳 whoami 就能開始。';
    }
    return lineDeniedMessage_(w.error);
  }
  return null;
}

/**
 * 開了 notify_* 的群組：啟用、這個開關打勾、bot 沒離開（ADR-014 notify_* 同一套判斷）。
 * 回 { ok, groups:[line_groups 那一列] }；讀不到回 { ok:false, error }。Mail 彙總與圖書館週報共用（ADR-030 D-3）
 */
function notifyGroups_(field) {
  var all = readLineGroups_();
  if (!all.ok) return { ok: false, error: all.error };
  return { ok: true, groups: all.rows.map(function (r) { return r.record; }).filter(function (g) {
    return truthy_(g.is_active) && truthy_(g[field]) && !keyValue_(g.left_at);
  }) };
}

/** logs 只露群組 id 前 3 碼（比照 Gmail 推播，ADR-026 D-7b） */
function groupIdShort_(id) {
  return String(id == null ? '' : id).trim().slice(0, 3) + '…';
}

/**
 * 群組裡不是指令的一句話：圖書館群組收網址（ADR-030 D-1、D-4）。
 * 門依序：訊息裡有網址 → 群組啟用、bot 沒離開、cmd_clips 打勾 → 發話者在白名單且啟用 → feat_clips（clipLineReply_）。
 * **任一門不過都回 null、不寫 logs**：家族群組裡丟連結是聊天，不能被收、也不能插嘴。
 * 所以這裡不用 groupGate_／writeGate_（它們擋下來會回話、寫 logs），而是直接讀（有快取的）群組設定與名單。
 */
function groupClipReply_(text, source, userId) {
  if (!userId || !clipFoundIn_(text).length) return null;
  var all = lineGroupsCached_();
  if (!all.ok) return null;
  var chatId = chatIdOf_(source);
  var g = findGroup_(all, chatId);
  if (!g || !truthy_(g.record.is_active) || keyValue_(g.record.left_at) || !truthy_(g.record.cmd_clips)) return null;
  var roster = lineUsersRoster_();
  var user = roster.ok ? roster.users[String(userId).trim()] : null;
  if (!user || !truthy_(user.is_active)) return null;
  return clipLineReply_(text, userId, chatId);
}

/** 一對一碰到圖書館的東西：有 feat_clips 才指路（ADR-030 D-2、D-5）；沒有的人回 null，照舊「看不懂這個指令」。不寫 logs */
function clipDmHint_(userId, hint) {
  return canUse_(lineUserById_(userId), CLIPS_FEATURE) ? hint : null;
}

/**
 * 「初始化」：line_groups 補 cmd_clips、notify_clips（ADR-030 D-6）。補上的欄是空白＝關，
 * 既有群組（包括家族群組）不會因為初始化就開始收網址或收週報。可重複執行
 */
function installClipGroupColumns_() {
  var g = ensureColumnsOnSheet_(ensureLineGroupsSheet_(), CLIP_GROUP_FIELDS);
  if (g.reason) return { level: 'warn', changed: false, text: '⚠️ ' + LINE_GROUPS_SHEET + ' 沒有表頭，沒有補 ' + CLIP_GROUP_FIELDS.join('／') };
  if (g.added.length) invalidateLineGroupsCache_();
  return { level: 'ok', changed: g.added.length > 0,
    text: (g.added.length ? LINE_GROUPS_SHEET + ' 補上：' + g.added.join('、') : LINE_GROUPS_SHEET + ' 的 ' + CLIP_GROUP_FIELDS.join('／') + ' 已齊備') +
      '（預設關；圖書館群組那一列請勾 is_active、cmd_clips、notify_clips）' };
}

/** 群組裡的一句話 → 要回的訊息；null＝不回（不是指令） */
function groupMessageReply_(text, source, userId) {
  // 配對／驗證裝置：在群組一律拒絕（它自己會講原因），不必過門
  var device = handleDeviceCommand_(text, source, userId);
  if (device !== null) return device;
  // 等待到期日（ADR-014 D-21）：只認建立者本人在同一個群組的下一句，其他人的話照常不理
  var waited = taskDateWaitReply_(text, source, userId);
  if (waited !== null) return waited;
  if (isHelpCommand_(text)) return groupHelpReply_(text, source, userId);
  var cmd = groupCommandOf_(text);
  // 不是指令：只有圖書館群組（cmd_clips）收網址，其餘照舊不回（ADR-030 D-4）
  if (cmd === null) return groupClipReply_(text, source, userId);
  if (cmd === '') return '「' + String(text).trim() + '」只能在跟 bot 的一對一聊天室用。';
  var denied = groupGate_(source, cmd, text, userId);
  if (denied !== null) return denied;
  return routeLineMessage_(text, userId, chatIdOf_(source));
}

/* ========================================================================== */
/* 群組「幫我記」（NL-1216-GROUP-MEMO）                                          */
/*                                                                            */
/* 在指定群組用「幫我記/內容」，只替發話者本人新增一筆未分類雜記，群組只回「記下了」。*/
/* 信任模型跟既有群組指令同一套（Neil 2026-12-17 拍板「沿用舊架構」）：             */
/* payload 的 userId＋白名單＋群組開關＋feat_*，不另外要求驗簽或轉送層。          */
/* 門依序（任一不過都不寫）：                                                    */
/*   1. 群組（不收 room）、不是引用回覆                                         */
/*   2. 群組啟用、bot 沒離開、cmd_memo 打勾（新欄空白＝關）                       */
/*   3. 綁定（指令碼屬性 group_memo_binding，App 由本人親手綁）：                 */
/*      這個群組＝綁定的那一個群組，發話者＝綁定的本人（不看 is_admin）            */
/*      部署端另有 GROUP_MEMO_GROUP_IDS／GROUP_MEMO_OWNER_IDS 時，也要在名單內     */
/*   4. 白名單啟用中、雜記模組開著、有 feat_notes（跟一對一同一套）               */
/*   5. 內容不是空白、事件有 webhookEventId、事件不超過 6 小時                     */
/*   6. 同一個 webhookEventId 只寫一次（鎖＋快取＋notes.src_event）               */
/* 1～3 不過：不回、不寫 logs（別的群組、別人的訊息不留痕，比照 recordLinePerf_）。 */
/* 4 之後：logs 只寫原因代碼與字數，**不寫正文、userId、群組 id**；回覆一律不帶正文。 */
/* ========================================================================== */

var GROUP_MEMO_PREFIX = '幫我記';
var GROUP_MEMO_FIELD = 'cmd_memo';
var GROUP_MEMO_OK_REPLY = '記下了';
var GROUP_MEMO_FAIL_REPLY = '沒記到，請稍後再試。';
var GROUP_MEMO_LOG_INPUT = '幫我記（群組）';
var GROUP_MEMO_SEEN_PREFIX = 'gmemo_ev_';
/** CacheService 上限就是 6 小時；接受窗口跟去重窗口一樣長，窗口內的重送／重放都只寫一次 */
var GROUP_MEMO_SEEN_TTL = 21600;
var GROUP_MEMO_MAX_AGE_MS = GROUP_MEMO_SEEN_TTL * 1000;
var GROUP_MEMO_LOCK_MS = 5000;
/** notes 上的穩定事件鍵欄（跟雜記同一次寫入）：快取被提早清掉也查得到這個事件寫過沒 */
var GROUP_MEMO_EVENT_FIELD = 'src_event';
var GROUP_MEMO_EVENT_PREFIX = 'line:';
/**
 * 唯一核准的群組與本人（指令碼屬性，程式自己寫，JSON：{ group_id, owner_id, at }）。
 * 只由 App 的群組設定寫（groupSet_ 的 cmd_memo）：管理者親手按＝把「自己」綁到這個群組；
 * 不能替別人綁，綁了之後別人不能改綁。值是真實 ID，只留在指令碼屬性、不進 repo
 */
var GROUP_MEMO_BINDING_KEY = 'group_memo_binding';

/** 「幫我記/…」（前綴前後可有空白）。沒有「/」的「幫我記」不算，照舊走一般群組路徑（不回） */
function isGroupMemoCommand_(text) {
  var t = String(text || '').trim();
  var slash = t.indexOf('/');
  return slash !== -1 && t.slice(0, slash).trim() === GROUP_MEMO_PREFIX;
}

/** 部署端另外限定的本人名單（指令碼屬性 GROUP_MEMO_OWNER_IDS，逗號或空白分隔）。沒設＝不另外限定（仍要綁定） */
function groupMemoOwners_() {
  var out = {};
  try {
    String(PropertiesService.getScriptProperties().getProperty('GROUP_MEMO_OWNER_IDS') || '')
      .split(/[,，\s]+/).forEach(function (x) { x = x.trim(); if (x) out[x] = true; });
  } catch (err) { return {}; }
  return out;
}

/** 部署端另外限定的群組名單（指令碼屬性 GROUP_MEMO_GROUP_IDS，逗號或空白分隔）。沒設＝不另外限定（仍要綁定） */
function groupMemoAllowedGroups_() {
  var out = {};
  try {
    String(PropertiesService.getScriptProperties().getProperty('GROUP_MEMO_GROUP_IDS') || '')
      .split(/[,，\s]+/).forEach(function (x) { x = x.trim(); if (x) out[x] = true; });
  } catch (err) { return {}; }
  return out;
}

/** 名單沒設＝不另外限定；有設就要在名單內。讀不到屬性：groupMemoOwners_／AllowedGroups_ 回空＝不限定，所以另判 */
function groupMemoListed_(list, id) {
  return !Object.keys(list).length || list[id] === true;
}

/**
 * 目前的綁定：{ group_id, owner_id, at }；沒綁、壞掉、讀不到 → null（fail-closed：沒人能用）。
 * 讀不到屬性時丟例外的話也當 null
 */
function groupMemoBinding_() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(GROUP_MEMO_BINDING_KEY);
    if (!raw) return null;
    var b = JSON.parse(raw);
    var gid = String((b && b.group_id) || '').trim(), uid = String((b && b.owner_id) || '').trim();
    if (!gid || !uid) return null;
    return { group_id: gid, owner_id: uid, at: String(b.at || '') };
  } catch (err) { return null; }
}

/** 這個群組＋這個人能不能用群組「幫我記」（綁定＋部署端名單）。LINE 寫入與 App 顯示都用這一條 */
function groupMemoAuthorized_(groupId, userId) {
  var b = groupMemoBinding_();
  if (!b || b.group_id !== groupId || b.owner_id !== userId) return false;
  return groupMemoListed_(groupMemoAllowedGroups_(), groupId) && groupMemoListed_(groupMemoOwners_(), userId);
}

/* -------------------------------------------------------------------------- */
/* 群組「幫我記」的開關＝本人綁定（NL-1216-GROUP-MEMO，沿用既有群組指令的權限架構）  */
/*                                                                            */
/* 開：管理者親手按，把「自己」（裝置 token 認出的 caller.line_id）綁到這一個群組。  */
/*     不能替別人綁；已經有人綁了，別人不能改綁；自己已綁別的群組，要先關那個。     */
/*     還要：自己在白名單啟用中、有 feat_notes；群組 bot 沒離開；                   */
/*     部署端有設 GROUP_MEMO_GROUP_IDS／GROUP_MEMO_OWNER_IDS 時也要在名單內。      */
/* 關：任何管理者都能關（出事要能立刻關）。關掉綁定的那個群組＝解除綁定，          */
/*     不管是本人還是別的管理者關的（Neil 09:46：App 管理者權限就是設定授權，        */
/*     解除綁定也只走 App，不需要進 GAS 刪屬性）。解除後，誰再開就綁誰自己。         */
/*     綁定的群組已經不在表上（被刪列）＝失效綁定，不擋別人開。                     */
/* 綁定存在指令碼屬性 group_memo_binding（真實 ID 只在這裡，不進 repo）。          */
/* -------------------------------------------------------------------------- */

function groupMemoDenied_(caller, hit, id, why, code) {
  try { logTransaction_(SETTINGS_LOG_SOURCE, '失敗', 'groupSet ' + (hit.record.name || id), 'cmd_memo ' + why, 'group_id=' + id, '', caller.line_id); } catch (err) {}
  return { error: code };
}

/** caller 自己能不能當「幫我記」的本人（不看是哪個群組） */
function groupMemoCanClaim_(caller) {
  var u = caller.user || {};
  if (!truthy_(u.is_admin) || !truthy_(u.is_active)) return false;
  if (!canUse_(u, FEATURE_BY_SHEET.notes)) return false;
  return groupMemoListed_(groupMemoOwners_(), keyValue_(caller.line_id));
}

function groupMemoSet_(caller, all, hit, id, on) {
  var out = groupMemoSetLocked_(caller, all, hit, id, on);
  // 被擋時也帶最新綁定狀態，App 照著把按鈕改對（不用重新整理）
  if (out && out.error && /^memo_/.test(out.error)) out.memo = groupMemoView_(caller, all);
  return out;
}

function groupMemoSetLocked_(caller, all, hit, id, on) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { error: 'busy' };
  try {
    var me = keyValue_(caller.line_id);
    var binding = groupMemoBinding_();
    // 綁定的群組已不在表上＝失效綁定：App 看不到、也關不掉它，所以不讓它卡住別人
    if (binding && !all.rows.some(function (r) { return keyValue_(r.record.group_id) === binding.group_id; })) binding = null;
    var headers = all.headers;
    var props = PropertiesService.getScriptProperties();
    if (on) {
      if (binding && binding.owner_id !== me) return groupMemoDenied_(caller, hit, id, '已由另一位管理者綁定，要先在 App 解除才能改綁', 'memo_bound_other');
      if (binding && binding.group_id !== id) return groupMemoDenied_(caller, hit, id, '你已綁定另一個群組，一次只能一個', 'memo_other_group');
      if (!groupMemoCanClaim_(caller)) return groupMemoDenied_(caller, hit, id, '只有本人（白名單啟用、有雜記權限）能綁定', 'memo_owner_only');
      if (!groupMemoListed_(groupMemoAllowedGroups_(), id)) return groupMemoDenied_(caller, hit, id, '這個群組未列入允許名單，不能開', 'memo_group_not_allowed');
      if (keyValue_(hit.record.left_at)) return { error: 'group_left' };
      ensureColumnsOnSheet_(all.sheet, [GROUP_MEMO_FIELD]);
      headers = sheetHeaders_(all.sheet);
      if (!binding) props.setProperty(GROUP_MEMO_BINDING_KEY, JSON.stringify({ group_id: id, owner_id: me, at: new Date().toISOString() }));
    } else {
      // 關掉綁定的那一個群組＝解除綁定（本人或別的管理者都一樣；只能從 App 這條已授權的路）
      if (binding && binding.group_id === id) props.deleteProperty(GROUP_MEMO_BINDING_KEY);
    }
    if (headers.indexOf(GROUP_MEMO_FIELD) !== -1) {
      setDeviceFields_(all.sheet, headers, hit.row, { updated_at: new Date().toISOString(), cmd_memo: on ? 'TRUE' : '' });
    }
    invalidateLineGroupsCache_();
    settingsLog_(caller, 'groupSet ' + (hit.record.name || id), 'cmd_memo → ' + (on ? '開（綁定本人）' : '關（解除綁定）'), 'group_id=' + id);
    var fresh = readLineGroups_();
    return { success: true, group_id: id, field: 'cmd_memo', value: on ? 'TRUE' : '', memo: groupMemoView_(caller, fresh.ok ? fresh : all) };
  } finally {
    lock.releaseLock();
  }
}

/**
 * App 用的綁定狀態（只回給管理者看的 adminView／groupSet）：
 *   bound      有沒有人綁
 *   group_id   綁的群組（只在表上有這個群組時回；不多帶別的 id）
 *   mine       綁的是不是 caller 自己（本人的 line_id 不回）
 *   can_claim  caller 能不能當本人
 *   allowed_ids 部署端有設群組名單時，表上有、且在名單的群組；沒設＝null（不另外限定）
 */
function groupMemoView_(caller, all) {
  var ids = all.rows.map(function (r) { return keyValue_(r.record.group_id); }).filter(Boolean);
  var b = groupMemoBinding_();
  if (b && ids.indexOf(b.group_id) === -1) b = null;   // 綁定的群組不在表上＝失效（跟 groupSet_ 同一套）
  var list = groupMemoAllowedGroups_();
  return {
    bound: !!b,
    group_id: b && ids.indexOf(b.group_id) !== -1 ? b.group_id : '',
    mine: !!b && b.owner_id === keyValue_(caller.line_id),
    can_claim: groupMemoCanClaim_(caller),
    allowed_ids: Object.keys(list).length ? ids.filter(function (gid) { return list[gid]; }) : null
  };
}

/** logs：source 照一對一寫「雜記」；input 固定字串、user_id 留白——不留正文與識別碼 */
function groupMemoLog_(status, result, code, row) {
  logTransaction_(ROUTE_TABLE[GROUP_MEMO_PREFIX].logSource, status, GROUP_MEMO_LOG_INPUT, result, code ? 'code=' + code : '', row || '', '');
}

/** 群組「幫我記/」→ 要回的話；null＝不回 */
function groupMemoReply_(event, text) {
  var src = (event && event.source) || {};
  var msg = (event && event.message) || {};
  if (src.type !== 'group') return null;
  if (msg.quotedMessageId) return null;
  var userId = String(src.userId || '').trim();
  if (!userId) return null;
  var all = lineGroupsCached_();
  if (!all.ok) return null;
  var g = findGroup_(all, chatIdOf_(src));
  if (!g || !truthy_(g.record.is_active) || keyValue_(g.record.left_at) || !truthy_(g.record[GROUP_MEMO_FIELD])) return null;
  // Sheet 上手動勾了 cmd_memo、但不是綁定的群組或本人：照樣不收
  if (!groupMemoAuthorized_(keyValue_(g.record.group_id), userId)) return null;

  var user = lineUserById_(userId);
  if (!user || !truthy_(user.is_active)) { groupMemoLog_('失敗', '發話者不在白名單或已停用', 'not_active'); return GROUP_MEMO_FAIL_REPLY; }
  if (sheetModuleOff_('notes')) { groupMemoLog_('失敗', '「雜記」模組已停用', 'module_off'); return GROUP_MEMO_FAIL_REPLY; }
  if (!canUse_(user, FEATURE_BY_SHEET.notes)) { groupMemoLog_('失敗', '沒有「雜記」功能的權限', 'forbidden'); return GROUP_MEMO_FAIL_REPLY; }

  var content = String(text).slice(String(text).indexOf('/') + 1).trim();
  if (!content) { groupMemoLog_('失敗', '缺少內容，不收', 'empty'); return null; }
  var evId = String(event.webhookEventId || '').trim();
  if (!evId) { groupMemoLog_('失敗', '事件沒有 webhookEventId，無法保證只寫一次', 'no_event_id'); return GROUP_MEMO_FAIL_REPLY; }
  var ts = Number(event.timestamp);
  if (!isFinite(ts) || Date.now() - ts > GROUP_MEMO_MAX_AGE_MS) { groupMemoLog_('失敗', '事件超過 6 小時，不收', 'stale'); return null; }
  return groupMemoWrite_(evId, content, userId);
}

/**
 * 鎖內：先看這個事件寫過沒，沒寫過才寫。去重證據有兩層：
 *   1. 快取（快）——可能被提早清掉，所以只當捷徑
 *   2. notes 的 src_event 欄（可靠）——跟雜記**同一次 setValues** 寫進去，有雜記就一定有鍵
 * 跟 PWA 的 upsert 同一把 script lock，不會跟 App 搶同一列。
 */
function groupMemoWrite_(evId, content, userId) {
  var cache = scriptCache_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(GROUP_MEMO_LOCK_MS)) { groupMemoLog_('失敗', '忙碌中，沒拿到鎖', 'busy'); return GROUP_MEMO_FAIL_REPLY; }
  var key = GROUP_MEMO_SEEN_PREFIX + evId;
  var eventKey = GROUP_MEMO_EVENT_PREFIX + evId;
  try {
    var seen = false;
    try { seen = !!(cache && cache.get(key)); } catch (err) { seen = false; }
    if (!seen) seen = noteEventExists_(eventKey);
    if (seen) {
      try { if (cache) cache.put(key, '1', GROUP_MEMO_SEEN_TTL); } catch (err) {}
      groupMemoLog_('略過', '同一事件重送，只寫一次', 'duplicate');
      return null;
    }
    var row = appendPlainTextNote_({ id: Date.now(), text: content, created_at: new Date().toISOString(), line_id: userId, src_event: eventKey });
    try { if (cache) cache.put(key, '1', GROUP_MEMO_SEEN_TTL); } catch (err) {}
    groupMemoLog_('成功', '雜記（未分類）' + content.length + ' 字', '', row);
    return GROUP_MEMO_OK_REPLY;
  } catch (err) {
    console.log('群組幫我記寫入失敗：' + (err && err.message ? err.message : err));
    groupMemoLog_('失敗', '寫入失敗', 'write_failed');
    return GROUP_MEMO_FAIL_REPLY;
  } finally {
    lock.releaseLock();
  }
}

/** notes 的 src_event 欄有沒有這個鍵。沒有這欄＝還沒寫過任何群組雜記。讀不到就丟例外（寧可不寫，不寫兩筆） */
function noteEventExists_(eventKey) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('notes');
  if (!sheet) throw new Error('找不到分頁「notes」');
  var col = sheetHeaders_(sheet).indexOf(GROUP_MEMO_EVENT_FIELD) + 1;
  var last = sheet.getLastRow();
  if (!col || last < 2) return false;
  var vals = sheet.getRange(2, col, last - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) if (String(vals[i][0]) === eventKey) return true;
  return false;
}

/**
 * 新增一列雜記，text 欄先設成純文字再寫：「=」「+」「-」「@」開頭的內容不會被 Sheet 當公式或數字。
 * 沒有 src_event 欄就先補（加在最後一欄，舊欄位與 1.0 不受影響）。依實際表頭對位；回列號。呼叫端要持有 script lock
 */
function appendPlainTextNote_(record) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('notes');
  if (!sheet) throw new Error('找不到分頁「notes」');
  if (sheetHeaders_(sheet).length) ensureColumnsOnSheet_(sheet, [GROUP_MEMO_EVENT_FIELD]);
  var headers = sheetHeaders_(sheet);
  var textCol = headers.indexOf('text') + 1;
  if (!headers.length || !textCol) throw new Error('分頁「notes」沒有表頭或 text 欄');
  var row = sheet.getLastRow() + 1;
  sheet.getRange(row, textCol).setNumberFormat('@');
  sheet.getRange(row, 1, 1, headers.length).setValues([headers.map(function (h) {
    return Object.prototype.hasOwnProperty.call(record, h) ? record[h] : '';
  })]);
  return row;
}

/* ========================================================================== */
/* Quick Reply 記帳（ADR-013 D-11，交棒票 T6）                                    */
/*                                                                            */
/* 「記帳/120」→ 大類按鈕 → （有細項就）細項按鈕＋略過 → 記下來。                  */
/* 無狀態：金額、類型、大類、細項都放 postback data，不在伺服器上記「做到哪一步」。 */
/* ⚠️ 防重複點擊：data 帶一次性 nonce，記下來那一刻在 CacheService 標記 10 分鐘，  */
/* 同一個 nonce 第二次只回「這筆已經記過了」——不加的話手指多點一下就是兩筆帳。     */
/* ========================================================================== */

/** LINE 一則訊息最多 13 個 Quick Reply 按鈕；標籤最多 20 字 */
var QUICK_REPLY_MAX = 13;
var QUICK_LABEL_MAX = 20;
var QUICK_NONCE_PREFIX = 'adr013_qr_';
var QUICK_NONCE_TTL = 600;
var QUICK_SKIP = '-';
var QUICK_LOCK_MS = 5000;

function quickData_(o) {
  return Object.keys(o).filter(function (k) { return o[k] !== undefined && o[k] !== null; })
    .map(function (k) { return k + '=' + encodeURIComponent(String(o[k])); }).join('&');
}

function parseQuickData_(raw) {
  var out = {};
  String(raw || '').split('&').forEach(function (pair) {
    var i = pair.indexOf('=');
    if (i <= 0) return;
    try { out[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1)); } catch (err) {}
  });
  return out;
}

/** 按鈕清單 → quickReply.items。超過上限就截斷，最後一顆換成「其他」（請打完整格式） */
function quickItems_(buttons, base) {
  var list = buttons.slice();
  if (list.length > QUICK_REPLY_MAX) {
    list = list.slice(0, QUICK_REPLY_MAX - 1);
    list.push({ label: '其他', data: { qr: 1, more: 1, k: base.k } });
  }
  return list.map(function (b) {
    var label = String(b.label).slice(0, QUICK_LABEL_MAX);
    return { type: 'action', action: { type: 'postback', label: label, data: quickData_(b.data), displayText: label } };
  });
}

/**
 * 第一步：大類按鈕。nonce 在這裡發，跟著這筆帳一路走到記下來。
 * u＝叫出按鈕的人：群組裡每個人都看得到按鈕，別人按下去的話，帳會記在按的人名下
 */
function quickCategoryPrompt_(prefix, amount, userId) {
  var cfg = expenseConfig_();
  var base = { qr: 1, k: prefix, a: amount, u: userId || '', n: Utilities.getUuid().replace(/-/g, '').slice(0, 16) };
  var buttons = (cfg.categories || []).filter(function (c) { return c.active; }).map(function (c) {
    return { label: c.name, data: Object.assign({}, base, { c: c.name }) };
  });
  return {
    text: '選一個分類（' + prefix + ' $' + formatAmount_(amount) + '）',
    quickReply: { items: quickItems_(buttons, base) }
  };
}

/** postback 事件：先過門（群組三道、一對一白名單），再走下一步 */
function handlePostback_(event) {
  var data = parseQuickData_(event.postback && event.postback.data);
  if (String(data.td) === '1') { handleTaskDatePostback_(event, data); return; }
  if (String(data.tr) === '1') { handleReminderRepeatPostback_(event, data); return; }
  if (String(data.dc) === '1') { handleDueCardPostback_(event, data); return; }
  if (String(data.qr) !== '1') return;
  var src = event.source || {};
  var userId = src.userId || '';
  var input = (data.k || '?') + '/' + (data.a || '?') + '（按鈕' + (data.c ? '：' + data.c + (data.s && data.s !== QUICK_SKIP ? '＞' + data.s : '') : '') + '）';

  var denied = null;
  if (isGroupSource_(src)) {
    denied = groupGate_(src, 'cmd_expense', input, userId);
  } else {
    var w = writeGate_(userId, 'LINE ' + input);
    if (!w.allowed) denied = lineDeniedMessage_(w.error);
  }
  lineReply_(event.replyToken, denied !== null ? denied : quickExpenseStep_(data, userId, input));
}

/** 按了某顆按鈕之後：還要選細項就再給一排按鈕，否則記下來 */
function quickExpenseStep_(data, userId, input) {
  var route = ROUTE_TABLE[data.k];
  if (!route || !route.expenseType) return '這個按鈕看不懂，請重新記一次。';
  if (data.more) return '其他分類請打完整格式：' + route.usage + '\n傳「' + CATEGORY_COMMAND + '」看全部分類。';

  var feature = FEATURE_BY_SHEET[route.sheetName];
  if (!canUse_(lineUserById_(userId), feature)) {
    logTransaction_(data.k, '失敗', input, '沒有「' + FEATURE_LABEL[feature] + '」功能的權限', 'code=forbidden｜' + feature, '', userId);
    return '你沒有「' + FEATURE_LABEL[feature] + '」功能的權限。\n需要的話請管理者到 App 的「成員與權限」打開。';
  }
  var amount = Number(data.a);
  if (!(isFinite(amount) && amount > 0) || !data.n) return '這個按鈕看不懂，請重新記一次。';
  if (data.u && data.u !== userId) return '這組按鈕是別人叫出來的，請他自己點。\n你要記帳的話，自己傳一次「' + data.k + '/金額」。';

  var cfg = expenseConfig_();
  var cat = (cfg.categories || []).filter(function (c) { return c.active && c.name === data.c; })[0];
  if (!cat) return '「' + (data.c || '') + '」這個分類已經不能用了，請重新記一次。';

  // 有細項、還沒選：給細項按鈕＋略過（同一個 nonce 帶下去）
  if (data.s === undefined && cat.subs.length) {
    var base = { qr: 1, k: data.k, a: data.a, u: data.u, n: data.n, c: cat.name };
    var buttons = cat.subs.map(function (s) { return { label: s, data: Object.assign({}, base, { s: s }) }; });
    buttons.push({ label: '略過', data: Object.assign({}, base, { s: QUICK_SKIP }) });
    return { text: '選細項（' + cat.name + '，可以略過）', quickReply: { items: quickItems_(buttons, base) } };
  }
  var sub = (data.s && data.s !== QUICK_SKIP) ? data.s : '';
  if (sub && cat.subs.indexOf(sub) === -1) return '「' + sub + '」這個細項已經不能用了，請重新記一次。';

  // 一次性 nonce：檢查與標記包在同一把鎖裡，兩次幾乎同時的點擊也只會記一筆
  var cache = scriptCache_();
  if (!cache) return '暫時沒辦法用按鈕記帳，請改用完整格式：' + route.usage;
  var key = QUICK_NONCE_PREFIX + data.n;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(QUICK_LOCK_MS)) return '有點忙，請再按一次。';
  try {
    if (cache.get(key)) return '這筆已經記過了 👌';
    cache.put(key, '1', QUICK_NONCE_TTL);
  } finally {
    lock.releaseLock();
  }
  var reply = recordRoute_(data.k, route, { amount: amount, category: cat.name, subcategory: sub, alias: '', note: '' }, userId, input);
  // 寫入失敗就把 nonce 放回去：讓使用者可以再按一次，而不是被說「已經記過了」
  if (/^寫入失敗/.test(String(reply))) { try { cache.remove(key); } catch (err) {} }
  return reply;
}


/* ========================================================================== */
/* LINE「任務/」兩段式日期（ADR-014 D-20／D-21，交棒票 T3）                       */
/*                                                                            */
/* 第一段：「任務/內容」照舊建立 → 回 Quick Reply 問到期日（不按＝不設，不卡入口）。 */
/* 第二段：+N 天／📅 原生日期選擇器／✏️ 自己輸入／不設日期。                       */
/* 按鈕資料全在 postback data 裡（比照記帳按鈕）；只有建立者按得動，同一個 nonce    */
/* 只生效一次。                                                                  */
/*                                                                            */
/* ✏️ 自己輸入是 Neil OS 第一個「對話狀態」：CacheService 記 5 分鐘，             */
/* key＝聊天室＋人。範圍刻意壓小——等的只有一句日期，看到指令就放手。              */
/* ========================================================================== */

var TASK_DATE_TZ = 'Asia/Taipei';
var TASK_DATE_OFFSETS = [1, 3, 7, 10, 30];
var TASK_DATE_NONCE_PREFIX = 'adr014_td_';
var TASK_DATE_NONCE_TTL = 86400;          // 一天：按鈕在聊天室裡留得比記帳久，隔幾小時才按也要擋得住重複
var TASK_DATE_WAIT_PREFIX = 'taskdate:';
var TASK_DATE_WAIT_TTL = 300;             // 5 分鐘（D-21）
var TASK_DATE_HINT = '請回覆日期，例如 1015 或 10/15（5 分鐘內）';
var WEEKDAY_ZH = '日一二三四五六';

/** 今天（台北）。按鈕標籤與「今年已過算明年」都以這一天為準 */
function lineTodayKey_() {
  return Utilities.formatDate(new Date(), TASK_DATE_TZ, 'yyyy-MM-dd');
}

function addDaysKey_(key, n) {
  var d = parseDateKey_(key);
  return d ? keyValue_(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12, 0, 0, 0)) : '';
}

/** '2026-10-15' → '10/15（四）'；wrap=false → '10/15 四'（按鈕標籤用，省字） */
function shortDateLabel_(key, wrap) {
  var d = parseDateKey_(key);
  if (!d) return key;
  var wd = WEEKDAY_ZH.charAt(d.getDay());
  return (d.getMonth() + 1) + '/' + d.getDate() + (wrap === false ? ' ' + wd : '（' + wd + '）');
}

/**
 * 使用者打的日期 → 'YYYY-MM-DD'；看不懂回 ''。純函式。
 * 收：1015、10/15、2026/10/15（全形數字與全形斜線也收）。
 * 沒寫年份時，今年那天已經過了就算明年（今天本身算今年）。不存在的日期（2/30）看不懂。
 */
function parseTaskDateInput_(raw, todayKey) {
  var t = String(raw == null ? '' : raw).trim()
    .replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
    .replace(/／/g, '/');
  var m, y = null, mo, d;
  if ((m = /^(\d{2})(\d{2})$/.exec(t))) { mo = m[1]; d = m[2]; }
  else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(t))) { mo = m[1]; d = m[2]; }
  else if ((m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(t))) { y = Number(m[1]); mo = m[2]; d = m[3]; }
  else return '';
  var today = parseDateKey_(todayKey);
  if (!today) return '';
  var pad = function (n) { return (Number(n) < 10 ? '0' : '') + Number(n); };
  var key = (y || today.getFullYear()) + '-' + pad(mo) + '-' + pad(d);
  if (!parseDateKey_(key)) return '';
  if (!y && key < todayKey) key = (today.getFullYear() + 1) + '-' + pad(mo) + '-' + pad(d);
  return parseDateKey_(key) ? key : '';
}

/** 建好任務之後的回覆：原本的成功訊息＋到期日按鈕。提醒（ADR-018）一定要有日期，不給「不設日期」 */
function taskDatePrompt_(text, taskId, userId, reminder) {
  var today = lineTodayKey_();
  var base = { td: 1, t: taskId, u: userId || '', n: Utilities.getUuid().replace(/-/g, '').slice(0, 16) };
  var post = function (label, d) {
    return { type: 'action', action: { type: 'postback', label: label, data: quickData_(Object.assign({}, base, { d: d })), displayText: label } };
  };
  var items = TASK_DATE_OFFSETS.map(function (n) {
    return post(('+' + n + ' ' + shortDateLabel_(addDaysKey_(today, n), false)).slice(0, QUICK_LABEL_MAX), String(n));
  });
  // 原生日期選擇器（Speculation：電腦版 LINE 可能不支援，按了沒反應就用 ✏️ 自己輸入）
  items.push({ type: 'action', action: { type: 'datetimepicker', label: '📅 選日期',
    data: quickData_(Object.assign({}, base, { d: 'pick' })), mode: 'date', initial: addDaysKey_(today, 1), min: today } });
  items.push(post('✏️ 自己輸入', 'input'));
  if (reminder) return { text: text + '\n📅 哪一天提醒你？', quickReply: { items: items } };
  items.push(post('不設日期', 'none'));
  return { text: text + '\n📅 要設到期日嗎？', quickReply: { items: items } };
}

/** postback：過門（群組三道／一對一白名單）→ 任務權限 → 只限建立者 → 走下一步 */
function handleTaskDatePostback_(event, data) {
  var src = event.source || {};
  var userId = src.userId || '';
  var input = '任務到期日（按鈕：' + (data.d || '?') + '）';
  var denied = null;
  if (isGroupSource_(src)) {
    denied = groupGate_(src, 'cmd_tasks', input, userId);
  } else {
    var w = writeGate_(userId, 'LINE ' + input);
    if (!w.allowed) denied = lineDeniedMessage_(w.error);
  }
  if (denied === null) {
    var params = (event.postback && event.postback.params) || {};
    denied = taskDateStep_(data, params, src, userId, input);
  }
  lineReply_(event.replyToken, denied);
}

function taskDateStep_(data, params, source, userId, input) {
  if (!canUse_(lineUserById_(userId), FEATURE_BY_SHEET.tasks)) {
    var label = FEATURE_LABEL[FEATURE_BY_SHEET.tasks];
    logTransaction_('任務', '失敗', input, '沒有「' + label + '」功能的權限', 'code=forbidden｜feat_tasks', '', userId);
    return '你沒有「' + label + '」功能的權限。\n需要的話請管理者到 App 的「成員與權限」打開。';
  }
  if (!data.t || !data.n) return '這個按鈕看不懂，之後可以在 App 補到期日。';
  if (data.u && data.u !== userId) return '這組按鈕是別人叫出來的，請他自己點。';
  var cache = scriptCache_();
  if (!cache) return '暫時沒辦法用按鈕設日期，之後可以在 App 補。';
  if (cache.get(TASK_DATE_NONCE_PREFIX + data.n)) return '這筆的到期日已經設過了 👌';

  if (data.d === 'none') {
    cache.put(TASK_DATE_NONCE_PREFIX + data.n, '1', TASK_DATE_NONCE_TTL);
    return '好，之後可以在 App 補。';
  }
  if (data.d === 'input') {
    try {
      cache.put(taskDateWaitKey_(source, userId), JSON.stringify({ t: String(data.t), n: data.n }), TASK_DATE_WAIT_TTL);
    } catch (err) { return '暫時沒辦法等你輸入，之後可以在 App 補。'; }
    return TASK_DATE_HINT;
  }
  var key = data.d === 'pick' ? keyValue_(params.date)
    : /^\d{1,3}$/.test(String(data.d)) ? addDaysKey_(lineTodayKey_(), Number(data.d)) : '';
  if (!parseDateKey_(key)) return '這個日期看不懂，請再選一次。';
  return applyTaskDue_(data.t, data.n, key, userId, input);
}

/**
 * 寫入到期日（只動 due_date 與 notified 兩格）。一次性 nonce 與寫入包在同一把鎖裡；
 * 寫失敗把 nonce 放回去，讓人可以再按一次（比照記帳按鈕）。
 * 改了到期日就清 notified：延後之後要再提醒一次（補議題 ⑤）。
 */
function applyTaskDue_(taskId, nonce, key, userId, input) {
  var cache = scriptCache_();
  var nkey = TASK_DATE_NONCE_PREFIX + nonce;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(QUICK_LOCK_MS)) return '有點忙，請再試一次。';
  try {
    if (cache.get(nkey)) return '這筆的到期日已經設過了 👌';
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('tasks');
    var headers = sheet ? sheetHeaders_(sheet) : [];
    var idCol = headers.indexOf('id') + 1;
    if (!sheet || !idCol || headers.indexOf('due_date') === -1) return '任務表還沒準備好（缺 due_date 欄），請管理者傳「' + INIT_COMMAND + '」。';
    var rows = findRowsByKey_(sheet, [idCol], String(taskId));
    var rec = {};
    if (rows.length) {
      var line = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
      headers.forEach(function (h, i) { rec[h] = line[i]; });
    }
    if (!rows.length || truthy_(rec.del)) return '找不到這筆任務（可能已經刪掉了）。';
    if (isReminder_(rec) && !moduleOn_('reminders')) return moduleOffText_('reminders');
    if (keyValue_(rec.line_id) !== userId) return '這筆任務是別人建的，請他自己設。';
    setDeviceFields_(sheet, headers, rows[0], { due_date: key, notified: '' });
    cache.put(nkey, '1', TASK_DATE_NONCE_TTL);
    logTransaction_('任務', '成功', input, '到期日 → ' + key, 'id=' + taskId, rows[0], userId);
    // 提醒（ADR-018 A-4）：日期之後接著問重複。✏️ 自己輸入那條路也走到這裡
    if (isReminder_(rec)) return reminderRepeatPrompt_('✅ ' + shortDateLabel_(key) + ' 提醒你', taskId, userId);
    return '✅ 到期日 ' + shortDateLabel_(key);
  } catch (err) {
    console.log('寫入到期日失敗：' + err);
    logTransaction_('任務', '失敗', input, '寫入到期日失敗', String(err && err.stack || err), '', userId);
    return '寫入失敗了：' + err.message;
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 提醒的第三段：重複（ADR-018 A-4） ----------
   不重複／每週／每月／每年。跟日期按鈕同一套：資料全在 postback data、只有建立者按得動、
   同一組按鈕只生效一次（nonce 另外一組，日期那組用過了不影響這組）。
   週期跟著時間走（07:00 排程翻頁），不像待辦跟著完成走。 */
var REMINDER_REPEAT_OPTIONS = [
  { label: '不重複', r: 'none' }, { label: '每週', r: '週' }, { label: '每月', r: '月' }, { label: '每年', r: '年' }
];
var REMINDER_REPEAT_NONCE_PREFIX = 'adr018_tr_';

function reminderRepeatPrompt_(text, taskId, userId) {
  var base = { tr: 1, t: taskId, u: userId || '', n: Utilities.getUuid().replace(/-/g, '').slice(0, 16) };
  return { text: text + '\n🔁 要重複嗎？', quickReply: { items: REMINDER_REPEAT_OPTIONS.map(function (o) {
    return { type: 'action', action: { type: 'postback', label: o.label,
      data: quickData_(Object.assign({}, base, { r: o.r })), displayText: o.label } };
  }) } };
}

/** postback：過門跟日期按鈕一模一樣（群組三道／一對一白名單 → 任務權限 → 只限建立者） */
function handleReminderRepeatPostback_(event, data) {
  var src = event.source || {};
  var userId = src.userId || '';
  var input = '提醒重複（按鈕：' + (data.r || '?') + '）';
  var denied = null;
  if (isGroupSource_(src)) {
    denied = groupGate_(src, 'cmd_tasks', input, userId);
  } else {
    var w = writeGate_(userId, 'LINE ' + input);
    if (!w.allowed) denied = lineDeniedMessage_(w.error);
  }
  lineReply_(event.replyToken, denied !== null ? denied : reminderRepeatStep_(data, userId, input));
}

function reminderRepeatStep_(data, userId, input) {
  if (!canUse_(lineUserById_(userId), FEATURE_BY_SHEET.tasks)) {
    var label = FEATURE_LABEL[FEATURE_BY_SHEET.tasks];
    logTransaction_('任務', '失敗', input, '沒有「' + label + '」功能的權限', 'code=forbidden｜feat_tasks', '', userId);
    return '你沒有「' + label + '」功能的權限。\n需要的話請管理者到 App 的「成員與權限」打開。';
  }
  if (!moduleOn_('reminders')) return moduleOffText_('reminders');
  var opt = REMINDER_REPEAT_OPTIONS.filter(function (o) { return o.r === data.r; })[0];
  if (!data.t || !data.n || !opt) return '這個按鈕看不懂，之後可以在 App 改。';
  if (data.u && data.u !== userId) return '這組按鈕是別人叫出來的，請他自己點。';
  var cache = scriptCache_();
  if (!cache) return '暫時沒辦法用按鈕設定，之後可以在 App 改。';
  var nkey = REMINDER_REPEAT_NONCE_PREFIX + data.n;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(QUICK_LOCK_MS)) return '有點忙，請再試一次。';
  try {
    if (cache.get(nkey)) return '這筆的重複已經設過了 👌';
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('tasks');
    var headers = sheet ? sheetHeaders_(sheet) : [];
    var idCol = headers.indexOf('id') + 1;
    if (!sheet || !idCol || headers.indexOf('recur_unit') === -1) return '任務表還沒準備好（缺週期欄），請管理者傳「' + INIT_COMMAND + '」。';
    var rows = findRowsByKey_(sheet, [idCol], String(data.t));
    var rec = {};
    if (rows.length) {
      var line = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
      headers.forEach(function (h, i) { rec[h] = line[i]; });
    }
    if (!rows.length || truthy_(rec.del)) return '找不到這筆提醒（可能已經刪掉了）。';
    if (keyValue_(rec.line_id) !== userId) return '這筆提醒是別人建的，請他自己設。';
    var once = opt.r === 'none';
    setDeviceFields_(sheet, headers, rows[0], { recur_interval: once ? '' : 1, recur_unit: once ? '' : opt.r });
    cache.put(nkey, '1', TASK_DATE_NONCE_TTL);
    logTransaction_('任務', '成功', input, '提醒重複 → ' + opt.label, 'id=' + data.t, rows[0], userId);
    return once ? '✅ 只提醒一次' : '✅ ' + opt.label + '提醒';
  } catch (err) {
    console.log('寫入提醒重複失敗：' + err);
    logTransaction_('任務', '失敗', input, '寫入提醒重複失敗', String(err && err.stack || err), '', userId);
    return '寫入失敗了：' + err.message;
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 到期卡片的三顆按鈕（ADR-019 C-2～C-6） ----------
   卡片由 07:00／16:00 排程推出（Code.gs dueCardsMessage_），data：dc=1、a＝done／tmr／pick、t＝任務 id、d＝推播當時的到期日。
   過門跟其他任務按鈕一樣（群組三道／一對一白名單 → 任務權限），再來只有建立者按得動（C-6，與 B-5 一致）。
   寫入拿 PWA 寫入同一把 script lock（PR-4）。冪等靠 d：到期日已經不是推播當時那天、或已完成／已刪，一律不動作——
   同一顆按兩次不會跳兩期，舊卡片也不會蓋掉後來在 App 改的日期。回覆用 replyToken（不吃推播額度） */
function handleDueCardPostback_(event, data) {
  var src = event.source || {};
  var userId = src.userId || '';
  var input = '到期卡片（按鈕：' + (DUE_CARD_ACTIONS[data.a] || data.a || '?') + '）';
  var denied = null;
  if (isGroupSource_(src)) {
    denied = groupGate_(src, 'cmd_tasks', input, userId);
  } else {
    var w = writeGate_(userId, 'LINE ' + input);
    if (!w.allowed) denied = lineDeniedMessage_(w.error);
  }
  if (denied === null) {
    var params = (event.postback && event.postback.params) || {};
    denied = dueCardStep_(data, params, isGroupSource_(src), userId, input);
  }
  lineReply_(event.replyToken, denied);
}

function dueCardStep_(data, params, inGroup, userId, input) {
  if (!canUse_(lineUserById_(userId), FEATURE_BY_SHEET.tasks)) {
    var label = FEATURE_LABEL[FEATURE_BY_SHEET.tasks];
    logTransaction_('任務', '失敗', input, '沒有「' + label + '」功能的權限', 'code=forbidden｜feat_tasks', '', userId);
    return '你沒有「' + label + '」功能的權限。\n需要的話請管理者到 App 的「成員與權限」打開。';
  }
  if (!data.t || !DUE_CARD_ACTIONS[data.a] || !parseDateKey_(data.d)) return '這個按鈕看不懂，請開 App 處理。';
  var picked = data.a === 'pick' ? keyValue_(params.date) : '';
  if (data.a === 'pick' && !parseDateKey_(picked)) return '這個日期看不懂，請再選一次。';

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(UPSERT_LOCK_MS)) return '有點忙，請再按一次。';
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TASKS_SHEET);
    var headers = sheet ? sheetHeaders_(sheet) : [];
    var idCol = headers.indexOf('id') + 1;
    if (!sheet || !idCol || headers.indexOf('due_date') === -1) return '任務表還沒準備好（缺 due_date 欄），請管理者傳「' + INIT_COMMAND + '」。';
    var rows = findRowsByKey_(sheet, [idCol], String(data.t));
    var rec = {};
    if (rows.length) {
      var line = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
      headers.forEach(function (h, i) { rec[h] = line[i]; });
    }
    if (!rows.length || isTombstone_(rec)) return '這筆已經刪掉了，不用處理 👌';
    if (isReminder_(rec) && !moduleOn_('reminders')) return moduleOffText_('reminders');

    var owner = keyValue_(rec.line_id);
    if (owner && owner !== userId) {
      logTransaction_('任務', '失敗', input, '不是建立者，不動作', 'id=' + data.t + '｜owner=' + owner, rows[0], userId);
      return '這筆由 ' + (displayNameOf_(owner) || '建立者') + ' 維護，請他處理 🙏';
    }
    var cur = keyValue_(rec.due_date);
    if (truthy_(rec.is_completed) || cur !== data.d) {
      // ADR-023 D-6：舊卡片（卡片日期＝「那一次」，通常是循環提醒已被 07:00 排程翻頁）與重複按都不是錯誤：
      // 資料一格都不動、log 記「略過」
      var now = truthy_(rec.is_completed) ? (isReminder_(rec) ? '已處理' : '已完成') : cur ? shortDateLabel_(cur) + ' 到期' : '沒有到期日';
      logTransaction_('任務', '略過', input, '舊卡片或重複按，不動作（目前：' + now + '）', 'id=' + data.t + '｜card=' + data.d, rows[0], userId);
      if (truthy_(rec.is_completed) || !cur) return '這筆已經更新過（目前：' + now + '）';
      return cur === lineTodayKey_() ? '已經自動翻到今天了，不用處理 👌' : '已經翻到 ' + shortDateLabel_(cur) + '了，不用處理 👌';
    }

    var text = String(rec.text || '(沒有內容)');
    var who = inGroup ? (displayNameOf_(userId) || '有人') : '';
    var result, reply;
    if (data.a === 'done') {
      var next = isReminder_(rec) ? nextDueDate_(cur, rec.recur_interval, rec.recur_unit, lineTodayKey_()) : '';
      if (isReminder_(rec) && next) {
        // 週期提醒：跳下一期、清 notified（同 07:00 排程翻頁的算法）
        setDeviceFields_(sheet, headers, rows[0], { due_date: next, notified: '' });
        result = '週期提醒跳到 ' + next;
      } else if (isReminder_(rec)) {
        // 單次提醒：標 is_completed＝已處理（從提醒清單收起、不上首頁最急兩件；過期 30 天照舊由 07:00 排程封存）
        setDeviceFields_(sheet, headers, rows[0], { is_completed: 'TRUE' });
        result = '單次提醒已處理';
      } else {
        // 待辦：走 App 打勾的同一條完成路徑（週期待辦照 ADR-009 生下一期）
        rec.is_completed = 'TRUE';
        var done = completeRecurring_({ sheet: TASKS_SHEET, key_field: 'id', record: rec, today: lineTodayKey_(), next_id: String(Date.now()) },
          { line_id: userId }, sheet);
        if (done.error) throw new Error('完成失敗：' + done.error);
        next = done.next_due || '';
        result = done.spawned ? '待辦完成，下一期 ' + next : '待辦完成';
      }
      reply = inGroup ? '✅ ' + who + ' 已處理：' + text : '✅ 已處理' + (next ? '，下次 ' + shortDateLabel_(next) : '');
    } else {
      var key = data.a === 'tmr' ? addDaysKey_(lineTodayKey_(), 1) : picked;
      setDeviceFields_(sheet, headers, rows[0], { due_date: key, notified: '' });
      result = '到期日 → ' + key;
      reply = data.a === 'tmr'
        ? (inGroup ? '⏰ ' + who + ' 改成明天 07:00 再提醒：' + text : '⏰ 明天 07:00 再提醒')
        : (inGroup ? '📅 ' + who + ' 改到 ' + shortDateLabel_(key) + '：' + text : '📅 改到 ' + shortDateLabel_(key));
    }
    logTransaction_('任務', '成功', input, result, 'id=' + data.t, rows[0], userId);
    return reply;
  } catch (err) {
    console.log('到期卡片寫入失敗：' + err);
    logTransaction_('任務', '失敗', input, '到期卡片寫入失敗', String(err && err.stack || err), '', userId);
    return '寫入失敗了：' + err.message;
  } finally {
    lock.releaseLock();
  }
}

/** 名單上的顯示名稱；查不到回空字串 */
function displayNameOf_(lineId) {
  var u = lineUserById_(lineId);
  return String((u && u.display_name) || '').trim();
}

/** 等待的 key：聊天室＋人。一對一沒有聊天室 ID，用 dm 代替 */
function taskDateWaitKey_(source, userId) {
  return TASK_DATE_WAIT_PREFIX + (chatIdOf_(source) || 'dm') + ':' + (userId || '');
}

/** 這句話是不是任何已知指令（等待中遇到就放手，照常處理） */
function isLineCommand_(text) {
  var t = String(text || '').trim();
  if (groupCommandOf_(t) !== null) return true;
  if (t === PAIR_COMMAND || t.indexOf(RENEW_COMMAND) === 0 || t.toLowerCase() === 'whoami') return true;
  var slash = t.indexOf('/');
  return slash !== -1 && t.slice(0, slash).trim().toLowerCase() === REGISTER_PREFIX;
}

/**
 * 等待中的下一句（D-21）。回 null＝不是在等、或這句不歸等待處理（照常往下走）。
 *  - 是已知指令 → 取消等待、回 null（照常處理那個指令）
 *  - 解析得出日期 → 寫入、清除等待
 *  - 看不懂 → 第一次回格式提示、繼續等；之後不再插嘴（回 null，群組裡的閒聊照常不理）
 * 逾時由 CacheService 的 TTL 處理：key 不見了就是不等了，不回覆。
 */
function taskDateWaitReply_(text, source, userId) {
  if (!userId) return null;
  var cache = scriptCache_();
  if (!cache) return null;
  var key = taskDateWaitKey_(source, userId);
  var wait = cacheGetJson_(cache, key);
  if (!wait || !wait.t) return null;
  if (isLineCommand_(text)) { try { cache.remove(key); } catch (err) {} return null; }

  var date = parseTaskDateInput_(text, lineTodayKey_());
  if (!date) {
    if (wait.hinted) return null;
    wait.hinted = true;
    try { cache.put(key, JSON.stringify(wait), TASK_DATE_WAIT_TTL); } catch (err) {}
    return '看不懂這個日期。' + TASK_DATE_HINT;
  }
  var input = '任務到期日（自己輸入：' + String(text).trim() + '）';
  if (isGroupSource_(source)) {
    var denied = groupGate_(source, 'cmd_tasks', input, userId);
    if (denied !== null) return denied;
  }
  if (!canUse_(lineUserById_(userId), FEATURE_BY_SHEET.tasks)) return '你沒有「' + FEATURE_LABEL[FEATURE_BY_SHEET.tasks] + '」功能的權限。';
  try { cache.remove(key); } catch (err) {}
  return applyTaskDue_(wait.t, wait.n, date, userId, input);
}
