/**
 * ADR-031 後續票（後端）：gmailRunRule 的「全部歷史」（days='all'）
 *
 * 為什麼有這批測試（按下去會真的處理管理者整個信箱裡這條規則的舊信，失效的代價很難收回）：
 *   1. 沒有日期下限：30 天前、幾年前的相符舊信都要處理；查詢不能帶 newer_than
 *   2. 超過 100 串也要掃完：一個時間窗命中滿 100 串就對半切，每窗拿到的都是完整結果——不漏信、不重複
 *   3. 掃的中途信箱在變（新信進來、舊串多一封被頂到最前面）：用時間窗而不是 start 位移翻頁，所以照樣不漏
 *   4. 一批有時間預算：沒掃完回 complete:false＋next_before，帶游標續跑直到 complete:true；
 *      每一批都有進度、合起來剛好每封一次。分批未完絕不能回 complete:true
 *   5. 有信處理失敗（附件存不進去）：這批不能說掃完，游標要能讓下一批重試那封
 *   6. 重跑：msg_id 去重照舊，第二次 0 封、仍是掃完
 *   7. 規則條件全空：不能退化成全信箱搜尋（連 Gmail 都不問）
 *   8. 只跑指定的那一條、共用排程鎖；續跑游標只收在全部歷史、正整數、不晚於現在
 *   9. 3／7／30 天完全不變：查詢仍是 newer_than、回傳不多 complete 欄位
 *  10. logs 與 LINE 標頭寫「全部歷史」，沒掃完的批標「未掃完」
 *  12. 主旨逐封確認：Gmail 回整串，同寄件者、同時間窗裡主旨不符的那封不能進處理流程；subject_kw 照 Gmail 語法語意比對
 *  14. 主旨比對不把英文單詞當子字串：bill 不認 Billing（排除條件同一套）；中文只保證連續出現；看不懂或空的語法不放行，
 *      整條規則回 unsupported_subject_kw、不問 Gmail
 *  13. 游標先驗證再轉時間：超出 Date 範圍的有限數值（9e15 等）回 invalid_cursor，不丟例外、不碰 Gmail
 *  11. 同一個最小時間窗（2 秒內）仍滿 100 串、只能 start 翻頁時，翻頁中途信箱變動（舊串多一封新回覆被頂到最前面、
 *      新信進來、某串被刪）：不漏信、不重複，列表有變的那一批不能說掃完，續跑核對後才 complete:true
 * 3／7／30 與排程的既有行為由 adr-031-gmail-run-rule*／adr-016-controller 原測試守住（本票沒改它們的期待值）。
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

const DAY = 86400000;
const daysAgo = (d) => new Date(Date.now() - d * DAY);

const rulesSheet = (rows) => new FakeSheet('gmail_rules', [RULE_HEADERS,
  ...rows.map((o) => RULE_HEADERS.map((h) => (o[h] === undefined ? '' : o[h])))]);
const logSheet = (rows = []) => new FakeSheet('gmail_log', [LOG_HEADERS,
  ...rows.map((o) => LOG_HEADERS.map((h) => (o[h] === undefined ? '' : o[h])))]);

// 合成資料：寄件者都用保留網域
const NEWS = { rule_id: 10050, is_active: 'TRUE', source_name: '電子報 A', mail_type: 'newsletter', from: 'news@example.com',
               notify: 'TRUE', inbox_action: 'keep', bucket: 'news' };
const OTHER = { rule_id: 10060, is_active: 'TRUE', source_name: '電子報 B', mail_type: 'newsletter', from: 'digest@example.org',
                notify: 'TRUE', inbox_action: 'keep', bucket: 'news' };
const EMPTY = { rule_id: 10080, is_active: 'TRUE', source_name: '空條件', mail_type: 'newsletter', from: '', subject_kw: '' };

const msg = (id, from, date) => ({ id, from, subject: '主旨' + id, date, body: '機密內文' });
const thread = (id, messages) => ({ id, messages, labels: new Set() });

/**
 * 假 GmailApp，比照真 Gmail 的搜尋：
 *   - from:(x) 比寄件者；after:／before: 收 Unix 秒、兩邊都不含；條件逐封比，串裡有一封符合就回整串
 *   - 結果依「串的最後一封時間」新到舊排；尊重 start／max（真 Gmail 的 start 位移翻頁在信箱變動時會漏串）
 *   - onSearch(n, threads, q, start)：第 n 次查詢之前可以改信箱（模擬掃的中途有新信、某串被刪）
 *   - cost：每個動作讓假時鐘走多久（毫秒）。真的花時間的是查詢、讀串、處理一封（存附件、寫列、貼標籤）
 * 沒列的方法一呼叫就丟例外（不能標已讀、刪信、封存）
 */
function fakeGmail(threads, onSearch, clock, cost) {
  const spend = (ms) => { clock.t += ms || 0; };
  const touched = [];
  const queries = [];
  const results = [];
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
    getMessages: () => { spend(cost.read); return t.messages.map(wrapMsg); },
    addLabel: (l) => { spend(cost.process); t.labels.add(l.getName()); return t; }
  });
  const matches = (q, m) => {
    const from = /from:\(([^)]*)\)/.exec(q);
    if (!from || !m.from.includes(from[1])) return false;
    const subj = /subject:\(([^)]*)\)/.exec(q);                  // 假環境只認單一關鍵字（夠測「串裡有一封符合就回整串」）
    if (subj && !m.subject.includes(subj[1])) return false;
    const sec = m.date.getTime() / 1000;
    const after = /after:(-?\d+)/.exec(q), before = /before:(-?\d+)/.exec(q);
    if (after && !(sec > Number(after[1]))) return false;
    if (before && !(sec < Number(before[1]))) return false;
    const newer = /newer_than:(\d+)d/.exec(q);
    if (newer && m.date.getTime() < Date.now() - Number(newer[1]) * DAY) return false;
    return true;
  };
  const last = (t) => Math.max(...t.messages.map((m) => m.date.getTime()));
  const GmailApp = guarded('GmailApp', {
    search: (q, start, max) => {
      if (onSearch) onSearch(queries.length, threads, q, start || 0);
      spend(cost.search);
      queries.push(q);
      const hit = threads.filter((t) => t.messages.some((m) => matches(q, m))).sort((a, b) => last(b) - last(a));
      const page = hit.slice(start || 0, (start || 0) + max);
      results.push(page.length);
      return page.map(wrapThread);
    },
    getUserLabelByName: (n) => labels[n] || null,
    createLabel: (n) => { labels[n] = guarded('label', { getName: () => n }); return labels[n]; }
  });
  return { GmailApp, touched, queries, results };
}

const ME = 'Uadmin';
const ADMIN = { line_id: ME, user: { line_id: ME, is_active: 'TRUE', is_admin: 'TRUE', feat_gmail: 'TRUE' } };
const LAST_RUN = JSON.stringify({ at: '2026-12-01T08:00:00.000Z', processed: 3 });

/** cost＝各動作花的假時間（預設 0＝時間不走，一批一定跑得完）。SLOW：查詢 1 秒、讀一串 0.2 秒、處理一封 2 秒 */
const SLOW = { search: 1000, read: 200, process: 2000 };
function env({ rules = [NEWS, OTHER, EMPTY], threads = [], log = logSheet(), onSearch, cost = {}, overrides = {} } = {}) {
  const clock = { t: 1e12 };
  const gmail = fakeGmail(threads, onSearch, clock, cost);
  const e = loadCodeGs({
    extraFiles: ['line-router.gs', 'sheet-guide.gs'], propsWritable: true,
    properties: { gmail_last_run: LAST_RUN },
    sheets: { gmail_rules: rulesSheet(rules), gmail_log: log },
    overrides: Object.assign({ GmailApp: gmail.GmailApp, gmailClock_: () => clock.t }, overrides)
  });
  return Object.assign(e, { gmail, run: (caller, id, days, before) => e.call('gmailRunRule_', caller, id, days, before) });
}
const logIds = (e) => e.sheets.gmail_log.toRecords().map((x) => String(x.msg_id));
const runLogs = (e) => e.transactions.filter((x) => /^gmailRunRule /.test(x[2]));
const assertUnique = (ids) => assert.equal(new Set(ids).size, ids.length, 'gmail_log 不能有重複的 msg_id');

/** 一封一串：count 封，從 startDays 天前開始，每封間隔 stepDays 天 */
const spread = (prefix, from, count, startDays, stepDays) =>
  Array.from({ length: count }, (_, i) => thread(prefix + 't' + i, [msg(prefix + i, from, daysAgo(startDays + i * stepDays))]));

/** 全部歷史跑到完：每批帶上一批的游標；回每批結果 */
function runToEnd(e, maxBatches = 200) {
  const batches = [];
  let before;
  for (let i = 0; i < maxBatches; i++) {
    const r = e.run(ADMIN, 10050, 'all', before);
    assert.equal(r.success, true, JSON.stringify(r));
    batches.push(r);
    if (r.complete) return batches;
    assert.equal(typeof r.next_before, 'number', '沒掃完一定要給游標');
    before = r.next_before;
  }
  throw new Error('跑了 ' + maxBatches + ' 批還沒掃完');
}

/* ========================================================================== */
describe('沒有日期下限', () => {

  test('30 天前、一年前、十年前的相符舊信都處理；查詢不帶 newer_than；回 complete:true', () => {
    const e = env({ threads: [
      thread('t1', [msg('new', 'news@example.com', daysAgo(1))]),
      thread('t2', [msg('d31', 'news@example.com', daysAgo(31))]),
      thread('t3', [msg('d400', 'news@example.com', daysAgo(400))]),
      thread('t4', [msg('y10', 'news@example.com', daysAgo(3650))]),
      thread('t5', [msg('b1', 'digest@example.org', daysAgo(400))])
    ] });
    const r = e.run(ADMIN, 10050, 'all');
    assert.equal(r.success, true);
    assert.equal(r.days, 'all');
    assert.equal(r.complete, true);
    assert.equal(r.next_before, null);
    assert.deepEqual(r.items.map((x) => x.msg_id).sort(), ['d31', 'd400', 'new', 'y10']);
    assert.deepEqual(logIds(e).sort(), ['d31', 'd400', 'new', 'y10'], '別條規則的信（b1）不能被這次處理');
    assert.ok(e.gmail.queries.length >= 1);
    for (const q of e.gmail.queries) {
      assert.ok(q.startsWith('from:(news@example.com) '), q);
      assert.ok(!q.includes('newer_than'), '全部歷史不能帶 newer_than：' + q);
      assert.ok(!q.includes('digest@example.org'), '只查指定那一條');
    }
    assert.ok(!JSON.stringify(r).includes('機密內文'), '回傳不含內文');
  });

  test('不寫 gmail_last_run；logs 寫「全部歷史」與「已掃完」，不含主旨與內文', () => {
    const e = env({ threads: [thread('t1', [msg('d400', 'news@example.com', daysAgo(400))])] });
    e.run(ADMIN, 10050, 'all');
    assert.equal(e.properties.gmail_last_run, LAST_RUN);
    const rows = runLogs(e);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].slice(0, 3), ['郵件', '成功', 'gmailRunRule 10050｜全部歷史']);
    assert.match(rows[0][3], /^處理 1 封，全部歷史已掃完$/);
    assert.ok(!JSON.stringify(rows).includes('主旨') && !JSON.stringify(rows).includes('機密'));
  });
});

/* ========================================================================== */
describe('超過 100 串也要掃完', () => {

  test('350 串分散在十年＋同一天 150 串：每封剛好處理一次，每次查詢都少於 100 串才處理', () => {
    const threads = [
      ...spread('s', 'news@example.com', 200, 1, 18),                  // 約十年，每 18 天一封
      ...Array.from({ length: 150 }, (_, i) =>                          // 同一天（間隔 1 分鐘）擠 150 串
        thread('burst-t' + i, [msg('burst' + i, 'news@example.com', new Date(Date.now() - 900 * DAY - i * 60000))]))
    ];
    const e = env({ threads });
    const r = e.run(ADMIN, 10050, 'all');
    assert.equal(r.complete, true);
    assert.equal(r.processed, 350);
    const ids = logIds(e);
    assert.equal(ids.length, 350);
    assertUnique(ids);
    assert.ok(e.gmail.results.some((n) => n >= 100), '有窗命中滿 100 串（才會切）');
    assert.ok(e.gmail.queries.length > 4, '確實切窗查了很多次');
  });

  test('一串好幾封、跨好幾個時間窗：每封只在自己的窗處理一次', () => {
    const long = thread('long', Array.from({ length: 30 }, (_, i) => msg('L' + i, 'news@example.com', daysAgo(5 + i * 100))));
    const e = env({ threads: [long, ...spread('s', 'news@example.com', 180, 2, 15)] });
    const r = e.run(ADMIN, 10050, 'all');
    assert.equal(r.complete, true);
    const ids = logIds(e);
    assertUnique(ids);
    assert.equal(ids.length, 210);
  });
});

/* ========================================================================== */
describe('掃的中途信箱在變', () => {

  test('掃到一半：舊串多一封新回覆（被頂到最前面）、又來一串新信 → 原本的舊信一封都不漏、不重複', () => {
    const threads = spread('s', 'news@example.com', 260, 1, 10);
    const before = threads.flatMap((t) => t.messages.map((m) => m.id));
    const e = env({ threads, onSearch: (n, all) => {
      if (n === 3) {
        all.find((t) => t.id === 'st200').messages.push(msg('reply200', 'news@example.com', new Date()));
        all.push(thread('fresh', [msg('fresh1', 'news@example.com', new Date())]));
      }
    } });
    const r = e.run(ADMIN, 10050, 'all');
    assert.equal(r.complete, true);
    const ids = logIds(e);
    assertUnique(ids);
    for (const id of before) assert.ok(ids.includes(id), '漏了 ' + id);
  });
});

/* ========================================================================== */
describe('同一個最小時間窗仍滿 100 串（只能 start 翻頁）、翻頁中途信箱在變', () => {
  // 250 串擠在同一毫秒（400 天前）：切到 2 秒還是滿 100 串，只能用 start 位移翻頁
  const burst = () => Array.from({ length: 250 }, (_, i) =>
    thread('b-t' + i, [msg('b' + i, 'news@example.com', new Date(Date.UTC(2025, 10, 1, 3, 0, 0)))]));
  const paged = (e) => e.gmail.queries.length > 0 && e.gmail.results.filter((n) => n >= 100).length > 0;

  test('翻到第 2 頁前，第 3 頁的舊串多一封新回覆（被頂到最前面）、又來一串新信 → 不漏、不重複；這批不說掃完，續跑核對後才掃完', () => {
    const threads = burst();
    const original = threads.map((t) => t.messages[0].id);
    let changed = false;
    const e = env({ threads, onSearch: (_n, all, _q, start) => {
      if (!changed && start === 100) {
        changed = true;
        all.find((t) => t.id === 'b-t220').messages.push(msg('reply220', 'news@example.com', new Date()));
        all.push(thread('fresh', [msg('fresh1', 'news@example.com', new Date())]));
      }
    } });
    const r1 = e.run(ADMIN, 10050, 'all');
    assert.ok(changed && paged(e), '確實走到 start 翻頁');
    assert.equal(r1.complete, false, '翻頁中途列表變過，這批不能說掃完');
    assert.equal(typeof r1.next_before, 'number');
    assert.ok(r1.notes.some((n) => /翻頁中途信箱有變動/.test(n)), JSON.stringify(r1.notes));
    let ids = logIds(e);
    assertUnique(ids);
    for (const id of original) assert.ok(ids.includes(id), '漏了 ' + id + '（被頂到前面的串也要處理到）');
    // 續跑：列表不再變 → 核對一致、掃完；不重做
    const r2 = e.run(ADMIN, 10050, 'all', r1.next_before);
    assert.equal(r2.complete, true, JSON.stringify(r2.notes));
    assert.equal(r2.processed, 0);
    ids = logIds(e);
    assertUnique(ids);
    assert.ok(!ids.includes('reply220') && !ids.includes('fresh1'), '晚於這次起點的新信留給排程／下次，不在這窗處理');
  });

  test('翻頁中途第 1 頁有一串被刪（其他串往前遞補）→ 原本的串一封都不漏；這批不說掃完', () => {
    const threads = burst();
    let changed = false;
    const e = env({ threads, onSearch: (_n, all, _q, start) => {
      if (!changed && start === 100) { changed = true; all.splice(all.findIndex((t) => t.id === 'b-t5'), 1); }
    } });
    const r1 = e.run(ADMIN, 10050, 'all');
    assert.ok(changed);
    assert.equal(r1.complete, false);
    const ids = logIds(e);
    assertUnique(ids);
    for (let i = 0; i < 250; i++) if (i !== 5) assert.ok(ids.includes('b' + i), '漏了 b' + i);
    const r2 = e.run(ADMIN, 10050, 'all', r1.next_before);
    assert.equal(r2.complete, true);
    assert.equal(r2.processed, 0);
  });

  test('翻頁中途信箱沒變：一次掃完、每封剛好一次（核對不多報）', () => {
    const e = env({ threads: burst() });
    const r = e.run(ADMIN, 10050, 'all');
    assert.ok(paged(e));
    assert.equal(r.complete, true, JSON.stringify(r.notes));
    assert.equal(r.processed, 250);
    assertUnique(logIds(e));
  });
});

/* ========================================================================== */
describe('分批：時間預算用完就停，帶游標續跑', () => {

  test('每批都有進度、只有最後一批 complete:true；合起來每封剛好一次；中間批不說掃完', () => {
    const threads = spread('s', 'news@example.com', 300, 1, 12);
    // 處理一封 2 秒，預算 180 秒 → 一批大約 80～90 封就停
    const e = env({ threads, cost: SLOW });
    const batches = runToEnd(e);
    assert.ok(batches.length >= 3, '應該分成好幾批（實際 ' + batches.length + ' 批）');
    batches.slice(0, -1).forEach((b, i) => {
      assert.equal(b.complete, false, '第 ' + (i + 1) + ' 批還沒掃完');
      assert.ok(b.processed > 0, '第 ' + (i + 1) + ' 批要有進度');
      assert.ok(b.notes.some((n) => /還沒掃完/.test(n)));
      if (i > 0) assert.ok(b.next_before <= batches[i - 1].next_before, '游標只往舊的走');
    });
    assert.equal(batches.at(-1).complete, true);
    const ids = logIds(e);
    assertUnique(ids);
    assert.equal(ids.length, 300);
    assert.equal(batches.reduce((s, b) => s + b.processed, 0), 300);
    // 沒掃完的批，logs 寫「未掃完」與游標；最後一批寫「已掃完」
    const logs = runLogs(e);
    assert.match(logs[0][3], /未掃完（游標 \d{4}-/);
    assert.match(logs[1][2], /^gmailRunRule 10050｜全部歷史（續：\d{4}-.*之前）$/);
    assert.match(logs.at(-1)[3], /全部歷史已掃完$/);
  });

  test('續跑不帶游標（重新選全部歷史從頭掃）也不會重做：已在 gmail_log 的直接跳過', () => {
    const threads = spread('s', 'news@example.com', 150, 1, 20);
    const e = env({ threads, cost: SLOW });
    const first = e.run(ADMIN, 10050, 'all');
    assert.equal(first.complete, false);
    const done = logIds(e).length;
    let r;
    for (let i = 0; i < 50; i++) { r = e.run(ADMIN, 10050, 'all'); if (r.complete) break; }
    assert.equal(r.complete, true);
    const ids = logIds(e);
    assertUnique(ids);
    assert.equal(ids.length, 150);
    assert.ok(done > 0 && done < 150);
  });

  test('重跑去重：掃完後再跑一次全部歷史 → 0 封、仍是掃完', () => {
    const e = env({ threads: spread('s', 'news@example.com', 120, 1, 30) });
    assert.equal(e.run(ADMIN, 10050, 'all').processed, 120);
    const again = e.run(ADMIN, 10050, 'all');
    assert.equal(again.success, true);
    assert.equal(again.processed, 0);
    assert.equal(again.complete, true);
    assert.equal(logIds(e).length, 120);
  });

  test('排程已處理過（已在 gmail_log）的舊信，全部歷史也不重做', () => {
    const e = env({ threads: spread('s', 'news@example.com', 3, 1, 100), log: logSheet([{ msg_id: 's1', rule_id: 10050 }]) });
    const r = e.run(ADMIN, 10050, 'all');
    assert.deepEqual(r.items.map((x) => x.msg_id).sort(), ['s0', 's2']);
    assert.equal(logIds(e).length, 3);
  });
});

/* ========================================================================== */
describe('處理失敗或查詢失敗：不能說掃完', () => {

  test('一封附件存不進去 → complete:false、游標涵蓋那封；修好後續跑補上，最後掃完', () => {
    let broken = true;
    const e = env({ threads: spread('s', 'news@example.com', 5, 1, 200), overrides: {
      gmailSaveAttachments_: (_rule, m) => { if (broken && m.getId() === 's3') throw new Error('Drive 滿了'); return []; }
    } });
    const r1 = e.run(ADMIN, 10050, 'all');
    assert.equal(r1.complete, false);
    assert.ok(r1.next_before > daysAgo(1 + 3 * 200).getTime(), '游標要比失敗那封新，下一批才會重試它');
    assert.ok(!logIds(e).includes('s3'));
    assert.equal(logIds(e).length, 4);
    broken = false;
    const r2 = e.run(ADMIN, 10050, 'all', r1.next_before);
    assert.equal(r2.complete, true);
    assert.deepEqual(r2.items.map((x) => x.msg_id), ['s3']);
    assertUnique(logIds(e));
  });

  test('查詢丟例外 → 這批停在那一窗、complete:false；續跑接著掃完', () => {
    let fail = true;
    const e = env({ threads: spread('s', 'news@example.com', 120, 1, 25), onSearch: (n) => {
      if (fail && n === 2) { fail = false; throw new Error('Gmail 暫時錯誤'); }
    } });
    const r1 = e.run(ADMIN, 10050, 'all');
    assert.equal(r1.complete, false);
    assert.ok(r1.notes.some((n) => /查詢失敗/.test(n)));
    const rest = runToEnd(e).at(-1);
    assert.equal(rest.complete, true);
    const ids = logIds(e);
    assertUnique(ids);
    assert.equal(ids.length, 120);
  });
});

/* ========================================================================== */
describe('範圍與輸入檢查', () => {

  test('空白規則（寄件者、主旨都空）→ rule_invalid，連 Gmail 都不問；查詢字串也組不出來', () => {
    const e = env({ threads: spread('s', 'news@example.com', 3, 1, 1) });
    const r = e.run(ADMIN, 10080, 'all');
    assert.equal(r.error, 'rule_invalid');
    assert.equal(e.gmail.touched.length, 0);
    assert.equal(e.call('gmailRuleRangeQuery_', EMPTY, 0, Date.now()), '');
    assert.equal(e.call('gmailRuleRangeQuery_', { from: '  ', subject_kw: '' }, 1000, Date.now()), '');
  });

  test('掃描函式本身也擋空白規則：直接叫也不查全信箱、不說掃完', () => {
    const e = env();
    const acc = { processed: 0, saved: 0, items: [] };
    const notes = [];
    e.call('gmailScanAllHistory_', EMPTY, { all: true, deadline: Infinity }, new Date(), notes, acc, () => true);
    assert.equal(e.gmail.queries.length, 0);
    assert.equal(acc.complete, false);
    assert.ok(notes.some((n) => /都是空的/.test(n)));
  });

  test('游標只收在全部歷史、正整數毫秒、不晚於現在；錯的一律 invalid_cursor 且不掃信', () => {
    const now = Date.now();
    const bad = [[3, now - DAY], [30, String(now - DAY)], ['all', -1], ['all', 0], ['all', 'abc'], ['all', 1.5],
                 ['all', now + 10 * DAY], ['all', '12x']];
    for (const [days, before] of bad) {
      const e = env({ threads: spread('s', 'news@example.com', 3, 1, 1) });
      const r = e.run(ADMIN, 10050, days, before);
      assert.equal(r.error, 'invalid_cursor', JSON.stringify([days, before]));
      assert.equal(r.permanent, true);
      assert.equal(e.gmail.touched.length, 0);
      assert.equal(logIds(e).length, 0);
    }
    const ok = env({ threads: spread('s', 'news@example.com', 3, 1, 100) });
    const r = ok.run(ADMIN, 10050, 'all', String(daysAgo(50).getTime()));   // 數字字串照收
    assert.equal(r.complete, true);
    assert.deepEqual(r.items.map((x) => x.msg_id).sort(), ['s1', 's2'], '游標以後（較新）的信不在這批');
  });

  test('天數其他值照樣 invalid_days（ALL、全部、"all " 都不算）', () => {
    for (const d of ['ALL', '全部', 'all ', 'everything']) {
      const e = env({ threads: spread('s', 'news@example.com', 1, 1, 1) });
      assert.equal(e.run(ADMIN, 10050, d).error, 'invalid_days', d);
      assert.equal(e.gmail.touched.length, 0);
    }
  });

  test('共用排程鎖：排程在跑 → busy，不問 Gmail；跑完一定放鎖', () => {
    const e = env({ threads: spread('s', 'news@example.com', 3, 1, 100) });
    e.lock.userBusy = true;
    assert.deepEqual(e.run(ADMIN, 10050, 'all'), { error: 'busy' });
    assert.equal(e.gmail.touched.length, 0);
    e.lock.userBusy = false;
    const t = env({ threads: spread('s', 'news@example.com', 100, 1, 10), cost: SLOW });
    assert.equal(t.run(ADMIN, 10050, 'all').complete, false);
    assert.equal(t.lock.userHeld, false, '分批停下來也要放鎖');
  });
});

/* ========================================================================== */
describe('3／7／30 天與排程不變', () => {

  test('3／7／30 天：查詢仍是單次 newer_than、回傳沒有 complete／next_before', () => {
    for (const d of [3, 7, 30]) {
      const e = env({ threads: spread('s', 'news@example.com', 3, 1, 1) });
      const r = e.run(ADMIN, 10050, d);
      assert.equal(r.success, true);
      assert.equal(e.gmail.queries.length, 1);
      assert.equal(e.gmail.queries[0], 'from:(news@example.com) newer_than:' + d + 'd');
      assert.ok(!('complete' in r) && !('next_before' in r));
    }
  });

  test('排程：查詢字串不變（newer_than:3d、每條規則一次）', () => {
    const e = env({ threads: [thread('t1', [msg('a1', 'news@example.com', daysAgo(1))])] });
    e.call('runGmailController_', new Date());
    assert.deepEqual(e.gmail.queries, ['from:(news@example.com) newer_than:3d', 'from:(digest@example.org) newer_than:3d']);
  });
});

/* ========================================================================== */
describe('LINE 彙報標頭', () => {

  test('掃完：「全部歷史」；沒掃完：「全部歷史（未掃完）」', () => {
    const e = env();
    const items = [{ msg_id: 'm1', subject: 's', bucket: 'news', notify: true, status: '🏷️ 僅標籤' }];
    const sweep = { archived: 0, dry_run: 0, skipped: 0, failed: 0, live: false };
    assert.match(e.call('gmailRunRuleDigest_', items, NEWS, 'all', new Date(), sweep, true), /^▶️ 手動執行｜電子報 A｜全部歷史（共/);
    assert.match(e.call('gmailRunRuleDigest_', items, NEWS, 'all', new Date(), sweep, false), /^▶️ 手動執行｜電子報 A｜全部歷史（未掃完）（共/);
    assert.match(e.call('gmailRunRuleDigest_', items, NEWS, 7, new Date(), sweep), /^▶️ 手動執行｜電子報 A｜近 7 天（共/);
  });
});

/* ========================================================================== */
describe('主旨逐封確認（Gmail 回整串，同串裡主旨不符的信不處理）', () => {
  const BILL = { rule_id: 10070, is_active: 'TRUE', source_name: '帳單 C', mail_type: 'bill', from: 'bill@example.net',
                 subject_kw: '電子帳單', notify: 'TRUE', inbox_action: 'keep', bucket: 'pay' };
  const m2 = (id, subject, date) => ({ id, from: 'bill@example.net', subject, date, body: '機密內文' });

  test('混合討論串：同寄件者、同時間窗，一封符合主旨、一封不符 → 只處理符合的那封；重跑 0 封', () => {
    const t = thread('mix', [m2('ok1', '11 月電子帳單', daysAgo(400)), m2('no1', '帳戶資料變更通知', daysAgo(400.01))]);
    const e = env({ rules: [BILL], threads: [t] });
    const r = e.run(ADMIN, 10070, 'all');
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.complete, true);
    assert.deepEqual(r.items.map((x) => x.msg_id), ['ok1']);
    assert.deepEqual(logIds(e), ['ok1'], '主旨不符的那封不能寫進 gmail_log');
    assert.ok(e.gmail.queries.every((q) => q.includes('subject:(電子帳單)')), '查詢照舊帶主旨條件');
    const again = e.run(ADMIN, 10070, 'all');
    assert.equal(again.processed, 0);
    assert.equal(again.complete, true);
    assert.deepEqual(logIds(e), ['ok1']);
  });

  test('混合串散在超過 100 串、要切窗：每串只有符合主旨的那封被處理', () => {
    const threads = Array.from({ length: 130 }, (_, i) => thread('mx' + i, [
      m2('ok' + i, '電子帳單 第 ' + i + ' 期', daysAgo(40 + i * 3)),
      m2('no' + i, '活動通知 ' + i, daysAgo(40 + i * 3 - 0.001))]));
    const e = env({ rules: [BILL], threads });
    const r = e.run(ADMIN, 10070, 'all');
    assert.equal(r.complete, true);
    const ids = logIds(e);
    assertUnique(ids);
    assert.equal(ids.length, 130);
    assert.ok(ids.every((id) => id.startsWith('ok')), '不符主旨的信一封都不能進');
  });

  test('subject_kw 照 Gmail 語法：AND、OR、|、{}、-排除、"片語"、括號；不分大小寫；留白只靠寄件者', () => {
    const e = env();
    const cases = [
      ['', '任何主旨', true],
      ['電子帳單', 'Re: 11 月電子帳單', true],
      ['電子帳單', '帳戶資料變更', false],
      ['ETC 報帳報表', '【ETC】11 月報帳報表', true],
      ['ETC 報帳報表', '【ETC】扣款成功', false],
      ['帳單 OR 繳費', '繳費通知單', true],
      ['帳單 | 繳費', '繳費通知單', true],
      ['{帳單 繳費}', '繳費通知單', true],
      ['{帳單 繳費}', '活動通知', false],
      ['帳單 -廣告', '信用卡帳單', true],
      ['帳單 -廣告', '帳單分期廣告', false],
      ['"monthly statement"', 'Your Monthly  Statement is ready', true],
      ['"monthly statement"', 'statement monthly', false],
      ['(帳單 OR 繳費) 通知', '繳費通知', true],
      ['(帳單 OR 繳費) 通知', '繳費提醒', false],
      ['Invoice AND paid', 'INVOICE #12 PAID', true],
      ['e-bill', 'Your e-bill', true],
      ['(帳單', '帳單', false],
      ['"帳單', '帳單', false]
    ];
    for (const [kw, subject, want] of cases) {
      assert.equal(e.call('gmailSubjectMatches_', kw, subject), want, JSON.stringify([kw, subject]));
    }
  });

  test('英文詞界：規則 bill 只處理 Actual bill，不處理同寄件者、同時間窗、同串的 Billing reminder', () => {
    const BILLW = Object.assign({}, BILL, { rule_id: 10071, subject_kw: 'bill' });
    const t = thread('mixw', [m2('actual', 'Actual bill', daysAgo(400)), m2('billing', 'Billing reminder', daysAgo(400.01))]);
    const e = env({ rules: [BILLW], threads: [t] });
    const r = e.run(ADMIN, 10071, 'all');
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.complete, true);
    assert.deepEqual(r.items.map((x) => x.msg_id), ['actual']);
    assert.deepEqual(logIds(e), ['actual'], 'Billing reminder 不能進 gmail_log');
    assert.equal(e.call('gmailSubjectMatches_', 'bill', 'Billing reminder'), false);
    const again = e.run(ADMIN, 10071, 'all');
    assert.equal(again.processed, 0);
    assert.deepEqual(logIds(e), ['actual']);
  });

  test('排除條件用同一套詞界：-bill 只排除獨立的 bill，不排除 Billing', () => {
    const e = env();
    const cases = [
      ['statement -bill', 'Statement for billing', true],
      ['statement -bill', 'Statement and bill', false],
      ['statement -bill', 'Statement (bill)', false],
      ['statement -"late fee"', 'Statement, late-fee waived', false],
      ['statement -"late fee"', 'Statement latest fees', true],
      ['statement -(bill OR ad)', 'Statement ads', true],
      ['statement -(bill OR ad)', 'Statement AD', false],
      ['帳單 -廣告', '帳單分期廣告', false],
      ['帳單 -ad', '帳單 adidas', true],
      ['帳單 -ad', '帳單 AD 優惠', false]
    ];
    for (const [kw, subject, want] of cases) {
      assert.equal(e.call('gmailSubjectMatches_', kw, subject), want, JSON.stringify([kw, subject]));
    }
  });

  test('英文／數字詞界、片語、全形與標點正規化；中文用連續出現比', () => {
    const e = env();
    const cases = [
      ['bill', 'Actual bill', true],
      ['bill', 'Billing reminder', false],
      ['bill', 'ebill ready', false],
      ['bill', 'bill2 ready', false],
      ['bill', 'Your bill.', true],
      ['bill', '【bill】11 月', true],
      ['bill', '11月bill', true],
      ['BILL', 'your Bill', true],
      ['ｂｉｌｌ', 'your bill', true],
      ['bill', 'your ＢＩＬＬ', true],
      ['11', '2011 年報', false],
      ['11', '11 月電子帳單', true],
      ['11', '第11期', true],
      ['e-bill', 'Your e-bill', true],
      ['e-bill', 'Your e bill', true],
      ['e-bill', 'Your ebill', false],
      ['"monthly statement"', 'Monthly-statement ready', true],
      ['"monthly statement"', 'monthly statements', false],
      ['invoice', 'Facture invoicé', false],
      ['電子帳單', '11 月電子帳單', true],
      ['帳單', '帳單分期', true],
      ['帳單', '帳戶', false]
    ];
    for (const [kw, subject, want] of cases) {
      assert.equal(e.call('gmailSubjectMatches_', kw, subject), want, JSON.stringify([kw, subject]));
    }
  });

  test('看不懂或空的語法不放行：gmailSubjectParse_ 回 ok:false、比對一律 false', () => {
    const e = env();
    const bad = ['()', '{}', '""', '帳單 ()', '帳單 {}', 'OR 帳單', '帳單 OR', '帳單 OR OR 繳費', '帳單 | | 繳費',
      'AND 帳單', '帳單 AND', '帳單 AND AND 繳費', '帳單 -', '帳單 - 廣告', '帳單 --廣告', '(帳單', '帳單)', '{帳單',
      '"帳單', 'subject:帳單', 'from:x', '帳*', '~bill', '+bill', 'bill AROUND 3 due', '#', '【】', '{帳單 OR 繳費}'];
    for (const kw of bad) {
      const p = e.call('gmailSubjectParse_', kw);
      assert.equal(p.ok, false, kw);
      assert.equal(typeof p.why, 'string');
      assert.equal(e.call('gmailSubjectMatches_', kw, '帳單 繳費 bill 廣告 from x'), false, kw);
    }
    assert.equal(e.call('gmailSubjectParse_', '').ok, true);
    assert.equal(e.call('gmailSubjectParse_', '帳單 OR 繳費').ok, true);
  });

  test('全部歷史遇到看不懂的主旨關鍵字 → unsupported_subject_kw，不問 Gmail、不拿鎖、不寫 gmail_log；3／7／30 照跑', () => {
    const ODD = Object.assign({}, BILL, { rule_id: 10072, subject_kw: '帳單 ()' });
    const t = thread('odd', [m2('o1', '帳單', daysAgo(2))]);
    let locked = 0;
    const e = env({ rules: [ODD], threads: [t], overrides: { LockService: { getUserLock: () => ({ tryLock: () => { locked++; return true; }, releaseLock: () => {} }) } } });
    const r = e.run(ADMIN, 10072, 'all');
    assert.equal(r.error, 'unsupported_subject_kw', JSON.stringify(r));
    assert.equal(r.permanent, true);
    assert.ok(r.notes.some((x) => /空的分組/.test(x)), JSON.stringify(r.notes));
    assert.deepEqual(e.gmail.queries, []);
    assert.equal(locked, 0);
    assert.deepEqual(logIds(e), []);
    assert.equal(e.run(ADMIN, 10072, 7).error, undefined, '3／7／30 天不受這道檢查影響');
  });

  test('3／7／30 天路徑不受影響（本票只改全部歷史）', () => {
    const t = thread('mix', [m2('ok1', '11 月電子帳單', daysAgo(2)), m2('no1', '帳戶資料變更通知', daysAgo(1.9))]);
    const e = env({ rules: [BILL], threads: [t] });
    const r = e.run(ADMIN, 10070, 7);
    assert.equal(r.success, true);
    assert.equal(r.complete, undefined);
    assert.deepEqual(r.items.map((x) => x.msg_id).sort(), ['no1', 'ok1'], '3／7／30 維持既有行為（另案處理）');
  });
});

/* ========================================================================== */
describe('游標先驗證，再轉時間或寫 logs', () => {

  test('超出 Date 範圍的有限數值、Infinity、NaN、科學記號字串 → invalid_cursor，不丟例外、不碰 Gmail、不寫 gmail_log', () => {
    const bad = [9e15, 8.64e15 + 1, 1e300, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, Infinity, -Infinity, NaN,
                 '9e15', '9000000000000000', '1e3', true, {}, []];
    for (const before of bad) {
      const e = env({ threads: spread('s', 'news@example.com', 3, 1, 1) });
      let r;
      assert.doesNotThrow(() => { r = e.run(ADMIN, 10050, 'all', before); }, String(before));
      assert.equal(r.error, 'invalid_cursor', JSON.stringify(String(before)));
      assert.equal(r.permanent, true);
      assert.equal(e.gmail.touched.length, 0, '不能查或改 Gmail');
      assert.equal(logIds(e).length, 0);
      const rows = runLogs(e);
      assert.equal(rows.length, 1, '拒絕要記一筆失敗');
      assert.deepEqual(rows[0].slice(0, 3), ['郵件', '失敗', 'gmailRunRule 10050｜全部歷史']);
      assert.ok(!/Invalid|NaN/.test(rows[0][2]));
    }
  });

  test('gmailCursorValid_：只收正整數毫秒、轉得成 Date、不晚於現在', () => {
    const e = env();
    const now = Date.now();
    assert.equal(e.call('gmailCursorValid_', now - DAY), true);
    assert.equal(e.call('gmailCursorValid_', 1), true);
    for (const v of [0, -1, 1.5, now + 10 * DAY, 9e15, Infinity, NaN, '123', null, undefined]) {
      assert.equal(e.call('gmailCursorValid_', v), false, String(v));
    }
  });
});
