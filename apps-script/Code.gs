/**
 * Neil OS — PWA ↔ Google Sheets 同步（Apps Script 端）
 * ---------------------------------------------------------------------------
 * doGet  : 已關閉（ADR-010 第 3 段，2026-10-01），一律回 { error: 'gone' }
 * doPost : 由 line-router.gs 依 payload 形狀分流後呼叫 handlePwaSync_
 *
 * 讀寫都過 line_users 白名單（ADR-008 Part D → ADR-010 D-1）。身份不再由前端宣告，
 * 而是由 LINE 配對換來的裝置 token 證明（ADR-010 D-2）；token 放在 POST body 裡，
 * 因為 Apps Script 讀不到 HTTP Header。讀取改走 POST 的理由也是這個。
 */

/* ========================================================================== */
/* line_users 白名單（ADR-008 Part D）                                         */
/* ========================================================================== */

var LINE_USERS_SHEET = 'line_users';
var LINE_USERS_CACHE_KEY = 'adr008_line_users_v1';
var LINE_USERS_CACHE_TTL = 300;          // 5 分鐘（ADR-008 D-3）

/** 裝置 token 的雜湊表（ADR-010 D-8）。欄位與規則見下方「ADR-010」那一段 */
var LINE_DEVICES_SHEET = 'line_devices';

/** 效能紀錄（ADR-012 D-6）。欄位與規則見檔尾「效能紀錄」那一段 */
var PERFORMANCE_SHEET = 'performance';

/** 記帳分類設定（ADR-013 D-3）。欄位與規則見檔尾「ADR-013」那一段 */
var EXPENSE_CONFIG_SHEET = '_expense_config';

/** 分期計畫（ADR-013 D-6～D-8）。欄位與規則見檔尾「分期」那一段 */
var INSTALLMENTS_SHEET = 'installments';

/** LINE 群組（ADR-013 D-13～D-15）。欄位與規則見 line-router.gs「群組」那一段 */
var LINE_GROUPS_SHEET = 'line_groups';

/** 股票（ADR-015）。欄位與規則見 stock.gs；名稱放這裡是因為下面幾張清單在載入當下就要用到 */
var STOCK_TRADES_SHEET = 'stock_trades';
var STOCK_WATCH_SHEET = 'stock_watch';
var STOCK_RULES_SHEET = 'stock_rules';
/** IG 收藏（ADR-020，clips.gs）。一般讀寫碰不到：讀只回自己的列、寫只走 clipRetry／clipDelete */
var CLIPS_SHEET = 'clips';
/** 圖書館分類清單（ADR-023 D-7）：Neil 在 Sheet 上維護（比照 _expense_config），PWA 只拿 readMany 附帶的整理好的清單 */
var CLIP_CATEGORIES_SHEET = '_clip_categories';
/** ADR-028 圖書館週報：一期一列（擁有者、期間、推薦／可略過清單、數字總覽）。只經專用動作讀寫 */
var CLIP_REPORTS_SHEET = 'clip_reports';
var STOCK_DAILY_SHEET = 'stock_daily';
var STOCK_CONFIG_SHEET = '_stock_config';
/** GOOGLEFINANCE 備援的公式暫存頁（第三順位報價，見 stock.gs） */
var STOCK_GF_SHEET = '_stock_gf';

/** Gmail 控制員（ADR-016）。欄位與規則見 gmail.gs；名稱放這裡的理由同股票 */
var GMAIL_RULES_SHEET = 'gmail_rules';
var GMAIL_LOG_SHEET = 'gmail_log';

/** 給自己的一段話（ADR-018 C-4）。一人一列、只有本人讀得到——所以 PWA 一般讀寫都碰不到，只走 boot／selfNoteSet */
var SELF_NOTES_SHEET = 'self_notes';

/** 模組登記表＋總開關（ADR-021 D-9 ①，modules.gs）。PWA 讀寫都碰不到：只走 boot 帶回、moduleSet 改 */
var MODULE_REGISTRY_SHEET = '_module_registry';

/** 總覽 Widget 的個人設定（ADR-021 D-8，widgets.gs）。一人一列；PWA 讀寫都碰不到：只走 boot 帶自己那列、widgetConfigSet 改 */
var WIDGET_CONFIG_SHEET = 'widget_config';
// ADR-022 API 成本會計室（api-cost.gs）：價目表、付費型逐筆、計次型每日、月結。只有 GAS 寫，PWA 讀寫都擋
var API_REGISTRY_SHEET = 'api_registry';
var API_USAGE_SHEET = 'api_usage';
var API_DAILY_SHEET = 'api_usage_daily';
var API_MONTHLY_SHEET = 'api_cost_monthly';

/**
 * PWA 連一筆都不准寫的分頁（任何 action 都一樣，包括 upsert）。
 *
 * _guide 是 refreshGuide() 依 repo 登記表產生出來的（sheet-guide.gs），沒有任何
 * 前端功能需要寫它；寫進去的東西下次更新也會被蓋掉，放行只會製造「明明存了卻
 * 不見」的假象，所以擋在所有 action 之前。
 *
 * _expense_config（ADR-013）同理：分類由 Neil 在 Sheet 上改，前端只拿 boot 解析好的結構。
 * installments（ADR-013 D-6）只走 planCreate／planDelete／planEnd：一般 upsert 改得到計畫列，
 * 卻改不到它底下的各期，兩邊從此對不上。
 */
var GUIDE_SHEET = '_guide';
var NO_PWA_WRITE = [GUIDE_SHEET, LINE_DEVICES_SHEET, PERFORMANCE_SHEET, EXPENSE_CONFIG_SHEET, INSTALLMENTS_SHEET,
                    LINE_GROUPS_SHEET, STOCK_DAILY_SHEET, STOCK_CONFIG_SHEET, STOCK_GF_SHEET, GMAIL_RULES_SHEET, GMAIL_LOG_SHEET,
                    SELF_NOTES_SHEET, CLIPS_SHEET, MODULE_REGISTRY_SHEET, WIDGET_CONFIG_SHEET,
                    API_REGISTRY_SHEET, API_USAGE_SHEET, API_DAILY_SHEET, API_MONTHLY_SHEET, CLIP_CATEGORIES_SHEET, CLIP_REPORTS_SHEET];

/**
 * PWA 連讀都不准讀的分頁（ADR-010 D-8）。
 *
 * line_devices 只存雜湊，拿到也換不回 token；但它同時是「誰有幾台裝置、最後
 * 什麼時候用」的清單，沒有任何前端功能需要整張讀走。管理頁要看裝置走
 * listDevices，那條路會把 token_hash 拿掉。line_devices 同時在 NO_PWA_WRITE 裡
 * （理由同 _guide），任何 action 都寫不進去。
 *
 * performance（ADR-012 T1）同理：讀寫都只能透過管理員的 perfSummary／perfPurge，
 * 原始列只由雲端自己寫。
 *
 * line_groups（ADR-013 D-13）：這一輪沒有前端管理介面，Neil 直接在 Sheet 上打勾。
 *
 * 股票（ADR-015）：_stock_config 有現金與再平衡設定，只走管理者專用 action（PR-B）；
 * stock_daily／_stock_gf 是報價層自己用的，前端拿的是 readMany 附帶的整理好的報價。
 *
 * gmail_rules（ADR-016 PR-0）：Neil 直接在 Sheet 上填規則盤點表。
 * 寄件者與帳單種類不該讓家人讀到；PR-B 做規則頁時改走管理員專用 action，讀寫一樣不開放。
 * gmail_log（ADR-016 PR-A）：只有控制員排程寫。PR-B 做「📬 郵件」列表時才開給管理者讀。
 */
var NO_PWA_READ = [LINE_DEVICES_SHEET, PERFORMANCE_SHEET, LINE_GROUPS_SHEET,
                   STOCK_DAILY_SHEET, STOCK_CONFIG_SHEET, STOCK_GF_SHEET, GMAIL_RULES_SHEET, GMAIL_LOG_SHEET,
                   SELF_NOTES_SHEET, MODULE_REGISTRY_SHEET, WIDGET_CONFIG_SHEET,
                   API_REGISTRY_SHEET, API_USAGE_SHEET, API_DAILY_SHEET, API_MONTHLY_SHEET, CLIP_CATEGORIES_SHEET, CLIP_REPORTS_SHEET];

/**
 * 功能矩陣的欄位清單，與前端 FEATURE_BY_VIEW 的值一一對應。
 * 用在「建表」與「註冊」；權限判斷走下面的 canUse_（ADR-012 D-3）。
 */
var LINE_USERS_FEATURES = ['feat_expense', 'feat_tasks', 'feat_review',
                           'feat_notes', 'feat_mood', 'feat_stock', 'feat_gmail', 'feat_clips', 'feat_ui_v2'];
/* feat_ui_v2（ADR-021 D-20）：能不能切到 2.0 介面。不對應任何分頁、雲端不擋任何讀寫——
   1.0／2.0 讀寫的是同一份資料，它只決定前端畫哪一套；前端要明確勾了才算（見 uiV2Allowed） */
/* feat_log 於 ADR-014 退場（Neil 2026-10-07）：logs 是全家所有人的 LINE 輸入（含金額），
   改成只有管理員讀得到（見 canUseSheet_）。Sheet 上既有的 feat_log 欄不刪，只是不再被讀。 */

/**
 * 分頁 ↔ 功能（ADR-012 D-3）。只寫這一份：PWA 讀寫、LINE 前綴、「查/」都查這張表。
 * 不在表上的分頁（line_users、performance…）不受 feat_* 管，由各自的規則把關。
 */
var FEATURE_BY_SHEET = {
  tasks: 'feat_tasks', expenses: 'feat_expense', reviews: 'feat_review',
  notes: 'feat_notes', moods: 'feat_mood',
  stock_trades: 'feat_stock', stock_watch: 'feat_stock', stock_rules: 'feat_stock',
  // ADR-016：gmail_* 在 NO_PWA_READ，一般讀取本來就碰不到；登記在這裡是讓前後端的功能清單對得起來。
  // 實際把關在 gmail.gs 的 gmailForbidden_（管理者＋feat_gmail）
  gmail_log: 'feat_gmail',
  // ADR-020：clips 讀只回自己的列（clipsVisibleTo_）、寫只走 clipRetry／clipDelete（NO_PWA_WRITE）
  clips: 'feat_clips'
};

/** LINE 回覆與「查/」的提示詞要講人話。名稱與前端導覽列一致 */
var FEATURE_LABEL = {
  feat_tasks: '任務', feat_expense: '記帳', feat_review: '日誌',
  feat_notes: '雜記', feat_mood: '心情', feat_stock: '股票', feat_gmail: '郵件', feat_clips: '收藏', feat_ui_v2: '2.0 介面'
};

/**
 * 這個人能不能用這個功能（ADR-012 D-3：feat_* 從「藏畫面」升級為雲端權限）。
 *
 * 規則與前端 featureAllowed／hasFeatureMatrix 一字不差（有測試把兩邊釘在一起）：
 *  - 這一列完全沒有 feat_ 欄 → 開放。矩陣還沒佈到 Sheet 上，全關只會讓人以為壞了
 *  - 有欄但留空 → 關閉（ADR-008 E-2b）
 * 身份與白名單由 authDevice_／writeGate_ 先把關；走到這裡的 user 已經是 active 成員。
 */
function canUse_(user, feature) {
  if (!feature) return true;
  // 總開關（ADR-021 D-9 ①）先問：關掉的模組對誰都不開，管理員也一樣
  if (MODULE_OF_FEATURE[feature] && !moduleOn_(MODULE_OF_FEATURE[feature])) return false;
  if (!user || !Object.keys(user).some(function (k) { return k.indexOf('feat_') === 0; })) return true;
  return truthy_(user[feature]);
}

function canUseSheet_(user, sheetName) {
  // logs 只限管理員（ADR-014，取代 feat_log）：裡面是每個人的 LINE 輸入，不是個人資料
  if (sheetName === 'logs') return truthy_((user || {}).is_admin);
  return canUse_(user, FEATURE_BY_SHEET[sheetName]);
}

/** LINE 這一側拿得到的只有 userId，從（有快取的）名單找回那一列。找不到回 null */
function lineUserById_(rawId) {
  var roster = lineUsersRoster_();
  var id = String(rawId == null ? '' : rawId).trim();
  return (roster.ok && roster.users[id]) || null;
}

/** 建表用的完整表頭（ADR-008 D-1 的欄序）。member＝這個人是 _expense_config 家人名單裡的哪一位（ADR-015 D-8） */
var LINE_USERS_HEADERS = ['line_id', 'display_name', 'is_active', 'is_admin']
  .concat(LINE_USERS_FEATURES).concat(['created_at', 'updated_at', 'email', 'member']);

/**
 * 確保 line_users 有表可寫。只有「註冊」這條路徑會呼叫。
 *
 * 為什麼讓程式建表：沒有這一步，第一個人得先手動開一張分頁、手打十二個欄名，
 * 而那正是註冊功能要消滅的摩擦。建的只是表頭，不寫任何一列資料——名單仍然是空的，
 * 閘門仍然 fail-closed 擋住所有寫入，所以這個動作本身不會放行任何人。
 *
 * 分頁已存在但整張空白（連表頭都沒有）時，補上表頭即可，不重建分頁——
 * 重建會把使用者可能已經手動輸入的東西一起丟掉。
 */
function ensureLineUsersSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LINE_USERS_SHEET);

  if (!sheet) {
    sheet = ss.insertSheet(LINE_USERS_SHEET);
    sheet.appendRow(LINE_USERS_HEADERS);
    console.log('已建立分頁「' + LINE_USERS_SHEET + '」並寫入表頭');
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(LINE_USERS_HEADERS);
    console.log('分頁「' + LINE_USERS_SHEET + '」原本沒有表頭，已補上');
  }
  return sheet;
}

/**
 * Sheet 的勾選框回傳布林 true，手打的會是字串 'TRUE'。兩種都要認得。
 *
 * 空白＝關閉（ADR-008 E-2b）：新功能加一欄之後，既有使用者在該欄是空的，
 * 就該是關的——不確定時寧可少顯示，也不要讓實驗性功能自己跑出來見人。
 * 判斷規則與前端 truthy() 一字不差，兩邊不一致的話同一張表會被讀成兩種結果。
 */
function truthy_(v) {
  if (v === true) return true;
  var t = String(v == null ? '' : v).trim().toUpperCase();
  return t === 'TRUE' || t === '1' || t === 'YES' || t === 'Y';
}

/**
 * 白名單讀取入口：先問快取，沒有才讀 Sheet。
 *
 * 白名單改動頻率極低（家人增減是偶發事件），被讀取的頻率卻高——每次 LINE 訊息、
 * 每次 PWA 同步都要查一次，而 LINE webhook 有回覆時限（ADR-008 F-2）。
 *
 * **只快取成功的讀取**：把失敗也快取起來，等於一次暫時性的 Sheet 故障要讓所有人
 * 被鎖在門外整整五分鐘。
 */
function lineUsersRoster_() {
  var cache = null;
  try { cache = CacheService.getScriptCache(); } catch (err) { cache = null; }

  if (cache) {
    var hit = null;
    try { hit = cache.get(LINE_USERS_CACHE_KEY); } catch (err) { hit = null; }
    if (hit) {
      try { return JSON.parse(hit); } catch (err) { /* 快取壞了就當沒有，往下讀 Sheet */ }
    }
  }

  var roster = readLineUsers_();
  if (cache && roster.ok) {
    try { cache.put(LINE_USERS_CACHE_KEY, JSON.stringify(roster), LINE_USERS_CACHE_TTL); } catch (err) {}
  }
  return roster;
}

/** 管理頁改完白名單後立刻生效，不必等 TTL 到期 */
function invalidateLineUsersCache_() {
  try { CacheService.getScriptCache().remove(LINE_USERS_CACHE_KEY); } catch (err) {}
}

/**
 * 實際讀 Sheet。回傳形狀刻意讓「讀不到」與「讀到了但沒人」分得出來（ADR-008 H-5）：
 *  - ok:false → Sheet 不見了／沒有 line_id 欄／讀取丟例外
 *  - ok:true 且 activeCount === 0 → 表在、讀得到，但沒有任何一列 is_active
 * 兩者都會 fail-closed 拒絕寫入，但寫進 logs 的 detail 不一樣——出事時要分得出來
 * 是「表被誰刪了」還是「勾選框沒人打勾」，這兩件事的修法完全不同。
 */
function readLineUsers_() {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LINE_USERS_SHEET);
    if (!sheet) return { ok: false, reason: 'sheet_missing', users: {}, activeCount: 0 };

    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return { ok: true, reason: 'empty', users: {}, activeCount: 0 };

    var headers = values[0].map(function (h) { return String(h).trim(); });
    if (headers.indexOf('line_id') === -1) {
      return { ok: false, reason: 'no_line_id_column', users: {}, activeCount: 0 };
    }

    var users = {}, activeCount = 0;
    for (var i = 1; i < values.length; i++) {
      var obj = {};
      for (var c = 0; c < headers.length; c++) obj[headers[c]] = values[i][c];

      var id = String(obj.line_id == null ? '' : obj.line_id).trim();
      if (!id) continue;                       // 空列（Sheet 底部常有）直接跳過
      users[id] = obj;
      if (truthy_(obj.is_active)) activeCount++;
    }
    return { ok: true, reason: activeCount ? 'ok' : 'no_active', users: users, activeCount: activeCount };
  } catch (err) {
    return { ok: false, reason: 'read_failed', error: String(err), users: {}, activeCount: 0 };
  }
}

/**
 * 寫入閘門。任何寫入路徑都先過這裡，通不過就拒絕並寫一列 logs。
 *
 * 一律 fail-closed（ADR-008 F-1）：這次是「新增」一道門，不是「維護」既有可用性。
 * 一出狀況就自動變回全開的門，跟沒有門是同一件事。寧可同步壞掉讓人當場發現。
 *
 * 功能權限（feat_*）不在這裡驗：這道門只回答「這個人能不能進來」，
 * 「進來之後能用哪些功能」由 canUse_ 依分頁判斷（ADR-012 D-3）。
 */
function writeGate_(rawLineId, what) {
  var id = String(rawLineId == null ? '' : rawLineId).trim();
  var roster = lineUsersRoster_();

  if (!roster.ok) {
    return denyWrite_(id, what, 'whitelist_unavailable',
      '白名單讀不到，一律拒絕寫入',
      '原因：' + roster.reason + (roster.error ? '／' + roster.error : '') +
      '（分頁「' + LINE_USERS_SHEET + '」是否存在、是否有 line_id 欄？）');
  }
  if (!roster.activeCount) {
    return denyWrite_(id, what, 'whitelist_empty',
      '白名單讀得到但沒有任何啟用中的成員，一律拒絕寫入',
      '分頁「' + LINE_USERS_SHEET + '」有表頭但沒有任何一列 is_active 為 TRUE');
  }
  if (!id) {
    return denyWrite_(id, what, 'missing_line_id',
      '這次寫入沒有帶 line_id，拒絕',
      '前端尚未選身份，或跑的是改版前的舊版頁面（快取未更新）');
  }

  var user = roster.users[id];
  if (!user) {
    return denyWrite_(id, what, 'not_on_whitelist',
      '這個 line_id 不在白名單內，拒絕',
      '在 ' + LINE_USERS_SHEET + ' 新增一列並把 is_active 勾起來即可放行');
  }
  if (!truthy_(user.is_active)) {
    return denyWrite_(id, what, 'inactive',
      '這個 line_id 的 is_active 不是 TRUE，拒絕',
      '成員在名單上但被停用；要放行就把 is_active 勾起來');
  }
  return { allowed: true, user: user };
}

/**
 * 被擋下來的寫入一律留一列 logs（ADR-008 F-1「不可靜默失敗」）。
 *
 * 包 try/catch 的理由跟 logCleanup_ 一樣：log 是事後回頭查的東西，寫 log 失敗
 * 不該把「已經判定要拒絕」這件事變成別的結果。但拒絕本身一定要有人看得到，
 * 所以另外補一行 console——logs 分頁壞掉時，那行 console 是最後的線索。
 */
function denyWrite_(lineId, what, code, result, detail) {
  console.log('🚫 寫入被白名單擋下（' + code + '）：' + what + ' / line_id=' + (lineId || '(空)'));
  try {
    logTransaction_('同步', '失敗', what, result, detail + '｜code=' + code, '', lineId);
  } catch (err) {
    console.log('寫 logs 失敗（不影響拒絕的結果）：' + err);
  }
  return { allowed: false, error: code, reason: code };
}

/**
 * 白名單健檢——在編輯器裡直接執行，不需重新部署。
 * 比照 diagnoseLogSheet 的用法：改完表、加完人之後跑一次，確認它真的讀得到。
 */
function diagnoseLineUsers() {
  invalidateLineUsersCache_();
  var roster = readLineUsers_();

  if (!roster.ok) {
    console.log('❌ 白名單讀不到：' + roster.reason + (roster.error ? '／' + roster.error : ''));
    console.log('   目前所有寫入都會被拒絕（fail-closed）。');
    return roster;
  }
  console.log('✅ 分頁「' + LINE_USERS_SHEET + '」讀得到，啟用中 ' + roster.activeCount + ' 人');
  Object.keys(roster.users).forEach(function (id) {
    var u = roster.users[id];
    var feats = Object.keys(u).filter(function (k) { return k.indexOf('feat_') === 0 && truthy_(u[k]); });
    console.log('   ' + (truthy_(u.is_active) ? '●' : '○') + ' ' + (u.display_name || '(無稱呼)') +
      ' ' + id + (truthy_(u.is_admin) ? ' [admin]' : '') +
      ' 功能：' + (feats.length ? feats.join(' ') : '（全關）'));
  });
  if (!roster.activeCount) console.log('⚠️ 沒有任何一列 is_active 為 TRUE，目前所有寫入都會被拒絕。');
  return roster;
}

// ===== 讀取：GET /exec?sheet=… 已關閉（ADR-010 D-9，2026-10-01 關門） =====
/**
 * 匿名讀取的門。exec 網址在公開的 index.html 裡，這扇門開著就等於誰都讀得走全部分頁。
 * 讀取一律改走帶 token 的 POST read。
 *
 * 留一支回 gone 的 doGet 而不是整支刪掉：刪掉的話 Google 會回一頁 HTML 錯誤，
 * 還沒更新的舊版 App 只會看到「讀不到雲端」，猜不出是門關了。只留 console 不寫 logs：
 * 舊版前端每 15 秒輪詢五張表，每一次都寫一列會把 logs 灌爆。
 */
function doGet(e) {
  const params = (e && e.parameter) || {};
  console.log('🚫 doGet 已關閉：sheet=' + (params.sheet || '?'));
  return jsonOut({ error: 'gone' });
}

/**
 * 讀一張分頁的回應本體（POST read）。
 *
 * 墓碑由**後端**濾掉，不指望前端自己 filter（ADR-009 待其他環境知道的事 #4）。
 *
 * 為什麼是後端的責任：前端有好幾條讀取路徑（輪詢、手動刷新、啟動載入），
 * 每條都記得濾一次才會對，漏掉任何一條，已刪除的項目就會從那條路徑跑回畫面上。
 * 擋在唯一的出口，就不需要任何人記得。
 *
 * 封存（墓碑寄信後刪除）整個在後端做完（archiveByMail_），所以這裡不再有「只回墓碑」的門。
 */
function readSheetResponse_(sheetName, perf, user) {
  if (NO_PWA_READ.indexOf(sheetName) !== -1 || isBackupSheet_(sheetName)) {
    console.log('🚫 拒絕讀取分頁「' + sheetName + '」：它不對 PWA 開放');
    return { error: 'sheet_not_readable', sheet: sheetName };
  }
  if (!canUseSheet_(user, sheetName)) return { error: 'forbidden', sheet: sheetName };
  perf = perf || {};
  var opened = Date.now();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  perf.open_ms = Date.now() - opened;
  var read = sheetRecords_(ss, sheetName, perf);
  if (read.error) return read;
  const rows = read.rows;

  return { data: pwaVisibleRows_(sheetName, withoutTombstones_(rows), user) };
}

/** 有些表的列只給本人看（ADR-020 clips）；提醒、白板關掉時欄位級濾掉（ADR-021）。read 與 readMany 共用，兩條路不會一條漏掉 */
function pwaVisibleRows_(sheetName, rows, user) {
  return sheetName === CLIPS_SHEET ? clipsVisibleTo_(rows, user) : moduleVisibleRows_(sheetName, rows);
}

/**
 * 一張分頁讀成物件陣列（含墓碑，過濾交給呼叫端）。read、readMany、boot 共用，
 * 讓「開表 → 讀值 → 對表頭」只有一份。perf 的時間與列數用累加：boot 一次讀好幾張。
 */
function sheetRecords_(ss, sheetName, perf) {
  var opened = Date.now();
  var sheet = ss.getSheetByName(sheetName);
  perf.open_ms = (perf.open_ms || 0) + (Date.now() - opened);
  if (!sheet) return { error: 'sheet_not_found', sheet: sheetName };

  var reading = Date.now();
  var values = sheet.getDataRange().getValues();
  perf.read_ms = (perf.read_ms || 0) + (Date.now() - reading);
  perf.rows = (perf.rows || 0) + Math.max(values.length - 1, 0);
  if (values.length < 2) return { rows: [] };

  var headers = values[0];
  return {
    rows: values.slice(1).map(function (row) {
      var obj = {};
      headers.forEach(function (h, i) { obj[h] = row[i]; });
      return obj;
    })
  };
}

/**
 * 一次讀好幾張表（ADR-012 D-1／D-4）。不開放（NO_PWA_READ）或沒有功能權限的表
 * 放進 denied，不報錯——前端把它當成「明確沒權限」，跟「讀取失敗」是兩件事。
 * 分頁還不存在回空陣列，與 read 的 sheet_not_found 同義（前端一直當成「真的空」）。
 */
function readManyFrom_(ss, user, sheets, perf) {
  var data = {};
  var denied = [];
  (Array.isArray(sheets) ? sheets : []).forEach(function (name) {
    if (typeof name !== 'string' || data.hasOwnProperty(name) || denied.indexOf(name) !== -1) return;
    if (NO_PWA_READ.indexOf(name) !== -1 || isBackupSheet_(name) || !canUseSheet_(user, name)) { denied.push(name); return; }
    var read = perfStage_(perf, 'sheets.' + name, function () { return sheetRecords_(ss, name, perf); });
    data[name] = read.error ? [] : pwaVisibleRows_(name, withoutTombstones_(read.rows), user);
  });
  return { data: data, denied: denied };
}

/** 開機時一起帶回的資料表（line_users 另外放，它不是「資料」，是名單）。
 * 複盤與心情已退場（ADR-018 C-3）：資料留在表上，開機不再讀 */
var BOOT_SHEETS = ['tasks', 'notes', 'expenses'];

/**
 * boot（ADR-012 D-1／D-2）：一個請求帶回 session、名單、有權限的各表。
 * 進到這裡之前 pwaCaller_ 已經驗過 token——驗證沒過，一張資料表都不會讀。
 * 試算表只開一次。
 */
function bootResponse_(caller, perf) {
  var opened = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  perf.open_ms = Date.now() - opened;

  perfSet_(perf, 'open', perf.open_ms);
  // 總開關先用這個 ss 讀好（ADR-021）：後面 canUse_ 問到時就不會自己再開一次試算表
  var modules = perfStage_(perf, 'modules', function () { return modulesForPwa_(ss); });
  var users = perfStage_(perf, 'users', function () { return sheetRecords_(ss, LINE_USERS_SHEET, perf); });
  var many = perfStage_(perf, 'sheets', function () { return readManyFrom_(ss, caller.user, BOOT_SHEETS, perf); });
  perf.sheets = [LINE_USERS_SHEET].concat(BOOT_SHEETS).join(',');

  var isAdmin = truthy_((caller.user || {}).is_admin);
  var out = {
    session: bootSession_(caller),
    line_users: users.error ? [] : withoutTombstones_(users.rows),
    text_edit: true,
    data: many.data,
    denied: many.denied,
    // Apps 的圖示與總開關（ADR-021 D-9 ①）。1.0 用它藏起關掉的入口，2.0 用它排 Apps Grid
    modules: modules
  };
  if (many.data.tasks) out.group_names = perfStage_(perf, 'groups', function () { return taskGroupNames_(many.data.tasks); });
  // 首頁「今天」層（ADR-018 C-2／C-4）：自己的一段話；郵件磚只給看得到郵件的人（管理者＋feat_gmail）
  out.self_note = perfStage_(perf, 'self_note', function () { return selfNoteOf_(ss, caller.line_id); });
  if (isAdmin && canUse_(caller.user, 'feat_gmail')) {
    var mail = perfStage_(perf, 'mail', function () { return mailSummary_(ss, taipeiDateKey_(new Date())); });
    if (mail) out.mail_summary = mail;
  }
  if (isAdmin) bootAdminExtras_(out, perf);
  return withExpenseConfig_(out, caller.user, ss, BOOT_SHEETS, perf);
}

/** boot 與 boot core 共用：session 那一塊 */
function bootSession_(caller) {
  return {
    status: 'ok',
    line_id: caller.line_id,
    display_name: String((caller.user && caller.user.display_name) || '').trim(),
    device_id: caller.device ? caller.device.device_id : '',
    device_label: caller.device ? caller.device.device_label : '',
    is_admin: truthy_((caller.user || {}).is_admin)
  };
}

/** boot 與 boot core 共用：管理員才有的提示（設定頁小紅點、效能紀錄列數、Apify 用量） */
function bootAdminExtras_(out, perf) {
  out.perf_rows = perfStage_(perf, 'perf_rows', perfRowCount_);
  var alert = perfStage_(perf, 'unauth_alert', unauthAlert_);
  if (alert) out.unauth_alert = alert;
  var apiAlerts = perfStage_(perf, 'api_alerts', apiAlerts_);   // ADR-022 PR-C：免費額度用到 100%（讀一個屬性）
  if (apiAlerts.length) out.api_alerts = apiAlerts;
  var usage = perfStage_(perf, 'clips_usage', clipsUsage_);      // RD-HF1：讀一個指令碼屬性，不讀 Sheet
  if (usage) out.clips_usage = usage;
  var gate = perfStage_(perf, 'clips_gate', function () { return clipsCostGate_(new Date()); });   // ADR-027：只讀指令碼屬性
  if (usage && gate) out.clips_usage.gate = gate;
}

/* ---------- 2.0 開機只讀核心層（ADR-021 D-1｜PR-B） ----------
   1.0 的 boot 整張讀 tasks／notes／expenses（BOOT_SHEETS）；2.0 帶 core:true 只讀首頁要的：
   身份、名單、模組登記、一段話、各 Widget 的摘要。模組自己的表點進去才讀（前端 readMany 那張）。
   沿用 action=boot（不另開動作）：效能紀錄照舊 action=boot，用 ui 欄分 1.0／2.0。
   摘要各自包 try/catch（EXP-01）：一個摘要壞了只有那一格「連不上・重試」，開機與其他 Widget 照常。
   沒權限（或總開關關掉）的摘要不帶：前端不畫那一格。 */
function bootCoreResponse_(caller, perf) {
  var opened = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  perf.open_ms = Date.now() - opened;
  perfSet_(perf, 'open', perf.open_ms);
  var modules = perfStage_(perf, 'modules', function () { return modulesForPwa_(ss); });
  var users = perfStage_(perf, 'users', function () { return sheetRecords_(ss, LINE_USERS_SHEET, perf); });
  var out = {
    core: true,
    session: bootSession_(caller),
    line_users: users.error ? [] : withoutTombstones_(users.rows),
    modules: modules,
    self_note: perfStage_(perf, 'self_note', function () { return selfNoteOf_(ss, caller.line_id); }),
    widget_config: perfStage_(perf, 'widget_config', function () { return widgetConfigOf_(ss, caller.line_id); })
  };
  out.widgets = perfStage_(perf, 'widgets', function () { return bootWidgets_(ss, caller, perf, WIDGET_FAST, out.widget_config); });
  out.widgets_meta = widgetsMeta_();
  perf.sheets = [LINE_USERS_SHEET].concat(Object.keys(out.widgets)).join(',');
  if (truthy_((caller.user || {}).is_admin)) bootAdminExtras_(out, perf);
  return out;
}

/** action=widgets：2.0 停在總覽時的輪詢，只拿摘要與一段話（名單、模組等開機才帶） */
function widgetsResponse_(caller, perf, body) {
  var opened = Date.now();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  perf.open_ms = Date.now() - opened;
  perfSet_(perf, 'open', perf.open_ms);
  modulesOff_(ss);
  // only：要哪幾個（finance 開機後另外要；停在總覽輪詢時要畫面上那幾個）。沒帶＝開機那幾個
  var only = Array.isArray(body.only) ? body.only.filter(function (k) { return WIDGET_IDS.indexOf(k) !== -1; }) : WIDGET_FAST;
  var cfg = only.indexOf('weather') !== -1 ? widgetConfigOf_(ss, caller.line_id) : null;
  var widgets = perfStage_(perf, 'widgets', function () { return bootWidgets_(ss, caller, perf, only, cfg); });
  perf.sheets = Object.keys(widgets).join(',');
  return { widgets: widgets, widgets_meta: widgetsMeta_(),
    self_note: perfStage_(perf, 'self_note', function () { return selfNoteOf_(ss, caller.line_id); }) };
}

/** 盤中排序（D-7）要的「現在是不是交易時段」：沿用股票模組的判斷，不在前端另寫一份 */
function widgetsMeta_() {
  return { trading: isTwTradingTime_(new Date()) };
}

/** 各模組的摘要（Widget 不直接讀模組的表，Spec §4.2）。key＝Widget 名；only＝這次要哪幾個 */
function bootWidgets_(ss, caller, perf, only, cfg) {
  var user = caller.user;
  var want = function (k) { return only.indexOf(k) !== -1; };
  var out = {};
  if (want('tasks') && canUseSheet_(user, TASKS_SHEET)) out.tasks = widgetSafe_(perf, 'w.tasks', function () { return tasksWidget_(ss, user, perf); });
  if (want('reading') && canUse_(user, CLIPS_FEATURE)) out.reading = widgetSafe_(perf, 'w.reading', function () { return readingWidget_(ss, user); });
  // 郵件只給管理者＋feat_gmail（D-16，跟郵件模組同一條）
  if (want('mail') && truthy_((user || {}).is_admin) && canUse_(user, 'feat_gmail')) out.mail = widgetSafe_(perf, 'w.mail', function () { return mailWidget_(ss); });
  if (want('weather')) out.weather = widgetSafe_(perf, 'w.weather', function () { return weatherWidget_(cfg || widgetConfigOf_(ss, caller.line_id)); });
  if (want('finance') && canUseSheet_(user, 'expenses')) out.finance = widgetSafe_(perf, 'w.finance', function () { return financeWidget_(ss, user); });
  return out;
}

function widgetSafe_(perf, name, fn) {
  try {
    return perfStage_(perf, name, fn);
  } catch (err) {
    console.log('Widget 摘要失敗（' + name + '，其他照常）：' + err);
    return { error: 'summary_failed' };
  }
}

/* ---------- 給自己的一段話（ADR-018 C-4） ----------
   一人一列（line_id｜text｜updated_at）。寫了就一直留著，沒有歷史、沒有回顧。
   只有本人讀得到：表在 NO_PWA_READ／NO_PWA_WRITE，boot 只帶發問者自己那一列，寫入只走 selfNoteSet。 */
var SELF_NOTES_HEADERS = ['line_id', 'text', 'updated_at'];
var SELF_NOTE_MAX = 300;

function ensureSelfNotesSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SELF_NOTES_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(SELF_NOTES_SHEET);
    sheet.appendRow(SELF_NOTES_HEADERS);
    return { sheet: sheet, created: true };
  }
  if (sheet.getLastRow() === 0) sheet.appendRow(SELF_NOTES_HEADERS);
  return { sheet: sheet, created: false };
}

/** 讀不到（還沒初始化、表壞了）回空字串：首頁那一行顯示提示，不擋開機 */
function selfNoteOf_(ss, lineId) {
  try {
    var read = sheetRecords_(ss, SELF_NOTES_SHEET, {});
    if (read.error) return '';
    var id = keyValue_(lineId);
    var hit = read.rows.filter(function (r) { return keyValue_(r.line_id) === id; })[0];
    return hit ? String(hit.text == null ? '' : hit.text) : '';
  } catch (err) {
    return '';
  }
}

/** selfNoteSet：只寫自己那一列（line_id 一律用 token 換出來的，不收 body 的） */
function selfNoteSet_(caller, text) {
  var t = String(text == null ? '' : text).trim();
  if (t.length > SELF_NOTE_MAX) return { error: 'too_long', max: SELF_NOTE_MAX };
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SELF_NOTES_SHEET);
  if (!sheet) return { error: 'sheet_not_found', sheet: SELF_NOTES_SHEET };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(SELF_NOTE_LOCK_MS)) return { error: 'busy' };
  try {
    upsertRow_(sheet, sheetHeaders_(sheet), { line_id: caller.line_id, text: t, updated_at: new Date().toISOString() },
      SELF_NOTES_SHEET, 'line_id');
  } finally {
    lock.releaseLock();
  }
  return { success: true, text: t };
}
var SELF_NOTE_LOCK_MS = 5000;

/**
 * 郵件磚＋「新帳單」數字磚（ADR-018 C-2／C-5）。today＝伺服器的今天（YYYY-MM-DD）。
 *  - today：今天收到幾封，依信種分（帳單／電子報／eTag）
 *  - bills_3d：最近 3 天（含今天）收到的帳單——跟控制員的掃描窗口一樣（Neil 2026-10-13）
 * 帳單不進「最急兩件」（Neil 2026-10-13：沒有「已繳」可勾，逾期會永遠掛著）。
 * 分頁還沒建回 null，首頁就不畫郵件磚。
 */
var MAIL_NEW_BILL_DAYS = 3;
function mailSummary_(ss, today) {
  var read = sheetRecords_(ss, GMAIL_LOG_SHEET, {});
  if (read.error) return null;
  var from = addDaysKeyCode_(today, -(MAIL_NEW_BILL_DAYS - 1));
  var out = { today: 0, bill: 0, newsletter: 0, etag: 0, bills_3d: 0 };
  // ADR-026 D-9（2.0 Widget）：「今天整理了 N 封」依 processed_at（台北日）、分三組＋去向。
  // 上面的 today／bill…是 1.0 首頁磚用的（依 received_at），一個字都不變
  var org = { total: 0, pay: 0, fyi: 0, news: 0, kept: 0, archived: 0, dry_run: 0, skipped: 0, failed: 0, check: 0 };
  var bucketOf = { bill: 'pay', etag: 'fyi', newsletter: 'news' };
  read.rows.forEach(function (r) {
    var type = keyValue_(r.mail_type);
    var p = toTime_(r.processed_at);
    if (!isNaN(p) && taipeiDateKey_(new Date(p)) === today) {
      org.total++;
      var b = keyValue_(r.bucket);
      b = org.hasOwnProperty(b) && ['pay', 'fyi', 'news'].indexOf(b) !== -1 ? b : (bucketOf[type] || 'fyi');
      org[b]++;
      var st = keyValue_(r.inbox_action_status);
      if (['kept', 'archived', 'dry_run', 'skipped', 'failed'].indexOf(st) !== -1) org[st]++;
      if (String(r.status == null ? '' : r.status).indexOf('待確認') !== -1) org.check++;
    }
    // received_at 是 UTC 的 ISO 字串：取前 10 碼會把台北早上 8 點前收的信算成前一天。換成時間再取台北的日期
    // （taipeiDateKey_ 在 stock.gs，同一個 GAS 專案、測試也一律載入）
    var t = toTime_(r.received_at);
    if (isNaN(t)) return;
    var day = taipeiDateKey_(new Date(t));
    if (type === 'bill' && day >= from && day <= today) out.bills_3d++;
    if (day !== today) return;
    out.today++;
    if (out.hasOwnProperty(type)) out[type]++;
  });
  out.org = org;
  return out;
}

/** 'YYYY-MM-DD' 加 n 天。line-router.gs 有一份 addDaysKey_，但只載 Code.gs 的環境看不到它 */
function addDaysKeyCode_(key, n) {
  var d = parseDateKey_(key);
  return d ? keyValue_(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12, 0, 0, 0)) : '';
}

/**
 * 任務列的「👥 群組名」（2026-10-08 小票）：只回這次讀到的任務真的用到的群組，
 * 不把整張 line_groups 給非管理員。名稱空白就叫「群組」。走 5 分鐘快取，不多讀 Sheet。
 * lineGroupsCached_ 在 line-router.gs；只載 Code.gs 的環境（部分測試）就回空表。
 */
function taskGroupNames_(tasks) {
  var ids = {};
  (tasks || []).forEach(function (t) { var c = keyValue_(t.origin_chat); if (c) ids[c] = true; });
  if (!Object.keys(ids).length || typeof lineGroupsCached_ !== 'function') return {};
  var all = lineGroupsCached_();
  if (!all || !all.ok) return {};
  var out = {};
  (all.rows || []).forEach(function (r) {
    var id = keyValue_(r.record.group_id);
    if (ids[id]) out[id] = String(r.record.name == null ? '' : r.record.name).trim() || '群組';
  });
  return out;
}

/**
 * boot 與 readMany 都帶分類設定（ADR-013 D-3）。只給這次真的讀了 expenses、而且有記帳權限的人。
 *
 * 為什麼 readMany 也要帶：只有 boot 帶的話，開機那一趟一失敗（GAS 冷啟動、手機網路差），
 * 接手的 15 秒輪詢走的是 readMany——資料回來了、連線燈也綠了，分類列卻永遠是空的
 * （2026-10-06 實機回報）。設定有 5 分鐘快取，多帶一份幾乎不花成本。
 * 用呼叫端開好的 ss：boot 只開一次試算表。
 */
function withExpenseConfig_(out, user, ss, sheets, perf) {
  if ((sheets || []).indexOf('expenses') !== -1 && canUseSheet_(user, 'expenses')) {
    out.expense_config = perfStage_(perf, 'expense_config', function () { return expenseConfigPublic_(expenseConfig_(ss)); });
    // 分期計畫（D-6）跟著同一個條件走：列表上的「剩 M 期共 X 元」要用計畫的總額與狀態。分期模組關掉就不帶（ADR-021）
    if (moduleOn_('plans')) out.installments = perfStage_(perf, 'installments', function () { return installmentPlans_(ss); });
  }
  return out;
}

/** 沒有功能權限的寫入：擋下並留一列 logs（ADR-008 F-1「不可靜默失敗」的同一套做法） */
function featureForbidden_(caller, action, sheetName) {
  var feature = FEATURE_BY_SHEET[sheetName];
  console.log('🚫 沒有功能權限：' + action + ' → ' + sheetName + ' / line_id=' + caller.line_id);
  logTransaction_('同步', '失敗', 'PWA ' + action + ' → ' + sheetName,
    '沒有「' + (FEATURE_LABEL[feature] || feature) + '」功能的權限，拒絕',
    'code=forbidden｜' + feature, '', caller.line_id);
  return { error: 'forbidden', sheet: sheetName };
}

// ===== 所有 PWA 請求：POST body = { token, sheet, action, ... } =====
// 外層只負責量時間與寫效能紀錄（ADR-012 T1）；分流在 routePwaSync_。
function handlePwaSync_(e) {
  var started = Date.now();
  var perf = {};
  const body = perfStage_(perf, 'parse', function () { return JSON.parse(e.postData.contents); });
  var out = routePwaSync_(body, perf);
  recordPerf_(body, perf, Date.now() - started);
  // 沒通過驗證的請求不寫 performance（免得陌生人灌爆），改在快取裡累計，每小時彙總一列（ADR-014 D-15）
  if (!perf.who && perf.unauth) noteUnauth_(perf.unauth, Date.now() - started);
  return out;
}

/** perf 由各分支填：who（通過驗證才有）、auth_ms、open_ms、read_ms、rows */
function routePwaSync_(body, perf) {
  // 不需要（或還沒有）有效 token 的三扇門：配對、查狀態、過期續期（ADR-010 D-3）
  if (body.action === 'pairClaim') { perf.unauth = 'pairClaim'; return jsonOut(pairClaim_(body.code, body.device_label)); }
  if (body.action === 'session') {
    var authStarted = Date.now();
    var s = deviceSession_(body.token);
    perf.auth_ms = Date.now() - authStarted;
    if (s.status === 'ok') perf.who = { line_id: s.line_id, device_id: s.device_id };
    else perf.unauth = s.status;
    return jsonOut(s);
  }
  if (body.action === 'renewStart') { perf.unauth = 'renewStart'; return jsonOut(renewStart_(body.token)); }

  // 身份一律由後端換出來，不信任 body 裡的 line_id（ADR-010 D-2）
  var callerStarted = Date.now();
  const caller = pwaCaller_(body, perf);
  perf.auth_ms = Date.now() - callerStarted;
  perfSet_(perf, 'auth', perf.auth_ms);
  if (!caller.ok) { perf.unauth = caller.error; return jsonOut({ error: caller.error, reason: caller.error }); }
  perf.who = { line_id: caller.line_id, device_id: caller.device ? caller.device.device_id : '' };

  // 股票不再夾在 boot／readMany 裡（ADR-018 D-6）：前端進首頁後另打 action=stock
  if (body.action === 'boot') return perfJsonOut_(perf, body.core === true ? bootCoreResponse_(caller, perf) : bootResponse_(caller, perf));
  if (body.action === 'widgets') return perfJsonOut_(perf, widgetsResponse_(caller, perf, body));
  if (body.action === 'widgetConfigSet') {
    var wc = widgetConfigSet_(caller, body.config);
    var wcFields = body.config && typeof body.config === 'object' ? Object.keys(body.config).filter(function (k) { return body.config[k] !== undefined; }) : [];
    pwaActionLog_(SETTINGS_LOG_SOURCE, caller, 'widgetConfigSet', wc, '首頁設定：' + (wcFields.join('、') || '（沒有欄位）'));
    return jsonOut(wc);
  }
  if (body.action === 'stock') return perfJsonOut_(perf, stockResponse_(caller, body, perf));
  if (body.action === 'readMany') {
    perf.sheets = Array.isArray(body.sheets) ? body.sheets.filter(function (x) { return typeof x === 'string'; }).join(',') : '';
    var openedMany = Date.now();
    var ssMany = SpreadsheetApp.getActiveSpreadsheet();
    perf.open_ms = Date.now() - openedMany;
    perfSet_(perf, 'open', perf.open_ms);
    modulesOff_(ssMany);
    var many = perfStage_(perf, 'sheets', function () { return readManyFrom_(ssMany, caller.user, body.sheets, perf); });
    // 2.0 開機不帶群組名（ADR-021 D-1）：進任務頁讀 tasks 時順便要（groups:true）。1.0 不帶這個參數，回應不變
    if (many.data.tasks || many.data.notes) many.text_edit = true;
    if (body.groups === true && many.data.tasks) many.group_names = perfStage_(perf, 'groups', function () { return taskGroupNames_(many.data.tasks); });
    // 圖書館分類（ADR-023 D-7）：讀了 clips 的才帶清單（點開圖書館那一次，不進冷開機）
    if (many.data && Array.isArray(many.data.clips) && canUse_(caller.user, CLIPS_FEATURE)) {
      many.clip_categories = perfStage_(perf, 'clip_categories', function () { return clipCategories_(ssMany); });
    }
    return perfJsonOut_(perf, withExpenseConfig_(many, caller.user, ssMany, Array.isArray(body.sheets) ? body.sheets : [], perf));
  }
  if (body.action === 'read') return jsonOut(readSheetResponse_(body.sheet, perf, caller.user));
  if (body.action === 'listDevices') return jsonOut(listDevices_(caller, body.line_id));
  if (body.action === 'revokeDevice') return jsonOut(revokeDevices_(caller, body.device_id, body.all_of));
  if (body.action === 'archiveMail') return jsonOut(archiveByMail_(caller));
  if (body.action === 'setMyEmail') {
    var em = setMyEmail_(caller, body.email);
    pwaActionLog_(SETTINGS_LOG_SOURCE, caller, 'setMyEmail', em, '更新 email');   // 不寫 email 本身
    return jsonOut(em);
  }
  if (body.action === 'perfSummary') return jsonOut(perfSummary_(caller));
  if (body.action === 'perfPurge') return jsonOut(perfPurge_(caller, body.days));
  if (body.action === 'adminView') return jsonOut(adminView_(caller, body.what));
  if (body.action === 'groupSet') return jsonOut(groupSet_(caller, body.group_id, body.field, body.value));
  if (body.action === 'configSet') return jsonOut(configSet_(caller, body.key, body.field, body.value));
  if (body.action === 'configAdd') return jsonOut(configAdd_(caller, body.record));
  if (body.action === 'planCreate') return jsonOut(planCreate_(caller, body));
  if (body.action === 'planDelete') return jsonOut(planDelete_(caller, body.plan_id));
  if (body.action === 'planEnd') return jsonOut(planEnd_(caller, body.plan_id, body.today));
  if (body.action === 'planAdjust') return jsonOut(planAdjust_(caller, body));
  if (body.action === 'pushPreview') return jsonOut(pushPreview_(caller, body));
  if (body.action === 'pushSend') return jsonOut(pushSend_(caller, body));
  if (body.action === 'stockConfigSet') return jsonOut(stockConfigSet_(caller, body.key, body.value));
  if (body.action === 'gmailView') return jsonOut(gmailView_(caller, body.what, { days: body.days }));
  if (body.action === 'gmailRuleSet') return jsonOut(gmailRuleSet_(caller, body.record));
  // ADR-026：正式封存開關、即時內文（都限管理者＋feat_gmail，gmail.gs 檢查）
  if (body.action === 'gmailArchiveSet') return jsonOut(gmailArchiveSet_(caller, body.live));
  if (body.action === 'gmailBody') return jsonOut(gmailBody_(caller, body.msg_id));
  // ADR-031 #1：▶️ 立即執行一條規則（限管理者＋feat_gmail、共用排程鎖，gmail.gs 檢查）
  // 全部歷史（days='all'）分批跑：before＝上一批回的 next_before（續跑游標，只縮小範圍）
  if (body.action === 'gmailRunRule') return jsonOut(gmailRunRule_(caller, body.rule_id, body.days, body.before));
  if (body.action === 'stockPushMe') return jsonOut(stockPushMe_(caller, body.symbol));
  if (body.action === 'selfNoteSet') {
    var sn = selfNoteSet_(caller, body.text);
    pwaActionLog_(SETTINGS_LOG_SOURCE, caller, 'selfNoteSet', sn, '更新給自己的一段話（' + String(sn && sn.text || '').length + ' 字）');   // 不存全文
    return jsonOut(sn);
  }
  if (body.action === 'aiConfigGet') return jsonOut(aiConfigGet_(caller));
  if (body.action === 'aiConfigSet') return jsonOut(aiConfigSet_(caller, body.provider, body.model));
  // ADR-022 PR-B：查價只回差異；確認才寫（都限管理者）
  if (body.action === 'apiPriceCheck') return jsonOut(apiPriceCheck_(caller));
  if (body.action === 'apiPriceApply') return jsonOut(apiPriceApply_(caller, body));
  if (body.action === 'apiCostSummary') return jsonOut(apiCostSummary_(caller));
  if (body.action === 'commandDict') return jsonOut(commandDictForPwa_(caller));
  if (body.action === 'moduleSet') return jsonOut(moduleSet_(caller, body.module_id, body.enabled === true));
  if (body.action === 'taskDone') return jsonOut(taskDone_(caller, body));
  // 收藏的重跑／刪除（ADR-020）：只限擁有者，不走一般 upsert
  if (body.action === 'clipRetry' || body.action === 'clipDelete' || body.action === 'clipRead') return jsonOut(clipPwaAction_(caller, body.action, body.id));
  // 圖書館（ADR-021 PR-E）：筆記（revision 比對）、AI 整理（另存）、加網址。同樣只限擁有者
  if (body.action === 'clipNote') {
    var cn = clipNote_(caller, body.id, body.note, body.revision);
    pwaActionLog_(CLIPS_LOG_SOURCE, caller, 'clipNote ' + keyValue_(body.id), cn,
      '筆記 rev ' + (cn && cn.revision) + '（' + String(body.note == null ? '' : body.note).length + ' 字）', clipLogAlready_);
    return jsonOut(cn);
  }
  if (body.action === 'clipAi') return jsonOut(clipAi_(caller, body.id, body.discard === true));
  if (body.action === 'clipAdd') return jsonOut(clipAdd_(caller, body.url));
  // ADR-026 D-8：閱讀狀態、分類、筆記成功也記（修訂 ADR-025 交棒「clipReadState 不寫 logs」）；clipRead 開頁屬讀取，不記
  if (body.action === 'clipReadState') {
    var rs = clipReadStateSet_(caller, body.id, body.state);
    pwaActionLog_(CLIPS_LOG_SOURCE, caller, 'clipReadState ' + keyValue_(body.id), rs, '閱讀狀態 → ' + ({ reading: '閱讀中', read: '已讀' }[rs && rs.state] || '未讀'), clipLogAlready_);
    return jsonOut(rs);
  }
  if (body.action === 'clipCategory') {
    var cc = clipCategorySet_(caller, body.id, body.category);
    pwaActionLog_(CLIPS_LOG_SOURCE, caller, 'clipCategory ' + keyValue_(body.id), cc, '分類 → ' + ((cc && cc.category) || '（未分類）'), clipLogAlready_);
    return jsonOut(cc);
  }
  // 圖片辨識（ADR-024）：按了才跑、一次一篇，只限擁有者
  // ADR-027：圖書館設定（各平台存不存圖片／影片、本月強制續抓），限管理者＋feat_clips
  if (body.action === 'clipSettings') return jsonOut(clipSettingsView_(caller));
  if (body.action === 'clipSettingsSet') return jsonOut(clipSettingsSet_(caller, body.key, body.value));
  // ADR-028 圖書館週報：讀、立即產生、一鍵標已讀、我的關注（只限本人＋feat_clips，clip-report.gs）
  if (body.action === 'clipReport') return jsonOut(clipReportView_(caller, body.id));
  if (body.action === 'clipReportRun') return jsonOut(clipReportRun_(caller));
  if (body.action === 'clipMarkRead') return jsonOut(clipMarkRead_(caller, body.ids));
  if (body.action === 'clipFocus') return jsonOut(clipFocusView_(caller));
  if (body.action === 'clipFocusSet') return jsonOut(clipFocusSet_(caller, body.focus));
  if (body.action === 'clipOcr') return jsonOut(clipOcr_(caller, body.id, body.discard === true));
  if (body.action === 'clipVision') return jsonOut(clipVision_(caller, body.id, body.discard === true));
  // 搜尋（ADR-021 PR-F，search.gs）：只搜自己的（白板例外），按了才跑
  if (body.action === 'search') return perfJsonOut_(perf, search_(caller, body.q));

  // 正文請求在舊 GAS 找不到分頁。先驗證完整格式才還原目標，沿用下方全部權限及鎖。
  if (body.action === 'upsert' && (body.text_sheet !== undefined || body.previous_text !== undefined)) {
    if (body.sheet !== '' || (body.text_sheet !== TASKS_SHEET && body.text_sheet !== 'notes') ||
        typeof body.previous_text !== 'string') return jsonOut({ error: 'invalid_text_edit' });
    body.sheet = body.text_sheet;
  }
  if (NO_PWA_WRITE.indexOf(body.sheet) !== -1 || isBackupSheet_(body.sheet)) {
    console.log('🚫 拒絕對分頁「' + body.sheet + '」做 ' + body.action + '：它是產生出來的，不收寫入');
    return jsonOut({ error: 'sheet_not_writable', sheet: body.sheet });
  }
  // 模組總開關（ADR-021）：永久拒絕，前端移出佇列——跟沒權限不同，這筆重送幾次都一樣
  var offModule = sheetModuleOff_(body.sheet);
  if (offModule) return jsonOut(moduleOffDenied_(offModule, body.action, body.sheet, caller.line_id));
  if (!canUseSheet_(caller.user, body.sheet)) return jsonOut(featureForbidden_(caller, body.action, body.sheet));
  // 股票表只開 upsert（有專屬把關）；封存走 archiveByMail_，不經這裡
  if ((body.sheet === STOCK_TRADES_SHEET || body.sheet === STOCK_WATCH_SHEET || body.sheet === STOCK_RULES_SHEET) &&
      body.action !== 'upsert') return jsonOut({ error: 'unknown_action' });
  // 名單只有管理者能改（2026-10-08 補）：line_users 不對應任何 feat，原本任何啟用中的成員都能 upsert，
  // 包括把自己設成管理者、或改自己的 member 去記別人名下的股票（ADR-015 D-8 的持有者強制就形同虛設）。
  // 前端只有管理者的「成員與權限」會寫這張表；email 走自己的 setMyEmail
  // 2026-10-08 覆核再補：原本只擋 upsert，completeRecurring 算不出下一期時會退回 upsertRow_，
  // 一般成員可以藉它把自己的 is_admin 改成 TRUE。名單不分 action，一律只有管理者能動
  if (body.sheet === LINE_USERS_SHEET && !truthy_((caller.user || {}).is_admin)) {
    logTransaction_('同步', '失敗', 'PWA ' + body.action + ' → ' + LINE_USERS_SHEET, '不是管理者，拒絕改名單', 'code=forbidden', '', caller.line_id);
    return jsonOut({ error: 'forbidden', sheet: body.sheet });
  }

  var opened = Date.now();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(body.sheet);
  perf.open_ms = Date.now() - opened;
  if (!sheet) return jsonOut({ error: 'sheet_not_found' });

  /**
   * 一般寫入（ADR-019 B-4）：「找列 → 新增／修改」整段包一把 script lock。
   * 不鎖的話，同一筆幾乎同時送兩次（兩台裝置、佇列重送撞上 LINE）都找不到列，就各 append 一列。
   * 拿不到鎖回 busy：前端佇列當成「這次沒送到」，下一輪自己重送，不用另外處理
   */
  if (body.action === 'upsert' || body.action === 'completeRecurring') {
    var writeLock = LockService.getScriptLock();
    if (!writeLock.tryLock(UPSERT_LOCK_MS)) {
      // ADR-026 D-8：沒拿到鎖也是一次沒寫成（前端會重送）；只記 upsert，completeRecurring 有自己的紀錄
      if (body.action === 'upsert') pwaUpsertLog_(body.sheet, body.record, caller, { error: 'busy（前端會重送）' });
      return jsonOut({ error: 'busy' });
    }
    try {
      return jsonOut(body.action === 'upsert' ? pwaUpsert_(body, caller, sheet) : completeRecurring_(body, caller, sheet));
    } finally {
      writeLock.releaseLock();
    }
  }

  /**
   * replaceAll 已退場（ADR-009 §一.2）：前端改送單筆 upsert 之後，沒有任何呼叫端。
   *
   * 不只是刪掉它，而是明確拒絕並記一筆 logs：它是整個系統破壞力最大的一個動作
   * （一個請求清空整張表），而 CLOUD_SECRET 公開在部署出去的 index.html 裡、
   * doGet 讀得到 line_users。留著它等於留一個「一次清空」的按鈕給拿到網址的人。
   * 萬一真有舊前端送上來，logs 裡看得到，不會安靜地什麼都沒發生。
   */
  if (body.action === 'replaceAll') {
    console.log('🚫 拒絕 replaceAll → ' + body.sheet + '：已於 ADR-009 退場');
    try {
      logTransaction_('同步', '失敗', 'replaceAll ' + body.sheet,
        '已退場的動作，拒絕執行', 'ADR-009 後前端只送 upsert；若這筆來自舊版 App，請重開 App', '', caller.line_id);
    } catch (err) {
      console.log('寫 logs 失敗（主流程不受影響）：' + err);
    }
    return jsonOut({ error: 'action_retired', action: 'replaceAll' });
  }

  return jsonOut({ error: 'unknown_action' });
}

var UPSERT_LOCK_MS = 10000;

/** 收藏那邊自己已經記過的失敗：不是擁有者（clipOwnRow_）、筆記衝突（clipNote_） */
function clipLogAlready_(out) {
  return out.reason === 'not_owner' || out.error === 'conflict';
}

/** PWA 單筆 upsert。呼叫端（routePwaSync_）已拿著寫入鎖 */
// 在既有 upsert 鎖內比對原文。一般 upsert 會補列、覆蓋整列，不能用來修正文。
function updateExistingText_(body, caller, sheet, headers) {
  var rec = body.record || {};
  var id = keyValue_(rec.id);
  var idCol = headers.indexOf('id') + 1;
  var textCol = headers.indexOf('text') + 1;
  var conflict = { error: 'conflict' };
  if (!id || !idCol || !textCol || typeof rec.text !== 'string' || !rec.text.trim()) return conflict;
  var rows = findRowsByKey_(sheet, [idCol], id);
  if (rows.length !== 1) return conflict;
  var values = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
  var current = {};
  headers.forEach(function (h, i) { current[h] = values[i]; });
  var denied = boardOwnerDenied_(sheet, headers, current, body.sheet, caller, 'upsert');
  if (denied) return denied;
  if (isTombstone_(current) || truthy_(current.archive) || String(current.text) !== body.previous_text) return conflict;
  if (body.sheet === TASKS_SHEET) {
    if (truthy_(current.is_completed)) return conflict;
    if (isReminder_(current)) {
      if (!moduleOn_('reminders')) return moduleOffDenied_('reminders', 'upsert', id, caller.line_id);
      if (!current.due_date) return conflict;
    }
  } else {
    var tag = /^\[([^\]]+)\]\s*/;
    if ((body.previous_text.match(tag) || [''])[0] !== (rec.text.match(tag) || [''])[0] ||
        !rec.text.replace(tag, '').trim()) return conflict;
  }
  // 單格寫入，保留 src_event、notified 與所有其他欄位。
  // setValues 會解析等號。用文字物件寫入，讀回確認無公式且字串完全相同。
  var cell = sheet.getRange(rows[0], textCol);
  cell.setRichTextValue(SpreadsheetApp.newRichTextValue().setText(rec.text).build());
  SpreadsheetApp.flush();
  if (cell.getFormula() || cell.getValue() !== rec.text) return { error: 'text_unconfirmed' };
  return { success: true, updated: true, text_edit: true };
}

function pwaUpsert_(body, caller, sheet) {
  const headers = sheetHeaders_(sheet);
  if ((body.sheet === TASKS_SHEET || body.sheet === 'notes') && body.previous_text !== undefined) {
    var result;
    try {
      result = updateExistingText_(body, caller, sheet, headers);
    } catch (err) {
      pwaUpsertLog_(body.sheet, body.record, caller, null, err);
      throw err;
    }
    if (!result.permanent) pwaUpsertLog_(body.sheet, body.record, caller, result);
    return result;
  }
  // key_field 可以是字串或陣列：line_users 用 'line_id'，reviews 用
  // ['review_date','line_id']（那張表沒有 id 欄，ADR-009 §一.5）
  var record = body.sheet === TASKS_SHEET ? guardReminderDone_(keepOriginChat_(sheet, headers, body.record || {}), caller)
    : body.sheet === 'notes' ? keepNoteEvent_(sheet, headers, body.record || {})
    : (body.record || {});
  var keyField = body.key_field;
  // 提醒模組關掉（ADR-021）：新增或改提醒都擋。舊版 App 不帶 kind 時，上面已經補成雲端的值
  if (body.sheet === TASKS_SHEET && isReminder_(record) && !moduleOn_('reminders')) {
    return moduleOffDenied_('reminders', 'upsert', body.sheet + ' id=' + keyValue_(record.id), caller.line_id);
  }
  // 白板模組關掉：board 一律用雲端原值（前端讀到的都是空的，照送回來會把白板洗掉）
  if (BOARD_SHEETS.indexOf(body.sheet) !== -1 && !moduleOn_('board')) record = keepStoredBoard_(sheet, headers, record);
  var notOwner = boardOwnerDenied_(sheet, headers, record, body.sheet, caller, 'upsert');
  if (notOwner) return notOwner;
  // 股票（ADR-015 D-8／D-9）：持有者、誰能改、賣超、自選上限都由後端決定
  if (body.sheet === STOCK_TRADES_SHEET || body.sheet === STOCK_WATCH_SHEET || body.sheet === STOCK_RULES_SHEET) {
    var guarded = body.sheet === STOCK_TRADES_SHEET ? guardStockTrade_(caller, record)
      : body.sheet === STOCK_RULES_SHEET ? guardStockRule_(caller, record) : guardStockWatch_(caller, record);
    if (guarded.error) {
      logTransaction_(STOCK_LOG_SOURCE, '失敗', 'PWA upsert → ' + body.sheet, '被擋下：' + guarded.error,
        JSON.stringify(guarded), '', caller.line_id);
      return guarded;
    }
    record = guarded.record;
    keyField = body.sheet === STOCK_WATCH_SHEET ? 'symbol' : 'id';
    // 0050 不能被 Sheet 轉成 50：不走 upsertRow_（它新增時用 appendRow，不管欄位格式），見 stock.gs writeStockRow_
    var stockOut;
    try {
      stockOut = writeStockRow_(sheet, headers, record, keyField);
    } catch (err) {
      pwaUpsertLog_(body.sheet, record, caller, null, err);
      throw err;
    }
    stockOut.record = plainRecord_(record, headers);
    if (guarded.overridden) stockOut.owner_overridden = true;
    pwaUpsertLog_(body.sheet, record, caller, stockOut);
    return stockOut;
  }
  var out;
  try {
    out = upsertRow_(sheet, headers, record, body.sheet, keyField);
  } catch (err) {
    pwaUpsertLog_(body.sheet, record, caller, null, err);
    throw err;
  }
  if (body.sheet === LINE_USERS_SHEET) invalidateLineUsersCache_();
  pwaUpsertLog_(body.sheet, record, caller, out);
  return out;
}

/* ---------- ADR-026 D-8：PWA 改狀態的動作寫 logs ----------
   原則：logs 記「改變狀態或對外送出」，performance 記讀取與速度。只記表名、id、動作＋簡短摘要（與 LINE 同級），
   不複製整筆內容；摘要有長度上限。寫 logs 失敗不影響主流程（ADR-006 §D：logTransaction_ 自己吞例外，這裡再包一層）。
   守門已經自己記過的失敗（模組關閉、白板不是擁有者、股票被擋、筆記衝突、收藏不是擁有者）不重複記 */
var PWA_LOG_SUMMARY_MAX = 30;
var PWA_LOG_SUMMARY_FIELDS = ['title', 'text', 'item', 'content', 'name', 'symbol', 'note'];

/** 一段文字的短摘要：壓成一行、最多 PWA_LOG_SUMMARY_MAX 字 */
function logSummary_(v, max) {
  var n = max || PWA_LOG_SUMMARY_MAX;
  var t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** upsert 的 logs 來源：沿用各模組（任務／記帳／收入／雜記／股票／設定），其他歸「同步」 */
function pwaLogSource_(sheetName, record) {
  if (sheetName === TASKS_SHEET) return '任務';
  if (sheetName === 'expenses') return String((record || {}).type || '').trim() === 'income' ? '收入' : '記帳';
  if (sheetName === 'notes') return '雜記';
  if (sheetName === STOCK_TRADES_SHEET || sheetName === STOCK_WATCH_SHEET || sheetName === STOCK_RULES_SHEET) return STOCK_LOG_SOURCE;
  if (sheetName === LINE_USERS_SHEET) return SETTINGS_LOG_SOURCE;
  return '同步';
}

function pwaUpsertLog_(sheetName, record, caller, out, err) {
  try {
    var rec = record || {};
    var id = keyValue_(rec.id != null && rec.id !== '' ? rec.id : (rec.symbol != null ? rec.symbol : rec.line_id));
    var input = 'PWA upsert ' + sheetName + ' id=' + id;
    var lineId = (caller && caller.line_id) || '';
    if (err || !out || !out.success) {
      logTransaction_(pwaLogSource_(sheetName, rec), '失敗', input, '寫入失敗',
        logSummary_(err ? (err.message || err) : (out && out.error) || '沒有回應', 120), '', lineId);
      return;
    }
    var verb = truthy_(rec.del) ? '刪除' : out.updated ? '修改' : '新增';
    var field = PWA_LOG_SUMMARY_FIELDS.filter(function (f) { return rec[f] != null && String(rec[f]).trim() !== ''; })[0];
    var brief = field ? logSummary_(rec[field]) : '';
    if (rec.amount != null && rec.amount !== '' && sheetName === 'expenses') brief += (brief ? ' ' : '') + rec.amount;
    logTransaction_(pwaLogSource_(sheetName, rec), '成功', input, verb + (brief ? '：' + brief : ''), '', out.row || '', lineId);
  } catch (e) {
    console.log('寫 logs 失敗（主流程不受影響）：' + e);
  }
}

/** 其他 PWA 動作（設定、圖書館）的成敗。skip(out) 為 true＝那個失敗函式自己已經記過了 */
function pwaActionLog_(source, caller, input, out, okText, skip) {
  try {
    if (out && out.success) {
      logTransaction_(source, '成功', input, okText, '', '', (caller && caller.line_id) || '');
      return;
    }
    if (skip && skip(out || {})) return;
    logTransaction_(source, '失敗', input, '失敗：' + ((out && out.error) || '沒有回應'), '', '', (caller && caller.line_id) || '');
  } catch (e) {
    console.log('寫 logs 失敗（主流程不受影響）：' + e);
  }
}

/**
 * 週期任務完成：原列收尾、新增一列接手下一期（ADR-009 §四）。
 *
 * ⚠️ ADR 沒寫到、但不處理就會出事的地方：**重複打勾會不會生出兩列。**
 * 使用者把已完成的週期任務取消打勾再重新打勾，天真的實作會再生一列下一期。
 *
 * 解法不需要新欄位：生出下一期的同時，把**週期設定搬到新的那一列**、從原列
 * 清掉。原列從此不是週期任務，再怎麼打勾都不會再生。週期本來就該跟著「還沒
 * 做的那一期」走，這不是為了防呆而扭曲的設計，是本來就該長的樣子。
 */
function completeRecurring_(body, caller, sheet) {
  const headers = sheetHeaders_(sheet);
  const rec = keepOriginChat_(sheet, headers, body.record || {});
  var notOwner = boardOwnerDenied_(sheet, headers, rec, body.sheet, caller, 'completeRecurring');
  if (notOwner) return notOwner;
  // ADR-018 A-2：提醒沒有「完成」，週期跟著時間走（07:00 排程翻頁）。前端被拒會退回一般 upsert，那裡也會擋
  if (isReminder_(rec)) return { error: 'reminder_not_completable' };
  const next = nextDueDate_(rec.due_date, rec.recur_interval, rec.recur_unit,
                            keyValue_(body.today) || keyValue_(new Date()));

  // 算不出下一期（沒設週期、單位不認得、日期壞掉）就當一般完成處理，不硬生
  if (!next) {
    const plain = upsertRow_(sheet, headers, rec, body.sheet, body.key_field);
    return { success: true, spawned: false, reason: 'not_recurring', row: plain.row };
  }

  // 下一期：新的 id、接手週期設定、到期日換成下一期，notified 天生為空
  const child = {};
  headers.forEach(function (h) { child[h] = rec[h] == null ? '' : rec[h]; });
  child.id = String(body.next_id || Date.now());
  child.is_completed = '';
  child.due_date = next;
  child.notified = '';
  child.del = '';

  // 原列：標完成，並把週期設定交出去——它不再是週期任務
  const done = {};
  headers.forEach(function (h) { done[h] = rec[h] == null ? '' : rec[h]; });
  done.is_completed = 'TRUE';
  done.recur_interval = '';
  done.recur_unit = '';

  upsertRow_(sheet, headers, done, body.sheet, body.key_field);
  const added = upsertRow_(sheet, headers, child, body.sheet, body.key_field);

  logCleanup_('週期任務 ' + body.sheet + ' id=' + rec.id,
    '完成並接手下一期 ' + next,
    '新列 id=' + child.id + '；週期設定已從原列移交，重複打勾不會再生');
  return { success: true, spawned: true, next_due: next, next_id: child.id, row: added.row };
}

/* ========================================================================== */
/* 鍵欄：單欄或複合鍵（ADR-009 §一.5）                                         */
/* ========================================================================== */

/**
 * 複合鍵的分隔符，與前端 reviewKey() 同一個字元。
 * 日期是 YYYY-MM-DD、line_id 是英數，兩者都不可能出現它，拆回來不會拆錯。
 */
var KEY_SEPARATOR = '|';

/**
 * key_field 可以是字串（'id'、'line_id'）或陣列（['review_date','line_id']）。
 * 省略、空字串、空陣列一律回到預設的 id——沒有鍵的 upsert 會退化成 append，
 * 那正是 ADR-007 要根治的東西，不能讓它從「參數忘了傳」這條路溜回來。
 */
function keyFieldsOf_(keyField) {
  if (Array.isArray(keyField)) {
    const picked = keyField.filter(k => k != null && k !== '').map(String);
    return picked.length ? picked : ['id'];
  }
  return (keyField == null || keyField === '') ? ['id'] : [String(keyField)];
}

/**
 * 把一格值正規化成可以互相比對的字串。
 *
 * ⚠️ 日期欄是這裡唯一的陷阱，也是 reviews 非用複合鍵不可的連帶代價：Sheet 讀回來的
 * review_date 是 Date 物件，前端送上來的是 'YYYY-MM-DD' 字串。直接 String() 會得到
 * 'Mon Sep 16 2026 00:00:00 GMT+0800'，兩邊永遠對不上，於是每次 upsert 都變成
 * append——正好是這次要根治的重複列，從另一個方向長回來。
 *
 * 取本地年月日而不是 toISOString()：後者是 UTC，在 UTC+8 會把當天算成前一天。
 */
function keyValue_(v) {
  if (v == null) return '';
  if (v instanceof Date) {
    const pad = n => (n < 10 ? '0' : '') + n;
    return v.getFullYear() + '-' + pad(v.getMonth() + 1) + '-' + pad(v.getDate());
  }
  return String(v).trim();
}

/**
 * 一筆記錄的鍵。任何一個鍵欄是空的，就當作整筆沒有鍵（回空字串）——
 * 半個鍵比沒有鍵更危險：'2026-09-16|' 會跟另一個沒有 line_id 的人對上。
 */
function recordKey_(record, keys) {
  if (!record) return '';
  const parts = [];
  for (let i = 0; i < keys.length; i++) {
    const v = keyValue_(record[keys[i]]);
    if (!v) return '';
    parts.push(v);
  }
  return parts.join(KEY_SEPARATOR);
}

/**
 * 以鍵欄定位既有列 → 覆蓋；找不到才 append（ADR-007 票 A；ADR-009 §一.5 擴充複合鍵）。
 *
 * 鍵欄預設是 id；line_users 傳 key_field='line_id'（ADR-008 D-4 的管理頁走這條）；
 * reviews 沒有 id 欄，傳 key_field=['review_date','line_id'] 走複合鍵。
 * 遇到多筆同鍵：覆蓋第一筆、刪除其餘，並寫進 logs——讓系統自帶清理能力。
 *
 * 比對方式是「整段資料範圍撈進記憶體再線性搜尋」。不建索引、不維護對照表：
 * 資料量以百為單位，簡單優先。
 *
 * 找不到鍵欄、或這筆記錄的鍵不完整時，退回單純 append 但**留一行 console**。
 * 靜默失敗在這個專案已經貴過三次了。
 */
function upsertRow_(sheet, headers, record, sheetName, keyField) {
  const keys = keyFieldsOf_(keyField);
  const row = headers.map(h => record[h] ?? '');
  const cols = keys.map(k => headers.indexOf(k) + 1);     // 1-based；0 代表找不到
  const missingCols = keys.filter((k, i) => cols[i] === 0);
  const recKey = recordKey_(record, keys);

  if (missingCols.length || !recKey) {
    console.log('upsert 退回 append（' +
      (missingCols.length
        ? '分頁「' + sheetName + '」沒有 ' + missingCols.join('、') + ' 欄'
        : '這筆記錄的鍵不完整：' + keys.join('＋')) + '）');
    sheet.appendRow(row);
    return { success: true, row: sheet.getLastRow(), updated: false, cleaned: 0 };
  }

  const matches = findRowsByKey_(sheet, cols, recKey);
  if (!matches.length) {
    sheet.appendRow(row);
    return { success: true, row: sheet.getLastRow(), updated: false, cleaned: 0 };
  }

  const target = matches[0];
  sheet.getRange(target, 1, 1, headers.length).setValues([row]);

  // 由下往上刪，否則刪掉一列之後下面的列號會整個位移，刪錯人
  const extras = matches.slice(1).sort((a, b) => b - a);
  extras.forEach(r => sheet.deleteRow(r));

  if (extras.length) {
    logCleanup_(
      'upsert ' + sheetName + ' ' + keys.join(KEY_SEPARATOR) + '=' + recKey,
      '覆蓋第 ' + target + ' 列，刪除重複 ' + extras.length + ' 列',
      '刪除的列號：' + extras.slice().sort((a, b) => a - b).join(', ')
    );
  }
  return { success: true, row: target, updated: true, cleaned: extras.length };
}

/**
 * 回傳鍵欄組合等於 wantedKey 的所有列號（1-based，含表頭偏移）。
 * 鍵不完整的列直接跳過，理由同 recordKey_：半個鍵不該跟任何人對上。
 */
function findRowsByKey_(sheet, cols, wantedKey) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const width = Math.max.apply(null, cols);
  const values = sheet.getRange(2, 1, lastRow - 1, width).getValues();
  const matches = [];
  values.forEach((row, i) => {
    const parts = cols.map(c => keyValue_(row[c - 1]));
    if (parts.every(p => p) && parts.join(KEY_SEPARATOR) === wantedKey) matches.push(i + 2);
  });
  return matches;
}

/** 表頭列。欄序不寫死，日後在 Sheet 調整欄位順序也不必回頭改程式 */
function sheetHeaders_(sheet) {
  const lastCol = sheet.getLastColumn();
  if (lastCol === 0) return [];
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
}

/**
 * 自動清理必須留下記錄，不可靜默刪列（ADR-007 E-3 §3）。
 *
 * 借用 line-router.gs 的 logTransaction_（同一個 Apps Script 專案共用全域範圍）。
 * 整支包在 try/catch 裡：log 是事後回頭查的東西，不是交易本身——寫 log 失敗
 * 不該讓一次已經成功的同步變成失敗。
 *
 * source 寫「同步」：前端 LOG 頁的來源篩選鈕只有任務／記帳／收入／查詢四種，
 * 這一類會出現在「全部」底下而沒有專屬按鈕。這是刻意的——它不是使用者輸入的
 * 交易，不該跟那四種混在同一排篩選鈕裡。
 */
function logCleanup_(input, result, detail) {
  try {
    logTransaction_('同步', '成功', input, result, detail, '', '');
  } catch (err) {
    console.log('寫 logs 失敗（主流程不受影響）：' + err);
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ========================================================================== */
/* ADR-009 Phase 0 — 軟刪除、兩段式封存、欄位安裝                              */
/*                                                                            */
/* 已接線（2026-09-16 起）：doGet 的墓碑過濾、兩段式封存、前端的即時 upsert    */
/* 都走這一段。Phase 0 時先寫函式與測試、報告經 Neil 確認才接手既有模組的讀寫   */
/* 路徑，是 ADR-009「待其他環境知道的事 #1」要求的施工順序。                    */
/*                                                                            */
/* 例外是 ensureAdr009Columns()：那是給 Neil 在 Apps Script 編輯器手動執行一次 */
/* 的安裝函式（操作方式比照 diagnoseLineUsers）。它不會自己跑，也不在任何同步   */
/* 路徑上。                                                                    */
/* ========================================================================== */

/** 軟刪除旗標欄（ADR-009 §一.3）。空白＝沒刪，判斷規則沿用 truthy_ */
var DEL_FIELD = 'del';

/** 這一列是不是墓碑（已軟刪除） */
function isTombstone_(record) {
  return !!record && truthy_(record[DEL_FIELD]);
}

/**
 * 濾掉墓碑列（ADR-009 §一.3；待其他環境知道的事 #4 要求由後端負責，不指望前端自己 filter）。
 *
 * 「沒有 del 欄」與「del 是空的」都當成沒刪——欄位安裝前全表照常回傳，
 * 不會因為少一個欄位就把所有資料藏起來。這是刻意選的方向：比照 ADR-008 E-2
 * 「欄位不存在＝視為開放」，寧可多顯示，也不要讓一次漏裝欄位看起來像資料全毀。
 */
function withoutTombstones_(rows) {
  if (!rows || !rows.length) return [];
  return rows.filter(r => !isTombstone_(r));
}

/**
 * 把整張分頁的墓碑列撈出來（archiveByMail_ 寄信前整理、刪除前再確認都用這支）。
 *
 * 回傳每列的鍵與列號。刪除前用鍵重新比對——列號會因為寄信那幾秒裡的任何一次
 * 插入刪除而位移，不能當憑據。
 */
function tombstoneRows_(sheet, headers, keyField) {
  const keys = keyFieldsOf_(keyField);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2 || !headers.length) return [];

  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const out = [];
  values.forEach((row, i) => {
    const record = {};
    headers.forEach((h, c) => { record[h] = row[c]; });
    if (!isTombstone_(record)) return;
    out.push({ key: recordKey_(record, keys), row: i + 2, record: record });
  });
  return out;
}

/**
 * ADR-009 新增的欄位（待其他環境知道的事 #7）。
 * 只補清單裡缺的，既有欄位與資料一概不動。
 */
var ADR009_COLUMNS = {
  // origin_chat：ADR-014 D-17（群組建立的任務記下群組 ID，到期提醒推回那個群組）
  // kind：ADR-018 A-2（todo／reminder；空白＝待辦，由「初始化」歸類）
  tasks:    ['del', 'archive', 'board', 'due_date', 'recur_interval', 'recur_unit', 'notified', 'origin_chat', 'kind'],
  expenses: ['del', 'archive', 'board'],
  notes:    ['del', 'archive', 'board'],
  reviews:  ['del', 'archive'],
  moods:    ['del', 'archive']
};

/**
 * 把 wanted 裡缺的欄名 append 到表頭最右邊，回傳這次補了什麼。
 * 一律往右加、不插入中間：寫入端（upsert、LINE 的 appendToSheet_）都依表頭名稱
 * 對位，欄序不影響正確性；往右加只是讓既有欄位的位置不變，方便人工對照。
 * （原本的理由是 replaceAll 依位置整張重寫，已於 ADR-009 退場。）
 */
function ensureColumnsOnSheet_(sheet, wanted) {
  const headers = sheetHeaders_(sheet);
  if (!headers.length) return { added: [], existing: [], reason: 'no_header' };

  const have = {};
  headers.forEach(h => { if (h) have[h] = true; });
  const missing = wanted.filter(c => !have[c]);
  if (!missing.length) return { added: [], existing: wanted.slice() };

  sheet.getRange(1, headers.length + 1, 1, missing.length).setValues([missing]);
  return { added: missing, existing: wanted.filter(c => have[c]) };
}

/**
 * 欄位安裝——在 Apps Script 編輯器裡選這個函式按「執行」，跑一次就好。
 *
 * 為什麼不做成每次同步自動檢查（ADR-009 待其他環境知道的事 #7）：那等於每一次
 * 寫入都多讀一次表頭，而這件事一輩子只需要發生一次。比照 diagnoseLineUsers()
 * 的操作方式，手動執行、看執行記錄。
 *
 * 分頁不存在就略過不建：ADR-009 之後 upsert 找不到分頁會回 sheet_not_found，
 * 不會自動建表。缺分頁代表環境有問題，要人去看，不在這裡默默補一張。
 */
function ensureAdr009Columns() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const summary = {};

  Object.keys(ADR009_COLUMNS).forEach(name => {
    const sheet = ss.getSheetByName(name);
    if (!sheet) {
      console.log('⏭️ 分頁「' + name + '」不存在，略過（upsert 不會自動建表，請先確認試算表是否正確）');
      summary[name] = { added: [], existing: [], reason: 'sheet_missing' };
      return;
    }
    const result = ensureColumnsOnSheet_(sheet, ADR009_COLUMNS[name]);
    if (result.reason === 'no_header') {
      console.log('⚠️ 分頁「' + name + '」連表頭都沒有，略過（先跑一次同步把表頭長出來再回來執行）');
    } else if (result.added.length) {
      console.log('✅ 分頁「' + name + '」補上欄位：' + result.added.join('、'));
    } else {
      console.log('✔ 分頁「' + name + '」欄位已齊備，未變動');
    }
    summary[name] = result;
  });

  console.log('—— ADR-009 欄位安裝完成。此函式可重複執行，已存在的欄位不會被動到。');
  return summary;
}

/**
 * 待辦／提醒歸類（ADR-018 A-2，「初始化」的一步）：kind 空白的列，有 recur_interval → reminder、
 * 其餘 → todo。已經有值的不碰（人在 App 改過的不會被改回來），可重複執行。
 * 已刪的列也補值（免得哪天還原回來是空白），但不算進回報的筆數。
 * 一次寫回整欄：一列一列寫，舊資料多的時候會逾時。
 */
function classifyTaskKinds_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TASKS_SHEET);
  if (!sheet) return { reason: 'sheet_missing', reminder: 0, todo: 0 };
  var headers = sheetHeaders_(sheet);
  var col = headers.indexOf('kind');
  if (col === -1) return { reason: 'no_kind_column', reminder: 0, todo: 0 };
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { reminder: 0, todo: 0 };
  var values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  var out = { reminder: 0, todo: 0 };
  var changed = false;
  var kinds = values.map(function (row) {
    var rec = {};
    headers.forEach(function (h, i) { rec[h] = row[i]; });
    var cur = keyValue_(rec.kind);
    if (cur || !keyValue_(rec.id)) return [row[col]];
    var kind = keyValue_(rec.recur_interval) ? 'reminder' : 'todo';
    changed = true;
    if (!isTombstone_(rec)) out[kind]++;
    return [kind];
  });
  if (changed) sheet.getRange(2, col + 1, kinds.length, 1).setValues(kinds);
  return out;
}

/**
 * tasks.origin_chat 只有 LINE 寫得進去（ADR-014 D-17）：PWA 送上來的值一律不信，
 * 改用雲端那一列現有的值（新任務＝空白）。
 *
 * 為什麼在後端守、不只靠前端原樣帶回：upsert 是整列覆寫，而 Service Worker 快取住的
 * 舊版 App 不知道有這一欄——它送上來的 record 沒有 origin_chat，一編輯就會把群組
 * 任務洗成個人任務，提醒從此推錯地方，而且是安靜的。
 * 表上還沒有這一欄就原樣回傳（多讀一次也沒東西可保留）。
 */
function keepOriginChat_(sheet, headers, record) {
  var out = Object.assign({}, record);
  var col = headers.indexOf('origin_chat') + 1;
  var kindCol = headers.indexOf('kind') + 1;
  var idCol = headers.indexOf('id') + 1;
  var keepKind = kindCol && (record || {}).kind === undefined;
  if (!col) delete out.origin_chat; else out.origin_chat = '';
  var id = keyValue_(record && record.id);
  if (!idCol || !id || (!col && !keepKind)) return out;
  var rows = findRowsByKey_(sheet, [idCol], id);
  if (!rows.length) return out;
  var line = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
  if (col) out.origin_chat = keyValue_(line[col - 1]);
  // ADR-018：舊版 App 不知道 kind，送上來的 record 沒有這個鍵——沿用雲端的值，提醒才不會被洗成待辦。
  // 有帶就照帶的（App 可以把待辦改成提醒）。同一次讀列，不多讀
  if (keepKind) out.kind = keyValue_(line[kindCol - 1]);
  return out;
}

/**
 * notes 的 src_event（群組「幫我記」的事件鍵，NL-1216-GROUP-MEMO）由伺服器保留，不吃 App 送來的值：
 * 既有列沿用雲端原值，新列一律空白。否則 App 編輯一筆群組雜記時（舊版不帶這欄、或帶錯值），
 * 鍵會被洗掉，那個事件 6 小時內重送就只剩快取一層去重。沒有這欄就整個拿掉，不讓 upsert 帶進來
 */
function keepNoteEvent_(sheet, headers, record) {
  var out = Object.assign({}, record);
  var field = typeof GROUP_MEMO_EVENT_FIELD === 'string' ? GROUP_MEMO_EVENT_FIELD : 'src_event';
  var col = headers.indexOf(field) + 1;
  var idCol = headers.indexOf('id') + 1;
  if (!col) { delete out[field]; return out; }
  out[field] = '';
  var id = keyValue_(record && record.id);
  if (!idCol || !id) return out;
  var rows = findRowsByKey_(sheet, [idCol], id);
  if (rows.length) out[field] = keyValue_(sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0][col - 1]);
  return out;
}

/** ADR-018 A-2：這一列是不是提醒。空白、todo、其他值都當待辦 */
function isReminder_(record) {
  return keyValue_((record || {}).kind) === 'reminder';
}

/**
 * 提醒不能標完成（ADR-018 A-2，前後端都擋）。不回錯誤：前端的待送佇列遇到錯誤會一直重送，
 * 一筆被擋的寫入會卡住後面所有的寫入。改成把完成改回空白、其他欄照寫，並留一列 logs（不可靜默）。
 * ADR-019 C-2 起單次提醒有一個出口：LINE 到期卡片的「✅ 處理了」（line-router.gs dueCardStep_），只有那裡寫得進 is_completed。
 */
function guardReminderDone_(record, caller) {
  if (!isReminder_(record) || !truthy_(record.is_completed)) return record;
  var out = Object.assign({}, record, { is_completed: '' });
  logTransaction_('任務', '失敗', 'PWA upsert → ' + TASKS_SHEET + ' id=' + keyValue_(record.id),
    '提醒不能標完成，完成已改回空白（其他欄照寫）', 'ADR-018 A-2', '', caller.line_id);
  return out;
}

/** 有白板欄的三張表（ADR-009 §三 標籤式白板） */
var BOARD_SHEETS = ['tasks', 'expenses', 'notes'];

/**
 * 白板只能由建立者維護（ADR-019 B-5，修訂 ADR-009「家人共同編輯」）。回 null＝放行，否則回拒絕的回應。
 *
 * 判斷全用雲端那一列現有的值，不信 PWA 送上來的：
 *  - 白板項目＝雲端那列已釘白板，或這次要把它釘上去（不能把別人的東西釘上／拿下白板）
 *  - 建立者＝雲端那列的 line_id。新項目（雲端還沒有）放行；line_id 空白的舊資料誰都能改（Neil 2026-10-19）
 *  - 沒釘白板的項目不管（Neil 2026-10-19：只管白板）；管理員不例外
 *
 * 回 permanent:true（格式比照 clips 的 clipRetry／clipDelete）：不是建立者，重送幾次都一樣，
 * 前端收到就把這筆移出待送佇列、還原畫面——不能讓它永遠重試卡住後面的（ADR-018 實作差異 A-2 的教訓）。
 */
function boardOwnerDenied_(sheet, headers, record, sheetName, caller, action) {
  if (BOARD_SHEETS.indexOf(sheetName) === -1) return null;
  var idCol = headers.indexOf('id') + 1;
  var ownerCol = headers.indexOf('line_id') + 1;
  var boardCol = headers.indexOf('board') + 1;
  var id = keyValue_(record && record.id);
  if (!idCol || !ownerCol || !boardCol || !id) return null;
  var rows = findRowsByKey_(sheet, [idCol], id);
  if (!rows.length) return null;
  var line = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
  var owner = keyValue_(line[ownerCol - 1]);
  if (!owner || owner === caller.line_id) return null;
  if (!truthy_(line[boardCol - 1]) && !truthy_(record.board)) return null;
  var ownerUser = lineUserById_(owner);
  var ownerName = String((ownerUser && ownerUser.display_name) || '').trim() || '建立者';
  logTransaction_('同步', '失敗', 'PWA ' + action + ' → ' + sheetName + ' id=' + id,
    '白板項目只有建立者能改，拒絕', 'code=not_owner｜owner=' + owner, '', caller.line_id);
  return { error: 'forbidden', permanent: true, reason: 'not_owner', sheet: sheetName, id: id, owner_name: ownerName };
}

/* ---------- Tasks Widget 摘要（ADR-021 PR-B） ----------
   tasks：還沒完成的（待辦＋提醒）＋釘在白板上的（含已完成），格式跟 readMany 的列一樣，前端沿用同一套換算。
   board：notes／expenses 裡釘在白板上的列。**不整張讀**——只讀 board 那一欄找出列號，再一列一列讀；
   2.0 開機省掉的就是這兩張表的整張讀取。沒權限的表不帶，白板模組關掉就全空 */
function tasksWidget_(ss, user, perf) {
  var read = sheetRecords_(ss, TASKS_SHEET, perf || {});
  if (read.error) throw new Error(read.error);
  var rows = pwaVisibleRows_(TASKS_SHEET, withoutTombstones_(read.rows), user);
  var board = { notes: [], expenses: [] };
  if (moduleOn_('board')) {
    ['notes', 'expenses'].forEach(function (name) { if (canUseSheet_(user, name)) board[name] = boardRowsOf_(ss, name); });
  }
  return {
    tasks: rows.filter(function (r) { return !truthy_(r.is_completed) || truthy_(r.board); }),
    board: board,
    at: new Date().toISOString()
  };
}

/* ---------- Finance Widget 摘要（ADR-021 PR-C） ----------
   本月支出（雙環圖）＋分期摘要。只帶本月的列與之後的分期列（不是整張），附分類設定與分期計畫——
   前端沿用記帳頁同一套彙總（categoryBreakdown、dashPlanFigures），不在後端另算一份 */
function financeWidget_(ss, user) {
  var read = sheetRecords_(ss, 'expenses', {});
  if (read.error) throw new Error(read.error);
  var today = taipeiDateKey_(new Date());
  var mk = today.slice(0, 7);
  var rows = pwaVisibleRows_('expenses', withoutTombstones_(read.rows), user).filter(function (r) {
    var d = keyValue_(r.expense_date);
    return d.slice(0, 7) === mk || (keyValue_(r.plan_id) && d > today);
  });
  return {
    rows: rows,
    expense_config: expenseConfigPublic_(expenseConfig_(ss)),
    installments: moduleOn_('plans') ? installmentPlans_(ss) : [],
    at: new Date().toISOString()
  };
}

/** 一張表裡釘在白板上、沒刪掉的列（完整欄位）。只讀 board 一欄＋命中的列 */
function boardRowsOf_(ss, sheetName) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return [];
  var headers = sheetHeaders_(sheet);
  var col = headers.indexOf('board') + 1;
  var last = sheet.getLastRow();
  if (!col || last < 2) return [];
  var out = [];
  sheet.getRange(2, col, last - 1, 1).getValues().forEach(function (flag, i) {
    if (!truthy_(flag[0])) return;
    var line = sheet.getRange(i + 2, 1, 1, headers.length).getValues()[0];
    var rec = {};
    headers.forEach(function (h, j) { rec[h] = line[j]; });
    if (!isTombstone_(rec)) out.push(rec);
  });
  return out;
}

/**
 * 首頁勾完成（ADR-021 PR-B）：action=taskDone { id, today, next_id }。
 * 票面要求「雲端確認後才顯示已完成」，所以不走待送佇列，直接問雲端；判斷全用雲端那一列（不信前端送的）。
 * 完成走任務頁打勾的同一條路（completeRecurring_：週期待辦生下一期、白板只有建立者能勾、提醒不能勾）。
 * 永久拒絕帶 permanent:true；拿不到鎖回 busy（可重試）
 */
function taskDone_(caller, body) {
  var off = sheetModuleOff_(TASKS_SHEET);
  if (off) return moduleOffDenied_(off, 'taskDone', TASKS_SHEET, caller.line_id);
  if (!canUseSheet_(caller.user, TASKS_SHEET)) return featureForbidden_(caller, 'taskDone', TASKS_SHEET);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(UPSERT_LOCK_MS)) return { error: 'busy' };
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TASKS_SHEET);
    var headers = sheet ? sheetHeaders_(sheet) : [];
    var idCol = headers.indexOf('id') + 1;
    var id = keyValue_(body.id);
    var found = idCol && id ? findRowsByKey_(sheet, [idCol], id) : [];
    if (!found.length) return { error: 'not_found', permanent: true };
    var line = sheet.getRange(found[0], 1, 1, headers.length).getValues()[0];
    var rec = {};
    headers.forEach(function (h, i) { rec[h] = line[i]; });
    if (isTombstone_(rec)) return { error: 'not_found', permanent: true };
    if (isReminder_(rec)) return { error: 'reminder_not_completable', permanent: true };
    rec.is_completed = 'TRUE';
    var out = completeRecurring_({ sheet: TASKS_SHEET, key_field: 'id', record: rec, today: body.today, next_id: body.next_id }, caller, sheet);
    if (out.success) logTransaction_('任務', '成功', 'PWA taskDone id=' + id, out.spawned ? '完成，下一期 ' + out.next_due : '完成', '', found[0], caller.line_id);
    return out;
  } finally {
    lock.releaseLock();
  }
}

/* ========================================================================== */
/* ADR-009 §四 — 週期提醒的日期算法（Phase 2 純邏輯，仍未接線）                 */
/*                                                                            */
/* 一樣沒有呼叫端。這一段是「不會跟 security 分支對撞」的那一半：全新程式碼、    */
/* 純函式、不碰任何既有讀寫路徑。同步層的重寫等那條分支進來再做。                */
/*                                                                            */
/* 算法歸後端而不是前端，理由同「待其他環境知道的事 #4」：同一套規則有兩份實作， */
/* 遲早漂移，而漂移的那天沒有人會收到通知——它只會安靜地算錯日期。              */
/* ========================================================================== */

/** 週期單位。刻意不開放秒／分鐘／小時（ADR-009 §四），沒有真實需求撐著 */
var RECUR_UNITS = {
  '天': 'day',   'day': 'day',     'days': 'day',
  '週': 'week',  'week': 'week',   'weeks': 'week',
  '月': 'month', 'month': 'month', 'months': 'month',
  '年': 'year',  'year': 'year',   'years': 'year'
};

/** 防呆上限。正常資料跑不到這個數，跑到了代表輸入有問題，寧可回空也不要無窮迴圈 */
var RECUR_MAX_STEPS = 5000;

/**
 * 把 'YYYY-MM-DD' 轉成 Date。
 *
 * 取當地中午而不是午夜：午夜是日界線，任何一點時區或日光節約的偏移都會讓日期
 * 掉到前一天。台北沒有日光節約，但這支函式不該只在台北才是對的。
 */
function parseDateKey_(key) {
  var s = keyValue_(key);
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
  // new Date(2026, 1, 31) 會自己滾成 3/3。滾掉了就代表原本那個日期不存在。
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 ||
      d.getDate() !== Number(m[3])) return null;
  return d;
}

/** 那個月有幾天。用「下個月的第 0 天」問，比自己記閏年規則可靠 */
function daysInMonth_(year, monthIndex) {
  return new Date(year, monthIndex + 1, 0).getDate();
}

/**
 * 加一個週期。
 *
 * ⚠️ 月與年要夾住月底，否則 1/31 + 1 個月會變成 3/3——JavaScript 的 Date 會把
 * 不存在的 2/31 自己往後滾，而那是靜默的：使用者只會看到「我的月底提醒跑到
 * 三月初了」，不會有任何錯誤訊息。夾到 2/28（閏年 2/29）才是月結提醒該有的樣子。
 */
function addPeriod_(date, interval, unit) {
  var y = date.getFullYear(), m = date.getMonth(), d = date.getDate();

  if (unit === 'day')  return new Date(y, m, d + interval, 12, 0, 0, 0);
  if (unit === 'week') return new Date(y, m, d + interval * 7, 12, 0, 0, 0);

  var months = (unit === 'year') ? interval * 12 : interval;
  var total = y * 12 + m + months;
  var ny = Math.floor(total / 12), nm = total % 12;
  return new Date(ny, nm, Math.min(d, daysInMonth_(ny, nm)), 12, 0, 0, 0);
}

/**
 * 下一期的到期日（ADR-009 §四）。
 *
 * 規則是「**原訂到期日** + 週期」，不是「完成當下 + 週期」——每月 5 號繳費的人
 * 拖到 20 號才打勾，下一期仍然是下個月 5 號，不會被拖成 20 號。這是刻意的：
 * 週期提醒追的是那件事本身的節奏，不是使用者的手速。
 *
 * 算出來仍在過去就持續累加，直到落在今天或之後（擱置很久的項目一次追回來，
 * 不會生出一串已經過期的新列）。
 *
 * ⚠️ 已知限制：月底的錨點會漂移。1/31 的下一期被夾成 2/28 之後，再下一期是
 * 3/28 而不是 3/31——因為每一期只把「上一期的 due_date」傳下去，ADR 說的那個
 * 「原訂到期日」在第一次夾值之後就遺失了。修法需要一個記住原始錨點的欄位，
 * 而那是 ADR 欄位清單之外的 schema 決策，未經裁決前不自行擴充。
 *
 * 回空字串代表「沒有下一期」：沒設週期、週期不合法、或單位不認得。呼叫端看到
 * 空字串就當一次性項目處理，不要自己補預設值。
 */
function nextDueDate_(baseDue, interval, unit, todayKey) {
  var base = parseDateKey_(baseDue);
  if (!base) return '';

  var n = Number(interval);
  if (!isFinite(n) || n <= 0 || Math.floor(n) !== n) return '';

  var u = RECUR_UNITS[keyValue_(unit)];
  if (!u) return '';

  var today = parseDateKey_(todayKey) || new Date();
  var next = addPeriod_(base, n, u);
  var steps = 0;
  while (next < today && steps < RECUR_MAX_STEPS) {
    next = addPeriod_(next, n, u);
    steps++;
  }
  if (steps >= RECUR_MAX_STEPS) {
    console.log('nextDueDate_ 累加超過上限就停手了：base=' + baseDue +
                ' interval=' + interval + ' unit=' + unit);
    return '';
  }
  return keyValue_(next);
}

/**
 * 到期區塊（ADR-009 §四）。
 *
 * 做區塊分類而不是對逐筆項目疊顏色燈號，是為了不跟既有 priority 的紅黃綠燈
 * 撞語意——同一列同時有兩種顏色，使用者只會困惑哪個才算數。
 *
 * ⚠️ ADR 寫的是「1 天／3 天／5 天／7 天以上四個門檻」，但 1/3/5 之後的第四塊
 * 若是「7 天以上」，第 6 天就沒有歸屬。這裡採唯一能整除這四塊的讀法：
 * ≤1／≤3／≤5／其餘。已過期也沒寫，另外回 'overdue' 讓呼叫端自己決定要獨立
 * 一塊還是併進最急那塊——把它塞進「1 天內」會是假話。兩點都已列進報告請 Neil 裁。
 */
var DUE_THRESHOLDS = [
  { key: 'd1', maxDays: 1 },
  { key: 'd3', maxDays: 3 },
  { key: 'd5', maxDays: 5 }
];
var DUE_BUCKET_LATER = 'later';

/** 兩個日期相差幾天（負數代表已過期）。以當地中午相減，不受時區小數影響 */
function daysUntil_(dueKey, todayKey) {
  var due = parseDateKey_(dueKey), today = parseDateKey_(todayKey);
  if (!due || !today) return null;
  return Math.round((due - today) / 86400000);
}

function dueBucket_(dueKey, todayKey) {
  var days = daysUntil_(dueKey, todayKey);
  if (days === null) return '';          // 沒設到期日的一般任務，不落入任何區塊
  if (days < 0) return 'overdue';
  for (var i = 0; i < DUE_THRESHOLDS.length; i++) {
    if (days <= DUE_THRESHOLDS[i].maxDays) return DUE_THRESHOLDS[i].key;
  }
  return DUE_BUCKET_LATER;
}

/** 會觸發通知的區塊：跨進「3 天內」這條紅燈門檻（含已過期） */
var NOTIFY_BUCKETS = { overdue: true, d1: true, d3: true };

/**
 * 這一列現在該不該推通知（ADR-009 C5）。
 *
 * 只推一次：跨進 3 天門檻的當下發送，之後靠 notified 旗標擋掉重複。新一期是
 * 新增的一列，旗標天生為空，所以不需要任何重置邏輯——這是「完成後新增一列」
 * 而不是「原地改 due_date」換來的好處。
 *
 * 已完成、已軟刪除的一律不推。沒有 line_id 也不推：ADR 說通知送給該筆任務的
 * owner，沒有 owner 就沒有收件人，硬推會推給錯的人。
 */
function shouldNotify_(record, todayKey) {
  if (!record) return false;
  if (truthy_(record.is_completed)) return false;
  if (isTombstone_(record)) return false;
  if (truthy_(record.notified)) return false;
  if (!keyValue_(record.line_id)) return false;
  return !!NOTIFY_BUCKETS[dueBucket_(record.due_date, todayKey)];
}

/* ========================================================================== */
/* ADR-009 §四 C5 — 到期檢查與通知（每天一次的時間驅動觸發器）                  */
/* ========================================================================== */

var TASKS_SHEET = 'tasks';
var DUE_CHECK_FUNCTION = 'checkDueReminders';
/** 到期提醒一天兩輪（ADR-029）：07:00 主推、16:00 只補推之後才新增或才到期的（notified 不變，不重複推）；與 Gmail 同時段 */
var DUE_CHECK_HOURS = [7, 16];

/**
 * 挑出這一輪該推通知的列。純函式，與 Sheet 和 LINE 都無關——
 * 到期判斷是這個功能最容易出錯的地方，把它跟 I/O 分開才測得動。
 */
function dueRemindersToNotify_(records, todayKey) {
  if (!records || !records.length) return [];
  return records.filter(function (r) { return shouldNotify_(r, todayKey); });
}

/**
 * 通知內容。到期日與還剩幾天都寫進去——只說「快到了」等於要人自己去查。
 * ownerName 有值＝推到群組（ADR-014 T2）：群組裡的人要知道這是誰交代的事。
 */
function dueReminderMessage_(record, todayKey, ownerName) {
  var days = daysUntil_(record.due_date, todayKey);
  var when = days === null ? ''
    : days < 0 ? ('已逾期 ' + Math.abs(days) + ' 天')
    : days === 0 ? '今天到期'
    : ('還剩 ' + days + ' 天');
  var head = ownerName === undefined ? '⏰ 到期提醒'
    : '⏰ ' + (ownerName || '有人') + '的任務快到期了';
  return head + '\n' + (record.text || '(沒有內容)') +
         '\n' + keyValue_(record.due_date) + (when ? '（' + when + '）' : '');
}

/* ---------- 到期 Flex 卡片（ADR-019 C-1～C-6） ----------
   一筆一張卡、三顆按鈕常駐聊天室；一個收件對象一則輪播（一次推播）。按鈕是 postback，
   由 line-router.gs 的 handleDueCardPostback_ 處理；data 帶推播當時的 due_date，舊卡片按了不會動到已經改過的資料 */
var DUE_CARD_MAX = 12;               // LINE 輪播最多 12 張
var DUE_CARD_ALT_MAX = 400;          // altText 上限
var DUE_CARD_ACTIONS = { done: '✅ 處理了', tmr: '⏰ 明天', pick: '📅 改日期' };

/** postback data：dc=1（到期卡片）、a＝動作、t＝任務 id、d＝推播當時的到期日 */
function dueCardData_(action, record) {
  return 'dc=1&a=' + action + '&t=' + encodeURIComponent(keyValue_(record.id)) + '&d=' + keyValue_(record.due_date);
}

function dueCardBubble_(record, todayKey, ownerName) {
  var days = daysUntil_(record.due_date, todayKey);
  var when = days === null ? '' : days < 0 ? '已逾期 ' + Math.abs(days) + ' 天' : days === 0 ? '今天到期' : '還剩 ' + days + ' 天';
  var recur = keyValue_(record.recur_unit)
    ? '🔁 每' + (Number(record.recur_interval) > 1 ? ' ' + Number(record.recur_interval) + ' ' : '') + keyValue_(record.recur_unit) : '';
  var lines = [
    { type: 'text', text: [isReminder_(record) ? '🔔 提醒' : '☑️ 待辦', recur].filter(Boolean).join('・'), size: 'xs', color: '#888888' },
    { type: 'text', text: String(record.text || '(沒有內容)'), weight: 'bold', wrap: true },
    { type: 'text', text: keyValue_(record.due_date) + (when ? '（' + when + '）' : ''), size: 'sm',
      color: days !== null && days < 0 ? '#D93025' : '#555555' }
  ];
  if (ownerName !== undefined) lines.push({ type: 'text', text: '👤 ' + (ownerName || '有人'), size: 'xs', color: '#888888' });
  var post = function (a) {
    return { type: 'button', style: a === 'done' ? 'primary' : 'secondary', height: 'sm',
      action: { type: 'postback', label: DUE_CARD_ACTIONS[a], data: dueCardData_(a, record), displayText: DUE_CARD_ACTIONS[a] } };
  };
  return {
    type: 'bubble', size: 'kilo',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: lines },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [post('done'), post('tmr'),
      { type: 'button', style: 'secondary', height: 'sm', action: { type: 'datetimepicker', label: DUE_CARD_ACTIONS.pick,
        data: dueCardData_('pick', record), mode: 'date', initial: keyValue_(record.due_date) || todayKey } }] }
  };
}

/**
 * 一個收件對象的輪播。純函式。ownerNameOf＝推到群組時給（line_id → 顯示名稱），個人不給。
 * 超過 12 筆：前 11 張＋最後一張「還有 N 件，請開 App」——維持一個收件對象一次推播，不拆成兩則。
 * altText 是通知列看得到的字：一筆時沿用原本的文字訊息，多筆時列件數與內容
 */
function dueCardsMessage_(records, todayKey, ownerNameOf) {
  var name = function (r) { return ownerNameOf ? ownerNameOf(keyValue_(r.line_id)) : undefined; };
  var shown = records.length > DUE_CARD_MAX ? records.slice(0, DUE_CARD_MAX - 1) : records;
  var bubbles = shown.map(function (r) { return dueCardBubble_(r, todayKey, name(r)); });
  if (records.length > DUE_CARD_MAX) {
    bubbles.push({ type: 'bubble', size: 'kilo', body: { type: 'box', layout: 'vertical', justifyContent: 'center',
      contents: [{ type: 'text', text: '還有 ' + (records.length - shown.length) + ' 件，請開 App', wrap: true, align: 'center' }] } });
  }
  var alt = records.length === 1 ? dueReminderMessage_(records[0], todayKey, name(records[0]))
    : '⏰ 到期提醒 ' + records.length + ' 件：' + records.map(function (r) { return String(r.text || '(沒有內容)'); }).join('、');
  return { type: 'flex', altText: alt.slice(0, DUE_CARD_ALT_MAX), contents: { type: 'carousel', contents: bubbles } };
}

/**
 * 這一筆要推到哪裡（ADR-014 D-17／D-18）。純函式，groups 是 group_id → line_groups 那一列。
 *  - origin_chat 空白                              → 建立者個人（現狀）
 *  - 群組 is_active、left_at 空白、notify_due 都成立 → 該群組
 *  - 其他                                          → 退回建立者個人，fallback 寫原因
 * 白板（board）與路由無關。
 */
function dueTarget_(record, groups) {
  var owner = keyValue_(record.line_id);
  var chat = keyValue_(record.origin_chat);
  if (!chat) return { to: owner, group: false, fallback: '' };
  var g = groups[chat];
  var why = !g ? '群組不在 ' + LINE_GROUPS_SHEET
    : !truthy_(g.is_active) ? '群組停用'
    : keyValue_(g.left_at) ? 'bot 已離開群組'
    : !truthy_(g.notify_due) ? '群組沒開 notify_due'
    : '';
  if (why) return { to: owner, group: false, fallback: why };
  return { to: chat, group: true, fallback: '' };
}

/**
 * 時間觸發器呼叫時傳的是事件物件（{authMode, triggerUid, …}），不是日期。
 * 以前直接 keyValue_(e) → "[object Object]" 被當成今天，於是**永遠沒有東西到期**——
 * 排程就算裝上了也會每天安靜地空跑。只認 YYYY-MM-DD 字串（測試用），其餘一律今天。
 */
function todayKeyFrom_(arg) {
  var k = typeof arg === 'string' ? keyValue_(arg) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(k) ? k : keyValue_(new Date());
}

/**
 * 提醒翻頁（ADR-018 A-3）。純函式：回要動哪些列、怎麼動，不碰 Sheet。
 *  - 週期提醒、due_date < 今天 → roll：跳到下一個 ≥ 今天的日期（nextDueDate_，月底沿用既有算法；
 *    Neil 2026-10-13 接受 1/31→2/28→3/28 的漂移）
 *  - 單次提醒、過期 ≥ 30 天 → archive（設 del，走既有的封存寄信流程）；未滿 30 天不動，前端放「已過」
 * 待辦不在這裡：待辦的週期跟著完成走（ADR-009）。
 */
var REMINDER_ARCHIVE_DAYS = 30;
function reminderRollPlan_(records, todayKey) {
  var out = [];
  (records || []).forEach(function (r) {
    if (!isReminder_(r) || isTombstone_(r)) return;
    var days = daysUntil_(r.due_date, todayKey);
    if (days === null || days >= 0) return;
    if (keyValue_(r.recur_interval) || keyValue_(r.recur_unit)) {
      var next = nextDueDate_(r.due_date, r.recur_interval, r.recur_unit, todayKey);
      if (next) out.push({ record: r, action: 'roll', due: next });
      return;
    }
    if (days <= -REMINDER_ARCHIVE_DAYS) out.push({ record: r, action: 'archive' });
  });
  return out;
}

/**
 * 到期檢查。由排程總管（scheduler.gs，ADR-019 D-1）每天 07:00、16:00 後第一輪各呼叫一次（ADR-029）。
 * 一天兩輪也不會重複推（推過就標 notified）、循環提醒也不會翻兩次（只翻到期日早於今天的，翻完就 ≥ 今天）。
 *
 * 推成功才標記 notified：推失敗就標記，等於這筆從此再也不會提醒，而使用者
 * 根本不知道有過這件事。寧可下一輪再推一次，也不要安靜地漏掉。
 * 推到群組失敗**不**改推個人（ADR-014 T2）：下一輪會再試，改推的話同一則可能兩邊都收到。
 *
 * 每次執行都留紀錄，含「今天 0 筆」（ADR-014 D-16）：logs 一列＋performance 一列。
 * 9/30 到 10/7 這段排程根本沒裝，就是因為「沒紀錄」跟「今天沒事」看起來一模一樣。
 *
 * 整支包在 try/catch 裡：這是背景工作，丟例外沒有人看得到，只會在執行記錄裡
 * 留一筆紅字。出事要留在 logs，那才是回頭查得到的地方。
 */
function checkDueReminders(todayKey) {
  var started = Date.now();
  var today = todayKeyFrom_(todayKey);
  var due = [];
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TASKS_SHEET);
    if (!sheet) {
      console.log('分頁「' + TASKS_SHEET + '」不存在，略過');
      logCleanup_('到期檢查 ' + today, '略過：沒有 ' + TASKS_SHEET + ' 分頁', '');
      return { notified: 0 };
    }

    var headers = sheetHeaders_(sheet);
    if (headers.indexOf('due_date') === -1) {
      console.log('分頁「' + TASKS_SHEET + '」還沒有 due_date 欄，先執行 ensureAdr009Columns()');
      logCleanup_('到期檢查 ' + today, '略過：tasks 還沒有 due_date 欄', '先在 LINE 傳「初始化」');
      return { notified: 0, reason: 'no_due_date_column' };
    }

    var lastRow = sheet.getLastRow();
    var values = lastRow < 2 ? [] : sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
    var records = values.map(function (row) {
      var o = {};
      headers.forEach(function (h, i) { o[h] = row[i]; });
      return o;
    });

    // 提醒模組關掉（ADR-021）：提醒不推、不翻頁、不封存——關掉的模組的資料一格都不動
    var remindersOn = moduleOn_('reminders');
    var live = remindersOn ? records : records.filter(function (r) { return !isReminder_(r); });
    due = dueRemindersToNotify_(live, today);

    // 有群組任務才讀 line_groups 與名單（推群組要帶建立者名稱）
    var groups = {}, roster = null;
    if (due.some(function (r) { return keyValue_(r.origin_chat); })) {
      var all = readLineGroups_();
      (all.ok ? all.rows : []).forEach(function (r) { groups[keyValue_(r.record.group_id)] = r.record; });
      roster = lineUsersRoster_();
    }

    // 一個收件對象一則輪播（ADR-019 C-1）：先依推播對象分組，順序照表上的先後
    var sent = 0, failed = 0, notes = [], byTarget = {}, order = [];
    due.forEach(function (rec) {
      var target = dueTarget_(rec, groups);
      if (target.fallback) notes.push('id=' + rec.id + ' 退回個人：' + target.fallback);
      if (!byTarget[target.to]) { byTarget[target.to] = { target: target, recs: [] }; order.push(target.to); }
      byTarget[target.to].recs.push(rec);
    });
    var nameOf = function (id) { return String((((roster && roster.users) || {})[id] || {}).display_name || '').trim(); };
    order.forEach(function (to) {
      var g = byTarget[to];
      var result = linePush_(to, dueCardsMessage_(g.recs, today, g.target.group ? nameOf : null));
      var ids = g.recs.map(function (r) { return r.id; }).join(',');
      if (!result.ok) {
        failed += g.recs.length;
        notes.push('id=' + ids + ' 推' + (g.target.group ? '群組' : '個人') + '失敗：' + result.reason);
        console.log('推播失敗，這幾筆保留未通知狀態，下一輪會再試：id=' + ids + '／' + result.reason);
        return;
      }
      g.recs.forEach(function (rec) {
        sent++;
        rec.notified = 'TRUE';
        upsertRow_(sheet, headers, rec, TASKS_SHEET, 'id');
      });
    });

    if (failed) notes.unshift('有 ' + failed + ' 筆推播失敗，未標記 notified，下一輪會再試');

    // ADR-018 A-3：同一輪，推播之後再翻頁。這一期該推卻推失敗的不翻：翻了那一期就安靜地被跳過了
    var rolled = 0, archived = 0;
    reminderRollPlan_(live, today).forEach(function (p) {
      var rec = p.record;
      if (p.action === 'roll') {
        if (dueRemindersToNotify_([rec], today).length) return;
        rec.due_date = p.due;
        rec.notified = '';
        rolled++;
      } else {
        rec.del = 'TRUE';
        archived++;
      }
      upsertRow_(sheet, headers, rec, TASKS_SHEET, 'id');
    });

    logCleanup_('到期檢查 ' + today, '通知 ' + sent + ' 筆（符合門檻 ' + due.length + ' 筆）；提醒翻頁 ' + rolled +
      ' 筆、封存 ' + archived + ' 筆', notes.join('｜'));
    console.log('到期檢查完成：通知 ' + sent + ' / ' + due.length + ' 筆');
    return { notified: sent, matched: due.length };
  } catch (err) {
    console.log('到期檢查失敗：' + err);
    try { logTransaction_('同步', '失敗', '到期檢查 ' + today, '例外中止', String(err), '', ''); } catch (e) {}
    return { notified: 0, error: String(err) };
  } finally {
    recordSchedulePerf_('dueCheck', due.length, Date.now() - started);
  }
}

/* ========================================================================== */
/* ADR-010 — 讀取驗證：LINE 配對 × 裝置 token                                   */
/*                                                                            */
/* 為什麼不是「讀取也過白名單」就好：line_users 本身可以被匿名讀走，而 line_id   */
/* 就在裡面——名單就是鑰匙。所以身份改由 LINE 證明：只有本人在 LINE 上拿得到    */
/* 配對碼，碼換成裝置 token，token 才是代領 line_id 的憑證（D-2）。               */
/*                                                                            */
/* 三條流程（D-3）：                                                           */
/*   A 第一次  LINE「配對」→ issuePairCode_ → PWA pairClaim → 拿到 token         */
/*   B 日常    每個請求帶 token → authDevice_ → 滑動續期                         */
/*   C 過期    PWA renewStart → LINE「驗證裝置 碼」→ confirmRenewCode_ → 同一台續期 */
/* ========================================================================== */

/** 表頭（交棒票 1-1 的欄序）。token 只存雜湊，原文只在配對那一刻交給前端一次 */
var LINE_DEVICES_HEADERS = ['device_id', 'token_hash', 'line_id', 'device_label',
                            'created_at', 'last_used_at', 'revoked_at', 'revoked_by'];

var DEVICE_IDLE_DAYS = 180;               // 滑動效期（D-5）：閒置超過就要走 C
var DEVICE_TOUCH_MS = 86400000;           // last_used_at 一天最多寫一次（D-8）
// 裝置查詢快取 6 小時（ADR-018 D-2；原 ADR-010 D-8 是 5 分鐘）。PR-0 量到開機的 auth.device 中位 1.3 秒，
// 多半是快取過期後重讀整張 line_devices。撤銷、續期都會主動清這台的快取（invalidateDeviceCache_），
// 所以拉長不影響「撤銷立即生效」；停用人走 writeGate_ 的名單，不在這份快取裡
var DEVICE_CACHE_TTL = 21600;
var DEVICE_CACHE_PREFIX = 'adr010_dev_';
var DEVICE_LABEL_MAX = 60;

var PAIR_CODE_TTL = 600;                  // 配對碼／續期碼 10 分鐘、用過即刪（D-8）
var PAIR_CODE_PREFIX = 'adr010_pair_';
var RENEW_CODE_PREFIX = 'adr010_renew_';

/**
 * pairClaim 是匿名入口，擋暴力猜碼（交棒票的實作建議）。
 * 六位數只有一百萬種，不擋的話一個腳本幾小時就猜得到某個還活著的碼。
 * 計數器每次失敗都重設 TTL，實際上是「最後一次猜錯後 10 分鐘內累積 30 次」——
 * 比固定視窗更嚴，對正常使用者沒有差別（一個人不會連續打錯 30 次）。
 */
var PAIR_FAIL_KEY = 'adr010_pair_fail';
var PAIR_LOCK_KEY = 'adr010_pair_lock';
var PAIR_FAIL_LIMIT = 30;
var PAIR_LOCK_TTL = 600;

/** logs 的 source。前端 LOG 頁有同名的篩選鈕 */
var DEVICE_LOG_SOURCE = '配對';

/** LINE 官方帳號 ID（例如 @123abcde），給前端組「開啟 LINE 傳送」按鈕。沒設就回空，前端退回複製 */
function lineOaId_() {
  var raw = PropertiesService.getScriptProperties().getProperty('LINE_OA_ID');
  return raw ? String(raw).trim() : '';
}

function scriptCache_() {
  try { return CacheService.getScriptCache(); } catch (err) { return null; }
}

function cacheGetJson_(cache, key) {
  var raw = null;
  try { raw = cache.get(key); } catch (err) { raw = null; }
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (err) { return null; }
}

/** SHA-256 → hex。computeDigest 回的是有號位元組（-128～127），要先轉回 0～255 */
function tokenHash_(token) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token), Utilities.Charset.UTF_8);
  return bytes.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length < 2 ? '0' + v : v;
  }).join('');
}

/** 兩個 UUIDv4 接起來：244 位元的亂數，來源是 Google 的安全亂數，不是 Math.random */
function newDeviceToken_() {
  return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
}

/**
 * 六位數碼。取 UUID 前 12 個 hex（48 位元，第 13 個才是版本號）再取模：
 * 一樣是安全亂數，偏差小到可以忽略。
 */
function newSixDigitCode_() {
  var n = parseInt(Utilities.getUuid().replace(/-/g, '').slice(0, 12), 16) % 1000000;
  var s = String(n);
  while (s.length < 6) s = '0' + s;
  return s;
}

/** Sheet 讀回來可能是 Date（自動辨識）也可能是字串；兩種都換成毫秒，換不出來回 NaN */
function toTime_(v) {
  if (v instanceof Date) return v.getTime();
  var s = String(v == null ? '' : v).trim();
  return s ? new Date(s).getTime() : NaN;
}

/** 建表方式比照 ensureLineUsersSheet_：只建表頭，不寫任何一列 */
function ensureLineDevicesSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LINE_DEVICES_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(LINE_DEVICES_SHEET);
    sheet.appendRow(LINE_DEVICES_HEADERS);
    console.log('已建立分頁「' + LINE_DEVICES_SHEET + '」並寫入表頭');
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(LINE_DEVICES_HEADERS);
    console.log('分頁「' + LINE_DEVICES_SHEET + '」原本沒有表頭，已補上');
  }
  return sheet;
}

/**
 * 整張讀進來。分頁不存在＝還沒有人配對過，是「讀到了、沒有裝置」，不是錯誤。
 * 讀取丟例外才是 ok:false——那時一律拒絕，不能把讀不到當成「沒有撤銷紀錄」。
 */
function readDevices_() {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LINE_DEVICES_SHEET);
    if (!sheet) return { ok: true, sheet: null, headers: [], rows: [] };
    var headers = sheetHeaders_(sheet);
    var lastRow = sheet.getLastRow();
    if (lastRow < 2 || !headers.length) return { ok: true, sheet: sheet, headers: headers, rows: [] };

    var values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
    var rows = [];
    values.forEach(function (line, i) {
      var rec = {};
      headers.forEach(function (h, c) { rec[h] = line[c]; });
      if (!String(rec.device_id || '').trim()) return;
      rows.push({ row: i + 2, record: rec });
    });
    return { ok: true, sheet: sheet, headers: headers, rows: rows };
  } catch (err) {
    return { ok: false, error: String(err), sheet: null, headers: [], rows: [] };
  }
}

/** 只改指定的欄，其他欄一格都不動（撤銷不該順手改掉 last_used_at） */
function setDeviceFields_(sheet, headers, rowNumber, patch) {
  Object.keys(patch).forEach(function (k) {
    var col = headers.indexOf(k) + 1;
    if (col > 0) sheet.getRange(rowNumber, col, 1, 1).setValues([[patch[k]]]);
  });
}

/** 撤銷／續期之後要立刻生效，不能等 6 小時快取過期（交棒票 1-2） */
function invalidateDeviceCache_(hash) {
  var cache = scriptCache_();
  if (!cache || !hash) return;
  try { cache.remove(DEVICE_CACHE_PREFIX + hash); } catch (err) {}
}

/**
 * 以雜湊找裝置：先問快取，沒有才讀 Sheet。
 * **只快取找到的**（比照 lineUsersRoster_）：把「找不到」也快取起來，剛配對好的
 * 那台會在 5 分鐘內被當成陌生人。
 */
function findDeviceByHash_(hash) {
  var cache = scriptCache_();
  if (cache) {
    var hit = cacheGetJson_(cache, DEVICE_CACHE_PREFIX + hash);
    if (hit) return { ok: true, device: hit };
  }
  var all = readDevices_();
  if (!all.ok) return { ok: false, error: all.error, device: null };

  var found = null;
  all.rows.some(function (r) {
    if (String(r.record.token_hash || '').trim() === hash) { found = r.record; return true; }
    return false;
  });
  if (found && cache) {
    try { cache.put(DEVICE_CACHE_PREFIX + hash, JSON.stringify(found), DEVICE_CACHE_TTL); } catch (err) {}
  }
  return { ok: true, device: found };
}

/** 對外的裝置資料：拿掉 token_hash（交棒票 1-4 listDevices） */
function publicDevice_(dev) {
  if (!dev) return null;
  var out = {};
  LINE_DEVICES_HEADERS.forEach(function (h) {
    if (h === 'token_hash') return;
    var v = dev[h];
    out[h] = v instanceof Date ? v.toISOString() : (v == null ? '' : v);
  });
  return out;
}

/**
 * 閒置太久（D-5）。last_used_at 讀不出來就退回 created_at，兩個都讀不出來當作過期——
 * 一列時間欄被改壞的裝置，寧可要本人走一次續期，也不要讓它永遠有效。
 */
function deviceIdle_(dev, nowMs) {
  var last = toTime_(dev.last_used_at);
  if (!isFinite(last)) last = toTime_(dev.created_at);
  if (!isFinite(last)) return true;
  return nowMs - last > DEVICE_IDLE_DAYS * 86400000;
}

/**
 * 滑動續期，一天最多寫一次（D-8）。寫失敗只留 console：這一次的請求已經通過驗證，
 * 不該因為「記一下時間」失敗而變成失敗；明天還會再試。
 */
function touchDevice_(dev, nowMs) {
  var last = toTime_(dev.last_used_at);
  if (isFinite(last) && nowMs - last <= DEVICE_TOUCH_MS) return;
  try {
    var all = readDevices_();
    var hit = null;
    all.rows.some(function (r) {
      if (String(r.record.device_id) === String(dev.device_id)) { hit = r; return true; }
      return false;
    });
    if (!hit) return;
    var stamp = new Date(nowMs).toISOString();
    setDeviceFields_(all.sheet, all.headers, hit.row, { last_used_at: stamp });
    dev.last_used_at = stamp;
    var cache = scriptCache_();
    if (cache) {
      try { cache.put(DEVICE_CACHE_PREFIX + dev.token_hash, JSON.stringify(dev), DEVICE_CACHE_TTL); } catch (err) {}
    }
  } catch (err) {
    console.log('更新 last_used_at 失敗（這次請求照常放行）：' + err);
  }
}

/**
 * 人層被擋的原因。ADR 只寫了 inactive，但 writeGate_ 還會回「白名單讀不到」這類
 * **系統**問題——那些要原樣往上傳：前端看到 inactive 會請人等管理者，看到系統錯誤
 * 只會說連線異常。把一次 Sheet 故障講成「你被停用了」是假話。
 */
function personReason_(gateError) {
  if (gateError === 'not_on_whitelist' || gateError === 'inactive' || gateError === 'missing_line_id') {
    return 'inactive';
  }
  return gateError || 'inactive';
}

var DEVICE_DENY_TEXT = {
  no_token: '請求沒有帶裝置 token，拒絕',
  unknown_token: 'token 對不上任何裝置，拒絕',
  revoked: '這台裝置已被撤銷，拒絕',
  token_expired: '這台裝置閒置超過 ' + DEVICE_IDLE_DAYS + ' 天，要走續期',
  device_store_unavailable: '裝置表讀不到，一律拒絕'
};

/**
 * 裝置層被擋。有 what 才寫 logs（比照 denyWrite_，不可靜默失敗）；session 查狀態
 * 不帶 what——續期畫面每 3 秒問一次「好了沒」，每次都寫一列只會把 logs 灌爆，
 * 而狀態本身就回給了前端，不是安靜的失敗。
 */
function deviceDenied_(reason, dev, what, detail) {
  if (what) {
    console.log('🚫 裝置驗證沒過（' + reason + '）：' + what);
    try {
      logTransaction_('同步', '失敗', what, DEVICE_DENY_TEXT[reason] || reason,
        (detail ? detail + '｜' : '') + 'code=' + reason + (dev ? '｜device_id=' + dev.device_id : ''),
        '', dev ? String(dev.line_id || '') : '');
    } catch (err) {
      console.log('寫 logs 失敗（不影響拒絕的結果）：' + err);
    }
  }
  return { ok: false, reason: reason, device: publicDevice_(dev), line_id: dev ? String(dev.line_id || '').trim() : '' };
}

/**
 * 裝置驗證（交棒票 1-2）→ { ok, line_id, user, device, reason }
 *
 * 雙層、而且是 AND（D-6）：裝置層（認得、沒撤銷、沒過期）＋ 人層（is_active）。
 * 人層直接呼叫 writeGate_，不另寫一份判斷——兩份遲早漂移，漂移的那天會有人被一邊
 * 放行、另一邊擋下。停用＝暫停（D-7）也是這樣來的：裝置列一個字都沒改，人重新
 * 啟用之後自然又過得了。
 *
 * now 只給測試用（比照 checkDueReminders）：綁死系統時鐘的測試會跟著真實日期漂。
 */
function authDevice_(rawToken, what, now, perf) {
  var nowMs = now || Date.now();
  var token = String(rawToken == null ? '' : rawToken).trim();
  if (!token) return deviceDenied_('no_token', null, what);

  var found = perfStage_(perf, 'auth.device', function () { return findDeviceByHash_(tokenHash_(token)); });
  if (!found.ok) return deviceDenied_('device_store_unavailable', null, what, found.error);
  var dev = found.device;
  if (!dev) return deviceDenied_('unknown_token', null, what);
  if (String(dev.revoked_at == null ? '' : dev.revoked_at).trim()) return deviceDenied_('revoked', dev, what);
  if (deviceIdle_(dev, nowMs)) return deviceDenied_('token_expired', dev, what);

  var gate = perfStage_(perf, 'auth.gate', function () { return writeGate_(dev.line_id, what || 'PWA session'); });
  if (!gate.allowed) {
    return { ok: false, reason: personReason_(gate.error), device: publicDevice_(dev),
             line_id: String(dev.line_id || '').trim() };
  }

  perfStage_(perf, 'auth.touch', function () { touchDevice_(dev, nowMs); });
  return { ok: true, reason: '', line_id: String(dev.line_id).trim(), user: gate.user, device: publicDevice_(dev) };
}

/**
 * 這個請求是誰（ADR-010 D-1／D-2）。line_id 一律由後端從 token 換出來。
 *
 * 2026-10-01 關門：舊的「CLOUD_SECRET＋自稱 line_id」整條退場，沒有 token 一律 no_token。
 * 密鑰只證明「這是我們家的 App」，而它就寫在公開的 index.html 裡；line_id 是自稱的，
 * 而名單可以被讀走——兩樣湊起來誰都能冒充誰。
 */
function pwaCaller_(body, perf) {
  var what = 'PWA ' + (body.action || '?') + ' → ' + (body.sheet || '?');
  var auth = authDevice_(body.token, what, undefined, perf);
  if (!auth.ok) return { ok: false, error: auth.reason };
  return { ok: true, line_id: auth.line_id, user: auth.user, device: auth.device };
}

/** session：這把 token 現在是什麼狀態（前端開機、回前景、續期輪詢都問這個） */
function deviceSession_(token, now) {
  var auth = authDevice_(token, '', now);
  if (!auth.ok) return { status: auth.reason };
  var out = {
    status: 'ok',
    line_id: auth.line_id,
    display_name: String((auth.user && auth.user.display_name) || '').trim(),
    device_id: auth.device.device_id,
    device_label: auth.device.device_label
  };
  // 門檻提醒要的筆數順便給管理員，不另外發請求（ADR-012 T1 1-4）
  if (truthy_((auth.user || {}).is_admin)) out.perf_rows = perfRowCount_();
  return out;
}

/**
 * 發配對碼（LINE「配對」）。碼與 line_id 的對應只放快取，TTL 10 分鐘（D-8）。
 * 呼叫端（line-router.gs）已經確認過發話者是 active 成員、而且是一對一聊天。
 */
function issuePairCode_(lineId) {
  return issueCode_(PAIR_CODE_PREFIX, { line_id: String(lineId || '').trim() });
}

/** 配對碼與續期碼共用：產生一個快取裡還沒有的碼。撞到就換，十次都撞到代表快取有問題 */
function issueCode_(prefix, payload) {
  var cache = scriptCache_();
  if (!cache) return { ok: false, reason: 'cache_unavailable' };
  for (var i = 0; i < 10; i++) {
    var code = newSixDigitCode_();
    var busy = null;
    try { busy = cache.get(prefix + code); } catch (err) { return { ok: false, reason: 'cache_unavailable' }; }
    if (busy) continue;
    try { cache.put(prefix + code, JSON.stringify(payload), PAIR_CODE_TTL); } catch (err) {
      return { ok: false, reason: 'cache_unavailable' };
    }
    return { ok: true, code: code };
  }
  return { ok: false, reason: 'cache_unavailable' };
}

/** 猜錯一次記一筆；累積到上限就鎖 10 分鐘，鎖的當下寫一列 logs（只寫這一列，不是每次猜錯都寫） */
function notePairFailure_(cache) {
  var n = 0;
  try { n = Number(cache.get(PAIR_FAIL_KEY)) || 0; } catch (err) { n = 0; }
  n++;
  try {
    if (n >= PAIR_FAIL_LIMIT) {
      cache.put(PAIR_LOCK_KEY, '1', PAIR_LOCK_TTL);
      cache.remove(PAIR_FAIL_KEY);
      console.log('🚫 配對碼連續猜錯 ' + n + ' 次，暫停配對 ' + (PAIR_LOCK_TTL / 60) + ' 分鐘');
      logTransaction_(DEVICE_LOG_SOURCE, '失敗', 'PWA pairClaim',
        '配對碼猜錯太多次，暫停配對 ' + (PAIR_LOCK_TTL / 60) + ' 分鐘',
        '10 分鐘內累積猜錯 ' + n + ' 次，疑似有人在猜碼', '', '');
    } else {
      cache.put(PAIR_FAIL_KEY, String(n), PAIR_LOCK_TTL);
    }
  } catch (err) {
    console.log('記錄配對失敗次數時出錯：' + err);
  }
}

/** 前端帶上來的裝置名稱只是給人看的標籤，去掉換行、截短就好 */
function cleanDeviceLabel_(raw) {
  var s = String(raw == null ? '' : raw).replace(/[\r\n\t]+/g, ' ').trim();
  return (s.length > DEVICE_LABEL_MAX ? s.slice(0, DEVICE_LABEL_MAX) : s) || '(未命名裝置)';
}

/**
 * pairClaim（流程 A 的最後一步）→ { success, token, device_id, line_id, display_name } 或 { error }
 *
 * 碼先刪再發 token：同一個碼同時被送兩次，第二次會找不到——一個碼只換得到一把鑰匙。
 * 發之前再過一次人層：碼是 10 分鐘前發的，這段時間裡人可能被停用了。
 */
function pairClaim_(rawCode, rawLabel, now) {
  var cache = scriptCache_();
  if (!cache) {
    console.log('❌ CacheService 取不到，配對碼無從比對');
    return { error: 'cache_unavailable' };
  }
  var locked = null;
  try { locked = cache.get(PAIR_LOCK_KEY); } catch (err) { locked = null; }
  if (locked) return { error: 'too_many_attempts' };

  var code = String(rawCode == null ? '' : rawCode).trim();
  var hit = /^\d{6}$/.test(code) ? cacheGetJson_(cache, PAIR_CODE_PREFIX + code) : null;
  if (!hit || !hit.line_id) {
    notePairFailure_(cache);
    return { error: 'invalid_code' };
  }
  try { cache.remove(PAIR_CODE_PREFIX + code); } catch (err) {}

  var gate = writeGate_(hit.line_id, 'PWA pairClaim');
  if (!gate.allowed) return { error: personReason_(gate.error) };

  var nowIso = new Date(now || Date.now()).toISOString();
  var token = newDeviceToken_();
  var dev = {
    device_id: Utilities.getUuid(),
    token_hash: tokenHash_(token),
    line_id: String(hit.line_id).trim(),
    device_label: cleanDeviceLabel_(rawLabel),
    created_at: nowIso,
    last_used_at: nowIso,
    revoked_at: '',
    revoked_by: ''
  };

  var rowNumber;
  try {
    var sheet = ensureLineDevicesSheet_();
    var headers = sheetHeaders_(sheet);
    sheet.appendRow(headers.map(function (h) { return dev[h] == null ? '' : dev[h]; }));
    rowNumber = sheet.getLastRow();
  } catch (err) {
    console.log('寫入 ' + LINE_DEVICES_SHEET + ' 失敗：' + err);
    try {
      logTransaction_(DEVICE_LOG_SOURCE, '失敗', 'PWA 配對 ' + dev.device_label, '裝置寫入失敗',
        String(err && err.stack || err), '', dev.line_id);
    } catch (e) {}
    return { error: 'device_store_unavailable' };
  }

  try {
    logTransaction_(DEVICE_LOG_SOURCE, '成功', 'PWA 配對 ' + dev.device_label, '已配對新裝置',
      'device_id=' + dev.device_id, rowNumber, dev.line_id);
  } catch (err) {}

  return {
    success: true,
    token: token,
    device_id: dev.device_id,
    line_id: dev.line_id,
    display_name: String((gate.user && gate.user.display_name) || '').trim()
  };
}

/**
 * renewStart（流程 C 的第一步）→ { success, code, oa_id } 或 { error }
 *
 * 只有「真的只是過期」才發碼（D-6）。被撤銷、被停用、認不得的 token 一律拒絕，
 * 只能走 A——撤銷的意義就是「這台不算數了」，讓它自己續回來等於撤銷無效。
 * authDevice_ 在過期那一步就停了、還沒查人，所以人層要在這裡補查一次。
 */
function renewStart_(token, now) {
  var auth = authDevice_(token, '', now);
  if (auth.ok) return { error: 'not_expired' };
  if (auth.reason !== 'token_expired') {
    if (auth.reason === 'revoked' || auth.reason === 'unknown_token' || auth.reason === 'no_token') {
      try {
        logTransaction_(DEVICE_LOG_SOURCE, '失敗', 'PWA renewStart', DEVICE_DENY_TEXT[auth.reason] + '，不發續期碼',
          'code=' + auth.reason + (auth.device ? '｜device_id=' + auth.device.device_id : ''), '', auth.line_id || '');
      } catch (err) {}
    }
    return { error: auth.reason };
  }

  var gate = writeGate_(auth.line_id, 'PWA renewStart');
  if (!gate.allowed) return { error: personReason_(gate.error) };

  var issued = issueCode_(RENEW_CODE_PREFIX, { device_id: auth.device.device_id, line_id: auth.line_id });
  if (!issued.ok) return { error: issued.reason };
  return { success: true, code: issued.code, oa_id: lineOaId_(), expires_in: PAIR_CODE_TTL };
}

/**
 * LINE「驗證裝置 碼」（流程 C 的第二步）→ { ok, reason, device }
 *
 * 發話者必須是裝置原主人。別人傳同一個碼一律拒絕，而且**不刪碼**：刪掉的話，
 * 旁人亂傳一次就能讓原主人的續期失效，等於給了一個干擾別人的按鈕。
 */
function confirmRenewCode_(rawCode, speakerId, now) {
  var cache = scriptCache_();
  if (!cache) return { ok: false, reason: 'cache_unavailable' };
  var code = String(rawCode == null ? '' : rawCode).trim();
  var hit = /^\d{6}$/.test(code) ? cacheGetJson_(cache, RENEW_CODE_PREFIX + code) : null;
  if (!hit) return { ok: false, reason: 'invalid_code' };
  if (String(hit.line_id) !== String(speakerId || '').trim()) return { ok: false, reason: 'not_owner' };

  var all = readDevices_();
  if (!all.ok) return { ok: false, reason: 'device_store_unavailable' };
  var target = null;
  all.rows.some(function (r) {
    if (String(r.record.device_id) === String(hit.device_id)) { target = r; return true; }
    return false;
  });
  if (!target) return { ok: false, reason: 'unknown_device' };
  // 發碼之後才被撤銷的，照樣不續——撤銷的決定比續期新
  if (String(target.record.revoked_at == null ? '' : target.record.revoked_at).trim()) {
    return { ok: false, reason: 'revoked' };
  }

  setDeviceFields_(all.sheet, all.headers, target.row, { last_used_at: new Date(now || Date.now()).toISOString() });
  try { cache.remove(RENEW_CODE_PREFIX + code); } catch (err) {}
  invalidateDeviceCache_(String(target.record.token_hash || ''));
  return { ok: true, reason: '', device: publicDevice_(target.record) };
}

/** 裝置在畫面上的狀態。算法與 authDevice_ 同一套，不另寫 */
function deviceStatus_(dev, nowMs) {
  if (String(dev.revoked_at == null ? '' : dev.revoked_at).trim()) return 'revoked';
  return deviceIdle_(dev, nowMs) ? 'expired' : 'active';
}

/**
 * listDevices：自己的裝置；管理者可以查任何人（交棒票 1-4）。不回 token_hash。
 * current 標出「發這個請求的就是這一台」，管理頁與「解除這台」都靠它認得自己。
 */
function listDevices_(caller, targetLineId) {
  var target = String(targetLineId == null ? '' : targetLineId).trim() || caller.line_id;
  if (target !== caller.line_id && !truthy_((caller.user || {}).is_admin)) {
    return { error: 'forbidden' };
  }
  var all = readDevices_();
  if (!all.ok) return { error: 'device_store_unavailable' };

  var nowMs = Date.now();
  var mine = caller.device ? String(caller.device.device_id) : '';
  var devices = all.rows
    .filter(function (r) { return String(r.record.line_id || '').trim() === target; })
    .map(function (r) {
      var d = publicDevice_(r.record);
      d.status = deviceStatus_(r.record, nowMs);
      d.current = !!mine && String(d.device_id) === mine;
      return d;
    });
  return { success: true, line_id: target, devices: devices };
}

/**
 * revokeDevice：本人可撤銷自己的，管理者可撤銷任何人的（交棒票 1-4）。
 * device_id 撤一台；all_of 撤某人的全部（D-7「停用時要一併撤銷嗎」、管理頁的全部撤銷）。
 *
 * 權限是整批判斷：清單裡只要有一台不是自己的而且自己不是管理者，整個請求拒絕，
 * 不做「撤得掉的先撤」——半套結果比全有全無難解釋得多。已撤銷的不重寫，保留第一次
 * 撤銷的時間與撤銷者。
 */
function revokeDevices_(caller, deviceId, allOf) {
  var id = String(deviceId == null ? '' : deviceId).trim();
  var owner = String(allOf == null ? '' : allOf).trim();
  if (!id && !owner) return { error: 'missing_target' };

  var all = readDevices_();
  if (!all.ok) return { error: 'device_store_unavailable' };
  var targets = all.rows.filter(function (r) {
    return id ? String(r.record.device_id) === id : String(r.record.line_id || '').trim() === owner;
  });
  if (id && !targets.length) return { error: 'device_not_found' };

  var admin = truthy_((caller.user || {}).is_admin);
  var foreign = targets.some(function (r) { return String(r.record.line_id || '').trim() !== caller.line_id; });
  if (foreign && !admin) return { error: 'forbidden' };

  var nowIso = new Date().toISOString();
  var revoked = 0;
  targets.forEach(function (r) {
    if (String(r.record.revoked_at == null ? '' : r.record.revoked_at).trim()) return;
    setDeviceFields_(all.sheet, all.headers, r.row, { revoked_at: nowIso, revoked_by: caller.line_id });
    invalidateDeviceCache_(String(r.record.token_hash || ''));
    revoked++;
  });

  try {
    logTransaction_(DEVICE_LOG_SOURCE, '成功',
      '撤銷裝置 ' + (id ? 'device_id=' + id : '「' + owner + '」的全部裝置'),
      '已撤銷 ' + revoked + ' 台' + (targets.length > revoked ? '（' + (targets.length - revoked) + ' 台原本就已撤銷）' : ''),
      targets.map(function (r) { return r.record.device_label; }).join('、'), '', caller.line_id);
  } catch (err) {}
  return { success: true, revoked: revoked, matched: targets.length };
}

/* ========================================================================== */
/* 封存改寄信（2026-10-01 Neil 裁決，取代 ADR-009 §一.4 的「下載＋人工確認」）   */
/*                                                                            */
/*   管理者按確認 → ① 整理：撈出所有墓碑、打包成 JSON                            */
/*                → ② 寄信：附件寄給所有啟用中的管理者                          */
/*                → ③ 刪除：寄出成功才刪                                        */
/*   任一步失敗就停，回報是哪一步、錯誤訊息是什麼。①② 失敗時雲端一列都沒動；    */
/*   ③ 刪到一半失敗，就把已刪的列補回去（信已經寄出，資料兩邊都在）。             */
/*                                                                            */
/* 為什麼搬到後端一次做完：舊流程是前端逐張分頁各打一次請求，五張表各自成敗，     */
/* 「全部成功或全部不動」在那個形狀裡做不到。瀏覽器也沒有「下載成功」這個事件，   */
/* 只能靠人按確定當訊號；「寄出成功」是程式拿得到的真訊號。                       */
/* ========================================================================== */

/** line_users 上的 email 欄。家人都讀得到這張表，所以 email 在家人之間是公開的（Neil 已知悉） */
var EMAIL_FIELD = 'email';

/** 要封存的分頁與各自的鍵。reviews 沒有 id，用「日期＋寫的人」（ADR-009 §一.5） */
var ARCHIVE_TARGETS = [
  { sheet: 'tasks', key: 'id' },
  { sheet: 'moods', key: 'id' },
  { sheet: 'notes', key: 'id' },
  { sheet: 'expenses', key: 'id' },
  { sheet: 'reviews', key: ['review_date', 'line_id'] }
];

/** 同一時間只准一個封存在跑：兩個封存交錯刪列，列號會互相踩 */
var ARCHIVE_LOCK_MS = 30000;

function isEmail_(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ''));
}

/**
 * 收封存信的人：所有啟用中、而且填了 email 的管理者。
 * 不走 5 分鐘快取：管理者剛在 App 填好 email 就按封存，要讀得到那一格。
 */
function adminEmails_() {
  var roster = readLineUsers_();
  if (!roster.ok) return { ok: false, reason: roster.reason, emails: [] };
  var emails = [];
  Object.keys(roster.users).forEach(function (id) {
    var u = roster.users[id];
    var mail = String(u[EMAIL_FIELD] == null ? '' : u[EMAIL_FIELD]).trim();
    if (truthy_(u.is_active) && truthy_(u.is_admin) && isEmail_(mail) && emails.indexOf(mail) === -1) {
      emails.push(mail);
    }
  });
  return { ok: true, emails: emails };
}

/**
 * 本人設定自己的 email。只改自己那一列的 email 欄（＋ updated_at），其他欄一格都不碰——
 * 不走整列 upsert：前端手上的那份名單可能是舊的，整列送回來會把管理者剛改的權限蓋回去。
 * email 欄不存在就補在表頭最右邊（比照 ensureColumnsOnSheet_ 的慣例）。
 */
function setMyEmail_(caller, raw) {
  var email = String(raw == null ? '' : raw).trim();
  if (!isEmail_(email)) return { error: 'invalid_email' };

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LINE_USERS_SHEET);
  if (!sheet) return { error: 'sheet_not_found' };
  ensureColumnsOnSheet_(sheet, [EMAIL_FIELD]);
  var headers = sheetHeaders_(sheet);
  var rows = findRowsByKey_(sheet, [headers.indexOf('line_id') + 1], caller.line_id);
  if (!rows.length) return { error: 'not_on_whitelist' };

  sheet.getRange(rows[0], headers.indexOf(EMAIL_FIELD) + 1, 1, 1).setValues([[email]]);
  var updated = headers.indexOf('updated_at');
  if (updated !== -1) sheet.getRange(rows[0], updated + 1, 1, 1).setValues([[new Date().toISOString()]]);
  invalidateLineUsersCache_();
  return { success: true, email: email };
}

/** 封存失敗：寫一列 logs（不可靜默失敗），回報階段與原因 */
function archiveFail_(stage, message, extra) {
  console.log('❌ 封存失敗（' + stage + '）：' + message);
  try {
    logTransaction_('同步', '失敗', '封存寄信', '失敗於「' + stage + '」階段', message, '', '');
  } catch (err) {}
  var out = { error: 'archive_failed', stage: stage, message: message };
  Object.keys(extra || {}).forEach(function (k) { out[k] = extra[k]; });
  return out;
}

/** 刪到一半失敗時把已刪的列補回去。回報補回幾列、有沒有全部補回 */
function rollbackArchive_(deleted) {
  var count = 0;
  var ok = true;
  deleted.forEach(function (d) {
    try { d.sheet.appendRow(d.values); count++; } catch (err) {
      ok = false;
      console.log('補回失敗（' + d.sheet.getName() + '）：' + err);
    }
  });
  return { ok: ok, count: count };
}

function archiveMailBody_(plan, total) {
  var lines = ['Neil OS 封存備份：共 ' + total + ' 筆已刪除的資料，完整內容在附件 JSON。', ''];
  plan.forEach(function (p) { lines.push('・' + p.target.sheet + '：' + p.keys.length + ' 筆'); });
  lines.push('', '寄出成功之後，這些資料已從雲端永久刪除。這封信就是唯一的備份，請保留。');
  return lines.join('\n');
}

/**
 * 還沒刪除的分期計畫，其「原本那筆」的 id（2026-10-08 覆核 R-3）。
 *
 * 轉分期時原本那筆會被軟刪除，planDelete 要靠它恢復；封存若把它當一般墓碑清掉，
 * 之後刪除計畫就找不到東西可以恢復（10/08 實機發生過）。所以封存一律放過它，
 * 等計畫本身被刪除（status=deleted，planDelete 已經恢復或放棄恢復）之後才會被封存。
 * 各期（帶 plan_seq）不受影響，照常封存。
 */
function archivePlanSourceIds_(ss) {
  var out = {};
  installmentPlans_(ss).forEach(function (p) {
    var id = keyValue_(p.source_expense_id);
    if (id) out[id] = true;
  });
  return out;
}

function isPlanSourceTomb_(record, planSources) {
  return !!planSources[keyValue_(record.id)] && !keyValue_(record.plan_seq);
}

/**
 * archiveMail → { success, total, deleted, skipped, recipients, kept_for_plans } 或 archiveFail_ 的形狀
 *
 * ③ 刪除前會再讀一次：寄信那幾秒裡，某一列若被人取消刪除（del 清掉），它就不再是墓碑，
 * 放過它（計入 skipped）。它的內容仍在信裡，多備份一份不會壞事。
 */
function archiveByMail_(caller) {
  if (!truthy_((caller.user || {}).is_admin)) return archiveFail_('permission', '只有管理者可以封存');

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(ARCHIVE_LOCK_MS)) return archiveFail_('lock', '另一個封存正在進行，請稍後再試');
  try {
    // ① 整理
    var plan = [];
    var total = 0;
    var keptForPlans = 0;
    var json = '';
    var stamp = keyValue_(new Date());
    try {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var planSources = archivePlanSourceIds_(ss);
      ARCHIVE_TARGETS.forEach(function (t) {
        var sheet = ss.getSheetByName(t.sheet);
        if (!sheet) return;
        var headers = sheetHeaders_(sheet);
        var tombs = tombstoneRows_(sheet, headers, t.key).filter(function (c) { return c.key; });
        if (t.sheet === 'expenses') {
          var before = tombs.length;
          tombs = tombs.filter(function (c) { return !isPlanSourceTomb_(c.record, planSources); });
          keptForPlans += before - tombs.length;
        }
        if (!tombs.length) return;
        plan.push({
          target: t, sheet: sheet, headers: headers,
          keys: tombs.map(function (c) { return c.key; }),
          records: tombs.map(function (c) { return c.record; })
        });
        total += tombs.length;
      });
      if (!total) {
        var none = { success: true, total: 0, deleted: 0, skipped: 0, recipients: 0 };
        if (keptForPlans) none.kept_for_plans = keptForPlans;
        return none;
      }
      json = JSON.stringify({
        exported_at: new Date().toISOString(),
        total: total,
        sheets: plan.map(function (p) { return { sheet: p.target.sheet, rows: p.records }; })
      }, null, 2);
    } catch (err) {
      return archiveFail_('collect', String(err && err.message || err));
    }

    // ② 寄信
    var to = adminEmails_();
    if (!to.ok) return archiveFail_('mail', '成員名單讀不到（' + to.reason + '）');
    if (!to.emails.length) return archiveFail_('mail', '沒有任何啟用中的管理者填了 email，請先到首頁填寫');
    try {
      MailApp.sendEmail({
        to: to.emails.join(','),
        subject: 'Neil OS 封存備份 ' + stamp + '（' + total + ' 筆）',
        body: archiveMailBody_(plan, total),
        attachments: [Utilities.newBlob(json, 'application/json', 'neil-os-archive-' + stamp + '.json')]
      });
    } catch (err) {
      return archiveFail_('mail', String(err && err.message || err));
    }

    // ③ 刪除：失敗就把已刪的補回去
    var deleted = [];
    var skipped = 0;
    try {
      plan.forEach(function (p) {
        var wanted = {};
        p.keys.forEach(function (k) { wanted[k] = true; });
        var fresh = tombstoneRows_(p.sheet, p.headers, p.target.key).filter(function (c) { return c.key && wanted[c.key]; });
        skipped += p.keys.length - fresh.length;
        // 由下往上刪，否則刪掉一列之後下面的列號會整個位移，刪錯人
        fresh.map(function (c) { return c.row; }).sort(function (a, b) { return b - a; }).forEach(function (r) {
          var values = p.sheet.getRange(r, 1, 1, p.headers.length).getValues()[0];
          p.sheet.deleteRow(r);
          deleted.push({ sheet: p.sheet, values: values });
        });
      });
    } catch (err) {
      var back = rollbackArchive_(deleted);
      return archiveFail_('delete', String(err && err.message || err) +
        (back.ok ? '；已刪的 ' + back.count + ' 列已補回' : '；⚠️ 補回只成功 ' + back.count + '／' + deleted.length + ' 列'),
        { mailed: true, rolled_back: back.ok, restored: back.count });
    }

    logCleanup_('封存寄信 ' + stamp,
      '已寄出備份並刪除 ' + deleted.length + ' 列（寄給 ' + to.emails.length + ' 位管理者）',
      plan.map(function (p) { return p.target.sheet + ' ' + p.keys.length; }).join('、') +
        (skipped ? '；寄信期間被取消刪除而放過 ' + skipped + ' 列' : '') +
        (keptForPlans ? '；分期計畫的原本那筆保留 ' + keptForPlans + ' 列（刪除計畫時要靠它恢復）' : ''));
    var done = { success: true, total: total, deleted: deleted.length, skipped: skipped, recipients: to.emails.length };
    if (keptForPlans) done.kept_for_plans = keptForPlans;
    return done;
  } finally {
    lock.releaseLock();
  }
}

/**
 * 寄信權限授權——部署後在 Apps Script 編輯器選這支按「執行」一次。
 * 「初始化」會回報授權與收件人狀態（initSteps_ 的寄信那一步），但**第一次同意權限**是 Google
 * 的規定，只能由部署者本人在編輯器按；LINE 進來的請求沒有同意畫面可以按。
 *
 * 封存改用 MailApp 之後，專案多了「代表你寄信」的權限範圍。web app 以部署者身份執行，
 * 這個權限要由部署者本人在編輯器裡同意一次；沒同意之前，寄信會失敗（可能連帶其他請求）。
 * 跑完看執行記錄：印出今天剩餘的寄信額度就代表授權完成。
 */
function authorizeArchiveMail() {
  var left = MailApp.getRemainingDailyQuota();
  console.log('✅ 寄信權限已授權。今天剩餘寄信額度：' + left);
  var to = adminEmails_();
  console.log(to.emails.length
    ? '封存信會寄給：' + to.emails.join('、')
    : '⚠️ 還沒有任何啟用中的管理者填 email，封存會在「寄信」階段停下來');
  return { quota: left, recipients: to.emails };
}


/* ========================================================================== */
/* 效能紀錄（ADR-012 D-6／D-7，交棒票 T1）                                     */
/* ========================================================================== */

/**
 * 每列是一次請求的耗時，**不存 token、不存任何資料內容**：只有動作名、觸發情境、
 * 毫秒數、表名、列數、哪台裝置、哪個人。
 *
 * 兩種列：
 *  - 雲端列：handlePwaSync_ 自己量的 server_ms 與分段（驗證／開表／讀表），client_ms 空白
 *  - 手機列：手機量的 client_ms（含網路與 GAS 冷啟動），夾在**下一個**請求的 body.perf
 *    裡送上來，另寫一列；server 那幾欄空白。不回頭補同一列：要先找到那一列，
 *    找錯就是寫錯人的數字，另寫一列沒有這個風險
 *  - 兩種列靠 request_id 對起來（ADR-019 B-3）：手機每個請求產生一個 ID 放進 body，server 列記下它；
 *    手機量完那次的耗時，也帶著同一個 ID 與「實際發生時間」（at）送上來。摘要用它算「server 外的時間」
 *
 * 寫入時機不在 server_ms 裡：GAS 不能先回應再做事。所有路徑（PWA、LINE、排程）都先放進排隊區
 * （指令碼屬性），**只有 flushPerfQueue 寫 performance**，一次 setValues 整批寫（ADR-019 B-2）。
 */
var PERFORMANCE_HEADERS = ['id', 'ts', 'action', 'trigger', 'client_ms', 'server_ms', 'auth_ms', 'open_ms', 'read_ms',
  'sheets', 'rows', 'device_id', 'line_id', 'reply_ms', 'stages', 'request_id', 'ui'];
/* ui（ADR-021）：這個請求來自 1.0 還是 2.0（v1／v2）。LINE、排程的列留空。
   PR-B 要拿 2.0 的冷開機跟 9.6 秒比，兩版共用同一張表，沒有這欄就分不開 */
var PERF_UI_VALUES = ['v1', 'v2'];
function perfUi_(v) { return PERF_UI_VALUES.indexOf(v) !== -1 ? v : ''; }

/** 觸發情境。不在清單裡的一律不記——欄位裡只會出現這幾個字 */
var PERF_TRIGGERS = ['cold', 'foreground', 'poll', 'manual', 'write', 'line', 'schedule', 'zone', 'hourly'];
var PERF_CLIENT_MAX = 20;              // 一個請求最多收幾筆手機紀錄
var PERF_CLIENT_MS_MAX = 600000;       // 超過 10 分鐘的不是耗時，是手機睡著了
var PERF_SUMMARY_DAYS = 7;
var PERF_PURGE_DEFAULT_DAYS = 30;
var PERF_LOCK_MS = 10000;
var PERF_DAY_MS = 86400000;
var PERF_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;   // crypto.randomUUID() 或「時間戳-亂數」；其他形狀一律留空
var PERF_AT_FUTURE_MS = 300000;                      // 手機時鐘快一點可以，快超過 5 分鐘就不信

/** 建表方式比照 ensureLineUsersSheet_：只建表頭 */
function ensurePerformanceSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(PERFORMANCE_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(PERFORMANCE_SHEET);
    sheet.appendRow(PERFORMANCE_HEADERS);
    return sheet;
  }
  if (sheet.getLastRow() === 0) sheet.appendRow(PERFORMANCE_HEADERS);
  return sheet;
}

/** 手機送上來的紀錄只收形狀對的；動作名只允許英文字母，夾帶任何內容都進不來 */
function clientPerfRows_(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.forEach(function (p) {
    if (out.length >= PERF_CLIENT_MAX || !p || typeof p !== 'object') return;
    var action = String(p.action == null ? '' : p.action);
    var ms = p.client_ms;
    if (!/^[A-Za-z]{1,32}$/.test(action)) return;
    if (PERF_TRIGGERS.indexOf(p.trigger) === -1) return;
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0 || ms > PERF_CLIENT_MS_MAX) return;
    var row = { action: action, trigger: p.trigger, client_ms: Math.round(ms),
                request_id: perfRequestId_(p.request_id), ui: perfUi_(p.ui), at: p.at };
    // ADR-023 D-12（首頁重畫量測）：一列彙整一分鐘，rows＝次數、stages＝分項計數。只收形狀對的，夾帶不了內容
    if (typeof p.rows === 'number' && p.rows >= 0 && p.rows <= 100000 && Math.floor(p.rows) === p.rows) row.rows = p.rows;
    var st = perfClientStages_(p.stages);
    if (st) row.stages = st;
    out.push(row);
  });
  return out;
}

/** 手機送來的 stages：最多 8 個鍵（英文小寫／底線）、值是非負有限數字；其他鍵直接丟。沒有可收的回 '' */
function perfClientStages_(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '';
  var out = {}, n = 0;
  Object.keys(v).forEach(function (k) {
    var x = v[k];
    if (n >= 8 || !/^[a-z_]{1,16}$/.test(k) || typeof x !== 'number' || !isFinite(x) || x < 0) return;
    out[k] = Math.round(x * 100) / 100;
    n++;
  });
  return n ? JSON.stringify(out) : '';
}

/** 手機產生的 ID 只收形狀對的：它會被寫進 Sheet，不能讓任何內容夾帶進來 */
function perfRequestId_(v) {
  return typeof v === 'string' && PERF_REQUEST_ID_RE.test(v) ? v : '';
}

/**
 * 手機列的 ts 用手機端「實際發生時間」（ADR-019 B-3），不再用上傳時間代替——手機列是搭**下一個**
 * 請求上來的，晚多久不一定。不合理的（不是數字、比現在快 5 分鐘以上、早於 7 天前的摘要範圍）退回上傳時間。
 */
function perfClientTs_(at, now) {
  var t = typeof at === 'number' && isFinite(at) ? at : NaN;
  if (isNaN(t) || t > now + PERF_AT_FUTURE_MS || t < now - PERF_SUMMARY_DAYS * PERF_DAY_MS) t = now;
  return new Date(t).toISOString();
}

/**
 * 回應前寫紀錄。整支包 try/catch：紀錄是事後回頭看的東西，寫不進去不該讓一次
 * 成功的讀寫變成失敗（比照 logTransaction_）。
 *
 * **沒通過驗證的請求一列都不寫**：不然拿到網址的人就能灌爆這張表（它們另外每小時彙總一列，見 noteUnauth_）。
 * 輪詢也每次都記（ADR-014 D-13，取消原本的 20 抽 1）。代價：每次輪詢多寫一列、表長得快，
 * 「該清了」的門檻跟著調高（前端 PERF_ALERT_ROWS）。
 */
function recordPerf_(body, perf, serverMs) {
  try {
    if (!perf.who) return;
    var rows = [];
    var trigger = body.trigger;
    if (PERF_TRIGGERS.indexOf(trigger) !== -1) {
      rows.push({
        action: String(body.action || ''), trigger: trigger, server_ms: serverMs,
        auth_ms: perf.auth_ms, open_ms: perf.open_ms, read_ms: perf.read_ms,
        sheets: perf.sheets || (typeof body.sheet === 'string' ? body.sheet : ''), rows: perf.rows,
        stages: perfStagesText_(perf.stages), request_id: perfRequestId_(body.request_id), ui: perfUi_(body.ui)
      });
    }
    rows = rows.concat(clientPerfRows_(body.perf));
    if (!rows.length) return;

    var now = Date.now();
    rows.forEach(function (r, i) {
      r.id = String(now + i);
      r.ts = 'at' in r ? perfClientTs_(r.at, now) : new Date(now).toISOString();
      delete r.at;
      r.device_id = perf.who.device_id || '';
      r.line_id = perf.who.line_id || '';
    });
    queuePerfRows_(rows);
  } catch (err) {
    console.log('寫效能紀錄失敗（主流程不受影響）：' + err);
  }
}

/**
 * 寫進 performance——**只有 flushPerfQueue 會呼叫**（ADR-019 B-2，測試守門）。
 * 一次 setValues 整批寫：10/15 逐列 appendRow 37 列花了 150 秒。並行互蓋的顧慮由 flush 的鎖處理
 * （所有寫入都排隊、只剩這一個寫入者），不再靠 appendRow。列數超過分頁上限先補列（比照 stock.gs）。
 */
function writePerfRows_(rows) {
  var sheet = ensurePerformanceSheet_();
  var headers = perfHeaders_(sheet);
  var matrix = rows.map(function (r) {
    return headers.map(function (h) { return (r[h] === undefined || r[h] === null) ? '' : r[h]; });
  });
  var start = sheet.getLastRow() + 1;
  var overflow = start + matrix.length - 1 - sheet.getMaxRows();
  if (overflow > 0) sheet.insertRowsAfter(sheet.getMaxRows(), overflow);
  sheet.getRange(start, 1, matrix.length, headers.length).setValues(matrix);
}

/* ---------- 效能紀錄排隊（ADR-018 D-4：不擋住回應；ADR-019 B-2：單一寫入者） ----------
   GAS 不能先回應再做事：寫 performance（開表、讀表頭、寫列）的時間使用者都在等，
   而且 server_ms 量不到它。所以每一筆紀錄（PWA、LINE、排程、未驗證彙總）只在指令碼屬性放一個
   **自己的鍵**（perfq_＜id＞_＜亂數＞），由排程 flushPerfQueue 一次寫進 Sheet、寫完刪鍵。
   - 並行不互蓋：每筆一個鍵，沒有「讀出來 → 加一筆 → 寫回去」的競爭
   - 放不進去（容量 500KB 滿了、額度）→ 立刻 flush 一次（同一把鎖）再放一次；仍放不進去就丟棄
     該筆並寫 logs。效能紀錄不是使用者資料，可以丟，但不可無聲（取代 ADR-018 的「退回直接寫」）
   - 管理員看效能摘要前先 flush，看到的是最新的 */
var PERF_QUEUE_PREFIX = 'perfq_';
var PERF_QUEUE_FUNCTION = 'flushPerfQueue';
var PERF_QUEUE_MINUTES = 10;

/** noFlush：flush 記自己那列時用，放不進去不再回頭叫 flush（免得繞圈） */
function queuePerfRows_(rows, noFlush) {
  if (!rows || !rows.length) return true;
  var key = PERF_QUEUE_PREFIX + rows[0].id + '_' + Math.floor(Math.random() * 1e9);
  var text = JSON.stringify(rows);
  if (perfQueuePut_(key, text)) return true;
  if (!noFlush) {
    try { flushPerfQueue(); } catch (err) { console.log('排隊區滿了，flush 也失敗：' + err); }
    if (perfQueuePut_(key, text)) return true;
  }
  try {
    logTransaction_('效能', '失敗', 'perfQueue', '排隊區放不進去，丟棄 ' + rows.length + ' 筆效能紀錄',
      String(rows[0].action || ''), '', '');
  } catch (err) {
    console.log('效能紀錄丟棄 ' + rows.length + ' 筆，寫 logs 也失敗：' + err);
  }
  return false;
}

function perfQueuePut_(key, text) {
  try {
    PropertiesService.getScriptProperties().setProperty(key, text);
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * 排程（每 10 分鐘）：把排隊的效能紀錄寫進 Sheet。**整個專案唯一寫 performance 的地方**（ADR-019 B-2）。
 * 先寫、寫成功才刪鍵——寫失敗一個鍵都不刪，下一輪整批重寫，不會掉也不會重複（寫是一次 setValues，
 * 沒有「寫了一半」）。失敗寫 logs，不可無聲。拿不到鎖（另一個 flush 在跑）就跳過，下一輪再來。
 * 依 id 排序，表上照時間先後。排隊是空的就什麼都不寫（每 10 分鐘一列「0 筆」只會把表灌大）。
 *
 * 自己那列（perfFlush）也排隊、下一輪才落地，耗時才量得到寫 Sheet 那一段。只寫了 perfFlush 列的那一輪
 * 不再記自己：否則每一輪都會留一列給下一輪，排隊區永遠不空。
 */
function flushPerfQueue() {
  var started = Date.now();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PERF_LOCK_MS)) return { written: 0, reason: 'busy' };
  var rows = [];
  try {
    var props = PropertiesService.getScriptProperties();
    var all = props.getProperties();
    var keys = Object.keys(all).filter(function (k) { return k.indexOf(PERF_QUEUE_PREFIX) === 0; });
    if (!keys.length) return { written: 0 };
    keys.forEach(function (k) {
      var list = null;
      try { list = JSON.parse(all[k]); } catch (err) { list = null; }
      if (Array.isArray(list)) rows = rows.concat(list);
    });
    // parseInt：報價列的 id 是「時間戳＋來源名」（stock.gs recordQuotePerf_），Number() 會變 NaN
    rows.sort(function (a, b) { return parseInt(a.id, 10) - parseInt(b.id, 10); });
    try {
      if (rows.length) writePerfRows_(rows);
    } catch (err) {
      try { logTransaction_('效能', '失敗', 'perfFlush', '寫進 performance 失敗，' + rows.length + ' 筆留在排隊區下一輪重寫', String(err), '', ''); }
      catch (e2) { console.log('效能紀錄落地失敗：' + err); }
      return { written: 0, reason: 'error' };
    }
    keys.forEach(function (k) { props.deleteProperty(k); });
  } finally {
    lock.releaseLock();
  }
  var real = rows.some(function (r) { return r.action !== 'perfFlush'; });
  if (real) recordSchedulePerf_('perfFlush', rows.length, Date.now() - started, true);
  return { written: rows.length };
}

/**
 * 表頭；舊表沒有 reply_ms（2026-10-06 加的，LINE 用）、stages（ADR-018 PR-0）、request_id（ADR-019 B-3）、ui（ADR-021）
 * 就依序補在最右邊，舊列留空。
 * 本來每次寫紀錄就要讀一次表頭，這裡沒有多讀，只有缺欄的那一次多寫一格。
 */
var PERF_LATE_HEADERS = ['reply_ms', 'stages', 'request_id', 'ui'];
function perfHeaders_(sheet) {
  var headers = sheetHeaders_(sheet);
  if (!headers.length) return headers;
  PERF_LATE_HEADERS.forEach(function (h) {
    if (headers.indexOf(h) !== -1) return;
    sheet.getRange(1, headers.length + 1, 1, 1).setValues([[h]]);
    headers.push(h);
  });
  return headers;
}

/* ---------- 開機分段計時（ADR-018 PR-0／D-4） ----------
   boot cold 的 server_ms 有約 2.9 秒不在 auth／open／read 裡。每一段都記毫秒，寫進 stages 欄
   （JSON：{"auth":1554,"auth.device":30,…}）。名字有「.」的是子段，時間已經算在上一層裡，
   摘要算「未歸屬」時只扣頂層。perf 是 undefined（LINE、排程、測試直接呼叫）就只執行不計時。 */
function perfStage_(perf, name, fn) {
  var t = Date.now();
  try {
    return fn();
  } finally {
    if (perf) {
      var s = perf.stages = perf.stages || {};
      s[name] = (s[name] || 0) + (Date.now() - t);
    }
  }
}

/** 已經另外量好的段（auth_ms、open_ms）直接記，不重量一次 */
function perfSet_(perf, name, ms) {
  if (perf) (perf.stages = perf.stages || {})[name] = ms;
}

function perfStagesText_(stages) {
  return stages && Object.keys(stages).length ? JSON.stringify(stages) : '';
}

/** 序列化也是使用者在等的時間（boot 的回應有整包資料），量 JSON.stringify 那一段 */
function perfJsonOut_(perf, obj) {
  return perfStage_(perf, 'json', function () { return jsonOut(obj); });
}

/**
 * LINE 的一次 webhook（2026-10-06）。本來只有 PWA 的請求有效能紀錄，LINE 完全沒記——
 * 「按鈕很慢」查不到數字。在**回覆之後**才記，不讓使用者多等；只排隊，由 flushPerfQueue 落地（ADR-019 B-2）。
 *  - server_ms：整個 webhook 跑完（含回覆後才寫的 logs）
 *  - reply_ms ：從收到事件到送出回覆——使用者實際等的時間
 * 只記名單上啟用中的人（比照 PWA：沒通過驗證的請求一列都不寫，免得陌生人灌爆這張表）。
 */
function recordLinePerf_(action, userId, serverMs, replyMs, stages) {
  try {
    var user = lineUserById_(userId);
    if (!user || !truthy_(user.is_active)) return;
    var now = Date.now();
    queuePerfRows_([{ id: String(now), ts: new Date(now).toISOString(), action: action, trigger: 'line',
              server_ms: serverMs, reply_ms: replyMs == null ? '' : replyMs, line_id: String(userId || '').trim(),
              stages: perfStagesText_(stages) }]);
  } catch (err) {
    console.log('寫 LINE 效能紀錄失敗（主流程不受影響）：' + err);
  }
}

/**
 * 排程的一次執行（ADR-014 D-16）。排程沒有人、沒有裝置，line_id／device_id 留白——
 * 只有這條路可以留白寫入；PWA 的 recordPerf_ 照舊「沒通過驗證一列都不寫」。
 * 只排隊，由 flushPerfQueue 落地（ADR-019 B-2）。noFlush 只給 flush 記自己那列用（見 queuePerfRows_）。
 */
function recordSchedulePerf_(action, rows, serverMs, noFlush) {
  try {
    var now = Date.now();
    queuePerfRows_([{ id: String(now), ts: new Date(now).toISOString(), action: action, trigger: 'schedule',
              server_ms: serverMs, rows: rows }], noFlush);
  } catch (err) {
    console.log('寫排程效能紀錄失敗（主流程不受影響）：' + err);
  }
}

/* ---------- 未驗證請求每小時彙總（ADR-014 D-15） ----------
   配對、續期、token 錯誤／過期／撤銷的請求不寫 performance（陌生人可以無限打），
   只在 CacheService 裡依小時累加；每小時排程（flushUnauthPerf）整理成**一列**排進效能紀錄排隊區（ADR-019 B-2）。
   不論被打幾次，一小時最多一列；計數不碰 Sheet。
   ⚠️ 已知限制：拿不到鎖（同一瞬間很多請求）的那幾次不計——數字是「至少這麼多」。 */
var UNAUTH_PREFIX = 'adr014_unauth_';
var UNAUTH_TTL = 21600;                 // CacheService 上限 6 小時：排程漏跑幾次也還補得回來
var UNAUTH_LOCK_MS = 300;
var UNAUTH_FLUSH_FUNCTION = 'flushUnauthPerf';
var UNAUTH_BAD_TOKEN_ALERT = 50;        // 一小時 bad_token 超過這個數 → 管理員大頭貼紅點
var UNAUTH_ALERT_KEY = 'adr014_unauth_alert';
var UNAUTH_ALERT_TTL = 86400;
var HOUR_MS = 3600000;

/** 分類：查無此 token／沒帶 token 併成 bad_token（多半是亂猜或舊裝置），其餘照原因 */
function unauthCategory_(reason) {
  var r = String(reason || '');
  return (r === 'no_token' || r === 'unknown_token') ? 'bad_token' : (r || 'unknown');
}

function noteUnauth_(reason, ms, nowMs) {
  try {
    var cache = scriptCache_();
    if (!cache) return;
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(UNAUTH_LOCK_MS)) return;
    try {
      var key = UNAUTH_PREFIX + Math.floor((nowMs || Date.now()) / HOUR_MS);
      var cur = cacheGetJson_(cache, key) || { n: 0, ms: 0, by: {} };
      var cat = unauthCategory_(reason);
      cur.n++;
      cur.ms += Math.max(0, Number(ms) || 0);
      cur.by[cat] = (cur.by[cat] || 0) + 1;
      cache.put(key, JSON.stringify(cur), UNAUTH_TTL);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    console.log('未驗證請求計數失敗（主流程不受影響）：' + err);
  }
}

/**
 * 每小時排程：把「已經結束的小時」寫成一列（action=unauth、trigger=hourly）。
 * 往回看 5 小時，排程漏跑也補得回來；寫完就刪快取，同一小時不會寫第二列。
 * 觸發器呼叫時參數是事件物件，只有測試會傳數字。
 */
function flushUnauthPerf(nowMs) {
  var now = typeof nowMs === 'number' ? nowMs : Date.now();
  var cache = scriptCache_();
  if (!cache) return { written: 0 };
  var cur = Math.floor(now / HOUR_MS);
  var out = [];
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PERF_LOCK_MS)) return { written: 0, reason: 'busy' };
  try {
    for (var h = cur - 5; h < cur; h++) {
      var key = UNAUTH_PREFIX + h;
      var b = cacheGetJson_(cache, key);
      if (!b || !b.n) continue;
      var r = { id: String(h * HOUR_MS), ts: new Date(h * HOUR_MS).toISOString(), action: 'unauth', trigger: 'hourly',
                rows: b.n, server_ms: Math.round(b.ms / b.n),
                sheets: Object.keys(b.by).sort().map(function (k) { return k + ' ' + b.by[k]; }).join('・') };
      out.push(r);
      cache.remove(key);
      if ((b.by.bad_token || 0) > UNAUTH_BAD_TOKEN_ALERT) {
        cache.put(UNAUTH_ALERT_KEY, JSON.stringify({ ts: r.ts, bad_token: b.by.bad_token }), UNAUTH_ALERT_TTL);
      }
    }
  } finally {
    lock.releaseLock();
  }
  // 放鎖之後才排隊：排隊區滿了會叫 flushPerfQueue，它要拿同一把鎖
  out.forEach(function (r) { queuePerfRows_([r]); });
  return { written: out.length };
}

/** 最近 24 小時內有哪一小時 bad_token 暴增（boot 帶給管理員；沒有就回 null） */
function unauthAlert_() {
  var cache = scriptCache_();
  return cache ? cacheGetJson_(cache, UNAUTH_ALERT_KEY) : null;
}

/** 管理員開 App 時的門檻提醒用。讀不到就回 0：提醒不重要到要擋住開機 */
function perfRowCount_() {
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PERFORMANCE_SHEET);
    return sheet ? Math.max(sheet.getLastRow() - 1, 0) : 0;
  } catch (err) {
    return 0;
  }
}

/** 非管理員碰效能紀錄：擋下並記一筆 */
function perfForbidden_(caller, action) {
  logTransaction_('效能', '失敗', action, '只有管理者可以使用效能紀錄', '', '', caller.line_id);
  return { error: 'forbidden' };
}

/** 空白當沒有；Sheet 讀回來可能是數字也可能是字串 */
function perfNum_(v) {
  if (v === '' || v == null) return null;
  var n = Number(v);
  return isFinite(n) ? n : null;
}

/** nearest-rank：排序後第 ceil(q×n) 個。不內插，回的一定是真的量到過的數字 */
function perfPercentile_(sorted, q) {
  return sorted[Math.max(Math.ceil(q * sorted.length) - 1, 0)];
}

function perfReadRows_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PERFORMANCE_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return { sheet: sheet, rows: [] };
  var values = sheet.getDataRange().getValues();
  var headers = values[0].map(function (h) { return String(h).trim(); });
  return {
    sheet: sheet,
    rows: values.slice(1).map(function (row) {
      var o = {};
      headers.forEach(function (h, i) { o[h] = row[i]; });
      return o;
    })
  };
}

/**
 * 一列的 stages（ADR-018 PR-0）收進分組：各段的毫秒，與「未歸屬」＝server_ms − 頂層加總。
 * 改版前的列沒有 stages，整列略過——不能把它當成「全部未歸屬」。
 */
function perfCollectStages_(g, raw, serverMs) {
  var st = null;
  try { st = raw ? JSON.parse(String(raw)) : null; } catch (err) { st = null; }
  if (!st || typeof st !== 'object') return;
  var top = 0;
  Object.keys(st).forEach(function (name) {
    var v = perfNum_(st[name]);
    if (v === null) return;
    (g.stages[name] = g.stages[name] || []).push(v);
    if (name.indexOf('.') === -1) top += v;
  });
  g.other.push(Math.max(serverMs - top, 0));
}

/**
 * perfSummary（管理員）：近 7 天的摘要，雲端算好再送，不傳原始列。
 *  - client：手機感受到的時間，依 trigger 分組（開 App、回前景、輪詢、手動刷新、寫入）
 *  - server：雲端內部時間，依 action 分組，附各分段佔比（%）
 * 依 trigger 分手機那組，是因為改版前後 action 名稱會變（3 輪流程 → boot），
 * 「開 App 要等多久」這個問題本身不變，比較基準才對得起來。
 *
 * server 外的時間（ADR-019 B-3）：同一 request_id 的手機列與 server 列對起來，client − server
 * 就是網路＋GAS 冷啟動＋手機自己處理的時間。對得上的數字掛在手機那組（paired、outside_p50）；
 * 對不到的列（舊列沒有 ID、另一半還在排隊或已過 7 天）照舊分開算，不硬配。
 */
function perfSummary_(caller, now) {
  if (!truthy_((caller.user || {}).is_admin)) return perfForbidden_(caller, 'perfSummary');
  try { flushPerfQueue(); } catch (err) { console.log('效能紀錄排隊區沒寫進去（摘要照舊算）：' + err); }
  var nowMs = now || Date.now();
  var data = perfReadRows_();
  var since = nowMs - PERF_SUMMARY_DAYS * PERF_DAY_MS;

  var oldest = NaN;
  var client = {};
  var server = {};
  var line = {};
  var clientById = {};       // request_id → { trigger, ms }（同一個 ID 只取第一筆）
  var serverById = {};       // request_id → server_ms
  data.rows.forEach(function (r) {
    var t = toTime_(r.ts);
    if (!isNaN(t) && (isNaN(oldest) || t < oldest)) oldest = t;
    if (isNaN(t) || t < since) return;
    var rid = perfRequestId_(String(r.request_id == null ? '' : r.request_id));

    var c = perfNum_(r.client_ms);
    if (c !== null) {
      var ck = String(r.trigger || '');
      (client[ck] = client[ck] || []).push(c);
      if (rid && !clientById[rid]) clientById[rid] = { trigger: ck, ms: c };
    }
    var s = perfNum_(r.server_ms);
    if (s !== null && rid && !(rid in serverById) && String(r.trigger || '') !== 'line') serverById[rid] = s;
    // LINE 另外一張表：使用者等的是「多久回覆」，不是整個 webhook 跑多久
    if (String(r.trigger || '') === 'line') {
      var lk = String(r.action || '');
      var lg = line[lk] = line[lk] || { reply: [], total: [] };
      var rp = perfNum_(r.reply_ms);
      if (rp !== null) lg.reply.push(rp);
      if (s !== null) lg.total.push(s);
      return;
    }
    if (s !== null) {
      var sk = String(r.action || '');
      var g = server[sk] = server[sk] || { ms: [], total: 0, auth: 0, open: 0, read: 0, stages: {}, other: [] };
      g.ms.push(s);
      g.total += s;
      g.auth += perfNum_(r.auth_ms) || 0;
      g.open += perfNum_(r.open_ms) || 0;
      g.read += perfNum_(r.read_ms) || 0;
      perfCollectStages_(g, r.stages, s);
    }
  });

  var asc = function (a, b) { return a - b; };
  var pct = function (part, total) { return total > 0 ? Math.round(part / total * 100) : 0; };
  var outside = {};          // trigger → [client − server]
  Object.keys(clientById).forEach(function (rid) {
    if (!(rid in serverById)) return;
    var cm = clientById[rid];
    (outside[cm.trigger] = outside[cm.trigger] || []).push(Math.max(cm.ms - serverById[rid], 0));
  });
  return {
    success: true,
    days: PERF_SUMMARY_DAYS,
    total: data.rows.length,
    oldest: isNaN(oldest) ? '' : new Date(oldest).toISOString(),
    client: Object.keys(client).map(function (k) {
      var ms = client[k].sort(asc);
      var out = (outside[k] || []).sort(asc);
      return { trigger: k, count: ms.length, p50: perfPercentile_(ms, 0.5), p90: perfPercentile_(ms, 0.9),
        paired: out.length, outside_p50: out.length ? perfPercentile_(out, 0.5) : null };
    }),
    server: Object.keys(server).map(function (k) {
      var g = server[k];
      var ms = g.ms.sort(asc);
      var row = { action: k, count: ms.length, p50: perfPercentile_(ms, 0.5), p90: perfPercentile_(ms, 0.9),
        auth_pct: pct(g.auth, g.total), open_pct: pct(g.open, g.total), read_pct: pct(g.read, g.total) };
      if (g.other.length) {
        row.staged = g.other.length;
        row.other_p50 = perfPercentile_(g.other.sort(asc), 0.5);
        row.stages = Object.keys(g.stages).map(function (name) {
          var v = g.stages[name].sort(asc);
          return { name: name, p50: perfPercentile_(v, 0.5), count: v.length };
        }).sort(function (a, b) { return b.p50 - a.p50; });
      }
      return row;
    }),
    line: Object.keys(line).map(function (k) {
      var g = line[k];
      var rp = g.reply.sort(asc), tt = g.total.sort(asc);
      return { action: k, count: Math.max(rp.length, tt.length),
        reply_p50: rp.length ? perfPercentile_(rp, 0.5) : null, reply_p90: rp.length ? perfPercentile_(rp, 0.9) : null,
        total_p50: tt.length ? perfPercentile_(tt, 0.5) : null };
    })
  };
}

/**
 * perfPurge（管理員）：刪 ts 早於 N 天（預設 30）的列。手動按，不開排程（D-7）。
 *
 * 天數亂填一律退回預設——0 或負數會變成「全部刪掉」，那不該是打錯字的後果。
 * 認不出日期的列不刪：不知道多舊的東西，不替人決定它夠舊了。
 * 由下往上刪，連續的整段一次刪（deleteRows），列號才不會位移、也不會一列一列刪到逾時。
 */
function perfPurge_(caller, days, now) {
  if (!truthy_((caller.user || {}).is_admin)) return perfForbidden_(caller, 'perfPurge');
  var n = Math.floor(Number(days));
  if (days === null || days === undefined || days === '' || !(n >= 1)) n = PERF_PURGE_DEFAULT_DAYS;
  var cutoff = (now || Date.now()) - n * PERF_DAY_MS;

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PERF_LOCK_MS)) return { error: 'busy' };
  try {
    var data = perfReadRows_();
    var doomed = [];                                   // Sheet 列號（表頭是第 1 列）
    data.rows.forEach(function (r, i) {
      var t = toTime_(r.ts);
      if (!isNaN(t) && t < cutoff) doomed.push(i + 2);
    });

    for (var end = doomed.length - 1; end >= 0;) {
      var start = end;
      while (start > 0 && doomed[start - 1] === doomed[start] - 1) start--;
      data.sheet.deleteRows(doomed[start], end - start + 1);
      end = start - 1;
    }

    var remaining = data.rows.length - doomed.length;
    logTransaction_('效能', '成功', 'perfPurge ' + n + ' 天前', '刪除 ' + doomed.length + ' 列',
      '剩 ' + remaining + ' 列', '', caller.line_id);
    return { success: true, days: n, deleted: doomed.length, remaining: remaining };
  } finally {
    lock.releaseLock();
  }
}


/* ========================================================================== */
/* ADR-013 — 記帳分類設定：大類 × 細項 × 對象（交棒票 T1／T2）                   */
/*                                                                            */
/* 取代 index.html 與 line-router.gs 各寫死一份的分類清單（D-3）。Neil 在 Sheet  */
/* 的 _expense_config 上改，PWA 從 boot 拿解析好的結構，LINE 讀同一份。          */
/* 改名的規則是「新增＋停用舊項」，不改字——舊資料存的是名稱，改了字就對不上。    */
/* ========================================================================== */

/**
 * 每一列是一個大類、細項或對象（kind 決定）。
 *  - parent  ：細項 → 所屬大類；對象 → 群組名（家人／車輛）
 *  - targets ：只對大類有效，可選的對象群組（群組名／全部／空白＝不顯示對象）
 *  - aliases ：只對大類有效，逗號分隔
 *  - color   ：只對大類有效，c1～c8（前端 :root 的 --c1～--c8）
 *  - is_active：空白或 TRUE＝啟用；其他（FALSE、取消勾選）＝停用
 */
var EXPENSE_CONFIG_HEADERS = ['kind', 'name', 'parent', 'targets', 'aliases', 'color', 'sort', 'is_active'];
var EXPENSE_CONFIG_CACHE_KEY = 'adr013_expense_config_v1';
var EXPENSE_CONFIG_CACHE_TTL = 300;      // 5 分鐘，比照白名單：Neil 改完 Sheet 最多等這麼久
var EXPENSE_COLOR_SLOTS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'];
var EXPENSE_TARGETS_ALL = '全部';
/** 沒填細項的帳在統計裡的名字（「查/」兩層彙總用） */
var EXPENSE_UNSORTED = '未細分';
/** expenses 這次新增的欄位（交棒票 2-1）。plan_* 給分期（PR-B）用，這次先一起補上 */
var ADR013_EXPENSE_COLUMNS = ['subcategory', 'targets', 'plan_id', 'plan_seq'];
/** 一次性遷移：舊的「餐飲」改名為「飲食」（D-4） */
var EXPENSE_MIGRATE_FROM = '餐飲';
var EXPENSE_MIGRATE_TO = '飲食';

/**
 * 初版設定（D-4）。兩個用途：分頁不存在時寫進去的內容，以及分頁讀不到時的 fail-safe。
 * 刻意只有這一份：「內建清單」與「初版」是同一件事，分開寫遲早一邊忘了改。
 */
function expenseConfigSeed_() {
  var rows = [];
  var cat = function (name, color, targets, aliases) {
    rows.push(['category', name, '', targets || '', aliases || '', color, (rows.length + 1) * 10, '']);
  };
  var subs = function (parent, names) {
    names.forEach(function (n, i) { rows.push(['sub', n, parent, '', '', '', (i + 1) * 10, '']); });
  };
  var targets = function (group, names) {
    names.forEach(function (n, i) { rows.push(['target', n, group, '', '', '', (i + 1) * 10, '']); });
  };
  cat('飲食', 'c1', '', '餐飲');
  cat('交通', 'c2', '車輛');
  cat('日常用品', 'c3');
  cat('家庭', 'c4', '家人');
  cat('醫療', 'c5', '家人');
  cat('娛樂', 'c6', '家人');
  cat('其他', 'c7', EXPENSE_TARGETS_ALL);
  cat('教育', 'c8', '家人');
  subs('飲食', ['外食', '買菜', '冷凍', '常備食材']);
  subs('交通', ['加油', 'ETC', '保養']);
  subs('教育', ['學費', '月費', '才藝']);
  targets('家人', ['姐姐', '妹妹', '爸爸', '媽媽', '共有', '其他人']);
  targets('車輛', ['汽車V', '汽車X', '機車G', '機車A']);
  return rows;
}

function expenseConfigSeedRecords_() {
  return expenseConfigSeed_().map(function (row) {
    var o = {};
    EXPENSE_CONFIG_HEADERS.forEach(function (h, i) { o[h] = row[i]; });
    return o;
  });
}

/** 空白＝啟用（Neil 新增一列不必記得打勾）；其餘只有 truthy_ 認得的才算啟用 */
function configActive_(v) {
  if (v === true) return true;
  var t = String(v == null ? '' : v).trim();
  return t === '' || truthy_(t);
}

function configSort_(v) {
  var n = Number(v);
  return (v === '' || v == null || !isFinite(n)) ? Infinity : n;
}

/**
 * 原始列 → 前後端都用的結構。純函式，Sheet 與快取都不碰。
 *
 * 有問題的列**跳過並記進 warnings**，不讓整張設定失效：一個打錯字的細項不該讓
 * 全家都不能記帳。warnings 會出現在 _guide 的「狀態」欄與 diagnoseExpenseConfig()。
 * 沒有任何一個啟用中的大類才算整份不能用（ok:false），交給呼叫端退回內建清單。
 */
function parseExpenseConfig_(records) {
  var warnings = [];
  var cats = [], catByName = {}, subOwner = {}, groups = {}, aliasOwner = {}, colorOwner = {};
  var subRows = [], aliasRows = [];

  (records || []).forEach(function (r, i) {
    var at = '第 ' + (i + 2) + ' 列';
    var kind = String(r.kind == null ? '' : r.kind).trim().toLowerCase();
    var name = String(r.name == null ? '' : r.name).trim();
    if (!kind && !name) return;                         // 空列（Sheet 底部常有）
    if (!name) { warnings.push(at + '沒有名稱'); return; }
    var row = { name: name, parent: String(r.parent == null ? '' : r.parent).trim(),
                sort: configSort_(r.sort), seq: i, active: configActive_(r.is_active), raw: r, at: at };

    if (kind === 'category') {
      if (catByName[name]) { warnings.push('大類「' + name + '」重複（' + at + '），只認第一個'); return; }
      var color = String(r.color == null ? '' : r.color).trim().toLowerCase();
      if (EXPENSE_COLOR_SLOTS.indexOf(color) === -1) {
        warnings.push('大類「' + name + '」的 color「' + (color || '空白') + '」不是 c1～c8');
        color = '';
      } else if (colorOwner[color]) {
        warnings.push('大類「' + name + '」與「' + colorOwner[color] + '」的顏色都是 ' + color);
      } else {
        colorOwner[color] = name;
      }
      row.color = color;
      row.targetGroup = String(r.targets == null ? '' : r.targets).trim();
      row.aliases = [];
      catByName[name] = row;
      cats.push(row);
      String(r.aliases == null ? '' : r.aliases).split(/[,，、]/).forEach(function (a) {
        a = a.trim();
        if (a) aliasRows.push({ alias: a, cat: row });
      });
    } else if (kind === 'sub') {
      subRows.push(row);
    } else if (kind === 'target') {
      if (!row.parent) { warnings.push('對象「' + name + '」沒有填群組（parent）'); return; }
      (groups[row.parent] = groups[row.parent] || []).push(row);
    } else {
      warnings.push(at + '的 kind「' + kind + '」不認得（只能是 category／sub／target）');
    }
  });

  // 細項名稱全表唯一（D-10）：LINE 只打細項就要推得回唯一一個大類
  subRows.forEach(function (s) {
    var owner = catByName[s.parent];
    if (!owner) { warnings.push('細項「' + s.name + '」的大類「' + (s.parent || '空白') + '」不存在'); return; }
    if (catByName[s.name]) { warnings.push('細項「' + s.name + '」跟大類同名，略過'); return; }
    if (subOwner[s.name]) {
      warnings.push('細項「' + s.name + '」重複（「' + subOwner[s.name] + '」與「' + s.parent + '」底下都有），只認第一個');
      return;
    }
    subOwner[s.name] = s.parent;
    (owner.subs = owner.subs || []).push(s);
  });

  aliasRows.forEach(function (a) {
    if (catByName[a.alias] || subOwner[a.alias] || aliasOwner[a.alias]) {
      warnings.push('別名「' + a.alias + '」跟其他大類、細項或別名撞名，略過');
      return;
    }
    aliasOwner[a.alias] = a.cat.name;
    a.cat.aliases.push(a.alias);
  });

  var bySort = function (a, b) { return a.sort === b.sort ? a.seq - b.seq : (a.sort < b.sort ? -1 : 1); };
  var activeNames = function (list) {
    return (list || []).filter(function (x) { return x.active; }).sort(bySort).map(function (x) { return x.name; });
  };
  var groupNames = Object.keys(groups);

  var categories = cats.slice().sort(bySort).map(function (c) {
    var targets = [];
    if (c.targetGroup === EXPENSE_TARGETS_ALL) {
      groupNames.forEach(function (g) { targets = targets.concat(activeNames(groups[g])); });
    } else if (c.targetGroup) {
      if (!groups[c.targetGroup]) warnings.push('大類「' + c.name + '」的對象群組「' + c.targetGroup + '」不存在');
      targets = activeNames(groups[c.targetGroup]);
    }
    return { name: c.name, color: c.color, active: c.active, aliases: c.aliases,
             subs: activeNames(c.subs), target_group: c.targetGroup, targets: targets };
  });

  var activeCount = categories.filter(function (c) { return c.active; }).length;
  if (!activeCount) warnings.push('沒有任何啟用中的大類');
  return { ok: activeCount > 0, categories: categories, warnings: warnings };
}

/**
 * 分頁不存在就建表並寫入初版；已存在就**不覆蓋**（比照 ensureLineUsersSheet_）。
 * 存在但整張空白（連表頭都沒有）視同不存在，補上表頭與初版。
 */
function ensureExpenseConfigSheet_(ss) {
  ss = ss || SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(EXPENSE_CONFIG_SHEET);
  if (sheet && sheet.getLastRow() > 0) return sheet;
  if (!sheet) sheet = ss.insertSheet(EXPENSE_CONFIG_SHEET);
  var rows = [EXPENSE_CONFIG_HEADERS].concat(expenseConfigSeed_());
  sheet.getRange(1, 1, rows.length, EXPENSE_CONFIG_HEADERS.length).setValues(rows);
  console.log('已建立分頁「' + EXPENSE_CONFIG_SHEET + '」並寫入初版分類設定');
  logCleanup_('建立 ' + EXPENSE_CONFIG_SHEET, '已寫入初版分類設定（' + (rows.length - 1) + ' 列）',
    '之後請直接在 Sheet 上改；改名＝新增一列＋把舊的 is_active 取消');
  return sheet;
}

/** 讀分頁 → { ok, categories, warnings } 或 { ok:false, reason }。分頁不存在會先建 */
function readExpenseConfig_(ss) {
  try {
    ss = ss || SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(EXPENSE_CONFIG_SHEET) || ensureExpenseConfigSheet_(ss);
    var values = sheet.getDataRange().getValues();
    var headers = (values[0] || []).map(function (h) { return String(h).trim(); });
    if (headers.indexOf('kind') === -1 || headers.indexOf('name') === -1) {
      return { ok: false, reason: 'no_kind_or_name_column', warnings: [] };
    }
    var records = values.slice(1).map(function (row) {
      var o = {};
      headers.forEach(function (h, i) { o[h] = row[i]; });
      return o;
    });
    var parsed = parseExpenseConfig_(records);
    if (!parsed.ok) parsed.reason = 'no_active_category';
    return parsed;
  } catch (err) {
    return { ok: false, reason: 'read_failed', error: String(err), warnings: [] };
  }
}

/**
 * 分類設定讀取入口：先問快取，沒有才讀 Sheet。
 *
 * ⚠️ 讀不到時 **fail-safe 退回內建的初版清單**並寫 logs（交棒票 1-2）——跟白名單的
 * fail-closed 刻意相反：分類是「選項」不是「權限」，記帳不能因為設定壞掉就全停。
 * 只快取成功的讀取（比照 lineUsersRoster_）：把退回的內建清單也快取起來，
 * Neil 修好 Sheet 之後還要再等五分鐘才看得到。
 */
function expenseConfig_(ss) {
  var cache = scriptCache_();
  if (cache) {
    var hit = cacheGetJson_(cache, EXPENSE_CONFIG_CACHE_KEY);
    if (hit) return hit;
  }
  var read = readExpenseConfig_(ss);
  if (read.ok) {
    var cfg = { source: 'sheet', categories: read.categories, warnings: read.warnings };
    if (cache) {
      try { cache.put(EXPENSE_CONFIG_CACHE_KEY, JSON.stringify(cfg), EXPENSE_CONFIG_CACHE_TTL); } catch (err) {}
    }
    return cfg;
  }

  console.log('⚠️ 記帳分類設定讀不到（' + read.reason + '），暫用內建清單');
  try {
    logTransaction_('同步', '失敗', '讀取 ' + EXPENSE_CONFIG_SHEET, '分類設定讀不到，暫用內建清單（記帳照常）',
      '原因：' + read.reason + (read.error ? '／' + read.error : '') +
      ((read.warnings || []).length ? '｜' + read.warnings.join('；') : ''), '', '');
  } catch (err) {}
  var builtin = parseExpenseConfig_(expenseConfigSeedRecords_());
  return { source: 'builtin', categories: builtin.categories, warnings: builtin.warnings };
}

/** 改完設定要立刻生效時用（diagnoseExpenseConfig、installAdr013） */
function invalidateExpenseConfigCache_() {
  var cache = scriptCache_();
  if (cache) { try { cache.remove(EXPENSE_CONFIG_CACHE_KEY); } catch (err) {} }
}

/** 送給前端的形狀：warnings 不送（那是給 Neil 在 _guide 看的） */
function expenseConfigPublic_(cfg) {
  return { source: cfg.source, categories: cfg.categories };
}

/**
 * LINE 輸入的分類欄 → { category, sub, alias }，認不得回 null（D-10）。
 * 只認啟用中的：停用的大類／細項不出現在選單，打字也不該打得進去。
 * 比對順序：大類名 → 大類別名 → 細項名（細項自動推回大類）。
 */
function resolveExpenseCategory_(cfg, raw) {
  var t = String(raw == null ? '' : raw).trim();
  if (!t) return null;
  var cats = (cfg.categories || []).filter(function (c) { return c.active; });
  var i;
  for (i = 0; i < cats.length; i++) if (cats[i].name === t) return { category: t, sub: '', alias: '' };
  for (i = 0; i < cats.length; i++) if (cats[i].aliases.indexOf(t) !== -1) return { category: cats[i].name, sub: '', alias: t };
  for (i = 0; i < cats.length; i++) if (cats[i].subs.indexOf(t) !== -1) return { category: cats[i].name, sub: t, alias: '' };
  return null;
}

/**
 * 統計用：已存的分類名 → 現在的大類名。別名換回正名（遷移前的「餐飲」併進「飲食」），
 * 停用的大類照樣認得（舊資料照常統計），認不得的原樣保留——不替使用者把錢搬到「其他」。
 */
function canonicalExpenseCategory_(cfg, raw) {
  var t = String(raw == null ? '' : raw).trim();
  var cats = (cfg && cfg.categories) || [];
  for (var i = 0; i < cats.length; i++) {
    if (cats[i].name === t || cats[i].aliases.indexOf(t) !== -1) return cats[i].name;
  }
  return t;
}

/**
 * 分類表的文字版（LINE「分類」關鍵字、分類打錯時的提示）。
 * withTargets=false 是錯誤提示用的短版：只列大類與細項。
 */
function expenseCategoryTable_(cfg, withTargets) {
  var lines = [];
  (cfg.categories || []).filter(function (c) { return c.active; }).forEach(function (c) {
    lines.push('・' + c.name + (c.aliases.length ? '（別名：' + c.aliases.join('、') + '）' : ''));
    if (c.subs.length) lines.push('　細項：' + c.subs.join('、'));
    if (withTargets && c.targets.length) lines.push('　對象：' + c.targets.join('、'));
  });
  return lines.join('\n');
}

/**
 * 分類設定健檢——在編輯器裡選這支按「執行」（比照 diagnoseLineUsers）。
 * 會先清快取，看到的就是 Sheet 此刻的內容。
 */
function diagnoseExpenseConfig() {
  invalidateExpenseConfigCache_();
  var read = readExpenseConfig_();
  if (!read.ok) {
    console.log('❌ 分類設定不能用（' + read.reason + (read.error ? '／' + read.error : '') + '），目前記帳走內建清單');
  } else {
    console.log('✅ 分頁「' + EXPENSE_CONFIG_SHEET + '」讀得到');
  }
  (read.categories || []).forEach(function (c) {
    console.log('   ' + (c.active ? '●' : '○') + ' ' + c.name + ' [' + (c.color || '無色') + ']' +
      (c.subs.length ? ' 細項：' + c.subs.join('、') : '') +
      (c.targets.length ? ' 對象：' + c.targets.join('、') : ''));
  });
  (read.warnings || []).forEach(function (w) { console.log('⚠️ ' + w); });
  return read;
}

/**
 * 一次性遷移：expenses 的 category「餐飲」→「飲食」（D-4）。可重複執行：
 * 第二次跑找不到「餐飲」，就什麼都不改。只改 category 那一格，其他欄一格都不碰。
 */
function migrateExpenseDiningToFood() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('expenses');
  if (!sheet) { console.log('⏭️ 分頁「expenses」不存在，略過'); return { changed: 0, reason: 'sheet_missing' }; }
  var headers = sheetHeaders_(sheet);
  var col = headers.indexOf('category') + 1;
  var lastRow = sheet.getLastRow();
  if (!col || lastRow < 2) return { changed: 0 };

  var values = sheet.getRange(2, col, lastRow - 1, 1).getValues();
  var rows = [];
  values.forEach(function (v, i) {
    if (String(v[0] == null ? '' : v[0]).trim() !== EXPENSE_MIGRATE_FROM) return;
    sheet.getRange(i + 2, col, 1, 1).setValues([[EXPENSE_MIGRATE_TO]]);
    rows.push(i + 2);
  });
  logCleanup_('遷移 expenses 分類', EXPENSE_MIGRATE_FROM + '→' + EXPENSE_MIGRATE_TO + '：' + rows.length + ' 列',
    rows.length ? '列號：' + rows.join(', ') : '沒有要改的列（已遷移過）');
  console.log((rows.length ? '✅ ' : '✔ ') + EXPENSE_MIGRATE_FROM + '→' + EXPENSE_MIGRATE_TO + '：改了 ' + rows.length + ' 列');
  return { changed: rows.length, rows: rows };
}

/**
 * ADR-013 安裝——merge 後在 Apps Script 編輯器選這支按「執行」一次（比照 ensureAdr009Columns），
 * 或由管理者在 LINE 傳「初始化」（line-router.gs 的 handleInitCommand_）。
 * 三件事，全部可重複執行：
 *   1. expenses 往右補 subcategory／targets／plan_id／plan_seq
 *   2. _expense_config 不存在就建表寫初版（存在不覆蓋）；installments 不存在就建表頭
 *   3. 「餐飲」→「飲食」遷移
 *
 * ⚠️ 第 1 步沒跑之前，細項與對象寫不進 Sheet（寫入都依表頭對位，沒有那一欄就安靜地略過）。
 */
function installAdr013() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var expenses = ss.getSheetByName('expenses');
  var columns = { added: [], reason: 'sheet_missing' };
  if (!expenses) {
    console.log('⏭️ 分頁「expenses」不存在，略過補欄位');
  } else {
    columns = ensureColumnsOnSheet_(expenses, ADR013_EXPENSE_COLUMNS);
    console.log(columns.added.length ? '✅ expenses 補上欄位：' + columns.added.join('、') : '✔ expenses 欄位已齊備');
  }
  ensureExpenseConfigSheet_(ss);
  ensureInstallmentsSheet_(ss);
  var migrated = migrateExpenseDiningToFood();
  var config = diagnoseExpenseConfig();
  console.log('—— ADR-013 安裝完成。此函式可重複執行。');
  return { columns: columns, migrated: migrated.changed, config_ok: config.ok,
           categories: (config.categories || []).length, warnings: config.warnings || [] };
}


/* ========================================================================== */
/* ADR-013 — 分期（D-6～D-8，交棒票 T4）                                         */
/*                                                                            */
/* 先記一筆 → PWA「轉成分期」→ planCreate 一次做完：寫計畫列、原本那筆軟刪除、   */
/* 預先產生各期。不用排程：各期一產生就是普通的記帳列，月小計、「查/」、甜甜圈     */
/* 全部照舊算，不必認得「分期」這回事。                                          */
/*                                                                            */
/* 第一版只做「刪得掉、停得了、單筆改得動」（D-8）：                              */
/*   planDelete：整個計畫刪除，各期全軟刪除、原本那筆恢復                         */
/*   planEnd   ：結束計畫，今天之後的期數軟刪除，已到期的保留                     */
/*   改某一期  ：一般 upsert，不回寫計畫                                          */
/* 保留方向（不做）：① 改計畫同步到各期 ② 分期↔信用卡連動                        */
/* ========================================================================== */

// per_amount（ADR-018 E-2）：目前每期應付多少，「調整計畫」靠它判斷哪幾期被手動改過；舊表由初始化補在最右邊
var INSTALLMENTS_HEADERS = ['plan_id', 'source_expense_id', 'total', 'down_payment', 'periods', 'first_date',
  'category', 'subcategory', 'targets', 'note', 'card', 'line_id', 'status', 'created_at', 'ended_at', 'per_amount'];
var PLAN_PERIODS_MAX = 120;              // 十年。超過的不是分期，是打錯字
var PLAN_LOCK_MS = 10000;
var PLAN_CARD_MAX = 40;
/** 頭期那一列的 plan_seq */
var PLAN_SEQ_DOWN = '頭期';
/**
 * 各期 plan_seq 的分隔字元是**全形**斜線：「3／12」。半形的「3/12」寫進 Sheet 會被自動
 * 轉成 3 月 12 日——那就不是第幾期了，而且是安靜的。前端顯示時換回「第 3/12 期」。
 */
var PLAN_SEQ_SEP = '／';

/** 建表方式比照 ensurePerformanceSheet_：只建表頭 */
function ensureInstallmentsSheet_(ss) {
  ss = ss || SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(INSTALLMENTS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(INSTALLMENTS_SHEET);
    sheet.appendRow(INSTALLMENTS_HEADERS);
    return sheet;
  }
  if (sheet.getLastRow() === 0) sheet.appendRow(INSTALLMENTS_HEADERS);
  else ensureColumnsOnSheet_(sheet, INSTALLMENTS_HEADERS);       // 舊表補 per_amount（ADR-018），既有欄位不動
  return sheet;
}

/** 送前端的計畫列（刪除的不送）。分頁還沒建＝還沒有任何計畫 */
function installmentPlans_(ss) {
  var sheet = (ss || SpreadsheetApp.getActiveSpreadsheet()).getSheetByName(INSTALLMENTS_SHEET);
  if (!sheet) return [];
  var read = sheetRecords_(ss || SpreadsheetApp.getActiveSpreadsheet(), INSTALLMENTS_SHEET, {});
  if (read.error) return [];
  return read.rows.filter(function (p) {
    return String(p.plan_id || '').trim() && String(p.status || '').trim() !== 'deleted';
  }).map(function (p) {
    var o = {};
    INSTALLMENTS_HEADERS.forEach(function (h) { o[h] = p[h] instanceof Date ? keyValue_(p[h]) : (p[h] == null ? '' : p[h]); });
    return o;
  });
}

/** 'YYYY-MM-DD' 的下 n 個月 1 號。純函式 */
function monthFirstAfter_(dateKey, n) {
  var d = parseDateKey_(dateKey);
  if (!d) return '';
  return keyValue_(new Date(d.getFullYear(), d.getMonth() + n, 1, 12, 0, 0, 0));
}

/**
 * 各期的日期與金額（D-6）。純函式，PWA 的預覽也走這一份（planCreate 的 dry_run）——
 * 前後端各算一份，遲早有一天預覽說 1,983、存進去的是 1,984。
 *  - 有頭期款：頭期一筆，日期＝原日期
 *  - 剩餘金額 ÷ 期數，無條件捨去成整數，零頭全放最後一期
 *  - 第 1 期＝原日期的下個月 1 號，之後每月 1 號
 */
function planSchedule_(total, downPayment, periods, dateKey) {
  var rows = [];
  if (downPayment > 0) rows.push({ seq: PLAN_SEQ_DOWN, date: dateKey, amount: downPayment });
  var rest = total - downPayment;
  var each = Math.floor(rest / periods);
  for (var i = 1; i <= periods; i++) {
    var amount = i < periods ? each : Math.round((rest - each * (periods - 1)) * 100) / 100;
    rows.push({ seq: i + PLAN_SEQ_SEP + periods, date: monthFirstAfter_(dateKey, i), amount: amount });
  }
  return rows;
}

/** 分期的動作一律要有記帳權限（跟寫 expenses 同一條規則） */
function planForbidden_(caller, action) {
  if (!moduleOn_('plans')) return moduleOffDenied_('plans', action, INSTALLMENTS_SHEET, caller.line_id);
  return canUseSheet_(caller.user, 'expenses') ? null : featureForbidden_(caller, action, 'expenses');
}

/** expenses 整張讀進來，附列號。分期要用的欄位缺了就回 missing（請先跑「初始化」） */
function planExpenses_(ss) {
  var sheet = ss.getSheetByName('expenses');
  if (!sheet) return { error: 'sheet_not_found' };
  var headers = sheetHeaders_(sheet);
  var missing = ['id', DEL_FIELD, 'plan_id', 'plan_seq'].filter(function (h) { return headers.indexOf(h) === -1; });
  if (missing.length) return { error: 'columns_missing', missing: missing };
  var lastRow = sheet.getLastRow();
  var values = lastRow < 2 ? [] : sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  return {
    sheet: sheet, headers: headers,
    rows: values.map(function (line, i) {
      var rec = {};
      headers.forEach(function (h, c) { rec[h] = line[c]; });
      return { row: i + 2, record: rec };
    })
  };
}

function planLog_(status, input, result, detail, lineId) {
  try { logTransaction_('記帳', status, input, result, detail || '', '', lineId); } catch (err) {}
}

/**
 * planCreate → { success, plan_id, schedule } ／ dry_run → { success, dry_run, schedule }（什麼都不寫）
 *
 * 防連按兩次：整段包在鎖裡，而且原本那筆一旦轉過（已軟刪除、或帶著 plan_id）就拒絕——
 * 第二次請求排到鎖之後，看到的已經是轉過的那筆，不會再產生第二套。
 */
function planCreate_(caller, body) {
  var forbidden = planForbidden_(caller, 'planCreate');
  if (forbidden) return forbidden;

  var periods = Number(body.periods);
  if (!(periods >= 2 && periods <= PLAN_PERIODS_MAX && Math.floor(periods) === periods)) {
    return { error: 'invalid_periods', max: PLAN_PERIODS_MAX };
  }
  var down = body.down_payment === '' || body.down_payment == null ? 0 : Number(body.down_payment);
  var card = String(body.card == null ? '' : body.card).replace(/[\r\n\t]+/g, ' ').trim().slice(0, PLAN_CARD_MAX);
  var id = keyValue_(body.expense_id);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PLAN_LOCK_MS)) return { error: 'busy' };
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var ex = planExpenses_(ss);
    if (ex.error) return ex;
    var hit = null;
    ex.rows.some(function (r) { if (keyValue_(r.record.id) === id) { hit = r; return true; } return false; });
    if (!id || !hit || isTombstone_(hit.record)) return { error: 'expense_not_found' };
    var src = hit.record;
    if (String(src.type || '').trim() === 'income') return { error: 'not_an_expense' };
    if (keyValue_(src.plan_id) || keyValue_(src.plan_seq)) return { error: 'already_planned' };

    var total = Number(src.amount);
    if (!(total > 0)) return { error: 'invalid_amount' };
    if (!(isFinite(down) && down >= 0 && down < total)) return { error: 'invalid_down_payment' };
    var dateKey = keyValue_(src.expense_date);
    if (!parseDateKey_(dateKey)) return { error: 'invalid_date' };
    if (total - down < periods) return { error: 'amount_too_small' };   // 每期至少 1 元

    var schedule = planSchedule_(total, down, periods, dateKey);
    if (body.dry_run === true) return { success: true, dry_run: true, schedule: schedule };

    var now = new Date().toISOString();
    var planId = 'P' + Date.now();
    var base = Date.now();
    var rows = schedule.map(function (s, i) {
      var rec = {};
      ex.headers.forEach(function (h) { rec[h] = src[h] == null ? '' : src[h]; });
      rec.id = String(base + i);
      rec.expense_date = s.date;
      rec.amount = s.amount;
      rec.plan_id = planId;
      rec.plan_seq = s.seq;
      rec.created_at = now;
      rec[DEL_FIELD] = '';
      if ('board' in rec) rec.board = '';
      return ex.headers.map(function (h) { return rec[h]; });
    });

    ensureInstallmentsSheet_(ss).appendRow(INSTALLMENTS_HEADERS.map(function (h) {
      return ({ plan_id: planId, source_expense_id: id, total: total, down_payment: down || '', periods: periods,
        first_date: monthFirstAfter_(dateKey, 1), category: src.category, subcategory: src.subcategory,
        targets: src.targets, note: src.note, card: card, line_id: caller.line_id, status: 'active',
        created_at: now, ended_at: '', per_amount: Math.floor((total - down) / periods) })[h] ?? '';
    }));
    ex.sheet.getRange(ex.sheet.getLastRow() + 1, 1, rows.length, ex.headers.length).setValues(rows);
    // 原本那筆：軟刪除並記下 plan_id——planDelete 靠它找回來恢復
    setDeviceFields_(ex.sheet, ex.headers, hit.row, { del: 'TRUE', plan_id: planId });

    planLog_('成功', '轉成分期 ' + src.category + ' ' + total,
      '已建立 ' + planId + '：' + (down ? '頭期 ' + down + '＋' : '') + periods + ' 期',
      '原本那筆 id=' + id + ' 已軟刪除', caller.line_id);
    return { success: true, plan_id: planId, schedule: schedule };
  } finally {
    lock.releaseLock();
  }
}

/** 找計畫列。回 { sheet, headers, row, record } 或 { error } */
function findPlan_(ss, planId) {
  var sheet = ss.getSheetByName(INSTALLMENTS_SHEET);
  var id = keyValue_(planId);
  if (!sheet || !id) return { error: 'plan_not_found' };
  var headers = sheetHeaders_(sheet);
  var rows = findRowsByKey_(sheet, [headers.indexOf('plan_id') + 1], id);
  if (!rows.length) return { error: 'plan_not_found' };
  var values = sheet.getRange(rows[0], 1, 1, headers.length).getValues()[0];
  var record = {};
  headers.forEach(function (h, i) { record[h] = values[i]; });
  return { sheet: sheet, headers: headers, row: rows[0], record: record };
}

/** 計畫底下的各期（含頭期；不含原本那筆——它沒有 plan_seq） */
function planPeriods_(ex, planId) {
  return ex.rows.filter(function (r) {
    return keyValue_(r.record.plan_id) === planId && keyValue_(r.record.plan_seq);
  });
}

/**
 * planDelete（建錯了）：計畫 status=deleted；**所有期**軟刪除；原本那筆恢復（取消軟刪除、清掉 plan_id）。
 * 恢復之後它就是一筆普通的帳，可以重新轉一次。
 */
function planDelete_(caller, planId) {
  var forbidden = planForbidden_(caller, 'planDelete');
  if (forbidden) return forbidden;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PLAN_LOCK_MS)) return { error: 'busy' };
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var plan = findPlan_(ss, planId);
    if (plan.error) return plan;
    if (String(plan.record.status || '').trim() === 'deleted') return { error: 'plan_already_deleted' };
    var ex = planExpenses_(ss);
    if (ex.error) return ex;
    var id = keyValue_(planId);

    var periods = planPeriods_(ex, id);
    periods.forEach(function (r) { setDeviceFields_(ex.sheet, ex.headers, r.row, { del: 'TRUE' }); });
    var restored = 0;
    var srcId = keyValue_(plan.record.source_expense_id);
    ex.rows.forEach(function (r) {
      if (keyValue_(r.record.id) !== srcId || keyValue_(r.record.plan_seq)) return;
      setDeviceFields_(ex.sheet, ex.headers, r.row, { del: '', plan_id: '' });
      restored++;
    });
    setDeviceFields_(plan.sheet, plan.headers, plan.row, { status: 'deleted', ended_at: new Date().toISOString() });

    planLog_(restored ? '成功' : '失敗', '刪除分期 ' + id,
      '已刪除 ' + periods.length + ' 期' + (restored ? '，原本那筆已恢復' : '，⚠️ 找不到原本那筆，沒有恢復'),
      'source_expense_id=' + srcId, caller.line_id);
    return { success: true, deleted: periods.length, restored: restored };
  } finally {
    lock.releaseLock();
  }
}

/**
 * planEnd（不付了／提前還清）：計畫 status=ended；**日期在今天之後**的期數軟刪除，已到期的保留。
 * today 只給測試用（比照 completeRecurring）；平常走伺服器的今天。
 */
function planEnd_(caller, planId, today) {
  var forbidden = planForbidden_(caller, 'planEnd');
  if (forbidden) return forbidden;
  var todayKey = keyValue_(today) || keyValue_(new Date());
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PLAN_LOCK_MS)) return { error: 'busy' };
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var plan = findPlan_(ss, planId);
    if (plan.error) return plan;
    if (String(plan.record.status || '').trim() !== 'active') return { error: 'plan_not_active' };
    var ex = planExpenses_(ss);
    if (ex.error) return ex;
    var id = keyValue_(planId);

    var removed = 0, kept = 0;
    planPeriods_(ex, id).forEach(function (r) {
      if (isTombstone_(r.record)) return;
      if (keyValue_(r.record.expense_date) > todayKey) {
        setDeviceFields_(ex.sheet, ex.headers, r.row, { del: 'TRUE' });
        removed++;
      } else {
        kept++;
      }
    });
    setDeviceFields_(plan.sheet, plan.headers, plan.row, { status: 'ended', ended_at: new Date().toISOString() });
    planLog_('成功', '結束分期 ' + id, '刪除 ' + removed + ' 期未到期，保留 ' + kept + ' 期', '今天=' + todayKey, caller.line_id);
    return { success: true, removed: removed, kept: kept };
  } finally {
    lock.releaseLock();
  }
}


/* ========================================================================== */
/* ADR-018 E — 分期調整（ADR-013 D-8 保留方向 ① 啟用）                          */
/*                                                                            */
/* 以「今天」為界：已到期（expense_date ≤ 今天）的各期一個字都不動；未到期的軟刪除、 */
/* 依新的剩餘期數／每期金額重建。卡片單獨改也走這裡（剩餘期數留白＝不重建各期）。  */
/* 預覽（dry_run）與寫入共用 planAdjustPlan_：預覽說多少、存進去就是多少。        */
/* ========================================================================== */

/** 一個數字是不是「正整數期數」；空白回 null（＝沒填） */
function planPeriodsArg_(v) {
  if (v === '' || v == null) return null;
  var n = Number(v);
  return n >= 1 && n <= PLAN_PERIODS_MAX && Math.floor(n) === n ? n : NaN;
}

/**
 * 這個計畫的各期「應該」是多少（判斷手動改過用）。純函式。
 * 有 per_amount：除了最後一個編號，各期都該是 per_amount；最後一個編號是零頭，
 * 只要 ≥ per_amount 且多出來的不到期數就算正常（均分的零頭最多 periods−1 元）。
 * 沒有 per_amount（ADR-018 之前建的）：用原計畫反推 floor((總額−頭期)÷期數)。
 */
function planExpectedPer_(plan) {
  var per = Number(plan.per_amount);
  if (plan.per_amount !== '' && plan.per_amount != null && isFinite(per) && per > 0) return per;
  var total = Number(plan.total) || 0, down = Number(plan.down_payment) || 0, periods = Number(plan.periods) || 0;
  return periods > 0 ? Math.floor((total - down) / periods) : 0;
}

function planSeqNum_(seq) {
  var m = /^(\d+)\s*[\/／]/.exec(keyValue_(seq));
  return m ? Number(m[1]) : null;
}

/**
 * 調整計畫的純計算（E-2）。rows＝這個計畫還活著的各期 { date, amount, seq }；today＝YYYY-MM-DD。
 *  - 已到期（date ≤ today）保留；其餘是要被取代的「未到期」
 *  - perAmount 有填：每期都是它，剩餘＝perAmount × remaining（Neil 2026-10-13）
 *    沒填：原本未到期各期的實際金額加總，均分（取整、零頭放最後）
 *  - 新各期：today 的下個月起每月 1 號；plan_seq 接著已到期的最大編號
 *  - overwritten：未到期裡金額跟應付不同的期數（會被覆蓋，預覽要講）
 * 回 { error } 或 { schedule, remaining_total, paid, periods_total, per_amount, overwritten }
 */
function planAdjustPlan_(plan, rows, remaining, perAmount, today) {
  var kept = rows.filter(function (r) { return r.date <= today; });
  var future = rows.filter(function (r) { return r.date > today; });
  var paid = kept.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  var keptNums = kept.map(function (r) { return planSeqNum_(r.seq); }).filter(function (n) { return n !== null; });
  var lastKept = keptNums.length ? Math.max.apply(null, keptNums) : 0;

  var remainingTotal;
  if (perAmount !== null) {
    remainingTotal = Math.round(perAmount * remaining * 100) / 100;
  } else {
    remainingTotal = future.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
    if (!(remainingTotal > 0)) return { error: 'nothing_to_split' };
    if (remainingTotal < remaining) return { error: 'amount_too_small' };   // 每期至少 1 元
  }
  var each = perAmount !== null ? perAmount : Math.floor(remainingTotal / remaining);
  var periodsTotal = lastKept + remaining;
  var schedule = [];
  for (var i = 1; i <= remaining; i++) {
    var amount = i < remaining ? each : Math.round((remainingTotal - each * (remaining - 1)) * 100) / 100;
    schedule.push({ seq: (lastKept + i) + PLAN_SEQ_SEP + periodsTotal, date: monthFirstAfter_(today, i), amount: amount });
  }

  var expected = planExpectedPer_(plan);
  var futureNums = future.map(function (r) { return planSeqNum_(r.seq); }).filter(function (n) { return n !== null; });
  var lastFuture = futureNums.length ? Math.max.apply(null, futureNums) : null;
  var overwritten = future.filter(function (r) {
    var a = Number(r.amount);
    if (a === expected) return false;
    // 最後一期是零頭：比應付多、但多不到期數，算正常
    return !(planSeqNum_(r.seq) === lastFuture && a > expected && a - expected < Math.max(Number(plan.periods) || 0, futureNums.length));
  }).length;

  return { schedule: schedule, remaining_total: remainingTotal, paid: paid, periods_total: periodsTotal,
           per_amount: each, overwritten: overwritten, replaced: future.length };
}

/** 只有管理者或計畫建立者能調（還要有記帳權限） */
function planAdjustForbidden_(caller, plan) {
  var forbidden = planForbidden_(caller, 'planAdjust');
  if (forbidden) return forbidden;
  if (truthy_((caller.user || {}).is_admin) || keyValue_(plan.line_id) === caller.line_id) return null;
  planLog_('失敗', '調整分期 ' + keyValue_(plan.plan_id), '不是管理者也不是建立者，拒絕', '', caller.line_id);
  return { error: 'forbidden' };
}

/**
 * planAdjust → { success, ... }。body：plan_id、remaining_periods（留白＝只改卡片）、per_amount（留白＝均分）、
 * card（undefined＝不改）、dry_run、today（只給測試用，比照 planEnd）。
 * 重複送出同一份：新各期跟現在未到期的完全一樣（日期、金額、編號）而且卡片沒變 → unchanged，什麼都不寫。
 */
function planAdjust_(caller, body) {
  var todayKey = keyValue_(body.today) || keyValue_(new Date());
  var remaining = planPeriodsArg_(body.remaining_periods);
  if (remaining !== null && isNaN(remaining)) return { error: 'invalid_periods', max: PLAN_PERIODS_MAX };
  var perAmount = body.per_amount === '' || body.per_amount == null ? null : Number(body.per_amount);
  if (perAmount !== null && !(isFinite(perAmount) && perAmount >= 1)) return { error: 'invalid_per_amount' };
  var cardGiven = body.card !== undefined && body.card !== null;
  var card = cardGiven ? String(body.card).replace(/[\r\n\t]+/g, ' ').trim().slice(0, PLAN_CARD_MAX) : null;

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(PLAN_LOCK_MS)) return { error: 'busy' };
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var found = findPlan_(ss, body.plan_id);
    if (found.error) return found;
    var forbidden = planAdjustForbidden_(caller, found.record);
    if (forbidden) return forbidden;
    if (String(found.record.status || '').trim() !== 'active') return { error: 'plan_not_active' };
    var id = keyValue_(body.plan_id);
    var cardChanged = cardGiven && card !== String(found.record.card == null ? '' : found.record.card).trim();

    // 只改卡片：各期一列都不動
    if (remaining === null) {
      if (!cardGiven) return { error: 'invalid_periods', max: PLAN_PERIODS_MAX };
      if (body.dry_run === true) return { success: true, dry_run: true, card_only: true };
      if (cardChanged) {
        setDeviceFields_(found.sheet, found.headers, found.row, { card: card });
        planLog_('成功', '調整分期 ' + id, '卡片 → ' + (card || '（空白）'), '', caller.line_id);
      }
      return { success: true, card_only: true, unchanged: !cardChanged };
    }

    var ex = planExpenses_(ss);
    if (ex.error) return ex;
    var liveRows = planPeriods_(ex, id).filter(function (r) { return !isTombstone_(r.record); });
    var rows = liveRows.map(function (r) {
      return { date: keyValue_(r.record.expense_date), amount: r.record.amount, seq: keyValue_(r.record.plan_seq), row: r };
    });
    var calc = planAdjustPlan_(found.record, rows, remaining, perAmount, todayKey);
    if (calc.error) return calc;
    var out = { success: true, schedule: calc.schedule, remaining_total: calc.remaining_total, paid: calc.paid,
                overwritten: calc.overwritten, periods_total: calc.periods_total };
    if (body.dry_run === true) { out.dry_run = true; return out; }

    var future = rows.filter(function (r) { return r.date > todayKey; });
    var same = future.length === calc.schedule.length && calc.schedule.every(function (s, i) {
      var f = future[i];
      return f && f.date === s.date && Number(f.amount) === s.amount && f.seq === s.seq;
    });
    if (same && !cardChanged) { out.unchanged = true; return out; }

    // 各期的欄位從計畫的一列照抄（分類、細項、對象、備註、歸屬）；沒有活著的期就用原本那筆
    var template = liveRows.length ? liveRows[0].record : null;
    if (!template) {
      var srcId = keyValue_(found.record.source_expense_id);
      ex.rows.some(function (r) { if (keyValue_(r.record.id) === srcId) { template = r.record; return true; } return false; });
    }
    if (!template) return { error: 'expense_not_found' };

    future.forEach(function (f) { setDeviceFields_(ex.sheet, ex.headers, f.row.row, { del: 'TRUE' }); });
    var now = new Date().toISOString();
    var base = Date.now();
    var newRows = calc.schedule.map(function (s, i) {
      var rec = {};
      ex.headers.forEach(function (h) { rec[h] = template[h] == null ? '' : template[h]; });
      rec.id = String(base + i);
      rec.expense_date = s.date;
      rec.amount = s.amount;
      rec.plan_id = id;
      rec.plan_seq = s.seq;
      rec.created_at = now;
      rec[DEL_FIELD] = '';
      if ('board' in rec) rec.board = '';
      return ex.headers.map(function (h) { return rec[h]; });
    });
    ex.sheet.getRange(ex.sheet.getLastRow() + 1, 1, newRows.length, ex.headers.length).setValues(newRows);

    ensureColumnsOnSheet_(found.sheet, ['per_amount']);
    var patch = { total: Math.round((calc.paid + calc.remaining_total) * 100) / 100, periods: calc.periods_total,
                  per_amount: calc.per_amount };
    if (cardGiven) patch.card = card;
    setDeviceFields_(found.sheet, sheetHeaders_(found.sheet), found.row, patch);

    planLog_('成功', '調整分期 ' + id,
      '未到期 ' + future.length + ' 期 → ' + calc.schedule.length + ' 期，剩餘 ' + calc.remaining_total +
      (calc.overwritten ? '（覆蓋了 ' + calc.overwritten + ' 期手動改過的）' : ''),
      '今天=' + todayKey + '｜總額 ' + patch.total + '｜每期 ' + calc.per_amount + (cardGiven ? '｜卡片 ' + card : ''), caller.line_id);
    out.deleted = future.length;
    out.created = calc.schedule.length;
    return out;
  } finally {
    lock.releaseLock();
  }
}


/* ========================================================================== */
/* 首頁「系統設定」卡片（管理員，2026-10-06 Neil 要求）                          */
/*                                                                            */
/* line_groups、_expense_config、installments、_guide 原本只能在 Sheet 上看、改。 */
/* 這一段讓管理員在 App 首頁就能看、能改（比照「成員與權限」：改動即時寫回）。     */
/* ADR-013 D-16 把「管理員分頁」排在第 2 輪：這是提前做的功能面，版面之後重設計。  */
/*                                                                            */
/* 一律只有管理者能用；每一筆改動都寫 logs（source「設定」）。                    */
/* PWA 的一般 read／upsert 仍然碰不到這幾張表（NO_PWA_READ／NO_PWA_WRITE 不變）： */
/* 只有這幾個驗過欄位與值的 action 改得動，改名、刪列這類會讓舊資料對不上的動作沒有開。 */
/* ========================================================================== */

var SETTINGS_LOG_SOURCE = '設定';
var GROUP_SET_FIELDS = ['is_active', 'cmd_expense', 'cmd_tasks', 'cmd_query', 'notify_due', 'notify_gmail', 'cmd_clips', 'notify_clips', 'cmd_memo'];
var CONFIG_SET_FIELDS = ['is_active', 'color', 'targets', 'aliases', 'sort'];
var CONFIG_KINDS = ['category', 'sub', 'target'];
var CONFIG_NAME_MAX = 20;

function adminForbidden_(caller, action) {
  if (truthy_((caller.user || {}).is_admin)) return null;
  try { logTransaction_(SETTINGS_LOG_SOURCE, '失敗', action, '只有管理者可以改系統設定', '', '', caller.line_id); } catch (err) {}
  return { error: 'forbidden' };
}

function settingsLog_(caller, input, result, detail) {
  try { logTransaction_(SETTINGS_LOG_SOURCE, '成功', input, result, detail || '', '', caller.line_id); } catch (err) {}
}

/** Sheet 的值送前端：日期換成字串，null 換成空字串 */
function plainRecord_(rec, headers) {
  var o = {};
  headers.forEach(function (h) {
    var v = rec[h];
    o[h] = v instanceof Date ? v.toISOString() : (v == null ? '' : v);
  });
  return o;
}

/**
 * adminView：what = groups／config／guide。（分期計畫前端早就有了——boot 帶回來的 installments）
 * config 回原始列（含停用的，才能重新啟用）＋自檢 warnings。
 */
function adminView_(caller, what) {
  var forbidden = adminForbidden_(caller, 'adminView ' + what);
  if (forbidden) return forbidden;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (what === 'groups') {
    var all = readLineGroups_();
    if (!all.ok) return { error: 'read_failed', message: all.error };
    // memo：群組「幫我記」的綁定狀態（NL-1216-GROUP-MEMO）。App 依它決定按鈕能不能按；真正擋人的是 groupSet_
    return { success: true, rows: all.rows.map(function (r) { return plainRecord_(r.record, LINE_GROUPS_HEADERS); }),
             memo: typeof groupMemoView_ === 'function' ? groupMemoView_(caller, all) : null };
  }
  if (what === 'config') {
    var cfg = configRows_(ss);
    var parsed = readExpenseConfig_(ss);
    return { success: true, rows: cfg.rows.map(function (r) { return plainRecord_(r.record, EXPENSE_CONFIG_HEADERS); }),
             warnings: parsed.warnings || [], ok: !!parsed.ok };
  }
  if (what === 'guide') {
    return { success: true, headers: GUIDE_HEADERS, rows: guideRows_(ss, {}) };
  }
  return { error: 'unknown_view' };
}

/** 群組的啟用與指令開關。只收 GROUP_SET_FIELDS、只收真假值 */
function groupSet_(caller, groupId, field, value) {
  var forbidden = adminForbidden_(caller, 'groupSet');
  if (forbidden) return forbidden;
  if (GROUP_SET_FIELDS.indexOf(field) === -1) return { error: 'invalid_field' };
  var id = String(groupId == null ? '' : groupId).trim();
  var all = readLineGroups_();
  if (!all.ok) return { error: 'read_failed', message: all.error };
  var hit = findGroup_(all, id);
  if (!id || !hit) return { error: 'group_not_found' };
  var v = value === true ? 'TRUE' : '';
  var headers = all.headers;
  // 群組「幫我記」＝本人綁定（line-router.gs）。那個檔不在就不能改（fail-closed）
  if (field === 'cmd_memo') return typeof groupMemoSet_ === 'function' ? groupMemoSet_(caller, all, hit, id, !!v) : { error: 'memo_unavailable' };
  setDeviceFields_(all.sheet, headers, hit.row, (function () {
    var p = { updated_at: new Date().toISOString() }; p[field] = v; return p;
  })());
  invalidateLineGroupsCache_();          // LINE 的三道門立刻看到新設定，不等快取過期
  settingsLog_(caller, 'groupSet ' + (hit.record.name || id), field + ' → ' + (v ? '開' : '關'), 'group_id=' + id);
  return { success: true, group_id: id, field: field, value: v };
}

/** _expense_config 整張讀進來（附列號）；分頁不存在就建表寫初版，跟 expenseConfig_ 同一條規則 */
function configRows_(ss) {
  var sheet = ss.getSheetByName(EXPENSE_CONFIG_SHEET) || ensureExpenseConfigSheet_(ss);
  var headers = sheetHeaders_(sheet);
  var lastRow = sheet.getLastRow();
  var values = lastRow < 2 ? [] : sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  var rows = [];
  values.forEach(function (line, i) {
    var rec = {};
    headers.forEach(function (h, c) { rec[h] = line[c]; });
    if (String(rec.name == null ? '' : rec.name).trim()) rows.push({ row: i + 2, record: rec });
  });
  return { sheet: sheet, headers: headers, rows: rows };
}

/** 一列的身分：kind＋name，對象（target）還要加群組——不同群組可以有同名的對象 */
function configKeyOf_(rec) {
  var kind = String(rec.kind == null ? '' : rec.kind).trim().toLowerCase();
  return kind + '|' + String(rec.name == null ? '' : rec.name).trim() + '|' +
    (kind === 'target' ? String(rec.parent == null ? '' : rec.parent).trim() : '');
}

/**
 * 改完設定：用手上（已套用改動）的列直接算出新設定，**放進快取**並回傳最新的列與自檢——
 * 不再整張重讀一次，App 也不必再發一個請求抓清單（2026-10-06 效能調整）。
 * 新設定不能用（沒有任何啟用中的大類）時改成清快取，讓下一次讀取走 fail-safe 那條路。
 */
function configCommit_(cfg) {
  var records = cfg.rows.map(function (r) { return r.record; });
  var parsed = parseExpenseConfig_(records);
  var cache = scriptCache_();
  if (parsed.ok && cache) {
    try {
      cache.put(EXPENSE_CONFIG_CACHE_KEY, JSON.stringify({ source: 'sheet', categories: parsed.categories, warnings: parsed.warnings }),
        EXPENSE_CONFIG_CACHE_TTL);
    } catch (err) { invalidateExpenseConfigCache_(); }
  } else {
    invalidateExpenseConfigCache_();
  }
  return { success: true, warnings: parsed.warnings || [], ok: !!parsed.ok,
           rows: cfg.rows.map(function (r) { return plainRecord_(r.record, EXPENSE_CONFIG_HEADERS); }) };
}

/**
 * configSet：改一格。key = { kind, name, parent }。
 * 沒有開放改 name／kind／parent：改名要「新增＋停用舊的」，不然舊帳存的名字就對不上了（D-3）。
 */
function configSet_(caller, key, field, value) {
  var forbidden = adminForbidden_(caller, 'configSet');
  if (forbidden) return forbidden;
  if (CONFIG_SET_FIELDS.indexOf(field) === -1) return { error: 'invalid_field' };
  var v;
  if (field === 'is_active') {
    v = value === true ? 'TRUE' : 'FALSE';              // 明寫 FALSE：空白在這張表是「啟用」
  } else if (field === 'color') {
    v = String(value == null ? '' : value).trim().toLowerCase();
    if (v && EXPENSE_COLOR_SLOTS.indexOf(v) === -1) return { error: 'invalid_color' };
  } else if (field === 'sort') {
    v = value === '' || value == null ? '' : Number(value);
    if (v !== '' && !isFinite(v)) return { error: 'invalid_sort' };
  } else {
    v = String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var cfg = configRows_(ss);
  var want = configKeyOf_(key || {});
  var hit = null;
  cfg.rows.some(function (r) { if (configKeyOf_(r.record) === want) { hit = r; return true; } return false; });
  if (!hit) return { error: 'config_not_found' };
  if (field !== 'is_active' && field !== 'sort' && String(hit.record.kind).trim() !== 'category') {
    return { error: 'invalid_field' };                   // 顏色、對象群組、別名只對大類有意義
  }
  var patch = {};
  patch[field] = v;
  setDeviceFields_(cfg.sheet, cfg.headers, hit.row, patch);
  hit.record[field] = v;
  settingsLog_(caller, 'configSet ' + hit.record.kind + ' ' + hit.record.name, field + ' → ' + (v === '' ? '（空白）' : v));
  return configCommit_(cfg);
}

/**
 * configAdd：新增一個大類／細項／對象（改名也是走這條：新增新的，再把舊的停用）。
 * 擋重複（細項名稱全表唯一、大類唯一、對象在同一個群組裡唯一）與掛錯地方的細項。
 */
function configAdd_(caller, record) {
  var forbidden = adminForbidden_(caller, 'configAdd');
  if (forbidden) return forbidden;
  var r = record || {};
  var kind = String(r.kind == null ? '' : r.kind).trim().toLowerCase();
  var name = String(r.name == null ? '' : r.name).replace(/[\r\n\t,，、]+/g, ' ').trim();
  var parent = String(r.parent == null ? '' : r.parent).trim();
  if (CONFIG_KINDS.indexOf(kind) === -1) return { error: 'invalid_kind' };
  if (!name || name.length > CONFIG_NAME_MAX || name.indexOf('/') !== -1) return { error: 'invalid_name' };

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var cfg = configRows_(ss);
  var recs = cfg.rows.map(function (x) { return x.record; });
  var named = function (k, n) {
    return recs.filter(function (x) { return String(x.kind).trim().toLowerCase() === k && String(x.name).trim() === n; });
  };
  if (kind === 'category' && named('category', name).length) return { error: 'duplicate_name' };
  if (kind === 'sub') {
    if (!named('category', parent).length) return { error: 'parent_not_found' };
    if (named('sub', name).length || named('category', name).length) return { error: 'duplicate_name' };
  }
  if (kind === 'target') {
    if (!parent) return { error: 'parent_required' };
    if (named('target', name).some(function (x) { return String(x.parent).trim() === parent; })) return { error: 'duplicate_name' };
  }
  var color = String(r.color == null ? '' : r.color).trim().toLowerCase();
  if (kind === 'category' && color && EXPENSE_COLOR_SLOTS.indexOf(color) === -1) return { error: 'invalid_color' };

  var sort = 0;
  recs.forEach(function (x) {
    var n = Number(x.sort);
    if (String(x.kind).trim().toLowerCase() === kind && isFinite(n) && n > sort) sort = n;
  });
  var row = { kind: kind, name: name, parent: kind === 'category' ? '' : parent,
              targets: kind === 'category' ? String(r.targets == null ? '' : r.targets).trim() : '',
              aliases: '', color: kind === 'category' ? color : '', sort: sort + 10, is_active: '' };
  cfg.sheet.appendRow(cfg.headers.map(function (h) { return row[h] == null ? '' : row[h]; }));
  cfg.rows.push({ row: cfg.sheet.getLastRow(), record: row });
  settingsLog_(caller, 'configAdd ' + kind + ' ' + name, '已新增' + (row.parent ? '（' + row.parent + '）' : ''));
  return configCommit_(cfg);
}


/* ========================================================================== */
/* ADR-014 D-19 — 管理員手動推播到群組（交棒票 T9）                               */
/*                                                                            */
/* pushPreview：回要送的文字、群組人數（＝這次會用掉幾則）、本月額度與已用量。     */
/* pushSend   ：真的推，寫 logs（來源「推播」）。performance 由 trigger 照常記。    */
/* 內容一律由**後端**組（不信任前端送來的文字）；自訂文字限長度。                  */
/* 記帳類內容不提供（含金額）。快到期清單只列「在這個群組交代的」或釘在白板上的任務  */
/* ——私人的卡費提醒不會因為管理員按一下就曝光給家人（D-17 的同一個原則）。          */
/* ========================================================================== */

var PUSH_LOG_SOURCE = '推播';
var PUSH_KINDS = { board: '白板摘要', due: '快到期清單', custom: '自訂文字' };
var PUSH_CUSTOM_MAX = 500;
var PUSH_DUE_BUCKETS = { overdue: true, d1: true, d3: true, d5: true };
var LINE_API_BASE = 'https://api.line.me/v2/bot';

function pushForbidden_(caller, action) {
  if (truthy_((caller.user || {}).is_admin)) return null;
  try { logTransaction_(PUSH_LOG_SOURCE, '失敗', action, '只有管理者可以推播', '', '', caller.line_id); } catch (err) {}
  return { error: 'forbidden' };
}

/** 能推的群組：is_active 且 left_at 空白 */
function pushTargetGroup_(groupId) {
  var id = String(groupId == null ? '' : groupId).trim();
  var all = readLineGroups_();
  if (!all.ok) return { error: 'read_failed' };
  var hit = id ? findGroup_(all, id) : null;
  if (!hit) return { error: 'group_not_found' };
  if (!truthy_(hit.record.is_active) || keyValue_(hit.record.left_at)) return { error: 'group_inactive' };
  return { id: id, name: String(hit.record.name || '').trim() };
}

/** 要送的文字。kind 不認得、內容是空的都回 { error } */
function pushText_(kind, groupId, custom, todayKey) {
  if (!PUSH_KINDS[kind]) return { error: 'invalid_kind' };
  if (kind === 'custom') {
    var t = String(custom == null ? '' : custom).trim();
    if (!t) return { error: 'empty' };
    if (t.length > PUSH_CUSTOM_MAX) return { error: 'too_long', max: PUSH_CUSTOM_MAX };
    return { text: t };
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var open = function (name) { var r = sheetRecords_(ss, name, {}); return r.error ? [] : r.rows.filter(function (x) { return !isTombstone_(x); }); };
  var tasks = open(TASKS_SHEET).filter(function (t) { return !truthy_(t.is_completed); });
  var boardOn = moduleOn_('board');
  if (kind === 'board') {
    if (!boardOn) return { error: 'module_off', module: 'board' };
    var items = tasks.filter(function (t) { return truthy_(t.board); }).map(function (t) { return '☑️ ' + t.text; })
      .concat(open('notes').filter(function (n) { return truthy_(n.board); }).map(function (n) { return '📎 ' + n.text; }));
    if (!items.length) return { error: 'nothing_to_send' };
    return { text: '📌 白板（' + items.length + ' 項）\n' + items.join('\n') };
  }
  var today = todayKeyFrom_(todayKey);
  var due = tasks.filter(function (t) {
    return PUSH_DUE_BUCKETS[dueBucket_(t.due_date, today)] && (keyValue_(t.origin_chat) === groupId || (boardOn && truthy_(t.board))) &&
      (!isReminder_(t) || moduleOn_('reminders'));
  }).sort(function (a, b) { return keyValue_(a.due_date) < keyValue_(b.due_date) ? -1 : 1; });
  if (!due.length) return { error: 'nothing_to_send' };
  return { text: '⏰ 快到期（' + due.length + ' 項）\n' + due.map(function (t) {
    var d = daysUntil_(t.due_date, today);
    return '• ' + keyValue_(t.due_date) + ' ' + t.text + '（' + (d < 0 ? '逾期 ' + (-d) + ' 天' : d === 0 ? '今天' : '還剩 ' + d + ' 天') + '）';
  }).join('\n') };
}

/** GET LINE API → 物件；失敗回 null（額度查不到不擋推送） */
function lineGetJson_(path) {
  var token = lineToken_();
  if (!token) return null;
  try {
    var res = callApi_('line_api', LINE_API_BASE + path, { method: 'get', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    return JSON.parse(res.getContentText());
  } catch (err) {
    console.log('LINE API 失敗 ' + path + '：' + err);
    return null;
  }
}

/** 推到群組依人數計則：人數＝這次會用掉幾則（多人聊天室走 room 端點） */
function pushCostOf_(groupId) {
  var kind = groupId.charAt(0) === 'R' ? 'room' : 'group';
  var r = lineGetJson_('/' + kind + '/' + encodeURIComponent(groupId) + '/members/count');
  return r && typeof r.count === 'number' ? r.count : null;
}

function pushQuota_() {
  var q = lineGetJson_('/message/quota');
  var c = lineGetJson_('/message/quota/consumption');
  if (!q || !c) return null;
  return { limit: q.type === 'limited' ? q.value : null, used: typeof c.totalUsage === 'number' ? c.totalUsage : null };
}

function pushPreview_(caller, body) {
  var forbidden = pushForbidden_(caller, 'pushPreview');
  if (forbidden) return forbidden;
  var g = pushTargetGroup_(body.group_id);
  if (g.error) return g;
  var t = pushText_(body.kind, g.id, body.text, body.today);
  if (t.error) return t;
  return { success: true, text: t.text, group: g, cost: pushCostOf_(g.id), quota: pushQuota_() };
}

function pushSend_(caller, body) {
  var forbidden = pushForbidden_(caller, 'pushSend');
  if (forbidden) return forbidden;
  var g = pushTargetGroup_(body.group_id);
  if (g.error) return g;
  var t = pushText_(body.kind, g.id, body.text, body.today);
  if (t.error) return t;
  var r = linePush_(g.id, t.text);
  var label = PUSH_KINDS[body.kind] + '→' + (g.name || g.id);
  if (!r.ok) {
    logTransaction_(PUSH_LOG_SOURCE, '失敗', label, '推播失敗', 'code=' + r.code + '｜' + r.reason, '', caller.line_id);
    return { error: 'push_failed', code: r.code, reason: r.reason };
  }
  logTransaction_(PUSH_LOG_SOURCE, '成功', label, '已推送（' + t.text.length + ' 字）', 'group_id=' + g.id, '', caller.line_id);
  return { success: true };
}

/* ========================================================================== */
/**
 * reviews 重複列清理（2026-10-08 小票 #6）——併在「初始化」裡跑（initSteps_），也可在編輯器單獨執行。
 *
 * 來源：keyValue_ 修好之前，review_date 讀回來是 Date、前端送字串，鍵對不上就一直 append，
 * 留下「同一天好幾列、其中幾列沒有 line_id」的殘骸。之後的 upsert 只會清掉**鍵相同**
 * 的重複，沒有 line_id 的那幾列永遠沒人碰得到，所以要一次性清。
 *
 * 規則（寧可少刪，不可多刪）：
 *  - 只看 del 沒打勾的列；已標刪除的交給封存
 *  - 同一天、同一個人的多列 → 留內容最多的那列
 *  - 同一天沒有 line_id 的列 → 只有當天**恰好一個人**有寫時，才併進那個人的列；
 *    當天沒人有 line_id、或有兩個以上的人，就不知道是誰的，原樣留著（記進結果）
 *  - 「併」的意思是：留下來的那列某格是空的，而被刪的那列有值，就把值補過去——不丟字
 *  - 動手前先把整張表複製到 _reviews_backup_日期時間 分頁
 *
 * dedupeReviewsPreview() 只算不動（編輯器用）。可重複執行：沒有重複時一列都不動、也不建備份分頁。
 * 找沒人在寫日誌的時候跑：PWA／LINE 的寫入不拿這把鎖，執行那幾秒剛好改到重複的那天，會被合併結果蓋掉。
 * 確認清理結果沒問題之後，備份分頁可以手動刪掉。
 */
var REVIEWS_DEDUPE_META = { review_date: 1, line_id: 1, del: 1, archive: 1, updated_at: 1 };
/** 備份分頁的前綴。裡面是全家的日誌，PWA 讀寫都擋（不受 feat_review 管，所以要另外擋） */
var REVIEWS_BACKUP_PREFIX = '_reviews_backup_';
function isBackupSheet_(name) { return String(name || '').indexOf(REVIEWS_BACKUP_PREFIX) === 0; }

function dedupeReviewsPreview() {
  return dedupeReviews_(true);
}

function dedupeReviews() {
  return dedupeReviews_(false);
}

function dedupeReviews_(dryRun) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(ARCHIVE_LOCK_MS)) {
    console.log('❌ 另一個寫入正在進行，請稍後再跑');
    return { error: 'lock' };
  }
  try {
    return dedupeReviewsRun_(dryRun);
  } finally {
    lock.releaseLock();
  }
}

/** 本體，不拿鎖：呼叫端負責（編輯器入口拿自己的鎖；「初始化」已經拿著同一把 ScriptLock） */
function dedupeReviewsRun_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('reviews');
  if (!sheet) { console.log('❌ 找不到 reviews 分頁'); return { error: 'sheet_not_found' }; }
  var values = sheet.getDataRange().getValues();
  var headers = values[0] || [];
  var col = {};
  headers.forEach(function (h, i) { col[String(h).trim()] = i; });
  if (col.review_date == null || col.line_id == null) {
    console.log('❌ reviews 缺 review_date 或 line_id 欄');
    return { error: 'missing_columns' };
  }

  var filled = function (row) {
    var n = 0;
    headers.forEach(function (h, i) { if (!REVIEWS_DEDUPE_META[String(h).trim()] && keyValue_(row[i]) !== '') n++; });
    return n;
  };

  // 依日期分組（只收沒標刪除的列）。r 是 values 的索引，列號 = r + 1
  var byDate = {};
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    if (col.del != null && truthy_(row[col.del])) continue;
    var date = keyValue_(row[col.review_date]);
    if (!date) continue;
    (byDate[date] = byDate[date] || []).push(r);
  }

  var keep = {};      // 留下來那列的索引 → 合併後的整列
  var drop = [];      // 要刪的索引
  var ambiguous = []; // 不知道是誰的、原樣留著的日期
  Object.keys(byDate).forEach(function (date) {
    var rows = byDate[date];
    var people = {};
    var orphans = [];
    rows.forEach(function (i) {
      var who = keyValue_(values[i][col.line_id]);
      if (who) (people[who] = people[who] || []).push(i); else orphans.push(i);
    });
    var ids = Object.keys(people);
    // 沒 line_id 的列：當天恰好一個人才知道是誰的
    if (orphans.length) {
      if (ids.length === 1) people[ids[0]] = people[ids[0]].concat(orphans);
      else if (orphans.length > 1 || ids.length > 1) ambiguous.push(date);
    }
    ids.forEach(function (who) {
      var group = people[who];
      if (group.length < 2) return;
      // 留有 line_id 且內容最多的；同分留上面那列（較早寫的位置）
      var best = group.filter(function (i) { return keyValue_(values[i][col.line_id]); })
        .sort(function (a, b) { return filled(values[b]) - filled(values[a]) || a - b; })[0];
      var merged = values[best].slice();
      group.forEach(function (i) {
        if (i === best) return;
        headers.forEach(function (h, c) {
          if (REVIEWS_DEDUPE_META[String(h).trim()]) return;
          if (keyValue_(merged[c]) === '' && keyValue_(values[i][c]) !== '') merged[c] = values[i][c];
        });
        drop.push(i);
      });
      keep[best] = merged;
    });
  });

  var result = { dry_run: dryRun, rows: values.length - 1, deleted: drop.length, merged_into: Object.keys(keep).length, ambiguous_dates: ambiguous };
  console.log((dryRun ? '🔍 預覽：' : '') + 'reviews 共 ' + result.rows + ' 列，要刪 ' + drop.length +
    ' 列重複，併進 ' + result.merged_into + ' 列' +
    (ambiguous.length ? '；看不出是誰的、原樣留著：' + ambiguous.join(', ') : ''));
  if (dryRun || !drop.length) return result;

  // 先備份整張表，備份失敗就整個不動
  // 名稱帶到秒；同名分頁已存在就停（重跑時不能把上一份備份蓋成半新半舊）
  var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd_HHmmss');
  var backupName = REVIEWS_BACKUP_PREFIX + stamp;
  if (ss.getSheetByName(backupName)) {
    console.log('❌ 備份分頁「' + backupName + '」已存在，這次不動。隔幾秒再跑');
    return { error: 'backup_exists', backup: backupName };
  }
  var backup = ss.insertSheet(backupName);
  backup.getRange(1, 1, values.length, headers.length).setValues(values);
  result.backup = backupName;

  Object.keys(keep).forEach(function (i) {
    sheet.getRange(Number(i) + 1, 1, 1, headers.length).setValues([keep[i]]);
  });
  drop.sort(function (a, b) { return b - a; }).forEach(function (i) { sheet.deleteRow(i + 1); });

  logTransaction_('admin', '成功', 'dedupeReviews', '刪除重複 ' + drop.length + ' 列',
    '備份分頁 ' + backupName + (ambiguous.length ? '；原樣留著：' + ambiguous.join(', ') : ''), '', '');
  console.log('✅ 已備份到「' + backupName + '」，刪除 ' + drop.length + ' 列');
  return result;
}
