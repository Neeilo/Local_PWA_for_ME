/**
 * Gmail 控制員（ADR-016）。
 *
 * 每天 7 點、16 點 runGmailController 依 gmail_rules 掃最近 3 天的信 → Gmail 貼標籤 →
 * 帳單 PDF 原封不動存 Drive → 規則有解析器就抓金額／截止日 → 寫 gmail_log（一封一列）→
 * 「掃一遍」依規則決定留下／封存（ADR-026：預設預演，只記不動；管理員親手開正式封存）→
 * 推一則處理結果彙報到開了 notify_gmail 的群組。不標已讀、不刪除、不動星號、不呼叫 Gemini。
 * 各家銀行的解析器（GMAIL_PARSERS）等 Neil 的樣本信（PR-B3）。
 *
 * 去重以 gmail_log.msg_id 為準，**不靠標籤**：GmailApp 的標籤是貼在整串對話上的，同主旨的
 * eTag 通知會被 Gmail 歸成同一串——查詢若排除「已處理」標籤，第一封之後的新信永遠查不到。
 * 標籤（規則的 label＋NeilOS/已處理）只是讓 Neil 在 Gmail 裡看得出來。
 *
 * 規則表由「初始化」建（Neil 2026-10-12：建表一律走初始化），探針 probeGmail() 在編輯器
 * 手動執行、只讀，用來在規則上線前確認沒有漏抓／誤抓。
 *
 * 用 GmailApp＋DriveApp（Gmail 進階服務已從 manifest 拿掉）。第一次要由部署者在編輯器執行
 * authorizeGmailController 同意權限：GmailApp 沒有只讀可選、DriveApp 會要求整個雲端硬碟。
 */

/** 欄位見 ADR-016 交棒 T1。PWA 一般讀寫碰不到這張表（Code.gs 的 NO_PWA_READ／NO_PWA_WRITE） */
var GMAIL_RULES_HEADERS = ['rule_id', 'is_active', 'source_name', 'mail_type', 'bill_category', 'from', 'subject_kw',
                           'label', 'save_attachment', 'notify', 'parser', 'note', 'inbox_action', 'bucket'];
/** 信種（D-2）：信用卡帳單、eTag、電子報 */
var GMAIL_MAIL_TYPES = ['bill', 'etag', 'newsletter'];

/**
 * ADR-026：每條規則決定「留在收件匣／封存」與「歸哪一組」。只往右邊加欄（1.0 不讀這兩欄）。
 * inbox_action 空白或不認得＝keep＋警告；bucket 空白＝依信種推（bill→pay、etag→fyi、newsletter→news）
 */
var GMAIL_INBOX_ACTIONS = ['keep', 'archive'];
var GMAIL_BUCKETS = ['pay', 'fyi', 'news'];
var GMAIL_BUCKET_BY_TYPE = { bill: 'pay', etag: 'fyi', newsletter: 'news' };
var GMAIL_BUCKET_LABEL = { pay: '🧾 要付錢的', fyi: '📄 知道就好', news: '📰 電子報' };
/**
 * 「初始化」只填空白格的對照表（ADR-026 交棒 §1）。表外的規則（含 Neil 之後新增的）→ 依信種推＋keep。
 * 區間含頭尾
 */
var GMAIL_RULE_INIT = [
  { ranges: [[10010, 10017], [10040, 10042]], bucket: 'pay', inbox_action: 'keep' },
  { ranges: [[10001, 10001], [10020, 10020], [10030, 10038]], bucket: 'fyi', inbox_action: 'archive' },
  { ranges: [[10050, 10054]], bucket: 'news', inbox_action: 'archive' }
];

/** GmailApp 要的是完整的 Gmail 權限（沒有只讀可選） */
var GMAIL_SCOPE = 'https://mail.google.com/';

var GMAIL_PROBE_DAYS = 30;
/** GmailApp.search 一次最多回 500 個對話串；到頂就標「以上」 */
var GMAIL_PROBE_MAX = 500;
var GMAIL_PROBE_SAMPLES = 3;

/* ========================================================================== */
/* 規則                                                                        */
/* ========================================================================== */

/**
 * 一條規則的 Gmail 查詢條件。寄件者與主旨關鍵字照 Neil 填的原樣放進括號，
 * 所以可以寫 Gmail 的語法（例如 `a@x.com OR b@x.com`、`帳單 -廣告`）。
 * 兩個都空回 ''：那等於撈整個信箱，呼叫端不能查。
 */
function gmailRuleQuery_(rule, days) {
  var base = gmailRuleBaseQuery_(rule);
  return base ? base + ' newer_than:' + days + 'd' : '';
}

/** 寄件者＋主旨關鍵字（不含時間條件）。兩個都空回 ''（＝整個信箱，呼叫端不能查） */
function gmailRuleBaseQuery_(rule) {
  var from = String(rule.from == null ? '' : rule.from).trim();
  var kw = String(rule.subject_kw == null ? '' : rule.subject_kw).trim();
  if (!from && !kw) return '';
  var parts = [];
  if (from) parts.push('from:(' + from + ')');
  if (kw) parts.push('subject:(' + kw + ')');
  return parts.join(' ');
}

/**
 * 全部歷史的一個時間窗 [lo, hi)（毫秒）。Gmail 的 after:／before: 收 Unix 秒；兩端各多留 1 秒
 * （邊界含不含由程式逐封比 getDate() 決定，查詢只會多、不會少）。lo＝0 表示沒有下限（不加 after:）。
 * 規則條件全空一樣回 ''——全部歷史也不能退化成全信箱搜尋
 */
function gmailRuleRangeQuery_(rule, lo, hi) {
  var base = gmailRuleBaseQuery_(rule);
  if (!base) return '';
  var parts = [base];
  if (lo > 0) parts.push('after:' + (Math.floor(lo / 1000) - 1));
  parts.push('before:' + (Math.ceil(hi / 1000) + 1));
  return parts.join(' ');
}

/**
 * 一封信的主旨符不符合規則的 subject_kw（全部歷史逐封確認用）。
 * Gmail 搜尋是「串裡有一封符合就回整串」：同一串裡可能有同寄件者、主旨不符的信，不能跟著處理。
 * subject_kw 照原樣放進 Gmail 的 subject:(…)。這裡**不是**完整的 Gmail 搜尋語法，只認下面這個子集，
 * 認得的部分照 Gmail 的語意比；看不懂的一律不放行（gmailSubjectParse_ 回 ok:false，全部歷史整條規則不跑）：
 *   - 空白分隔＝都要有（AND，大寫 AND 可寫可不寫）；`a OR b`／`a | b`／`{a b}`＝其一即可
 *   - `-詞`／`-(…)`／`-"片語"`＝不能有（跟「要有」用同一套比對）；"片語"＝這幾個詞要依序相連；`( … )` 分組
 *   - 正規化：NFKC（全形轉半形）、不分大小寫；字母數字以外的符號（標點、【】、#、- 等）當分隔，跟 Gmail 一樣
 *   - **英文／數字（含其他拼音文字）用詞界比**：`bill` 只認獨立的 bill，不認 Billing、ebill、bill2；`11` 不認 2011
 *   - **中日韓文字沒有分詞，用「連續出現」比**：`帳單` 認「電子帳單」也認「帳單分期」。可保證的範圍只到「這串字連續出現」，
 *     Gmail 自己的中文斷詞可能比這更嚴或更寬；Gmail 已先用同一個條件篩過整串，所以只影響同一串裡的其他信
 * 不認得（ok:false）：括號、大括號、引號沒配對；空分組 `()`／`{}`／`""`；OR／AND 放在開頭、結尾或連著寫；
 *   `-` 後面空白或連兩個；含 `:`（subject:、from: 這類運算子）、`*`、`~`、`+詞`、AROUND；整個詞沒有任何字母數字
 */
var GMAIL_SUBJECT_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
var GMAIL_SUBJECT_ALNUM_RE = /[\p{L}\p{N}]/u;
/** 主旨／關鍵字正規化：NFKC、小寫、符號當分隔、連續空白一格 */
function gmailSubjectNormalize_(s) {
  var t = String(s == null ? '' : s);
  try { t = t.normalize('NFKC'); } catch (err) {}
  return t.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}
/** 拼音文字的字母數字（詞界用）：字母數字、但不是中日韓文字 */
function gmailSubjectWordChar_(ch) {
  return !!ch && GMAIL_SUBJECT_ALNUM_RE.test(ch) && !GMAIL_SUBJECT_CJK_RE.test(ch);
}
/** term（已正規化）在 subject（已正規化）裡有沒有出現；兩端是拼音字母數字時要落在詞界上 */
function gmailSubjectHas_(subject, term) {
  if (!term) return false;
  var chars = Array.from(term);
  var needStart = gmailSubjectWordChar_(chars[0]), needEnd = gmailSubjectWordChar_(chars[chars.length - 1]);
  for (var at = subject.indexOf(term); at !== -1; at = subject.indexOf(term, at + 1)) {
    var before = Array.from(subject.slice(0, at)).pop();
    var after = Array.from(subject.slice(at + term.length))[0];
    if (needStart && gmailSubjectWordChar_(before)) continue;
    if (needEnd && gmailSubjectWordChar_(after)) continue;
    return true;
  }
  return false;
}
/**
 * 把 subject_kw 解析成樹：{ ok:true, node } 或 { ok:false, why }。留白＝{ ok:true, node:null }（只靠寄件者）。
 * node：{ t:'term', v }｜{ t:'not', x }｜{ t:'and', xs }｜{ t:'or', xs }
 */
function gmailSubjectParse_(kwExpr) {
  var src = String(kwExpr == null ? '' : kwExpr).trim();
  if (!src) return { ok: true, node: null };
  var tokens = [], i = 0, n = src.length;
  var fail = function (why) { return { ok: false, why: why }; };
  while (i < n) {
    var c = src.charAt(i);
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"') {
      var end = src.indexOf('"', i + 1);
      if (end === -1) return fail('引號沒配對');
      var phrase = gmailSubjectNormalize_(src.slice(i + 1, end));
      if (!phrase) return fail('空的引號 ""');
      tokens.push({ term: phrase });
      i = end + 1;
      continue;
    }
    if ('(){}|'.indexOf(c) !== -1) { tokens.push({ op: c === '|' ? 'OR' : c }); i++; continue; }
    if (c === '-') {
      var next = src.charAt(i + 1);
      if (!next || /\s/.test(next) || next === '-' || ')}|'.indexOf(next) !== -1) return fail('「-」後面要緊接著詞或括號');
      tokens.push({ op: '-' }); i++;
      continue;
    }
    var m = /^[^\s(){}|"]+/.exec(src.slice(i));
    var word = m[0];
    i += word.length;
    if (word === 'OR') { tokens.push({ op: 'OR' }); continue; }
    if (word === 'AND') { tokens.push({ op: 'AND' }); continue; }
    if (word === 'AROUND' || /[:*~]/.test(word) || word.charAt(0) === '+') return fail('「' + word + '」是不支援的搜尋語法');
    var norm = gmailSubjectNormalize_(word);
    if (!norm) return fail('「' + word + '」沒有任何字母或數字');
    tokens.push({ term: norm });
  }
  var p = 0;
  var isEnd = function (close) { return p >= tokens.length || tokens[p].op === close; };
  var parseSeq = function (close) {          // 一串 AND 起來的 orTerm，遇到 close 停
    var xs = [];
    while (!isEnd(close)) {
      if (tokens[p].op === 'AND') {
        if (!xs.length) throw new Error('AND 不能放在開頭');
        p++;
        if (isEnd(close) || tokens[p].op === 'AND' || tokens[p].op === 'OR') throw new Error('AND 後面要接詞');
      }
      xs.push(parseOr(close));
    }
    if (!xs.length) throw new Error('空的分組');
    return xs.length === 1 ? xs[0] : { t: 'and', xs: xs };
  };
  var parseOr = function (close) {
    var xs = [parseUnary(close)];
    while (!isEnd(close) && tokens[p].op === 'OR') {
      p++;
      xs.push(parseUnary(close));
    }
    return xs.length === 1 ? xs[0] : { t: 'or', xs: xs };
  };
  var parseUnary = function (close) {
    if (isEnd(close)) throw new Error('OR 或「-」後面要接詞');
    var tk = tokens[p++];
    if (tk.term) return { t: 'term', v: tk.term };
    if (tk.op === '-') {
      if (isEnd(close) || tokens[p].op === '-') throw new Error('「-」後面要接詞');
      return { t: 'not', x: parseUnary(close) };
    }
    if (tk.op === '(') {
      var inner = parseSeq(')');
      if (p >= tokens.length) throw new Error('括號沒配對');
      p++;
      return inner;
    }
    if (tk.op === '{') {                     // {a b c}＝其一即可
      var xs = [];
      while (!isEnd('}')) {
        if (tokens[p].op === 'OR' || tokens[p].op === 'AND') throw new Error('{ } 裡不支援 OR／AND');
        xs.push(parseUnary('}'));
      }
      if (p >= tokens.length) throw new Error('大括號沒配對');
      if (!xs.length) throw new Error('空的大括號 {}');
      p++;
      return xs.length === 1 ? xs[0] : { t: 'or', xs: xs };
    }
    if (tk.op === 'OR') throw new Error('OR 不能放在開頭或連著寫');
    if (tk.op === 'AND') throw new Error('AND 不能放在開頭或連著寫');
    throw new Error('括號沒配對');
  };
  try {
    var node = parseSeq(null);
    if (p < tokens.length) throw new Error('括號沒配對');
    return { ok: true, node: node };
  } catch (err) {
    return fail(err.message);
  }
}
function gmailSubjectEval_(node, subject) {
  if (node.t === 'term') return gmailSubjectHas_(subject, node.v);
  if (node.t === 'not') return !gmailSubjectEval_(node.x, subject);
  if (node.t === 'and') return node.xs.every(function (x) { return gmailSubjectEval_(x, subject); });
  return node.xs.some(function (x) { return gmailSubjectEval_(x, subject); });
}
/** 留白回 true（只靠寄件者）；解析不了回 false（看不懂就不處理，不確定就不動信） */
function gmailSubjectMatches_(kwExpr, actual) {
  var parsed = gmailSubjectParse_(kwExpr);
  if (!parsed.ok) return false;
  if (!parsed.node) return true;
  var subject = ' ' + gmailSubjectNormalize_(actual) + ' ';
  return gmailSubjectEval_(parsed.node, subject);
}

/** rule_id 排序：都是數字就比大小（10 排在 9 後面），否則比字串 */
function gmailRuleIdCompare_(a, b) {
  var x = String(a == null ? '' : a).trim(), y = String(b == null ? '' : b).trim();
  var nx = Number(x), ny = Number(y);
  if (x !== '' && y !== '' && !isNaN(nx) && !isNaN(ny)) return nx - ny;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** 讀 gmail_rules，整列空白的不算（Sheet 上留白很正常），依 rule_id 排好 */
function gmailRulesRead_() {
  var read = sheetRecords_(SpreadsheetApp.getActiveSpreadsheet(), GMAIL_RULES_SHEET, {});
  if (read.error) return { error: read.error, rules: [] };
  var rules = read.rows.filter(function (r) {
    return GMAIL_RULES_HEADERS.some(function (h) { return String(r[h] == null ? '' : r[h]).trim() !== ''; });
  });
  rules.sort(function (a, b) { return gmailRuleIdCompare_(a.rule_id, b.rule_id); });
  return { rules: rules };
}

/** 規則本身的問題（照查，但要講出來）。seen 記錄看過的 rule_id，抓重複用 */
function gmailRuleProblems_(rule, seen) {
  var problems = [];
  var id = String(rule.rule_id == null ? '' : rule.rule_id).trim();
  if (!id) problems.push('沒有 rule_id');
  else if (seen[id]) problems.push('rule_id ' + id + ' 重複');
  else seen[id] = true;
  var type = String(rule.mail_type == null ? '' : rule.mail_type).trim();
  if (GMAIL_MAIL_TYPES.indexOf(type) === -1) {
    problems.push('信種「' + type + '」不認得（只收 ' + GMAIL_MAIL_TYPES.join('／') + '）');
  }
  if (!gmailRuleQuery_(rule, GMAIL_PROBE_DAYS)) problems.push('寄件者與主旨關鍵字都是空的，不查（會撈到整個信箱）');
  return problems;
}

function gmailTrim_(v) { return String(v == null ? '' : v).trim(); }

/** 這條規則實際歸哪一組：有填合法值用它，否則依信種推 */
function gmailRuleBucket_(rule) {
  var b = gmailTrim_(rule.bucket);
  if (GMAIL_BUCKETS.indexOf(b) !== -1) return b;
  return GMAIL_BUCKET_BY_TYPE[gmailTrim_(rule.mail_type)] || 'fyi';
}

/** 這條規則實際要留下還是封存：只有明確填 archive 才封，其他（空白、打錯）一律留下（D-13：不確定就留下） */
function gmailRuleInboxAction_(rule) {
  return gmailTrim_(rule.inbox_action) === 'archive' ? 'archive' : 'keep';
}

/** 初始化要填的預設值（只用在空白格） */
function gmailRuleInitDefaults_(rule) {
  var n = Number(gmailTrim_(rule.rule_id));
  for (var i = 0; i < GMAIL_RULE_INIT.length; i++) {
    var hit = GMAIL_RULE_INIT[i].ranges.some(function (r) { return n >= r[0] && n <= r[1]; });
    if (hit) return { bucket: GMAIL_RULE_INIT[i].bucket, inbox_action: GMAIL_RULE_INIT[i].inbox_action };
  }
  return { bucket: GMAIL_BUCKET_BY_TYPE[gmailTrim_(rule.mail_type)] || '', inbox_action: 'keep' };
}

/* ========================================================================== */
/* 「初始化」                                                                   */
/* ========================================================================== */

/**
 * gmail_rules：沒有就建（只有表頭）；已存在只補缺的欄，不動規則。
 */
function installGmailRules_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(GMAIL_RULES_SHEET);
  if (!sheet || sheet.getLastRow() === 0) {
    sheet = sheet || ss.insertSheet(GMAIL_RULES_SHEET);
    sheet.getRange(1, 1, 1, GMAIL_RULES_HEADERS.length).setValues([GMAIL_RULES_HEADERS]);
    return { level: 'ok', changed: true, text: '新建 ' + GMAIL_RULES_SHEET + '（只有表頭）：把規則盤點表填進去，再到編輯器執行 probeGmail()' };
  }
  var r = ensureColumnsOnSheet_(sheet, GMAIL_RULES_HEADERS);
  if (r.reason) return { level: 'warn', text: GMAIL_RULES_SHEET + ' 沒有表頭，沒有補欄位' };
  var lines = [GMAIL_RULES_SHEET + ' 已存在（' + (sheet.getLastRow() - 1) + ' 列規則）'];
  if (r.added.length) lines.push(GMAIL_RULES_SHEET + ' 補上：' + r.added.join('、'));
  var filled = gmailFillRuleDefaults_(sheet);
  if (filled) lines.push(GMAIL_RULES_SHEET + ' 預設值填了 ' + filled + ' 格（bucket／inbox_action，只填空白）');
  return { level: 'ok', changed: r.added.length > 0 || filled > 0, text: lines.join('\n　') };
}

/**
 * ADR-026：bucket／inbox_action 只填空白格（已有值一律不動），重跑結果相同。
 * 沒有 rule_id 的列（Sheet 上的空白列）不碰。回填了幾格
 */
function gmailFillRuleDefaults_(sheet) {
  if (sheet.getLastRow() < 2) return 0;
  var headers = sheetHeaders_(sheet);
  var col = { id: headers.indexOf('rule_id'), type: headers.indexOf('mail_type'),
              bucket: headers.indexOf('bucket'), action: headers.indexOf('inbox_action') };
  if (col.id === -1 || col.bucket === -1 || col.action === -1) return 0;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();
  var filled = 0;
  values.forEach(function (row, i) {
    if (!gmailTrim_(row[col.id])) return;
    var d = gmailRuleInitDefaults_({ rule_id: row[col.id], mail_type: col.type === -1 ? '' : row[col.type] });
    if (!gmailTrim_(row[col.bucket]) && d.bucket) { sheet.getRange(i + 2, col.bucket + 1, 1, 1).setValues([[d.bucket]]); filled++; }
    if (!gmailTrim_(row[col.action])) { sheet.getRange(i + 2, col.action + 1, 1, 1).setValues([[d.inbox_action]]); filled++; }
  });
  return filled;
}

/* ========================================================================== */
/* 探針（PR-0）                                                                 */
/* ========================================================================== */

/**
 * 編輯器手動執行的入口。
 *
 * 先要求 Gmail 權限：Google 的「選擇性授權」讓每個權限各有一個勾選框，沒勾到 Gmail 的話
 * 執行照跑、查信才失敗（2026-10-12 實測）。requireScopes 會在缺權限時停下來、重新跳出授權畫面
 */
function probeGmail() {
  ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, [GMAIL_SCOPE]);
  return probeGmail_();
}

function probeGmail_() {
  console.log('🔎 Gmail 規則探針｜最近 ' + GMAIL_PROBE_DAYS + ' 天｜只讀：不貼標籤、不寫任何分頁');
  var read = gmailRulesRead_();
  if (read.error) {
    console.log('❌ 找不到 ' + GMAIL_RULES_SHEET + ' 分頁：先在 LINE 傳「初始化」建表，填好規則盤點表再跑');
    return { error: read.error, rules: [], inactive: 0, overlaps: [] };
  }

  var report = { rules: [], inactive: 0, overlaps: [] };
  var seen = {};
  var hitsByThread = {};      // thread id → { rule_ids, subject }
  read.rules.forEach(function (rule) {
    if (!truthy_(rule.is_active)) { report.inactive++; return; }
    report.rules.push(probeGmailRule_(rule, seen, hitsByThread));
  });
  report.overlaps = gmailOverlaps_(hitsByThread);

  if (!report.rules.length) {
    console.log('⚠️ 還沒有啟用中的規則：把盤點表填進 ' + GMAIL_RULES_SHEET + '，is_active 打 TRUE 再跑');
  }
  report.overlaps.forEach(function (o) {
    console.log('⚠️ ' + o.count + ' 個對話串同時命中規則 ' + o.rule_ids.join('、') + '（例：' + o.subject +
      '）——之後處理時會取 rule_id 最小的那條，其餘寫 logs');
  });
  console.log('—— 總結：查了 ' + report.rules.length + ' 條規則，停用 ' + report.inactive + ' 條，重複命中 ' +
    report.overlaps.length + ' 組 ——');
  return report;
}

/** 一條規則：查、記命中、印一段。查詢失敗收成結果，不讓一條規則中斷其他規則 */
function probeGmailRule_(rule, seen, hitsByThread) {
  var row = {
    rule_id: rule.rule_id, source_name: rule.source_name, mail_type: rule.mail_type,
    query: gmailRuleQuery_(rule, GMAIL_PROBE_DAYS), problems: gmailRuleProblems_(rule, seen),
    count: 0, capped: false, samples: [], error: ''
  };
  var head = '[' + row.rule_id + '] ' + row.source_name + '（' + row.mail_type + '）';
  var warn = row.problems.length ? '｜⚠️ ' + row.problems.join('；') : '';
  if (!row.query) {
    console.log('⚠️ ' + head + ' → 沒有查' + warn);
    return row;
  }

  var threads;
  try {
    threads = GmailApp.search(row.query, 0, GMAIL_PROBE_MAX);
  } catch (err) {
    row.error = String(err && err.message || err);
    console.log('❌ ' + head + ' → 查詢失敗（' + row.error + '）｜' + row.query + warn);
    return row;
  }

  row.count = threads.length;
  row.capped = threads.length >= GMAIL_PROBE_MAX;
  threads.forEach(function (t, i) {
    var id = t.getId();
    var subject = t.getFirstMessageSubject();
    if (i < GMAIL_PROBE_SAMPLES) {
      row.samples.push({ date: taipeiStamp_(t.getLastMessageDate()).slice(0, 10), subject: subject });
    }
    var hit = hitsByThread[id] || (hitsByThread[id] = { rule_ids: [], subject: subject });
    hit.rule_ids.push(rule.rule_id);
  });

  var countText = row.count + ' 個' + (row.capped ? '以上' : '') + '對話串';
  if (!row.count) warn += '｜⚠️ 沒命中：條件寫錯，或這 ' + GMAIL_PROBE_DAYS + ' 天真的沒信';
  console.log((row.count ? '✅ ' : '⚠️ ') + head + ' → ' + countText + '｜' + row.query + warn);
  row.samples.forEach(function (s) { console.log('　' + s.date + '｜' + s.subject); });
  return row;
}

/** 被兩條以上規則命中的對話串，依「哪幾條規則」分組 */
function gmailOverlaps_(hitsByThread) {
  var groups = {};
  var order = [];
  Object.keys(hitsByThread).forEach(function (id) {
    var hit = hitsByThread[id];
    if (hit.rule_ids.length < 2) return;
    var ids = hit.rule_ids.slice().sort(gmailRuleIdCompare_);
    var key = ids.join('|');
    if (!groups[key]) { groups[key] = { rule_ids: ids, count: 0, subject: hit.subject }; order.push(key); }
    groups[key].count++;
  });
  return order.map(function (k) { return groups[k]; });
}

/* ========================================================================== */
/* PR-A：控制員                                                                 */
/* ========================================================================== */

var GMAIL_LOG_HEADERS = ['msg_id', 'received_at', 'rule_id', 'mail_type', 'source_name', 'subject', 'amount',
                         'due_date', 'status', 'attachment_url', 'gmail_link', 'processed_at',
                         'bucket', 'requested_inbox_action', 'inbox_action_status', 'inbox_action_at', 'inbox_action_note'];
/**
 * ADR-026 收件匣去向（status 仍是解析狀態，不動）：
 *   kept 留下｜dry_run 預演（本來會封存）｜archived 已封存（或對帳：已不在收件匣）｜skipped 不封＋原因｜failed 封存出錯（下一輪再掃）
 * 舊列空白＝legacy，永遠不進封存
 */
var GMAIL_INBOX_STATUSES = ['kept', 'dry_run', 'archived', 'skipped', 'failed'];
/** 指令碼屬性：空＝預演；有值＝正式封存的開啟時間（ISO）。只有管理員在 App 打開（gmailArchiveSet） */
var GMAIL_ARCHIVE_PROP = 'gmail_archive_live';
/** 指令碼屬性：最後一次控制員完成的摘要（JSON），整理報告與 Widget 讀，不另讀 Sheet */
var GMAIL_LAST_RUN_PROP = 'gmail_last_run';
/** 「掃一遍」看最近幾天寫的列（依 processed_at） */
var GMAIL_SWEEP_DAYS = 7;
/** 即時內文上限（字）：超過截斷並回 truncated */
var GMAIL_BODY_MAX = 20000;
/** 整理報告預設／最多看幾天 */
var GMAIL_REPORT_DAYS = 30;
var GMAIL_REPORT_MAX_DAYS = 90;
/** logs 的來源：Gmail 讀內文、封存開關以外的郵件動作 */
var GMAIL_LOG_SOURCE = '郵件';
/** 狀態（T1）：有解析器且抓到＝已解析；有解析器卻抓不到＝待確認；沒有解析器＝僅標籤 */
var GMAIL_STATUS_PARSED = '✅ 已解析';
var GMAIL_STATUS_LABEL_ONLY = '🏷️ 僅標籤';
var GMAIL_STATUS_CHECK = '⚠️ 待確認';
var GMAIL_DONE_LABEL = 'NeilOS/已處理';
var GMAIL_SCAN_DAYS = 3;
/** 一條規則一次最多看幾串。三天內不該有這麼多，到頂就寫 logs */
var GMAIL_SCAN_MAX = 100;
var GMAIL_DRIVE_ROOT = ['Neil OS', 'Gmail 附件'];
var GMAIL_CONTROLLER_FUNCTION = 'runGmailController';
/** 每天跑的時段（台北）。2026-11-10 Neil 改成早上 7 點＋下午 4 點（原本 9 點、與到期提醒同時段，D-8）。
 *  一天多跑一次是安全的：去重看 gmail_log 的 msg_id，彙報只列這一輪新處理的、0 封不推 */
var GMAIL_CONTROLLER_HOURS = [7, 16];
var GMAIL_AUTH_HINT = '在 GAS 編輯器執行一次 authorizeGmailController';

/**
 * 解析器對照表（T5）：名稱 → (內文純文字) → { amount, due_date, period? } | null。純函式，比照 ADR-015 evaluateRule_：
 * 新增一家只加一筆，並在 tests/fixtures/gmail/ 放那家的去識別樣本信。
 * 規則填了這裡沒有的名字 → 當留白（只貼標籤）＋ logs ⚠️
 *
 * ADR-023 D-9、D-10：只讀信件內文（不讀 PDF）；只回金額、西元截止日、帳單月份——
 * 帳號類資訊（中信扣款帳號、兆豐約定帳號）連讀都不讀：每個欄位只看「標籤後面第一個值」。
 * getPlainBody() 的排版各家不同（表格的 |、標籤與值不同行、全形字），一律先 gmailFlat_ 壓平再找
 */
var GMAIL_PARSERS = {
  bill_cathay: function (text) {
    var t = gmailFlat_(text);
    return { amount: gmailAmountAfter_(t, ['本期應繳總金額']), due_date: gmailDateAfter_(t, ['繳款截止日']) };
  },
  bill_ctbc_notice: function (text) {
    var t = gmailFlat_(text);
    return { amount: gmailAmountAfter_(t, ['帳單金額']), due_date: gmailDateAfter_(t, ['繳款截止日']),
             period: gmailMonthAfter_(t, ['帳單月份']) };
  },
  bill_mega: function (text) {
    var t = gmailFlat_(text);
    return { amount: gmailAmountAfter_(t, ['本期應繳金額']), due_date: gmailDateAfter_(t, ['繳款截止日']) };
  },
  // ETC 報帳報表：已扣款，沒有截止日；金額取「實際扣(繳)款金額合計」（不自己加總明細）
  etag_fetc: function (text) {
    var t = gmailFlat_(text);
    return { amount: gmailAmountAfter_(t, ['實際扣(繳)款金額合計']), period: gmailMonthAfter_(t, ['您於']) };
  }
};
/** 各解析器「抓到這些才算 ✅ 已解析」；沒列的＝金額＋截止日 */
var GMAIL_PARSER_NEEDS = { etag_fetc: ['amount'] };
var GMAIL_FIELD_LABEL = { amount: '金額', due_date: '截止日' };

/** 全形 → 半形、拿掉所有空白與表格的 |：標籤和值不管隔了幾行幾格，都變成緊鄰 */
function gmailFlat_(text) {
  return String(text == null ? '' : text)
    .replace(/[\uFF01-\uFF5E]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
    .replace(/[\s\u3000|｜]+/g, '');
}

/** 第一個出現的標籤後面那一段（最多看 40 字：值就在標籤後面，不往下游蕩到別的欄位） */
function gmailAfter_(flat, labels) {
  for (var i = 0; i < labels.length; i++) {
    var at = flat.indexOf(labels[i]);
    if (at !== -1) return flat.slice(at + labels[i].length, at + labels[i].length + 40);
  }
  return '';
}

/** 標籤後第一個金額（可帶 $、NT$、：；千分位、小數）。抓不到回 '' */
function gmailAmountAfter_(flat, labels) {
  var m = /^[^\d]{0,4}?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/.exec(gmailAfter_(flat, labels));
  if (!m) return '';
  var n = Number(m[0].replace(/^[^\d]+/, '').replace(/,/g, ''));
  return isFinite(n) && n > 0 ? Math.round(n) : '';
}

/** 民國（2～3 位數年）或西元年 → 西元年 */
function gmailYear_(y) {
  var n = Number(y);
  return y.length <= 3 ? n + 1911 : n;
}

/** 標籤後第一個日期 → 'YYYY-MM-DD'（115/11/13、2026/09/15、2026-09-15、115年11月13日）；不存在的日期回 '' */
function gmailDateAfter_(flat, labels) {
  var m = /^[^\d]{0,4}?(\d{2,4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/.exec(gmailAfter_(flat, labels));
  if (!m) return '';
  var y = gmailYear_(m[1]), mo = Number(m[2]), d = Number(m[3]);
  var dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return '';
  return y + '-' + (mo < 10 ? '0' : '') + mo + '-' + (d < 10 ? '0' : '') + d;
}

/** 標籤後第一個年月 → 'YYYY-MM'（2026/08、2026年9月、115/08） */
function gmailMonthAfter_(flat, labels) {
  var m = /^[^\d]{0,4}?(\d{2,4})[\/\-.年](\d{1,2})(?!\d)/.exec(gmailAfter_(flat, labels));
  if (!m) return '';
  var mo = Number(m[2]);
  if (mo < 1 || mo > 12) return '';
  return gmailYear_(m[1]) + '-' + (mo < 10 ? '0' : '') + mo;
}

/** LINE 文字訊息上限 5000 字；留一點給「其餘 N 封」 */
var GMAIL_SUMMARY_MAX = 5000;
/** App 郵件列表一次最多帶幾筆（新的在前） */
var GMAIL_VIEW_LIMIT = 200;

/** 排程入口 */
function runGmailController() {
  return runGmailController_(new Date());
}

function runGmailController_(now) {
  var started = Date.now();
  var day = taipeiDateKey_(now);
  var processed = 0, saved = 0;
  var notes = [];
  var scanAcc = { processed: 0, saved: 0, items: [] };
  try {
    var read = gmailRulesRead_();
    if (read.error) {
      logCleanup_('Gmail 控制員 ' + day, '略過：沒有 ' + GMAIL_RULES_SHEET + ' 分頁', '先在 LINE 傳「初始化」');
      return { processed: 0, reason: 'no_rules_sheet' };
    }
    var log = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(GMAIL_LOG_SHEET);
    if (!log || !sheetHeaders_(log).length) {
      logCleanup_('Gmail 控制員 ' + day, '略過：沒有 ' + GMAIL_LOG_SHEET + ' 分頁', '先在 LINE 傳「初始化」');
      return { processed: 0, reason: 'no_log_sheet' };
    }

    var rules = gmailActiveRules_(read.rules, notes);
    if (!rules.length) {
      logCleanup_('Gmail 控制員 ' + day, '處理 0 封：沒有啟用中的規則', notes.join('｜'));
      return { processed: 0 };
    }

    // acc 是邊跑邊加的計數：中途丟例外時，下面的 catch 照樣報得出「已處理 N 封」
    var acc = gmailScanRules_(rules, GMAIL_SCAN_DAYS, log, gmailLogIds_(log), now, notes, scanAcc);
    processed = acc.processed;
    saved = acc.saved;
    var items = acc.items;    // ADR-026 D-5：彙報涵蓋本輪所有處理的信（notify 只決定逐封列不列）

    // 掃一遍（ADR-026 §3）：新信都記好之後、同一輪。失敗不影響彙報
    var sweep = { byId: {}, archived: 0, dry_run: 0, skipped: 0, failed: 0, live: false };
    try { sweep = gmailArchiveSweep_(log, read.rules, now); }
    catch (err) { notes.push('封存掃描失敗（' + String(err && err.message || err) + '），信都已記錄，下一輪再掃'); }
    sweep.notes && sweep.notes.forEach(function (n) { notes.push(n); });
    items.forEach(function (it) { if (sweep.byId[it.msg_id]) it.inbox_action_status = sweep.byId[it.msg_id]; });

    // 推播出錯不能讓整輪變成「例外中止」：信都已經記好了，只是彙報沒送到。本輪 0 封且沒有封存失敗＝不推
    if (items.length || sweep.failed) {
      try { gmailPushDigest_(gmailDigestText_(items, day, sweep), notes); }
      catch (err) { notes.push('彙總沒有推（' + String(err && err.message || err) + '）'); }
    }
    var fate = [];
    if (sweep.archived) fate.push('封存 ' + sweep.archived);
    if (sweep.dry_run) fate.push('預演 ' + sweep.dry_run);
    if (sweep.skipped) fate.push('跳過 ' + sweep.skipped);
    if (sweep.failed) fate.push('封存失敗 ' + sweep.failed);
    logCleanup_('Gmail 控制員 ' + day, '處理 ' + processed + ' 封（存附件 ' + saved + ' 個）' +
      (items.length ? '，彙總 ' + items.length + ' 封' : '') + (fate.length ? '，' + fate.join('／') : ''), notes.join('｜'));
    gmailSaveLastRun_(now, processed, sweep, notes);
    console.log('Gmail 控制員完成：處理 ' + processed + ' 封，存附件 ' + saved + ' 個' + (notes.length ? '\n' + notes.join('\n') : ''));
    return { processed: processed, saved: saved, notes: notes, sweep: { archived: sweep.archived, dry_run: sweep.dry_run, skipped: sweep.skipped, failed: sweep.failed } };
  } catch (err) {
    console.log('Gmail 控制員失敗：' + (err && err.stack || err));
    processed = Math.max(processed, scanAcc.processed);
    saved = Math.max(saved, scanAcc.saved);
    try { logTransaction_('同步', '失敗', 'Gmail 控制員 ' + day, '例外中止（已處理 ' + processed + ' 封）', String(err), '', ''); } catch (e) {}
    return { processed: processed, saved: saved, error: String(err) };
  } finally {
    recordSchedulePerf_('gmailController', processed, Date.now() - started);
  }
}

/**
 * 依規則認信、處理（ADR-031 D-2：排程與手動 ▶️ 共用這一條，不另寫第二套）。
 * rules 照 rule_id 由小到大；days＝往回看幾天；done＝gmail_log 已有的 msg_id（會被更新）。
 * acc＝{ processed, saved, items }，邊跑邊加（中途丟例外時呼叫端還看得到已處理幾封）；回傳同一個 acc。
 * 問題寫進 notes。不碰封存、彙報與 gmail_last_run，那些由呼叫端決定
 */
function gmailScanRules_(rules, days, log, done, now, notes, acc, opts) {
  acc = acc || { processed: 0, saved: 0, items: [] };
  var cutoff = now.getTime() - days * 86400000;
  var claimed = {};          // 這一輪已處理的信 → 哪條規則（規則照 rule_id 由小到大跑）
  var labels = {};
  // 一封信（寄件者已比過、時間已比過）：回 false＝處理失敗（沒記、下次再試）
  var take = function (rule, thread, msg) {
    var id = String(msg.getId());
    // 先看「這一輪是不是別條規則已經拿走」，再看 gmail_log：反過來的話重複命中會被默默略過
    if (claimed[id] !== undefined) {
      notes.push(id + ' 同時命中規則 ' + claimed[id] + '、' + rule.rule_id + '，取 ' + claimed[id]);
      return true;
    }
    if (done[id]) return true;
    claimed[id] = rule.rule_id;
    var r = gmailProcessMessage_(rule, thread, msg, log, labels, now);
    if (r.error) { notes.push(id + ' ' + r.error); return false; }
    if (r.warn) notes.push(id + ' ' + r.warn);
    done[id] = true;
    acc.processed++;
    acc.saved += r.saved;
    r.item.notify = truthy_(rule.notify);
    acc.items.push(r.item);
    return true;
  };
  rules.forEach(function (rule) {
    if (opts && opts.all) { gmailScanAllHistory_(rule, opts, now, notes, acc, take); return; }
    var threads;
    try {
      threads = GmailApp.search(gmailRuleQuery_(rule, days), 0, GMAIL_SCAN_MAX);
    } catch (err) {
      notes.push('規則 ' + rule.rule_id + ' 查詢失敗（' + String(err && err.message || err) + '）');
      return;
    }
    if (threads.length >= GMAIL_SCAN_MAX) notes.push('規則 ' + rule.rule_id + ' 命中 ' + GMAIL_SCAN_MAX + ' 串以上，只看了前 ' + GMAIL_SCAN_MAX + ' 串');
    threads.forEach(function (thread) {
      thread.getMessages().forEach(function (msg) {
        if (msg.getDate().getTime() < cutoff) return;
        if (!gmailFromMatches_(rule.from, msg.getFrom())) return;
        take(rule, thread, msg);
      });
    });
  });
  return acc;
}

/** 全部歷史：一個時間窗命中這麼多串（＝GMAIL_SCAN_MAX）就對半切，直到每窗都少於上限才處理 */
var GMAIL_HISTORY_MIN_SPLIT_MS = 2000;
/** 切不動的窗（2 秒內 ≥ 上限串，實務上不會發生）改用 start 分頁，最多翻幾頁 */
var GMAIL_HISTORY_MAX_PAGES = 50;
/** 一批最多花多久掃信（毫秒）。GAS 單次執行上限 6 分鐘，留時間給封存掃描、LINE 彙報與回應 */
var GMAIL_RUN_ALL_BUDGET_MS = 180000;
/** 時鐘（測試可換）：只用來判斷這一批的時間預算 */
function gmailClock_() { return Date.now(); }

/**
 * 全部歷史（ADR-031 後續票）：沒有日期下限，掃完一條規則所有相符的信。
 *   - 依信件時間切窗，從新到舊：[lo, hi) 查一次；命中 ≥ GMAIL_SCAN_MAX 串就對半切再查，所以每窗拿到的都是完整結果
 *     （不靠 start 位移翻頁：掃的中途有新信進來或某串多一封時，位移翻頁會漏串）
 *   - 每封信只在「自己時間落在的那一窗」處理，跨窗的串不會重做；處理照舊走 take（msg_id 去重、寄件者比對）
 *   - 上限：hi＝opts.before（上一批的游標）或現在；下限沒有（lo＝0）。新進的信晚於 hi，交給排程
 *   - 時間預算用完、查詢失敗、或有信處理失敗（附件存不進去等）→ acc.complete＝false、acc.next_before＝游標：
 *     比游標新的信都已處理（或已在 gmail_log），帶著游標再跑一次就接著往舊的掃；重疊的部分由 msg_id 去重
 *   - 切不動的窗（2 秒內仍 ≥ 上限串）才退回 start 位移翻頁；翻完整窗再查一次核對，列表中途變過就補處理多出來的串、
 *     這一窗不算掃完（游標涵蓋它，下一批再核對）
 *   - 只有整段 [0, hi) 都查完、每封都處理成功，才 acc.complete＝true
 */
function gmailScanAllHistory_(rule, opts, now, notes, acc, take) {
  var top = Math.min(opts.before > 0 ? opts.before : now.getTime(), now.getTime());
  var deadline = opts.deadline;
  var retryBefore = 0;       // 有信處理失敗的最新那一窗的 hi：下一批至少要從這裡重掃
  acc.complete = true;
  acc.next_before = null;
  acc.windows = 0;
  var stop = function (hi) { acc.complete = false; acc.next_before = Math.max(hi, retryBefore); };
  if (!gmailRuleBaseQuery_(rule)) {          // 不該發生（gmailActiveRules_ 已擋），擋第二次：絕不查全信箱
    notes.push('規則 ' + rule.rule_id + ' 寄件者與主旨關鍵字都是空的，沒有查');
    stop(top);
    return;
  }
  var stack = [[0, top]];    // 後進先出：先推舊的一半、再推新的一半 → 由新到舊
  // 切不動的窗才用：start 位移把整窗翻完（第一頁已查過）
  var allPages = function (q, threads) {
    for (var page = 1; threads.length >= page * GMAIL_SCAN_MAX; page++) {
      if (page >= GMAIL_HISTORY_MAX_PAGES) throw new Error('同一個時間窗超過 ' + (page * GMAIL_SCAN_MAX) + ' 串');
      threads = threads.concat(GmailApp.search(q, page * GMAIL_SCAN_MAX, GMAIL_SCAN_MAX));
    }
    return threads;
  };
  // 處理一窗的串（每封只在自己時間落在的那一窗）；時間到回 false
  var processThreads = function (threads, lo, hi) {
    for (var i = 0; i < threads.length; i++) {
      if (gmailClock_() >= deadline) return false;
      var thread = threads[i];
      var failed = false;
      thread.getMessages().forEach(function (msg) {
        var t = msg.getDate().getTime();
        if (t >= hi || (lo > 0 && t < lo)) return;          // 不是這一窗的（別窗會處理）
        if (!gmailFromMatches_(rule.from, msg.getFrom())) return;
        if (!gmailSubjectMatches_(rule.subject_kw, msg.getSubject())) return;   // 同串裡主旨不符的信不處理
        if (!take(rule, thread, msg)) failed = true;
      });
      if (failed) retryBefore = Math.max(retryBefore, hi);
    }
    return true;
  };
  var idsOf = function (threads) {
    var ids = {}, dup = false;
    threads.forEach(function (t) { var id = String(t.getId()); if (ids[id]) dup = true; ids[id] = true; });
    return { ids: ids, dup: dup };
  };
  while (stack.length) {
    var w = stack.pop(), lo = w[0], hi = w[1];
    if (gmailClock_() >= deadline) { stop(hi); return; }
    var q = gmailRuleRangeQuery_(rule, lo, hi);
    var threads, paged = false;
    try {
      threads = GmailApp.search(q, 0, GMAIL_SCAN_MAX);
      if (threads.length >= GMAIL_SCAN_MAX && hi - lo > GMAIL_HISTORY_MIN_SPLIT_MS) {
        var mid = lo === 0 ? Math.floor(hi / 2) : lo + Math.floor((hi - lo) / 2);
        stack.push([lo, mid]);
        stack.push([mid, hi]);
        continue;
      }
      paged = threads.length >= GMAIL_SCAN_MAX;
      if (paged) threads = allPages(q, threads);
    } catch (err) {
      notes.push('規則 ' + rule.rule_id + ' 查詢失敗（' + String(err && err.message || err) + '），這批先停');
      stop(hi);
      return;
    }
    acc.windows++;
    if (!processThreads(threads, lo, hi)) { stop(hi); return; }
    if (!paged) continue;
    // start 位移翻頁時信箱若在變（某串多一封新回覆被頂到前面、某串被刪），後面的頁會整個位移而漏串。
    // 翻完再整窗查一次核對：第一輪有重複、或第二輪多出沒看過的串＝列表在中途變過 →
    // 先把多出來的串處理掉，這一窗不算掃完（游標涵蓋它，下一批再核對一次；重疊由 msg_id 去重）
    var first = idsOf(threads), again;
    try {
      again = allPages(q, GmailApp.search(q, 0, GMAIL_SCAN_MAX));
    } catch (err2) {
      notes.push('規則 ' + rule.rule_id + ' 查詢失敗（' + String(err2 && err2.message || err2) + '），這批先停');
      stop(hi);
      return;
    }
    var second = idsOf(again);
    var extra = again.filter(function (t) { return !first.ids[String(t.getId())]; });
    if (first.dup || second.dup || extra.length) {
      notes.push('規則 ' + rule.rule_id + ' 同一個時間窗超過 ' + GMAIL_SCAN_MAX + ' 串、翻頁中途信箱有變動，這一窗下一批再核對一次');
      retryBefore = Math.max(retryBefore, hi);
      if (!processThreads(extra, lo, hi)) { stop(hi); return; }
    }
  }
  if (retryBefore) { acc.complete = false; acc.next_before = retryBefore; }
}

/**
 * Mail Widget 摘要（ADR-021 D-16）：控制員既有產出——今日各標籤筆數＋異常警告。
 * 警告沿用控制員檢查規則的同一套（gmailActiveRules_：規則有問題、掛了不存在的解析器），不另寫一份；最多 5 則
 */
function mailWidget_(ss) {
  var counts = mailSummary_(ss, taipeiDateKey_(new Date())) || { today: 0, bill: 0, newsletter: 0, etag: 0, bills_3d: 0 };
  var warnings = [];
  // ADR-026 D-9：今天 ⚠️ 待確認／封存失敗也算異常（只用 mailSummary_ 已讀的同一張表，不多讀）
  var org = counts.org || {};
  if (org.check) warnings.push('今天 ' + org.check + ' 封待確認（解析不到）');
  if (org.failed) warnings.push('今天 ' + org.failed + ' 封封存失敗，下一輪再試');
  var r = gmailRulesRead_();
  if (r.error) warnings.push('讀不到 ' + GMAIL_RULES_SHEET + '（' + r.error + '）');
  else gmailActiveRules_(r.rules, warnings);
  var since = gmailArchiveLiveSince_();
  var last = gmailLastRun_();
  return Object.assign({}, counts, { warnings: warnings.slice(0, 5), at: new Date().toISOString(),
    live: !!since, last_at: last && last.at ? String(last.at) : '' });
}

/** 啟用中、沒有問題的規則（有問題的寫進 notes 並跳過；parser 不認得只提醒、照樣處理） */
function gmailActiveRules_(rules, notes) {
  var seen = {};
  return rules.filter(function (rule) {
    if (!truthy_(rule.is_active)) return false;
    var problems = gmailRuleProblems_(rule, seen);
    if (problems.length) {
      notes.push('規則 ' + (String(rule.rule_id == null ? '' : rule.rule_id).trim() || '（沒有 id）') + ' 略過：' + problems.join('；'));
      return false;
    }
    var parser = String(rule.parser == null ? '' : rule.parser).trim();
    if (parser && !GMAIL_PARSERS[parser]) notes.push('規則 ' + rule.rule_id + ' 的 parser「' + parser + '」不認得，當留白');
    // ADR-026：空白或打錯一律當留下（不確定就不封），但要講出來
    var action = gmailTrim_(rule.inbox_action);
    if (!action) notes.push('規則 ' + rule.rule_id + ' 沒填 inbox_action，當留下（LINE 傳「初始化」會補預設）');
    else if (GMAIL_INBOX_ACTIONS.indexOf(action) === -1) notes.push('規則 ' + rule.rule_id + ' 的 inbox_action「' + action + '」不認得，當留下');
    var bucket = gmailTrim_(rule.bucket);
    if (bucket && GMAIL_BUCKETS.indexOf(bucket) === -1) notes.push('規則 ' + rule.rule_id + ' 的 bucket「' + bucket + '」不認得，依信種歸組');
    return true;
  });
}

/**
 * 同一串裡可能有別人的信（例如 Neil 自己的回覆）：寄件者欄的每個詞（去掉 OR、括號、引號、
 * 排除用的 -詞）只要有一個出現在這封的 From 裡就算。寄件者欄留白＝只靠主旨，一律算。
 */
function gmailFromMatches_(fromExpr, actual) {
  var tokens = String(fromExpr == null ? '' : fromExpr).split(/[\s,，、()"{}]+/).filter(function (t) {
    return t && t.toUpperCase() !== 'OR' && t.charAt(0) !== '-';
  });
  if (!tokens.length) return true;
  var from = String(actual == null ? '' : actual).toLowerCase();
  return tokens.some(function (t) { return from.indexOf(t.toLowerCase()) !== -1; });
}

/** gmail_log 已有的 msg_id */
function gmailLogIds_(sheet) {
  var headers = sheetHeaders_(sheet);
  var col = headers.indexOf('msg_id') + 1;
  var ids = {};
  if (!col || sheet.getLastRow() < 2) return ids;
  sheet.getRange(2, col, sheet.getLastRow() - 1, 1).getValues().forEach(function (row) {
    var id = String(row[0] == null ? '' : row[0]).trim();
    if (id) ids[id] = true;
  });
  return ids;
}

/**
 * 一封信：先存附件 → 再記 gmail_log → 最後貼標籤。
 * 附件存不進去就整封不記、不貼（下次再試），不能出現「記了卻沒存到」。
 * 已經記下來才貼標籤失敗：資料在，只是 Gmail 上看不出來，提醒就好。
 */
function gmailProcessMessage_(rule, thread, msg, log, labels, now) {
  var urls;
  try {
    urls = gmailSaveAttachments_(rule, msg);
  } catch (err) {
    return { error: '附件存不進 Drive（' + String(err && err.message || err) + '），下次再試' };
  }
  var parsed = gmailParse_(rule, msg);
  var item = {
    msg_id: String(msg.getId()), received_at: msg.getDate().toISOString(), rule_id: rule.rule_id,
    mail_type: rule.mail_type, source_name: rule.source_name, subject: msg.getSubject(),
    amount: parsed.amount, due_date: parsed.due_date, status: parsed.status,
    attachment_url: urls.join('\n'), gmail_link: thread.getPermalink(), processed_at: now.toISOString(),
    // ADR-026：寫入當下的規則快照，不依日後規則回算。留下的直接記 kept；要封存的交給同一輪的「掃一遍」
    bucket: gmailRuleBucket_(rule), requested_inbox_action: gmailRuleInboxAction_(rule),
    inbox_action_status: gmailRuleInboxAction_(rule) === 'keep' ? 'kept' : '',
    inbox_action_at: gmailRuleInboxAction_(rule) === 'keep' ? now.toISOString() : '', inbox_action_note: ''
  };
  gmailAppendLog_(log, item);
  var warn = parsed.warn || '';
  try {
    gmailLabel_(thread, rule.label, labels);
  } catch (err) {
    warn = (warn ? warn + '；' : '') + '已記錄，但貼標籤失敗（' + String(err && err.message || err) + '）';
  }
  return { saved: urls.length, warn: warn, item: item };
}

/**
 * 解析（T5）。沒有解析器（或名字不認得）＝僅標籤、不讀內文；有解析器就讀純文字內文交給它。
 * 不合法的值一律當沒抓到（**絕不猜值**）。ADR-023（Neil 2026-11-03）：抓到的欄照存、抓不到的留白，
 * 缺了該解析器的必填欄（GMAIL_PARSER_NEEDS）→ 待確認、warn 寫哪一欄解析不到；解析器丟例外 → 待確認、兩欄留白
 */
function gmailParse_(rule, msg) {
  var name = String(rule.parser == null ? '' : rule.parser).trim();
  var fn = name ? GMAIL_PARSERS[name] : null;
  var none = { amount: '', due_date: '', status: GMAIL_STATUS_LABEL_ONLY };
  if (!fn) return none;
  var out;
  try {
    out = fn(String(msg.getPlainBody() || ''));
  } catch (err) {
    return { amount: '', due_date: '', status: GMAIL_STATUS_CHECK,
             warn: '解析器 ' + name + ' 失敗（' + String(err && err.message || err) + '）' };
  }
  var got = {
    amount: out && typeof out.amount === 'number' && isFinite(out.amount) && out.amount > 0 ? out.amount : '',
    due_date: out && /^\d{4}-\d{2}-\d{2}$/.test(String(out.due_date || '')) ? String(out.due_date) : ''
  };
  var missing = (GMAIL_PARSER_NEEDS[name] || ['amount', 'due_date']).filter(function (k) { return got[k] === ''; });
  if (!missing.length) return { amount: got.amount, due_date: got.due_date, status: GMAIL_STATUS_PARSED };
  return { amount: got.amount, due_date: got.due_date, status: GMAIL_STATUS_CHECK,
           warn: '解析器 ' + name + ' 解析不到：' + missing.map(function (k) { return GMAIL_FIELD_LABEL[k]; }).join('、') };
}

/* ---------- 群組彙總（T6） ---------- */

function gmailMoney_(n) {
  return 'NT$' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 'YYYY-MM-DD' → 'M/D' */
function gmailMd_(key) {
  var p = String(key).split('-');
  return Number(p[1]) + '/' + Number(p[2]);
}

/**
 * 一則處理結果彙報（ADR-026 D-5）。涵蓋本輪所有處理的信，依 bucket 分三組，各報數量＋去向；
 * notify=TRUE 的規則逐封列（來源、金額、截止日），FALSE 只計數。只寫來源名稱、金額、截止日、連結
 * （待確認的才寫主旨，沿用現制），不寫寄件者、卡號、內文。
 * 太長就從後面截掉，最後一行「其餘 N 封」——N 是完全沒出現在訊息裡的封數。
 * sweep：這一輪「掃一遍」的計數（跳過／失敗／預演含之前沒封成的列）
 */
var GMAIL_FATE_WORD = { kept: '留下', archived: '已封存', dry_run: '預演', skipped: '跳過', failed: '失敗' };
function gmailDigestText_(items, day, sweep, title) {
  sweep = sweep || { archived: 0, dry_run: 0, skipped: 0, failed: 0, live: false };
  var entries = [];        // { text, ids }：每一行
  GMAIL_BUCKETS.forEach(function (b) {
    var list = items.filter(function (it) { return (it.bucket || gmailRuleBucket_(it)) === b; });
    if (!list.length) return;
    var head = GMAIL_BUCKET_LABEL[b] + ' ' + list.length + ' 封｜' + gmailFateSummary_(list);
    var rows = list.filter(function (it) { return it.notify; }).map(gmailDigestLine_);
    entries.push({ text: '\n' + head + (rows.length ? '\n' + rows.join('\n') : ''),
                   ids: list.filter(function (it) { return it.notify; }).map(function (it) { return it.msg_id; }) });
    // 只計數的（notify=FALSE）在標題的數字裡就算「出現過」
    list.filter(function (it) { return !it.notify; }).forEach(function (it) { entries[entries.length - 1].ids.push(it.msg_id); });
  });

  var check = items.filter(function (it) { return it.status === GMAIL_STATUS_CHECK; });
  check.forEach(function (it, i) {
    entries.push({ text: (i ? '' : '\n⚠️ 待確認\n') + '・' + it.subject + '\n　' + it.gmail_link, ids: [it.msg_id] });
  });

  var tail = '\n⚠️ 跳過 ' + (sweep.skipped || 0) + '｜失敗 ' + (sweep.failed || 0);
  if (!sweep.live && sweep.dry_run) tail += '\n（預演中：本來會封存 ' + sweep.dry_run + ' 封）';

  // title：▶️ 手動執行換掉標頭（ADR-031 D-6）；排程不帶，維持原格式
  var text = (title || '📬 Gmail 整理 ' + gmailMd_(day)) + '（共 ' + items.length + ' 封）';
  var shown = {};
  var reserve = 40 + tail.length;
  for (var i = 0; i < entries.length; i++) {
    if (text.length + 1 + entries[i].text.length > GMAIL_SUMMARY_MAX - reserve) break;
    text += '\n' + entries[i].text;
    entries[i].ids.forEach(function (id) { shown[id] = true; });
  }
  if (i < entries.length) {
    var rest = items.filter(function (it) { return !shown[it.msg_id]; }).length;
    text += '\n\n…其餘 ' + rest + ' 封，到 App 看';
  }
  return text + '\n' + tail;
}

/** 一組的去向：全部留下＝「留在收件匣」；否則列各種去向的數量 */
function gmailFateSummary_(list) {
  var count = {};
  list.forEach(function (it) { var k = it.inbox_action_status || 'pending'; count[k] = (count[k] || 0) + 1; });
  if (count.kept === list.length) return '留在收件匣';
  var parts = [];
  ['kept', 'archived', 'dry_run', 'skipped', 'failed'].forEach(function (k) {
    if (count[k]) parts.push(k === 'dry_run' ? '預演：本來會封存 ' + count[k] : GMAIL_FATE_WORD[k] + ' ' + count[k]);
  });
  if (count.pending) parts.push('未處理 ' + count.pending);
  return parts.join('・');
}

/** 逐封列的一行（notify=TRUE）。有解析器卻抓不到寫「解析不到」（ADR-023）；沒有解析器的帳單照舊「金額待確認」 */
function gmailDigestLine_(it) {
  var ran = it.status !== GMAIL_STATUS_LABEL_ONLY;
  var parts = ['・' + it.source_name];
  if (typeof it.amount === 'number') parts.push(gmailMoney_(it.amount));
  else if (ran) parts.push('金額解析不到');
  else if (it.mail_type === 'bill') parts.push('金額待確認');
  if (it.due_date) parts.push(gmailMd_(it.due_date) + ' 截止');
  else if (ran && it.mail_type === 'bill') parts.push('截止日解析不到');
  if (it.attachment_url) parts.push('📎 ' + String(it.attachment_url).split('\n')[0]);
  return parts.join('｜');
}

/**
 * 推給「啟用＋notify_gmail＋bot 沒離開」的群組（ADR-014 notify_* 同一套判斷）。不推個人。
 * ADR-026 D-7b：成功也記——「推播 ✅ 到 C1f…（群組名）」；失敗「推播 ❌ 到 …（群組名）：原因」。不存訊息內容
 */
function gmailPushDigest_(text, notes) {
  var all = notifyGroups_('notify_gmail');            // 與圖書館週報共用的篩選（ADR-030 D-3）
  if (!all.ok) { notes.push('讀不到 ' + LINE_GROUPS_SHEET + '，彙總沒有推（' + all.error + '）'); return; }
  var targets = all.groups;
  if (!targets.length) { notes.push('沒有開 notify_gmail 的群組，彙總沒有推'); return; }
  targets.forEach(function (g) {
    var id = keyValue_(g.group_id);
    var who = groupIdShort_(id) + '（' + (gmailTrim_(g.name) || '群組') + '）';
    var r = linePush_(id, text);
    notes.push(r.ok ? '推播 ✅ 到 ' + who : '推播 ❌ 到 ' + who + '：' + r.reason);
  });
}

/* ---------- 掃一遍：留下／封存（ADR-026 §3） ---------- */

/** 正式封存的開啟時間（ISO）；空字串＝預演 */
function gmailArchiveLiveSince_() {
  var v = '';
  try { v = gmailTrim_(PropertiesService.getScriptProperties().getProperty(GMAIL_ARCHIVE_PROP)); } catch (err) { return ''; }
  return v && !isNaN(new Date(v).getTime()) ? v : '';
}

/**
 * 取最近 GMAIL_SWEEP_DAYS 天 requested_inbox_action=archive、去向是 dry_run／failed／空 的列，逐串判定：
 *   - 串已不在 Inbox → archived（對帳，不重做）
 *   - 串內每一封都在 gmail_log、同一 rule_id，而且該規則現在仍是啟用中的 archive → 可封存；否則 skipped＋原因
 *   - 預演：只寫 dry_run（只判定本輪新寫的列，不重寫）
 *   - 正式：processed_at ≥ 開啟時間才 moveToArchive → archived；例外 → failed（下一輪自然再掃到）。開啟前的列不碰
 * 不標已讀、不刪除、不動星號／重要性／既有標籤、不把信搬回收件匣。只寫去向三欄，不重寫整列、不重存 PDF
 * onlyRuleId（ADR-031 D-5，▶️ 立即執行用）：只判定這條規則的候選列；其他規則的列不碰（不寫去向、不呼叫 Gmail）。
 *   「整串是否同一條封存規則」仍看整張 gmail_log（ruleOf），不能只看過濾後的列。不帶＝排程，掃全部（行為不變）
 */
function gmailArchiveSweep_(log, rules, now, onlyRuleId) {
  var out = { byId: {}, archived: 0, dry_run: 0, skipped: 0, failed: 0, live: false, notes: [] };
  var since = gmailArchiveLiveSince_();
  out.live = !!since;
  var sinceT = since ? new Date(since).getTime() : 0;
  if (log.getLastRow() < 2) return out;
  var headers = sheetHeaders_(log);
  var col = {};
  ['msg_id', 'rule_id', 'processed_at', 'requested_inbox_action', 'inbox_action_status', 'inbox_action_at', 'inbox_action_note']
    .forEach(function (h) { col[h] = headers.indexOf(h); });
  if (col.requested_inbox_action === -1 || col.inbox_action_status === -1 || col.inbox_action_at === -1 || col.inbox_action_note === -1) {
    out.notes.push(GMAIL_LOG_SHEET + ' 還沒有收件匣去向欄，沒有掃（LINE 傳「初始化」補欄）');
    return out;
  }
  var values = log.getRange(2, 1, log.getLastRow() - 1, headers.length).getValues();
  var ruleOf = {};             // msg_id → rule_id（整張 gmail_log）
  values.forEach(function (row) { var id = gmailTrim_(row[col.msg_id]); if (id) ruleOf[id] = gmailTrim_(row[col.rule_id]); });
  var ruleById = {};
  (rules || []).forEach(function (r) { ruleById[gmailTrim_(r.rule_id)] = r; });
  var from = now.getTime() - GMAIL_SWEEP_DAYS * 86400000;
  var byThread = {};           // 同一串只判定一次（eTag 同主旨會歸成一串）
  var only = onlyRuleId === undefined || onlyRuleId === null ? '' : gmailTrim_(onlyRuleId);

  values.forEach(function (row, i) {
    if (gmailTrim_(row[col.requested_inbox_action]) !== 'archive') return;
    if (only && gmailTrim_(row[col.rule_id]) !== only) return;
    var status = gmailTrim_(row[col.inbox_action_status]);
    if (['', 'dry_run', 'failed'].indexOf(status) === -1) return;
    var t = toTime_(row[col.processed_at]);
    if (isNaN(t) || t < from) return;
    if (out.live ? t < sinceT : status !== '') return;
    var id = gmailTrim_(row[col.msg_id]);
    var res = gmailArchiveDecide_(id, gmailTrim_(row[col.rule_id]), ruleOf, ruleById, out.live, byThread);
    var at = now.toISOString();
    log.getRange(i + 2, col.inbox_action_status + 1, 1, 1).setValues([[res.status]]);
    log.getRange(i + 2, col.inbox_action_at + 1, 1, 1).setValues([[at]]);
    log.getRange(i + 2, col.inbox_action_note + 1, 1, 1).setValues([[res.note]]);
    out.byId[id] = res.status;
    out[res.status]++;
    if (res.status === 'failed') out.notes.push(id + ' 封存失敗（' + res.note + '），下一輪再試');
  });
  return out;
}

/** 一封要不要封（見 gmailArchiveSweep_）。回 { status, note }；note 只寫原因，不含主旨與內文 */
function gmailArchiveDecide_(msgId, ruleId, ruleOf, ruleById, live, byThread) {
  var thread, tid;
  try {
    var msg = GmailApp.getMessageById(msgId);
    if (!msg) return { status: 'skipped', note: '找不到這封信（可能已刪除）' };
    thread = msg.getThread();
    // 同一串同一條規則只判定一次；不同規則的列答案不同（原因寫的是「另一條」）
    tid = String(thread.getId()) + '|' + ruleId;
    if (byThread[tid]) return byThread[tid];
    var res = gmailArchiveCheck_(thread, ruleId, ruleOf, ruleById);
    if (!res) {
      if (!live) res = { status: 'dry_run', note: '本來會封存' };
      else { thread.moveToArchive(); res = { status: 'archived', note: '已封存' }; }
    }
    byThread[tid] = res;
    return res;
  } catch (err) {
    return { status: 'failed', note: String(err && err.message || err).slice(0, 80) };
  }
}

/** 封存前的檢查；可以封回 null，不能封回 { status, note } */
function gmailArchiveCheck_(thread, ruleId, ruleOf, ruleById) {
  if (!thread.isInInbox()) return { status: 'archived', note: '已不在收件匣（對帳）' };
  var msgs = thread.getMessages();
  for (var i = 0; i < msgs.length; i++) {
    var other = ruleOf[String(msgs[i].getId())];
    if (other === undefined) return { status: 'skipped', note: '同串有 NeilOS 沒記錄的信' };
    if (other !== ruleId) return { status: 'skipped', note: '同串有別條規則（' + other + '）的信' };
  }
  var rule = ruleById[ruleId];
  if (!rule || !truthy_(rule.is_active)) return { status: 'skipped', note: '規則 ' + ruleId + ' 已停用或不存在' };
  if (gmailRuleInboxAction_(rule) !== 'archive') return { status: 'skipped', note: '規則 ' + ruleId + ' 已改成留下' };
  return null;
}

/** 最後一次控制員完成的摘要（Widget 與整理報告讀）。寫不進去不影響主流程 */
function gmailSaveLastRun_(now, processed, sweep, notes) {
  try {
    PropertiesService.getScriptProperties().setProperty(GMAIL_LAST_RUN_PROP, JSON.stringify({
      at: now.toISOString(), processed: processed, archived: sweep.archived || 0, dry_run: sweep.dry_run || 0,
      skipped: sweep.skipped || 0, failed: sweep.failed || 0, notes: notes.length
    }));
  } catch (err) {
    console.log('記不了 ' + GMAIL_LAST_RUN_PROP + '（主流程不受影響）：' + err);
  }
}

function gmailLastRun_() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(GMAIL_LAST_RUN_PROP);
    var o = raw ? JSON.parse(raw) : null;
    return o && typeof o === 'object' ? o : null;
  } catch (err) {
    return null;
  }
}

/** 附件白名單（D-9）：規則要存、不是電子報、副檔名 .pdf。原封不動：不解密、不解析。同名不覆蓋 */
function gmailSaveAttachments_(rule, msg) {
  if (!truthy_(rule.save_attachment) || rule.mail_type === 'newsletter') return [];
  var pdfs = msg.getAttachments().filter(function (a) { return /\.pdf$/i.test(a.getName()); });
  if (!pdfs.length) return [];
  var day = taipeiDateKey_(msg.getDate());
  var folder = gmailFolder_(GMAIL_DRIVE_ROOT.concat([rule.mail_type, day.slice(0, 7)])).folder;
  return pdfs.map(function (a) {
    var name = day + '_' + rule.source_name + '_' + a.getName();
    var same = folder.getFilesByName(name);
    if (same.hasNext()) return same.next().getUrl();
    return folder.createFile(a.copyBlob().setName(name)).getUrl();
  });
}

/** 從「我的雲端硬碟」一層層找，沒有就建。回 { folder, created }（created＝最後一層是這次建的） */
function gmailFolder_(path) {
  var folder = DriveApp.getRootFolder();
  var created = false;
  path.forEach(function (name) {
    var found = folder.getFoldersByName(name);
    created = !found.hasNext();
    folder = created ? folder.createFolder(name) : found.next();
  });
  return { folder: folder, created: created };
}

/** 規則的標籤＋NeilOS/已處理。標籤不存在就建 */
function gmailLabel_(thread, name, cache) {
  var names = [];
  var own = String(name == null ? '' : name).trim();
  if (own) names.push(own);
  names.push(GMAIL_DONE_LABEL);
  names.forEach(function (n) {
    var label = cache[n] || (cache[n] = GmailApp.getUserLabelByName(n) || GmailApp.createLabel(n));
    thread.addLabel(label);
  });
}

/**
 * 寫一列。msg_id 先把那一格設成純文字再 setValues：全是數字的 id 會被 Sheet 轉成數字、
 * 讀回來就對不上（appendRow 不管欄位格式，股票代號踩過，見 stock.gs writeStockRow_）
 */
function gmailAppendLog_(sheet, rec) {
  var headers = sheetHeaders_(sheet);
  var row = headers.map(function (h) { return rec[h] == null ? '' : rec[h]; });
  var target = sheet.getLastRow() + 1;
  if (target > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), target - sheet.getMaxRows());
  var col = headers.indexOf('msg_id') + 1;
  if (col) sheet.getRange(target, col, 1, 1).setNumberFormat('@');
  sheet.getRange(target, 1, 1, headers.length).setValues([row]);
}

/* ---------- 「初始化」（T1／T4） ---------- */

/**
 * 「初始化」的 Gmail 那一步。每一項都可重複執行：已存在就跳過，不重建、不清資料。
 * Drive／Gmail 還沒授權不算失敗（表與排程照樣建好），標 ⚠️ 說要去編輯器同意權限。
 */
function installGmail_() {
  var lines = [], warn = false;
  var rules = installGmailRules_();
  if (rules.level === 'warn') warn = true;
  var changed = !!rules.changed;
  lines.push(rules.text);

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var log = ss.getSheetByName(GMAIL_LOG_SHEET);
  if (!log || log.getLastRow() === 0) {
    log = log || ss.insertSheet(GMAIL_LOG_SHEET);
    log.getRange(1, 1, 1, GMAIL_LOG_HEADERS.length).setValues([GMAIL_LOG_HEADERS]);
    lines.push('新建 ' + GMAIL_LOG_SHEET);
    changed = true;
  } else {
    var l = ensureColumnsOnSheet_(log, GMAIL_LOG_HEADERS);
    if (l.added.length) changed = true;
    lines.push(GMAIL_LOG_SHEET + ' 已存在（' + (log.getLastRow() - 1) + ' 列）' +
      (l.added.length ? '，補上：' + l.added.join('、') : ''));
  }

  var users = installGmailFeature_();
  if (users.warn) warn = true;
  if (users.changed) changed = true;
  lines.push(users.text);

  var g = ensureColumnsOnSheet_(ensureLineGroupsSheet_(), ['cmd_gmail', 'notify_gmail']);
  if (g.reason) { warn = true; lines.push('⚠️ ' + LINE_GROUPS_SHEET + ' 沒有表頭，沒有補 cmd_gmail／notify_gmail'); }
  else {
    if (g.added.length) changed = true;
    lines.push(g.added.length ? LINE_GROUPS_SHEET + ' 補上：' + g.added.join('、') : LINE_GROUPS_SHEET + ' 欄位已齊備');
  }

  try {
    var f = gmailFolder_(GMAIL_DRIVE_ROOT);
    lines.push('Drive 資料夾 ' + GMAIL_DRIVE_ROOT.join('/') + '：' + (f.created ? '新建' : '已存在'));
    if (f.created) changed = true;
  } catch (err) {
    warn = true;
    lines.push('⚠️ Drive 還沒授權，資料夾沒有建：' + GMAIL_AUTH_HINT + '（會要求整個雲端硬碟的權限，GAS 的限制）');
  }

  try {
    GmailApp.getUserLabelByName(GMAIL_DONE_LABEL);
    lines.push('Gmail 授權 ✅');
  } catch (err) {
    warn = true;
    lines.push('⚠️ Gmail 還沒授權：' + GMAIL_AUTH_HINT);
  }

  // 觸發器由排程總管統一管（ADR-019 D-1），這裡不再自己裝
  lines.push('排程：由排程總管每天 ' + GMAIL_CONTROLLER_HOURS.join('、') + ' 點後第一輪執行');
  return { level: warn ? 'warn' : 'ok', changed: changed, text: lines.join('\n　') };
}

/**
 * line_users 補 feat_gmail。**這一次才新增**時只替管理者打勾（D-7）；之後誰的勾都不動。
 * 非管理者就算被勾了也讀不到 gmail_*（目前兩張表都在 NO_PWA_READ）
 */
function installGmailFeature_() {
  var users = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LINE_USERS_SHEET);
  if (!users) return { warn: true, text: '⚠️ 找不到 ' + LINE_USERS_SHEET + '，沒有補 feat_gmail' };
  var u = ensureColumnsOnSheet_(users, ['feat_gmail']);
  if (u.reason) return { warn: true, text: '⚠️ ' + LINE_USERS_SHEET + ' 沒有表頭，沒有補 feat_gmail' };
  if (!u.added.length) return { text: LINE_USERS_SHEET + ' 已有 feat_gmail' };
  var headers = sheetHeaders_(users);
  var admins = 0;
  if (users.getLastRow() >= 2) {
    users.getRange(2, 1, users.getLastRow() - 1, headers.length).getValues().forEach(function (row, i) {
      if (truthy_(row[headers.indexOf('is_admin')])) {
        users.getRange(i + 2, headers.indexOf('feat_gmail') + 1, 1, 1).setValues([['TRUE']]);
        admins++;
      }
    });
  }
  invalidateLineUsersCache_();
  return { changed: true, text: LINE_USERS_SHEET + ' 補上：feat_gmail（預設只開管理者 ' + admins + ' 人）' };
}


/**
 * 授權——部署後在 GAS 編輯器選這支按「執行」一次（比照 authorizeArchiveMail）。
 * 第一次同意權限是 Google 的規定，只能由部署者本人在編輯器按；LINE 進來的「初始化」沒有同意畫面。
 * 只讀：查一個標籤、看雲端硬碟根目錄的名字，不建任何東西。
 */
function authorizeGmailController() {
  // 選擇性授權：任何一個權限沒勾，就停下來重新跳出授權畫面（見 probeGmail）
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  GmailApp.getUserLabelByName(GMAIL_DONE_LABEL);
  console.log('✅ Gmail 權限已授權');
  console.log('✅ Drive 權限已授權（' + DriveApp.getRootFolder().getName() + '）');
  console.log('回 LINE 再傳一次「初始化」，Drive 資料夾就會建好');
  return { ok: true };
}

/* ========================================================================== */
/* PR-B：給 App 的管理員 API（T7 的後端）                                        */
/* PWA 一般 read／upsert 仍然碰不到 gmail_*（NO_PWA_READ／NO_PWA_WRITE 不變），     */
/* 只有這兩個驗過權限與欄位的 action。                                            */
/* ========================================================================== */

var GMAIL_BOOL_FIELDS = ['is_active', 'save_attachment', 'notify'];

/** 管理者＋feat_gmail（D-7）。非管理者就算被勾了 feat_gmail 也不行 */
function gmailForbidden_(caller, action) {
  var forbidden = adminForbidden_(caller, action);
  if (forbidden) return forbidden;
  if (canUse_(caller.user, 'feat_gmail')) return null;
  try { logTransaction_(SETTINGS_LOG_SOURCE, '失敗', action, '沒有「郵件」功能的權限', '', '', caller.line_id); } catch (err) {}
  return { error: 'forbidden' };
}

/**
 * what = rules（設定頁）／log（📬 郵件列表，新的在前，最多 GMAIL_VIEW_LIMIT 筆）／
 *        report（ADR-026 整理報告：依 processed_at 最近 days 天，含去向與封存模式）／archive（封存開關現況）
 */
function gmailView_(caller, what, opts) {
  var forbidden = gmailForbidden_(caller, 'gmailView ' + what);
  if (forbidden) return forbidden;
  opts = opts || {};
  if (what === 'rules') {
    var read = gmailRulesRead_();
    if (read.error) return { error: read.error };
    return { success: true, rules: read.rules.map(function (r) { return plainRecord_(r, GMAIL_RULES_HEADERS); }),
             parsers: Object.keys(GMAIL_PARSERS).sort(), mail_types: GMAIL_MAIL_TYPES.slice(),
             buckets: GMAIL_BUCKETS.slice(), inbox_actions: GMAIL_INBOX_ACTIONS.slice() };
  }
  if (what === 'log') {
    var log = sheetRecords_(SpreadsheetApp.getActiveSpreadsheet(), GMAIL_LOG_SHEET, {});
    if (log.error) return { error: log.error };
    var rows = log.rows.map(function (r) { return plainRecord_(r, GMAIL_LOG_HEADERS); });
    rows.sort(function (a, b) { return String(b.received_at).localeCompare(String(a.received_at)); });
    return { success: true, rows: rows.slice(0, GMAIL_VIEW_LIMIT), total: rows.length };
  }
  if (what === 'report') return gmailReport_(opts.days);
  if (what === 'archive') {
    var since = gmailArchiveLiveSince_();
    return { success: true, live: !!since, live_since: since, last_run: gmailLastRun_() };
  }
  return { error: 'unknown_view' };
}

var GMAIL_REPORT_FIELDS = ['msg_id', 'received_at', 'processed_at', 'rule_id', 'mail_type', 'source_name', 'subject', 'amount',
                           'due_date', 'status', 'gmail_link', 'bucket', 'requested_inbox_action', 'inbox_action_status', 'inbox_action_note'];

/** 整理報告：只回 gmail_log 有的東西（沒有內文）。舊列沒有 bucket 就依信種推，去向空白＝legacy */
function gmailReport_(days) {
  var n = Math.floor(Number(days));
  n = isFinite(n) && n >= 1 ? Math.min(n, GMAIL_REPORT_MAX_DAYS) : GMAIL_REPORT_DAYS;
  var log = sheetRecords_(SpreadsheetApp.getActiveSpreadsheet(), GMAIL_LOG_SHEET, {});
  if (log.error) return { error: log.error };
  var from = Date.now() - n * 86400000;
  var rows = [];
  log.rows.forEach(function (r) {
    var t = toTime_(r.processed_at);
    if (isNaN(t) || t < from) return;
    var o = plainRecord_(r, GMAIL_REPORT_FIELDS);
    if (GMAIL_BUCKETS.indexOf(gmailTrim_(o.bucket)) === -1) o.bucket = GMAIL_BUCKET_BY_TYPE[gmailTrim_(o.mail_type)] || 'fyi';
    rows.push(o);
  });
  rows.sort(function (a, b) { return String(b.processed_at).localeCompare(String(a.processed_at)); });
  var since = gmailArchiveLiveSince_();
  return { success: true, days: n, rows: rows, live: !!since, live_since: since, last_run: gmailLastRun_() };
}

/**
 * 正式封存開關（ADR-026 D-3）。只有管理員＋feat_gmail；打開存「開啟時間」（只影響之後處理的信），
 * 已經開著再開不改時間；關掉＝回到預演。每次切換都寫 logs（來源「設定」）
 */
function gmailArchiveSet_(caller, live) {
  var forbidden = gmailForbidden_(caller, 'gmailArchiveSet');
  if (forbidden) return forbidden;
  if (typeof live !== 'boolean') return { error: 'invalid_value' };
  var since = gmailArchiveLiveSince_();
  try {
    var props = PropertiesService.getScriptProperties();
    if (live && !since) { since = new Date().toISOString(); props.setProperty(GMAIL_ARCHIVE_PROP, since); }
    if (!live && since) { props.deleteProperty(GMAIL_ARCHIVE_PROP); since = ''; }
  } catch (err) {
    try { logTransaction_(SETTINGS_LOG_SOURCE, '失敗', 'gmailArchiveSet', '存不進指令碼屬性', String(err), '', caller.line_id); } catch (e) {}
    return { error: 'save_failed' };
  }
  settingsLog_(caller, 'gmailArchiveSet', live ? '正式封存：開' : '正式封存：關（回到預演）', since ? '開啟時間 ' + since : '');
  return { success: true, live: !!since, live_since: since };
}

/**
 * ▶️ 立即執行一條規則（ADR-031 #1）。限管理者＋feat_gmail（同 gmailRuleSet）。
 *   - days 只收 3／7／30（D-3）；其他值拒絕、不掃信
 *   - 只跑啟用中而且通過 gmailActiveRules_ 檢查的那一條（D-4）；不存在／停用／有問題 → 回錯誤、不掃信
 *   - 處理走排程同一條 gmailScanRules_（D-2），照樣以 gmail_log.msg_id 去重、不提供強制重跑（D-7）
 *   - 跟排程總管共用 LockService.getUserLock()：拿不到 → busy，什麼都不做
 *   - 不寫 gmail_last_run（D-8：Widget 的最後完成時間只代表排程）
 *   - 回傳逐封摘要（同排程 item，不含內文）；logs 只記規則 id、天數、封數（ADR-026 D-8）
 *   - 處理完接著「掃一遍」，只掃這條規則的列（ADR-031 #2／D-5），照預演／正式開關走；同在鎖內。
 *     掃描失敗只進 notes，不讓整次執行報失敗（信都已記好，下一輪排程會再掃）
 *   - 回傳 archive＝{ live, archived, dry_run, skipped, failed }（本次掃到的這條規則候選列，含先前預演／失敗待重掃的列），
 *     items[].inbox_action_status＝這次的去向（kept／archived／dry_run／skipped／failed；空＝本次沒掃到）
 *   - LINE 彙報（ADR-031 #3／D-6）：放鎖後才推，標頭「▶️ 手動執行｜{規則名}｜近 N 天」，分組、去向與 notify 規則沿用
 *     gmailDigestText_；收件群組同排程（啟用＋notify_gmail）。0 封且沒有封存失敗＝不推（D-8）。
 *     推播失敗只進 notes，不讓整次執行報失敗
 *   - 全部歷史（days＝'all'，後續票）：沒有日期下限，其餘（只跑這條、去重、共用鎖、封存掃描、彙報）全部照舊。
 *     一批最多掃 GMAIL_RUN_ALL_BUDGET_MS；沒掃完回 complete:false＋next_before（游標，毫秒），
 *     前端帶 before＝next_before 再按一次接著掃。游標不存任何地方（不新增永久資料、不排背景工作）；
 *     before 只收正整數而且不晚於現在，只能縮小範圍。3／7／30 天不收 before，回傳也不多欄位
 */
/** 續跑游標：正整數毫秒、轉得成有效的 Date、不晚於現在（容許 1 分鐘時鐘差） */
function gmailCursorValid_(cursor) {
  return typeof cursor === 'number' && isFinite(cursor) && cursor > 0 && Math.floor(cursor) === cursor &&
    cursor <= Date.now() + 60000 && !isNaN(new Date(cursor).getTime());
}
var GMAIL_RUN_DAYS = [3, 7, 30];
var GMAIL_RUN_ALL = 'all';
function gmailRunRule_(caller, ruleId, days, before) {
  var forbidden = gmailForbidden_(caller, 'gmailRunRule');
  if (forbidden) return forbidden;
  var id = gmailTrim_(ruleId);
  var all = days === GMAIL_RUN_ALL;
  var n = all ? GMAIL_RUN_ALL : typeof days === 'number' ? days : (/^\d+$/.test(gmailTrim_(days)) ? Number(gmailTrim_(days)) : NaN);
  var hasBefore = !(before === undefined || before === null || before === '');
  var cursor = hasBefore ? (typeof before === 'number' ? before : (/^\d+$/.test(gmailTrim_(before)) ? Number(gmailTrim_(before)) : NaN)) : 0;
  // 游標先驗證、再轉成時間或寫進 logs：超出 Date 範圍的有限數值（例如 9e15）轉 ISO 會丟例外
  var cursorOk = !hasBefore || gmailCursorValid_(cursor);
  var input = 'gmailRunRule ' + (id || '（沒有 rule_id）') + '｜' + (all ? '全部歷史' : (isNaN(n) ? gmailTrim_(days) : n) + ' 天') +
    (all && hasBefore && cursorOk ? '（續：' + new Date(cursor).toISOString() + ' 之前）' : '');
  var reject = function (code, why, extra) {
    try { logTransaction_(GMAIL_LOG_SOURCE, '失敗', input, why, '', '', caller.line_id); } catch (err) {}
    return Object.assign({ error: code }, extra || {});
  };
  if (!id) return reject('missing_rule_id', '沒有 rule_id', { permanent: true });
  if (!all && GMAIL_RUN_DAYS.indexOf(n) === -1) return reject('invalid_days', '天數只收 ' + GMAIL_RUN_DAYS.join('／') + '／全部歷史', { permanent: true });
  if (hasBefore && (!all || !cursorOk)) {
    return reject('invalid_cursor', '續跑游標不對（只有全部歷史收、要正整數毫秒且不晚於現在）', { permanent: true });
  }

  var read = gmailRulesRead_();
  if (read.error) return reject(read.error, '讀不到 ' + GMAIL_RULES_SHEET);
  var rule = read.rules.filter(function (r) { return gmailTrim_(r.rule_id) === id; })[0];
  if (!rule) return reject('rule_not_found', '規則不存在', { permanent: true });
  if (!truthy_(rule.is_active)) return reject('rule_inactive', '規則已停用', { permanent: true });
  // 同一套檢查（含 rule_id 重複）：看整張表，才抓得到「跟別條撞號」
  var checkNotes = [];
  var ok = gmailActiveRules_(read.rules, checkNotes).filter(function (r) { return gmailTrim_(r.rule_id) === id; })[0];
  var mine = checkNotes.filter(function (t) { return t.indexOf('規則 ' + id + ' ') === 0; });
  if (!ok) return reject('rule_invalid', '規則沒通過檢查', { permanent: true, notes: mine });
  // 全部歷史逐封比主旨：subject_kw 有看不懂的寫法就整條不跑（不問 Gmail、不拿鎖），講清楚哪裡看不懂
  if (all) {
    var kwParsed = gmailSubjectParse_(rule.subject_kw);
    if (!kwParsed.ok) {
      return reject('unsupported_subject_kw', '主旨關鍵字全部歷史看不懂：' + kwParsed.why,
        { permanent: true, notes: ['規則 ' + id + ' 主旨關鍵字有全部歷史不支援的寫法（' + kwParsed.why + '），沒有執行'] });
    }
  }

  var log = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(GMAIL_LOG_SHEET);
  if (!log || !sheetHeaders_(log).length) return reject('no_log_sheet', '沒有 ' + GMAIL_LOG_SHEET + ' 分頁');

  var lock = LockService.getUserLock();
  if (!lock.tryLock(0)) return { error: 'busy' };          // 排程正在跑：暫時性，不寫 logs、可以重按
  var now = new Date();
  var notes = mine.slice();
  var acc = { processed: 0, saved: 0, items: [] };
  var sweep = { byId: {}, archived: 0, dry_run: 0, skipped: 0, failed: 0, live: false, notes: [] };
  try {
    var scanOpts = all ? { all: true, before: cursor, deadline: gmailClock_() + GMAIL_RUN_ALL_BUDGET_MS } : null;
    gmailScanRules_([ok], all ? 0 : n, log, gmailLogIds_(log), now, notes, acc, scanOpts);   // 鎖內才讀 gmail_log：去重看的是最新的
    if (all && !acc.complete) notes.push('還沒掃完：' + taipeiDateKey_(new Date(acc.next_before)) + '（含）以前的信還沒看完，再按「繼續掃」接著掃');
    try { sweep = gmailArchiveSweep_(log, read.rules, now, id); }
    catch (err) { notes.push('封存掃描失敗（' + String(err && err.message || err) + '），信都已記錄，下一輪排程再掃'); }
    (sweep.notes || []).forEach(function (t) { notes.push(t); });
    acc.items.forEach(function (it) { if (sweep.byId[it.msg_id]) it.inbox_action_status = sweep.byId[it.msg_id]; });
  } catch (err) {
    try { logTransaction_(GMAIL_LOG_SOURCE, '失敗', input, '例外中止（已處理 ' + acc.processed + ' 封）', String(err), '', caller.line_id); } catch (e) {}
    return { error: 'run_failed', processed: acc.processed, saved: acc.saved };
  } finally {
    lock.releaseLock();
  }
  var pushNotes = [];          // 推播成敗也進 logs（ADR-026 D-7b），不存訊息內容
  if (acc.items.length || sweep.failed) {
    try { gmailPushDigest_(gmailRunRuleDigest_(acc.items, ok, n, now, sweep, all ? !!acc.complete : true), pushNotes); }
    catch (err) { pushNotes.push('彙報沒有推（' + String(err && err.message || err) + '）'); }
    pushNotes.forEach(function (t) { notes.push(t); });
  }
  try {
    var fate = [];             // 只記數量（同排程的 logs 寫法），不含主旨與內文
    if (sweep.archived) fate.push('封存 ' + sweep.archived);
    if (sweep.dry_run) fate.push('預演 ' + sweep.dry_run);
    if (sweep.skipped) fate.push('跳過 ' + sweep.skipped);
    if (sweep.failed) fate.push('封存失敗 ' + sweep.failed);
    logTransaction_(GMAIL_LOG_SOURCE, '成功', input, '處理 ' + acc.processed + ' 封' + (fate.length ? '，' + fate.join('／') : '') +
      (all ? (acc.complete ? '，全部歷史已掃完' : '，未掃完（游標 ' + (gmailCursorValid_(acc.next_before) ? new Date(acc.next_before).toISOString() : String(acc.next_before)) + '）') : ''), pushNotes.join('｜'), '', caller.line_id);
  } catch (err) {}
  var res = {
    success: true, rule_id: id, source_name: gmailTrim_(ok.source_name), days: n,
    processed: acc.processed, saved: acc.saved, notes: notes,
    archive: { live: !!sweep.live, archived: sweep.archived || 0, dry_run: sweep.dry_run || 0,
               skipped: sweep.skipped || 0, failed: sweep.failed || 0 },
    items: acc.items.map(function (it) {
      return { msg_id: it.msg_id, received_at: it.received_at, subject: it.subject, source_name: it.source_name,
               mail_type: it.mail_type, bucket: it.bucket, status: it.status, amount: it.amount, due_date: it.due_date,
               attachment_url: it.attachment_url, gmail_link: it.gmail_link,
               requested_inbox_action: it.requested_inbox_action, inbox_action_status: it.inbox_action_status };
    })
  };
  if (all) { res.complete = !!acc.complete; res.next_before = acc.complete ? null : acc.next_before; }
  return res;
}

/** ▶️ 手動執行的 LINE 彙報文字：只換標頭，其餘同排程彙報（ADR-031 D-6）。全部歷史沒掃完的那批標「未掃完」 */
function gmailRunRuleDigest_(items, rule, days, now, sweep, complete) {
  var span = days === GMAIL_RUN_ALL ? '全部歷史' + (complete === false ? '（未掃完）' : '') : '近 ' + days + ' 天';
  var title = '▶️ 手動執行｜' + (gmailTrim_(rule.source_name) || ('規則 ' + gmailTrim_(rule.rule_id))) + '｜' + span;
  return gmailDigestText_(items, taipeiDateKey_(now), sweep, title);
}

/**
 * 即時內文（ADR-026 D-10）：從 Gmail 讀純文字，不存副本（不寫 Sheet／Drive／快取）、不回 HTML。
 * msg_id 必須在 gmail_log 裡——不能拿來讀任意信件。每次讀取寫一筆 logs（來源「郵件」）：
 * 只有 msg_id、來源名稱與 bucket，不含主旨與內文（月底覆盤「電子報在 NeilOS 被讀幾封」靠它，D-11）
 */
function gmailBody_(caller, msgId) {
  var forbidden = gmailForbidden_(caller, 'gmailBody');
  if (forbidden) return forbidden;
  var id = gmailTrim_(msgId);
  if (!id) return { error: 'missing_msg_id' };
  var log = sheetRecords_(SpreadsheetApp.getActiveSpreadsheet(), GMAIL_LOG_SHEET, {});
  if (log.error) return { error: log.error };
  var row = log.rows.filter(function (r) { return gmailTrim_(r.msg_id) === id; })[0];
  var fail = function (why, code) {
    try { logTransaction_(GMAIL_LOG_SOURCE, '失敗', 'gmailBody ' + id, why, '', '', caller.line_id); } catch (e) {}
    return { error: code };
  };
  if (!row) return fail('不在 gmail_log，拒絕讀取', 'not_in_log');
  var bucket = GMAIL_BUCKETS.indexOf(gmailTrim_(row.bucket)) !== -1 ? gmailTrim_(row.bucket) : (GMAIL_BUCKET_BY_TYPE[gmailTrim_(row.mail_type)] || 'fyi');
  var msg = null;
  try { msg = GmailApp.getMessageById(id); } catch (err) { msg = null; }
  if (!msg) return fail('Gmail 找不到這封信（可能已刪除）', 'not_found');
  var text;
  try { text = String(msg.getPlainBody() || ''); }
  catch (err) { return fail('讀不到內文（' + String(err && err.message || err).slice(0, 80) + '）', 'read_failed'); }
  var truncated = text.length > GMAIL_BODY_MAX;
  if (truncated) text = text.slice(0, GMAIL_BODY_MAX);
  try {
    logTransaction_(GMAIL_LOG_SOURCE, '成功', 'gmailBody ' + id, gmailTrim_(row.source_name) + '｜' + bucket,
      truncated ? '超過 ' + GMAIL_BODY_MAX + ' 字已截斷' : '', '', caller.line_id);
  } catch (e) {}
  return { success: true, msg_id: id, text: text, truncated: truncated, source_name: gmailTrim_(row.source_name),
           subject: gmailTrim_(row.subject), bucket: bucket, gmail_link: gmailTrim_(row.gmail_link) };
}

/**
 * 新增或編輯一條規則。rule_id 留白＝新增（取最大的數字＋1）；有 rule_id＝只改送來的欄位。
 * 停用＝is_active FALSE，不刪列：gmail_log 裡的舊信還指著這個 rule_id。
 */
function gmailRuleSet_(caller, input) {
  var forbidden = gmailForbidden_(caller, 'gmailRuleSet');
  if (forbidden) return forbidden;
  input = input || {};
  var read = gmailRulesRead_();
  if (read.error) return { error: read.error };
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(GMAIL_RULES_SHEET);

  var id = String(input.rule_id == null ? '' : input.rule_id).trim();
  var rule;
  if (id) {
    var found = read.rules.filter(function (r) { return String(r.rule_id).trim() === id; })[0];
    if (!found) return { error: 'rule_not_found', rule_id: id };
    rule = plainRecord_(found, GMAIL_RULES_HEADERS);
  } else {
    var max = 0;
    read.rules.forEach(function (r) { var n = Number(r.rule_id); if (isFinite(n) && n > max) max = n; });
    rule = plainRecord_({ is_active: true }, GMAIL_RULES_HEADERS);
    rule.rule_id = max + 1;
  }
  GMAIL_RULES_HEADERS.forEach(function (h) {
    if (h !== 'rule_id' && Object.prototype.hasOwnProperty.call(input, h)) rule[h] = input[h];
  });
  // ADR-026：新規則預設留下、bucket 依信種（D-12：save_attachment 沒送就是 FALSE，不再依帳單自動勾）
  if (!id) {
    if (!gmailTrim_(rule.inbox_action)) rule.inbox_action = 'keep';
    if (!gmailTrim_(rule.bucket)) rule.bucket = GMAIL_BUCKET_BY_TYPE[gmailTrim_(rule.mail_type)] || '';
  }
  var action = gmailTrim_(rule.inbox_action), bucket = gmailTrim_(rule.bucket);
  if (Object.prototype.hasOwnProperty.call(input, 'inbox_action') && action && GMAIL_INBOX_ACTIONS.indexOf(action) === -1) return { error: 'invalid_inbox_action' };
  if (Object.prototype.hasOwnProperty.call(input, 'bucket') && bucket && GMAIL_BUCKETS.indexOf(bucket) === -1) return { error: 'invalid_bucket' };
  GMAIL_RULES_HEADERS.forEach(function (h) {
    if (GMAIL_BOOL_FIELDS.indexOf(h) !== -1) rule[h] = truthy_(rule[h]) ? 'TRUE' : 'FALSE';
    else if (h !== 'rule_id') rule[h] = String(rule[h] == null ? '' : rule[h]).trim();
  });

  if (!rule.source_name) return { error: 'missing_source_name' };
  // 停用中的規則控制員不會用：不擋，否則一條填錯的舊規則連「先停用」都做不到
  if (rule.is_active === 'TRUE') {
    if (GMAIL_MAIL_TYPES.indexOf(rule.mail_type) === -1) return { error: 'invalid_mail_type' };
    if (!gmailRuleQuery_(rule, GMAIL_SCAN_DAYS)) return { error: 'empty_query' };
    // 只擋「這次選了」不認得的解析器。規則上留著的舊值控制員本來就當留白（gmailActiveRules_ 警告），
    // 不能因為它就連「取消存 PDF」都存不進去（Neil 2026-10-20）
    var parserSent = Object.prototype.hasOwnProperty.call(input, 'parser');
    if (parserSent && rule.parser && !GMAIL_PARSERS[rule.parser]) return { error: 'unknown_parser', parser: rule.parser };
  }

  upsertRow_(sheet, sheetHeaders_(sheet), rule, GMAIL_RULES_SHEET, 'rule_id');
  settingsLog_(caller, 'gmailRuleSet ' + rule.source_name, (id ? '修改' : '新增') + ' rule_id=' + rule.rule_id,
    'is_active=' + rule.is_active + '｜mail_type=' + rule.mail_type + '｜bucket=' + rule.bucket + '｜inbox_action=' + rule.inbox_action);
  return { success: true, rule: rule };
}
