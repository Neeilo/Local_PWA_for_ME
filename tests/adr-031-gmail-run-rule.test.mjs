/**
 * ADR-031 #1（後端）：gmailRunRule——▶️ 立即執行一條郵件規則
 *
 * 為什麼有這批測試（失效的代價都落在管理者的真信箱與排程上）：
 *   1. 權限：只有管理者＋feat_gmail（同 gmailRuleSet）；郵件模組關掉時誰都不行。拒絕時連 Gmail 都不問
 *   2. 天數只收 3／7／30：其他值（含 5、'7d'、沒帶）一律拒絕、不掃信——掃描範圍不能被任意放大
 *   3. 只處理指定那一條規則：別條規則的寄件者就算在信箱裡也不能被這次處理（不然 ▶️ 等於跑整輪排程）
 *   4. 停用／不存在／沒通過檢查（查詢條件全空、rule_id 撞號）的規則不掃信
 *   5. 跟排程總管共用 user lock：排程在跑時回 busy、什麼都不寫；跑完一定放鎖（不然排程會一直 busy）
 *   6. msg_id 去重照舊：已在 gmail_log 的信不重做；連按兩次第二次 0 封
 *   7. 不寫 gmail_last_run（D-8：Widget 的「最後完成」只代表排程）
 *   8. 回傳逐封摘要但不含內文；logs 只記規則 id、天數、封數（不含主旨、內文、金額）
 *   9. 走真的 PWA 路由（要 token）
 * 排程既有行為由 adr-016-controller／adr-026-mail-archive 的原測試守住（本票沒改它們的期待值）。
 *
 * 跑法：npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadCodeGs, FakeSheet } from './fake-apps-script.mjs';

const RULE_HEADERS = ['rule_id', 'is_active', 'source_name', 'mail_type', 'bill_category', 'from', 'subject_kw',
                      'label', 'save_attachment', 'notify', 'parser', 'note', 'inbox_action', 'bucket'];
const LOG_HEADERS = ['msg_id', 'received_at', 'rule_id', 'mail_type', 'source_name', 'subject', 'amount', 'due_date',
                     'status', 'attachment_url', 'gmail_link', 'processed_at',
                     'bucket', 'requested_inbox_action', 'inbox_action_status', 'inbox_action_at', 'inbox_action_note'];

// gmailRunRule_ 用當下時間（PWA 動作沒有注入時間），信的日期跟著現在算
const daysAgo = (d) => new Date(Date.now() - d * 86400000);

const rulesSheet = (rows) => new FakeSheet('gmail_rules', [RULE_HEADERS,
  ...rows.map((o) => RULE_HEADERS.map((h) => (o[h] === undefined ? '' : o[h])))]);
const logSheet = (rows = []) => new FakeSheet('gmail_log', [LOG_HEADERS,
  ...rows.map((o) => LOG_HEADERS.map((h) => (o[h] === undefined ? '' : o[h])))]);

// 合成資料：寄件者都用保留網域
const NEWS = { rule_id: 10050, is_active: 'TRUE', source_name: '電子報 A', mail_type: 'newsletter', from: 'news@example.com',
               notify: 'TRUE', inbox_action: 'keep', bucket: 'news' };
const OTHER = { rule_id: 10060, is_active: 'TRUE', source_name: '電子報 B', mail_type: 'newsletter', from: 'digest@example.org',
                notify: 'TRUE', inbox_action: 'keep', bucket: 'news' };
const OFF = { rule_id: 10070, is_active: 'FALSE', source_name: '停用的', mail_type: 'newsletter', from: 'off@example.net' };
const EMPTY = { rule_id: 10080, is_active: 'TRUE', source_name: '空條件', mail_type: 'newsletter', from: '', subject_kw: '' };

const msg = (id, from, date, body = '機密內文') => ({ id, from, subject: '主旨' + id, date, body });
const thread = (id, messages) => ({ id, messages, labels: new Set() });

/** 假 GmailApp：記下每一次呼叫與查詢字串；沒列的方法一呼叫就丟例外（不能標已讀、刪信、封存） */
function fakeGmail(threads) {
  const touched = [];
  const queries = [];
  const labels = {};
  const guarded = (kind, impl) => new Proxy({}, {
    get: (_o, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      touched.push(kind + '.' + prop);
      if (prop in impl) return impl[prop];
      return () => { throw new Error('不該呼叫 ' + kind + '.' + prop); };
    }
  });
  const wrapMsg = (m) => guarded('message', {
    getId: () => m.id, getFrom: () => m.from, getSubject: () => m.subject, getDate: () => m.date,
    getPlainBody: () => m.body, getAttachments: () => []
  });
  const wrapThread = (t) => guarded('thread', {
    getId: () => t.id,
    getPermalink: () => 'https://mail.google.com/mail/u/0/#all/' + t.id,
    getMessages: () => t.messages.map(wrapMsg),
    addLabel: (l) => { t.labels.add(l.getName()); return t; }
  });
  const GmailApp = guarded('GmailApp', {
    search: (q, _s, max) => { queries.push(q); return threads.filter((t) => t.messages.some((m) => q.includes(m.from))).slice(0, max).map(wrapThread); },
    getUserLabelByName: (n) => labels[n] || null,
    createLabel: (n) => { labels[n] = guarded('label', { getName: () => n }); return labels[n]; }
  });
  return { GmailApp, touched, queries };
}

const ME = 'Uadmin', MEMBER = 'Umember';
const ADMIN = { line_id: ME, user: { line_id: ME, is_active: 'TRUE', is_admin: 'TRUE', feat_gmail: 'TRUE' } };
const MEMBER_CALLER = { line_id: MEMBER, user: { line_id: MEMBER, is_active: 'TRUE', is_admin: '', feat_gmail: 'TRUE' } };
const NO_FEAT = { line_id: ME, user: { line_id: ME, is_active: 'TRUE', is_admin: 'TRUE', feat_gmail: '' } };
const LAST_RUN = JSON.stringify({ at: '2026-12-01T08:00:00.000Z', processed: 3 });

function env({ rules = [NEWS, OTHER, OFF, EMPTY], threads = [], log = logSheet(), extraSheets = {}, tokens = {} } = {}) {
  const gmail = fakeGmail(threads);
  const e = loadCodeGs({
    extraFiles: ['line-router.gs', 'sheet-guide.gs'], propsWritable: true, tokens,
    properties: { gmail_last_run: LAST_RUN },
    sheets: Object.assign({ gmail_rules: rulesSheet(rules), gmail_log: log }, extraSheets),
    overrides: { GmailApp: gmail.GmailApp }
  });
  return Object.assign(e, { gmail, run: (caller, id, days) => e.call('gmailRunRule_', caller, id, days) });
}
const logRows = (e) => e.sheets.gmail_log.toRecords();
const runLogs = (e) => e.transactions.filter((x) => /^gmailRunRule /.test(x[2]));
const BOTH = () => [
  thread('t1', [msg('a1', 'news@example.com', daysAgo(1))]),
  thread('t2', [msg('b1', 'digest@example.org', daysAgo(1))])
];

/* ========================================================================== */
describe('成功：只處理指定那一條規則', () => {

  test('只動這條規則的信；回逐封摘要（不含內文）；gmail_log 寫一列、貼標籤', () => {
    const e = env({ threads: BOTH() });
    const r = e.run(ADMIN, 10050, 3);
    assert.equal(r.success, true);
    assert.equal(r.processed, 1);
    assert.equal(r.rule_id, '10050');
    assert.equal(r.days, 3);
    assert.deepEqual(r.items.map((it) => it.msg_id), ['a1']);
    assert.equal(r.items[0].subject, '主旨a1');
    assert.equal(r.items[0].source_name, '電子報 A');
    assert.ok(!JSON.stringify(r).includes('機密內文'), '回傳不含內文');
    assert.deepEqual(logRows(e).map((x) => x.msg_id), ['a1'], '別條規則的信（b1）不能被這次處理');
    assert.equal(e.gmail.queries.length, 1, '只查一條規則');
    assert.ok(e.gmail.queries[0].includes('news@example.com') && e.gmail.queries[0].includes('newer_than:3d'));
  });

  test('不寫 gmail_last_run（Widget 的最後完成只代表排程）', () => {
    const e = env({ threads: BOTH() });
    assert.equal(e.run(ADMIN, 10050, 7).processed, 1);
    assert.equal(e.properties.gmail_last_run, LAST_RUN);
  });

  test('logs 只記規則 id、天數、封數；不含主旨、內文', () => {
    const e = env({ threads: BOTH() });
    e.run(ADMIN, 10050, 7);
    const rows = runLogs(e);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].slice(0, 4), ['郵件', '成功', 'gmailRunRule 10050｜7 天', '處理 1 封']);
    assert.equal(rows[0][6], ME);
    assert.ok(!JSON.stringify(rows).includes('主旨') && !JSON.stringify(rows).includes('機密'));
  });

  test('0 封也是成功（沒有新信）', () => {
    const e = env({ threads: [] });
    const r = e.run(ADMIN, 10050, 3);
    assert.equal(r.success, true);
    assert.equal(r.processed, 0);
    assert.deepEqual(r.items, []);
  });
});

/* ========================================================================== */
describe('天數只收 3／7／30', () => {

  test('邊界：5 天前的信，3 天不處理、7 天處理；29 天前的信 30 天處理', () => {
    const threads = () => [thread('t1', [msg('d5', 'news@example.com', daysAgo(5))]),
                           thread('t2', [msg('d29', 'news@example.com', daysAgo(29))])];
    const e3 = env({ threads: threads() });
    assert.equal(e3.run(ADMIN, 10050, 3).processed, 0);
    const e7 = env({ threads: threads() });
    assert.deepEqual(e7.run(ADMIN, 10050, 7).items.map((x) => x.msg_id), ['d5']);
    const e30 = env({ threads: threads() });
    assert.deepEqual(e30.run(ADMIN, 10050, 30).items.map((x) => x.msg_id).sort(), ['d29', 'd5']);
    assert.ok(e30.gmail.queries[0].includes('newer_than:30d'));
  });

  test('數字字串照收（"7"）；其他值一律 invalid_days、permanent，且不問 Gmail', () => {
    assert.equal(env({ threads: BOTH() }).run(ADMIN, 10050, '7').success, true);
    for (const bad of [5, 0, 31, 90, -3, 3.5, '7d', '', null, undefined, 'abc']) {
      const e = env({ threads: BOTH() });
      const r = e.run(ADMIN, 10050, bad);
      assert.equal(r.error, 'invalid_days', String(bad));
      assert.equal(r.permanent, true);
      assert.equal(e.gmail.touched.length, 0, '沒有掃信：' + String(bad));
      assert.equal(logRows(e).length, 0);
    }
  });
});

/* ========================================================================== */
describe('規則不能跑的情況：不掃信', () => {

  test('停用 → rule_inactive；不存在 → rule_not_found；沒帶 → missing_rule_id', () => {
    const e = env({ threads: [thread('t9', [msg('x1', 'off@example.net', daysAgo(1))])] });
    assert.equal(e.run(ADMIN, 10070, 3).error, 'rule_inactive');
    assert.equal(e.run(ADMIN, 99999, 3).error, 'rule_not_found');
    assert.equal(e.run(ADMIN, '', 3).error, 'missing_rule_id');
    assert.equal(e.gmail.touched.length, 0);
    assert.equal(logRows(e).length, 0);
    assert.equal(runLogs(e).filter((x) => x[1] === '失敗').length, 3, '拒絕也記 logs');
  });

  test('沒通過檢查（查詢條件全空、rule_id 撞號）→ rule_invalid，帶原因', () => {
    const e = env();
    const r = e.run(ADMIN, 10080, 3);
    assert.equal(r.error, 'rule_invalid');
    assert.ok(r.notes.some((n) => /寄件者與主旨關鍵字都是空的/.test(n)));
    const dup = env({ rules: [NEWS, Object.assign({}, OTHER, { rule_id: 10050 })], threads: BOTH() });
    const d = dup.run(ADMIN, 10050, 3);
    // 跟排程同一套 gmailActiveRules_：撞號時排在前面的那條照跑、後面那條略過，並把撞號講出來
    assert.equal(d.success, true);
    assert.deepEqual(d.items.map((x) => x.msg_id), ['a1']);
    assert.ok(d.notes.some((n) => /rule_id 10050 重複/.test(n)));
    assert.equal(e.gmail.touched.length, 0);
  });
});

/* ========================================================================== */
describe('權限', () => {

  test('不是管理者、沒有 feat_gmail → forbidden，不問 Gmail、不寫 gmail_log', () => {
    const e = env({ threads: BOTH() });
    assert.equal(e.run(MEMBER_CALLER, 10050, 3).error, 'forbidden');
    assert.equal(e.run(NO_FEAT, 10050, 3).error, 'forbidden');
    assert.equal(e.gmail.touched.length, 0);
    assert.equal(logRows(e).length, 0);
  });

  test('郵件模組總開關關掉 → 管理者也 forbidden', () => {
    const REG_H = ['module_id', 'name', 'category', 'icon', 'enabled', 'permission', 'load_policy', 'sort'];
    const e = env({ threads: BOTH(), extraSheets: {
      _module_registry: new FakeSheet('_module_registry', [REG_H, ['mail', '郵件', '', '', 'FALSE', '', 'lazy', 10]]) } });
    assert.equal(e.run(ADMIN, 10050, 3).error, 'forbidden');
    assert.equal(e.gmail.touched.length, 0);
  });
});

/* ========================================================================== */
describe('鎖：跟排程總管共用 user lock', () => {

  test('排程正在跑（user lock 被佔）→ busy；不問 Gmail、不寫任何東西', () => {
    const e = env({ threads: BOTH() });
    e.lock.userBusy = true;
    const r = e.run(ADMIN, 10050, 3);
    assert.deepEqual(r, { error: 'busy' });
    assert.equal(e.gmail.touched.length, 0);
    assert.equal(logRows(e).length, 0);
    assert.equal(e.properties.gmail_last_run, LAST_RUN);
  });

  test('跑完一定放鎖（成功、處理中丟例外都一樣）', () => {
    const e = env({ threads: BOTH() });
    e.run(ADMIN, 10050, 3);
    assert.equal(e.lock.userHeld, false);
    // 寫 gmail_log 時壞掉：回 run_failed，鎖照樣放掉
    const broken = env({ threads: BOTH() });
    broken.sheets.gmail_log.setValues = () => { throw new Error('Sheet 壞了'); };
    broken.sheets.gmail_log.getRange = ((orig) => function (...a) {
      const rg = orig.apply(this, a);
      rg.setValues = () => { throw new Error('Sheet 壞了'); };
      return rg;
    })(broken.sheets.gmail_log.getRange);
    const r = broken.run(ADMIN, 10050, 3);
    assert.equal(r.error, 'run_failed');
    assert.equal(broken.lock.userHeld, false);
    assert.ok(runLogs(broken).some((x) => x[1] === '失敗' && /例外中止/.test(x[3])));
  });
});

/* ========================================================================== */
describe('去重（msg_id）', () => {

  test('連按兩次：第二次 0 封；gmail_log 只有一列', () => {
    const e = env({ threads: BOTH() });
    assert.equal(e.run(ADMIN, 10050, 7).processed, 1);
    const again = e.run(ADMIN, 10050, 7);
    assert.equal(again.success, true);
    assert.equal(again.processed, 0);
    assert.equal(logRows(e).length, 1);
  });

  test('排程已處理過（已在 gmail_log）的信不重做，拉長到 30 天也一樣', () => {
    const e = env({ threads: BOTH(), log: logSheet([{ msg_id: 'a1', rule_id: 10050 }]) });
    assert.equal(e.run(ADMIN, 10050, 30).processed, 0);
    assert.equal(logRows(e).length, 1);
  });
});

/* ========================================================================== */
describe('PWA 路由', () => {

  test('gmailRunRule 在 Code.gs 登記、要 token；參數 rule_id／days', () => {
    const TOK = 'tok-admin';
    const e = env({ threads: BOTH(), tokens: { [TOK]: ME }, extraSheets: {
      line_users: new FakeSheet('line_users', [['line_id', 'is_active', 'is_admin', 'feat_gmail'], [ME, 'TRUE', 'TRUE', 'TRUE']]) } });
    const post = (b) => JSON.parse(e.call('handlePwaSync_', { postData: { contents: JSON.stringify(Object.assign({ trigger: 'manual' }, b)) } }).body);
    assert.ok(post({ action: 'gmailRunRule', rule_id: '10050', days: 3 }).error, '沒有 token 不行');
    const r = post({ token: TOK, action: 'gmailRunRule', rule_id: '10050', days: 3 });
    assert.equal(r.success, true);
    assert.equal(r.processed, 1);
    assert.equal(post({ token: TOK, action: 'gmailRunRule', rule_id: '10050', days: 14 }).error, 'invalid_days');
  });
});
