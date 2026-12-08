/**
 * ADR-031 #2（後端）：▶️ 立即執行一條規則後，接著「掃一遍」——只掃這條規則的列（D-5）
 *
 * 為什麼有這批測試（失效的代價都落在管理者的真信箱上）：
 *   1. 預演（沒開正式封存）時按 ▶️ 也永遠不呼叫 moveToArchive：開關只有擁有者親手打開
 *   2. 只掃這條規則：別條規則的候選列不寫去向、不問 Gmail（不然 ▶️ 等於替別條規則提前封存）
 *   3. 「整串是否都是同一條封存規則」仍看整張 gmail_log：同串混了別條規則的信要跳過，
 *      而且原因要寫「別條規則」——只看過濾後的列會誤判成「沒記錄的信」，甚至在別條規則也是封存時誤封
 *   4. 正式模式：開啟之後處理的列才封；先前 failed 的列 7 天內照樣重掃（同排程）
 *   5. 單封封存失敗 → failed＋notes，不讓整次執行報失敗、鎖照樣放掉
 *   6. 回傳每封去向（items[].inbox_action_status）與 archive 計數，給 #3 LINE 彙報與 #4 畫面用；
 *      logs 只多記數量，不含主旨與內文
 *   7. 不帶 rule_id 的排程掃描行為不變（全部規則都掃）
 * 排程既有行為另由 adr-026-mail-archive 的原測試守住（本票沒改它們的期待值）。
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

function env({ rules = [A, B, C], threads = [], log = logSheet(), live = '', archiveFails = 0 } = {}) {
  const gmail = fakeGmail(threads, { archiveFails });
  const properties = { gmail_last_run: LAST_RUN };
  if (live) properties.gmail_archive_live = live;
  const e = loadCodeGs({
    extraFiles: ['line-router.gs', 'sheet-guide.gs'], propsWritable: true, properties,
    sheets: { gmail_rules: rulesSheet(rules), gmail_log: log },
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
describe('預演（沒開正式封存）', () => {

  test('這條規則的新信寫 dry_run＋「本來會封存」；永遠不呼叫 moveToArchive', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    const r = e.run();
    assert.equal(r.success, true);
    assert.equal(r.processed, 1);
    assert.deepEqual(e.gmail.archived, []);
    assert.ok(!e.gmail.touched.includes('thread.moveToArchive'));
    assert.equal(byId(e, 'a1').inbox_action_status, 'dry_run');
    assert.equal(byId(e, 'a1').inbox_action_note, '本來會封存');
    assert.equal(r.items[0].inbox_action_status, 'dry_run', '回傳的逐封去向跟 gmail_log 一致');
    assert.deepEqual(r.archive, { live: false, archived: 0, dry_run: 1, skipped: 0, failed: 0 });
  });

  test('留下規則照樣 kept，不進封存掃描、不問 Gmail 的封存相關方法', () => {
    const e = env({ threads: [thread('tc', [msg('c1', 'notice@example.net', daysAgo(1))])] });
    const r = e.run(10070);
    assert.equal(r.items[0].inbox_action_status, 'kept');
    assert.deepEqual(r.archive, { live: false, archived: 0, dry_run: 0, skipped: 0, failed: 0 });
    assert.ok(!e.gmail.touched.includes('GmailApp.getMessageById'));
  });
});

/* ========================================================================== */
describe('只掃這條規則', () => {

  test('別條規則等著判定的列不寫去向、不問 Gmail（預演）', () => {
    const e = env({
      threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))]),
                thread('tb', [msg('b0', 'digest@example.org', daysAgo(1))])],
      log: logSheet([seeded('b0', B)])
    });
    e.run();
    assert.equal(byId(e, 'b0').inbox_action_status, '', 'B 的列留給排程判定');
    assert.equal(byId(e, 'b0').inbox_action_at, '');
    assert.ok(!e.gmail.looked.includes('b0'));
    assert.equal(byId(e, 'a1').inbox_action_status, 'dry_run');
  });

  test('正式模式：別條封存規則的列就算可封也不動，只封這條的', () => {
    const e = env({
      live: LIVE(),
      threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))]),
                thread('tb', [msg('b0', 'digest@example.org', daysAgo(1))])],
      log: logSheet([seeded('b0', B)])
    });
    const r = e.run();
    assert.deepEqual(e.gmail.archived, ['ta']);
    assert.equal(byId(e, 'a1').inbox_action_status, 'archived');
    assert.equal(byId(e, 'b0').inbox_action_status, '');
    assert.deepEqual(r.archive, { live: true, archived: 1, dry_run: 0, skipped: 0, failed: 0 });
  });

  test('同串混了別條規則的信 → 跳過，原因寫「別條規則」（判斷看完整 gmail_log，不是過濾後的列）', () => {
    // b0 是 B 規則先前記好的信，跟 A 的新信同串。只看過濾後的列會把 b0 當成「沒記錄」，原因就錯了
    const e = env({
      live: LIVE(),
      threads: [thread('tm', [msg('b0', 'digest@example.org', daysAgo(2)), msg('a1', 'news@example.com', daysAgo(1))])],
      log: logSheet([seeded('b0', B, { status: 'archived' })])
    });
    const r = e.run();
    assert.deepEqual(e.gmail.archived, [], '同串混規則不能封');
    assert.equal(byId(e, 'a1').inbox_action_status, 'skipped');
    assert.match(byId(e, 'a1').inbox_action_note, /同串有別條規則（10060）的信/);
    assert.equal(r.items.find((x) => x.msg_id === 'a1').inbox_action_status, 'skipped');
    assert.equal(r.archive.skipped, 1);
  });

  test('同串有 NeilOS 沒記錄的信 → 跳過（預演也照實判定）', () => {
    const e = env({ threads: [thread('tx', [msg('me', 'self@example.com', daysAgo(2)), msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run();
    assert.equal(byId(e, 'a1').inbox_action_status, 'skipped');
    assert.match(byId(e, 'a1').inbox_action_note, /同串有 NeilOS 沒記錄的信/);
  });
});

/* ========================================================================== */
describe('正式模式的重掃與界線', () => {

  test('這條規則先前 failed 的列（7 天內、開啟之後）照樣重掃 → archived；超過 7 天的不碰', () => {
    const e = env({
      live: daysAgo(20).toISOString(),
      threads: [thread('t1', [msg('a0', 'news@example.com', daysAgo(2))]),
                thread('t2', [msg('aold', 'news@example.com', daysAgo(10))])],
      log: logSheet([seeded('a0', A, { status: 'failed', processed: daysAgo(2) }),
                     seeded('aold', A, { status: 'failed', processed: daysAgo(10) })])
    });
    const r = e.run(10050, 3);
    assert.equal(r.processed, 0, '兩封都已在 gmail_log，不重新處理');
    assert.deepEqual(e.gmail.archived, ['t1']);
    assert.equal(byId(e, 'a0').inbox_action_status, 'archived');
    assert.equal(byId(e, 'aold').inbox_action_status, 'failed');
    assert.equal(r.archive.archived, 1);
  });

  test('開啟正式封存之前處理的列不碰（同排程）', () => {
    const e = env({
      live: LIVE(),
      threads: [thread('t1', [msg('a0', 'news@example.com', daysAgo(5))])],
      log: logSheet([seeded('a0', A, { status: 'dry_run', processed: daysAgo(5) })])
    });
    e.run();
    assert.deepEqual(e.gmail.archived, []);
    assert.equal(byId(e, 'a0').inbox_action_status, 'dry_run');
  });
});

/* ========================================================================== */
describe('封存失敗不讓整次執行失敗', () => {

  test('moveToArchive 丟例外 → failed＋notes；整次仍 success、鎖已放', () => {
    const e = env({ live: LIVE(), archiveFails: 1, threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    const r = e.run();
    assert.equal(r.success, true);
    assert.equal(byId(e, 'a1').inbox_action_status, 'failed');
    assert.equal(r.items[0].inbox_action_status, 'failed');
    assert.equal(r.archive.failed, 1);
    assert.ok(r.notes.some((n) => /a1 封存失敗/.test(n)));
    assert.equal(e.lock.userHeld, false);
  });

  test('掃描本身丟例外（寫去向欄壞掉）→ 只進 notes；整次仍 success、信已記好、鎖已放', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    // 只讓「寫單一欄」（掃一遍寫去向三欄的方式）壞掉；處理信件寫整列不受影響
    e.sheets.gmail_log.getRange = ((orig) => function (...a) {
      const rg = orig.apply(this, a);
      if (a[3] === 1) rg.setValues = () => { throw new Error('Sheet 壞了'); };
      return rg;
    })(e.sheets.gmail_log.getRange);
    const r = e.run();
    assert.equal(r.success, true);
    assert.equal(r.processed, 1);
    assert.deepEqual(logRows(e).map((x) => x.msg_id), ['a1']);
    assert.ok(r.notes.some((n) => /封存掃描失敗.*下一輪排程再掃/.test(n)));
    assert.equal(e.lock.userHeld, false);
  });

  test('gmail_log 缺去向欄 → 不掃、寫進 notes；處理照樣成功', () => {
    const OLD = LOG_HEADERS.slice(0, 12);
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])],
                    log: new FakeSheet('gmail_log', [OLD]) });
    const r = e.run();
    assert.equal(r.success, true);
    assert.ok(r.notes.some((n) => /還沒有收件匣去向欄/.test(n)));
    assert.ok(!e.gmail.touched.includes('thread.moveToArchive'));
  });
});

/* ========================================================================== */
describe('logs 與 gmail_last_run', () => {

  test('logs 多記去向數量，不含主旨、內文；仍不寫 gmail_last_run', () => {
    const e = env({ threads: [thread('ta', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.run(10050, 7);
    const rows = runLogs(e);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].slice(0, 4), ['郵件', '成功', 'gmailRunRule 10050｜7 天', '處理 1 封，預演 1']);
    assert.ok(!JSON.stringify(rows).includes('主旨') && !JSON.stringify(rows).includes('機密'));
    assert.equal(e.properties.gmail_last_run, LAST_RUN);
  });
});

/* ========================================================================== */
describe('排程（不帶 rule_id）行為不變', () => {

  test('gmailArchiveSweep_ 不帶規則 → 所有規則的候選列都判定', () => {
    const e = env({
      threads: [thread('ta', [msg('a0', 'news@example.com', daysAgo(1))]),
                thread('tb', [msg('b0', 'digest@example.org', daysAgo(1))])],
      log: logSheet([seeded('a0', A), seeded('b0', B)])
    });
    const rules = e.call('gmailRulesRead_').rules;
    const out = e.call('gmailArchiveSweep_', e.sheets.gmail_log, rules, new Date());
    assert.equal(out.dry_run, 2);
    assert.equal(byId(e, 'a0').inbox_action_status, 'dry_run');
    assert.equal(byId(e, 'b0').inbox_action_status, 'dry_run');
  });

  test('帶規則 → 只判定那條（rule_id 數字或字串都一樣）', () => {
    for (const rid of [10060, '10060']) {
      const e = env({
        threads: [thread('ta', [msg('a0', 'news@example.com', daysAgo(1))]),
                  thread('tb', [msg('b0', 'digest@example.org', daysAgo(1))])],
        log: logSheet([seeded('a0', A), seeded('b0', B)])
      });
      const rules = e.call('gmailRulesRead_').rules;
      const out = e.call('gmailArchiveSweep_', e.sheets.gmail_log, rules, new Date(), rid);
      assert.equal(out.dry_run, 1, String(rid));
      assert.equal(byId(e, 'a0').inbox_action_status, '');
      assert.equal(byId(e, 'b0').inbox_action_status, 'dry_run');
    }
  });
});
