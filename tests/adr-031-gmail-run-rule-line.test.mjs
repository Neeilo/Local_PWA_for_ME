/**
 * ADR-031 #3（後端）：▶️ 立即執行一條規則後的 LINE 手動彙報（D-6、D-8）
 *
 * 為什麼有這批測試（失效的代價：群組被洗版、或手動處理的信從彙報裡消失）：
 *   1. 標頭寫「▶️ 手動執行｜{規則名}｜近 N 天」，跟排程彙報分得出來；分組、去向、notify 逐封列沿用排程那套
 *   2. 0 封且沒有封存失敗 → 不推（D-8）；0 封但有封存失敗 → 要推（失敗要讓人知道）
 *   3. 收件群組同排程：啟用＋notify_gmail；沒開的群組收不到
 *   4. 推播失敗或讀不到群組表只進 notes 與 logs，整次執行仍成功
 *   5. 排程彙報的標頭格式不變
 *   6. 推的文字不含內文；logs 記推播成敗但不存訊息內容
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

// gmailRunRule_ 用當下時間（PWA 動作沒有注入時間），信與列的日期跟著現在算
const daysAgo = (d) => new Date(Date.now() - d * 86400000);

const rulesSheet = (rows) => new FakeSheet('gmail_rules', [RULE_HEADERS,
  ...rows.map((o) => RULE_HEADERS.map((h) => (o[h] === undefined ? '' : o[h])))]);
const logSheet = (rows = []) => new FakeSheet('gmail_log', [LOG_HEADERS,
  ...rows.map((o) => LOG_HEADERS.map((h) => (o[h] === undefined ? '' : o[h])))]);

// 合成資料：寄件者都用保留網域；A、B 兩條都是封存規則，C 是留下
const A = { rule_id: 10050, is_active: 'TRUE', source_name: '電子報 A', mail_type: 'newsletter', from: 'news@example.com',
            notify: 'TRUE', inbox_action: 'archive', bucket: 'news' };
const B = { rule_id: 10060, is_active: 'TRUE', source_name: '電子報 B', mail_type: 'newsletter', from: 'digest@example.org',
            notify: 'TRUE', inbox_action: 'archive', bucket: 'news' };
const C = { rule_id: 10070, is_active: 'TRUE', source_name: '通知 C', mail_type: 'newsletter', from: 'notice@example.net',
            notify: 'TRUE', inbox_action: 'keep', bucket: 'fyi' };

const msg = (id, from, date, body = '機密內文') => ({ id, from, subject: '主旨' + id, date, body });
const thread = (id, messages, { inbox = true } = {}) => ({ id, messages, inbox, labels: new Set() });

/** 假 GmailApp：只放行白名單；沒列的方法（標已讀、刪信、星號……）一呼叫就丟例外。moveToArchive 另外記下來 */
function fakeGmail(threads, { archiveFails = 0 } = {}) {
  const touched = [];
  const archived = [];
  const looked = [];           // getMessageById 問過哪些 msg_id
  let fails = archiveFails;
  const labels = {};
  const guarded = (kind, impl) => new Proxy({}, {
    get: (_o, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      touched.push(kind + '.' + prop);
      if (prop in impl) return impl[prop];
      return () => { throw new Error('不該呼叫 ' + kind + '.' + prop); };
    }
  });
  const wrapMsg = (t, m) => guarded('message', {
    getId: () => m.id, getFrom: () => m.from, getSubject: () => m.subject, getDate: () => m.date,
    getPlainBody: () => m.body, getAttachments: () => [], getThread: () => wrapThread(t)
  });
  const wrapThread = (t) => guarded('thread', {
    getId: () => t.id,
    getPermalink: () => 'https://mail.google.com/mail/u/0/#all/' + t.id,
    getMessages: () => t.messages.map((m) => wrapMsg(t, m)),
    addLabel: (l) => { t.labels.add(l.getName()); return t; },
    isInInbox: () => t.inbox,
    moveToArchive: () => {
      if (fails > 0) { fails--; throw new Error('Service invoked too many times'); }
      archived.push(t.id); t.inbox = false; return t;
    }
  });
  const GmailApp = guarded('GmailApp', {
    search: (q, _s, max) => threads.filter((t) => t.messages.some((m) => q.includes(m.from))).slice(0, max).map(wrapThread),
    getUserLabelByName: (n) => labels[n] || null,
    createLabel: (n) => { labels[n] = guarded('label', { getName: () => n }); return labels[n]; },
    getMessageById: (id) => {
      looked.push(id);
      for (const t of threads) { const m = t.messages.find((x) => x.id === id); if (m) return wrapMsg(t, m); }
      return null;
    }
  });
  return { GmailApp, touched, archived, looked };
}

const ME = 'Uadmin';
const ADMIN = { line_id: ME, user: { line_id: ME, is_active: 'TRUE', is_admin: 'TRUE', feat_gmail: 'TRUE' } };
const LAST_RUN = JSON.stringify({ at: '2026-12-01T08:00:00.000Z', processed: 3 });
const LIVE = () => daysAgo(2).toISOString();

const GROUP_H = ['group_id', 'name', 'is_active', 'left_at', 'notify_gmail'];
// 合成群組：一個有開 notify_gmail、一個沒開（不能收到）
const groups = () => new FakeSheet('line_groups', [GROUP_H, ['C1fon', '群組甲', 'TRUE', '', 'TRUE'], ['C2foff', '群組乙', 'TRUE', '', 'FALSE']]);

function env({ rules = [A, B, C], threads = [], log = logSheet(), live = '', archiveFails = 0, pushImpl = null, withGroups = true } = {}) {
  const gmail = fakeGmail(threads, { archiveFails });
  const properties = { gmail_last_run: LAST_RUN };
  if (live) properties.gmail_archive_live = live;
  const e = loadCodeGs({
    extraFiles: ['line-router.gs', 'sheet-guide.gs'], propsWritable: true, properties, pushImpl,
    sheets: Object.assign({ gmail_rules: rulesSheet(rules), gmail_log: log }, withGroups ? { line_groups: groups() } : {}),
    overrides: { GmailApp: gmail.GmailApp }
  });
  return Object.assign(e, { gmail, run: (id = 10050, days = 3) => e.call('gmailRunRule_', ADMIN, id, days) });
}
const logRows = (e) => e.sheets.gmail_log.toRecords();
const byId = (e, id) => logRows(e).find((r) => r.msg_id === id);
const runLogs = (e) => e.transactions.filter((x) => /^gmailRunRule /.test(x[2]));

/** gmail_log 裡已有一列（例如排程先前記好、還沒判定去向的） */
const seeded = (id, rule, { status = '', processed = daysAgo(1), action = 'archive' } = {}) => ({
  msg_id: id, rule_id: rule.rule_id, mail_type: rule.mail_type, source_name: rule.source_name, subject: '主旨' + id,
  processed_at: processed.toISOString(), bucket: rule.bucket, requested_inbox_action: action, inbox_action_status: status
});

/* ========================================================================== */
describe('標頭與內容', () => {

  test('標頭「▶️ 手動執行｜規則名｜近 N 天」；預演提示照排程那套；不含內文', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    const r = e.run(10050, 7);
    assert.equal(r.success, true);
    assert.equal(e.pushes.length, 1);
    const t = e.pushes[0].text;
    assert.ok(t.startsWith('▶️ 手動執行｜電子報 A｜近 7 天（共 1 封）'), t);
    assert.match(t, /電子報 A/);
    assert.match(t, /預演：本來會封存 1/);
    assert.match(t, /（預演中：本來會封存 1 封）/);
    assert.ok(!t.includes('機密內文'));
    assert.ok(!t.includes('📬 Gmail 整理'), '不能跟排程彙報混在一起');
  });

  test('正式封存：去向寫「已封存」，不再有預演提示', () => {
    const e = env({ live: LIVE(), threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run(10050, 3);
    assert.match(e.pushes[0].text, /已封存 1/);
    assert.doesNotMatch(e.pushes[0].text, /預演中/);
  });

  test('notify=FALSE 的規則：只在分組標題計數，不逐封列（同排程）', () => {
    const quiet = Object.assign({}, A, { notify: 'FALSE' });
    const e = env({ rules: [quiet, B, C], threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run(10050, 3);
    const t = e.pushes[0].text;
    assert.match(t, /1 封｜/);
    assert.doesNotMatch(t, /・電子報 A/);
  });
});

/* ========================================================================== */
describe('推不推', () => {

  test('0 封且沒有封存失敗 → 不推', () => {
    const e = env({ threads: [] });
    const r = e.run(10050, 3);
    assert.equal(r.success, true);
    assert.equal(r.processed, 0);
    assert.equal(e.pushes.length, 0);
  });

  test('連按兩次：第二次 0 封 → 只有第一次推', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run(10050, 3);
    e.run(10050, 3);
    assert.equal(e.pushes.length, 1);
  });

  test('0 封但重掃到封存失敗 → 要推，標頭照樣是手動執行', () => {
    const e = env({
      live: daysAgo(20).toISOString(), archiveFails: 1,
      threads: [thread('t1', [msg('a0', 'news@example.com', daysAgo(2))])],
      log: logSheet([seeded('a0', A, { status: 'failed', processed: daysAgo(2) })])
    });
    const r = e.run(10050, 3);
    assert.equal(r.processed, 0);
    assert.equal(r.archive.failed, 1);
    assert.equal(e.pushes.length, 1);
    assert.match(e.pushes[0].text, /^▶️ 手動執行｜電子報 A｜近 3 天（共 0 封）/);
    assert.match(e.pushes[0].text, /失敗 1/);
  });

  test('只推給啟用＋notify_gmail 的群組', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run(10050, 3);
    assert.deepEqual(e.pushes.map((p) => p.to), ['C1fon']);
  });
});

/* ========================================================================== */
describe('推播失敗不讓整次執行失敗', () => {

  test('LINE 回錯 → notes 與 logs 記「推播 ❌」，整次仍 success、鎖已放', () => {
    const e = env({ pushImpl: () => ({ ok: false, reason: 'HTTP 500' }),
                    threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    const r = e.run(10050, 3);
    assert.equal(r.success, true);
    assert.equal(r.processed, 1);
    assert.ok(r.notes.some((n) => /推播 ❌/.test(n) && /HTTP 500/.test(n)));
    assert.equal(e.lock.userHeld, false);
    const row = runLogs(e).pop();
    assert.equal(row[1], '成功');
    assert.match(row[4], /推播 ❌/);
  });

  test('推播丟例外 → notes 記「彙報沒有推」，整次仍 success', () => {
    const e = env({ pushImpl: () => { throw new Error('網路斷了'); },
                    threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    const r = e.run(10050, 3);
    assert.equal(r.success, true);
    assert.ok(r.notes.some((n) => /彙報沒有推/.test(n)));
  });

  test('沒有 line_groups 分頁 → notes 說沒推，整次仍 success', () => {
    const e = env({ withGroups: false, threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    const r = e.run(10050, 3);
    assert.equal(r.success, true);
    assert.equal(e.pushes.length, 0);
    assert.ok(r.notes.some((n) => /沒有推/.test(n)));
  });

  test('成功推播也記進 logs，但不存訊息內容', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run(10050, 3);
    const row = runLogs(e).pop();
    assert.match(row[4], /推播 ✅ 到/);
    assert.ok(!JSON.stringify(row).includes('主旨') && !JSON.stringify(row).includes('手動執行｜'));
  });
});

/* ========================================================================== */
describe('排程彙報格式不變', () => {

  test('gmailDigestText_ 不帶標頭 → 仍是「📬 Gmail 整理 M/D（共 N 封）」', () => {
    const e = env();
    const t = e.call('gmailDigestText_', [], '2026-12-08', { archived: 0, dry_run: 0, skipped: 0, failed: 0, live: false });
    assert.ok(t.startsWith('📬 Gmail 整理 '), t);
    assert.match(t.split('\n')[0], /（共 0 封）$/);
  });
});
