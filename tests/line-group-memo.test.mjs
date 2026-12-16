/**
 * NL-1216-GROUP-MEMO：LINE 指定群組「幫我記/內容」
 *
 * 盯的事（為什麼）：
 *   - Apps Script 的 doPost 讀不到 HTTP 標頭，payload 自稱的 userId／groupId 誰都能偽造。
 *     所以群組這條新寫入路徑**只認簽章**：HMAC-SHA256(LINE_CHANNEL_SECRET, 原始 body) 要等於
 *     網址參數 line_signature。沒密鑰、沒參數、對不上、body 被改過 → 不回、不寫、不留 logs
 *     （未驗證的請求不能拿來灌 logs）
 *   - 預設關：群組要勾 cmd_memo、發話者要在部署端指定的 GROUP_MEMO_OWNER_IDS（is_admin 不算數），
 *     既有雜記門（白名單啟用、模組開關、feat_notes）照樣要過
 *   - 只替發話者本人新增未分類雜記；群組只回「記下了」，成功失敗都不回貼正文；
 *     logs 不寫正文、userId、群組 id
 *   - 同一個 webhookEventId 重送只寫一次；text 欄是純文字（公式、數字字串原樣存）
 *   - 含網址的「幫我記/」不被圖書館群組收走；引用、空白、room、閒聊都不收
 *   - 一對一的「幫我記/」完全不變（不需要簽章）
 *
 * 全部用合成資料（假 ID、example.com），不打任何正式服務。跑法：npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { loadCodeGs, FakeSheet } from './fake-apps-script.mjs';

const SECRET = 'test-channel-secret';
const OWNER = 'Uowner-synthetic';
const ADMIN = 'Uadmin-synthetic';      // is_admin 但不是指定擁有者
const MEMBER = 'Umember-synthetic';    // 一般成員
const GROUP = 'Cgroup-memo';           // 指定群組（cmd_memo 打勾）
const OTHER = 'Cgroup-other';          // 啟用中但沒開 cmd_memo
const LEFT = 'Cgroup-left';            // 開了 cmd_memo 但 bot 已離開
const USER_H = ['line_id', 'display_name', 'is_active', 'is_admin', 'feat_tasks', 'feat_notes'];
const GROUP_H = ['group_id', 'name', 'is_active', 'cmd_expense', 'cmd_tasks', 'cmd_query', 'joined_at', 'left_at', 'created_at', 'updated_at', 'cmd_clips', 'cmd_memo'];
const NOTE_H = ['id', 'text', 'created_at', 'line_id', 'del', 'archive', 'board'];
const REG_H = ['module_id', 'name', 'category', 'icon', 'enabled', 'permission', 'load_policy', 'sort'];

function env({ notesOff = false, ownerActive = 'TRUE', ownerNotes = 'TRUE', props = {}, noNotesSheet = false, autoNumber = false } = {}) {
  const replies = [];
  const clipCalls = [];
  const sheets = {
    line_users: new FakeSheet('line_users', [USER_H,
      [OWNER, '擁有者', ownerActive, '', 'TRUE', ownerNotes],
      [ADMIN, '管理者', 'TRUE', 'TRUE', 'TRUE', 'TRUE'],
      [MEMBER, '成員 A', 'TRUE', '', 'TRUE', 'TRUE']]),
    line_groups: new FakeSheet('line_groups', [GROUP_H,
      [GROUP, '首輪群組', 'TRUE', 'TRUE', 'TRUE', 'TRUE', '', '', '', '', 'TRUE', 'TRUE'],
      [OTHER, '其他群組', 'TRUE', 'TRUE', 'TRUE', 'TRUE', '', '', '', '', 'TRUE', ''],
      [LEFT, '離開的群組', 'TRUE', 'TRUE', 'TRUE', 'TRUE', '', '2026-09-01T00:00:00Z', '', '', '', 'TRUE']]),
    tasks: new FakeSheet('tasks', [['id', 'text', 'is_completed', 'created_at', 'priority', 'line_id', 'kind', 'origin_chat']]),
    logs: new FakeSheet('logs', [['id', 'ts', 'source', 'status', 'input', 'result', 'detail', 'target_row', 'user_id']])
  };
  if (!noNotesSheet) sheets.notes = new FakeSheet('notes', [NOTE_H]);
  if (notesOff) sheets._module_registry = new FakeSheet('_module_registry', [REG_H, ['notes', '雜記', '', '', 'FALSE', '', 'lazy', 10]]);
  const e = loadCodeGs({
    cache: true, autoNumber, extraFiles: ['line-router.gs', 'sheet-guide.gs'], sheets,
    properties: Object.assign({ LINE_CHANNEL_SECRET: SECRET, GROUP_MEMO_OWNER_IDS: OWNER + ', Uanother-synthetic', GROUP_MEMO_GROUP_IDS: GROUP }, props),
    overrides: {
      lineReply_: (_t, msg) => { replies.push(msg); },
      clipLineReply_: (...args) => { clipCalls.push(args); return '圖書館收到了'; }
    }
  });
  e.replies = replies;
  e.clipCalls = clipCalls;
  return e;
}

let seq = 0;
function event({ userId = OWNER, groupId = GROUP, type = 'group', text, id, quoted = false, ts = Date.now() }) {
  const source = type === 'user' ? { type, userId } : type === 'room' ? { type, roomId: 'Rroom', userId } : { type, groupId, userId };
  const message = { id: 'm' + (++seq), type: 'text', text };
  if (quoted) message.quotedMessageId = 'q1';
  return { type: 'message', replyToken: 'rt', webhookEventId: id || ('EV' + seq), timestamp: ts, deliveryContext: { isRedelivery: false }, source, message };
}
const sign = (raw, secret = SECRET) => createHmac('sha256', secret).update(raw, 'utf8').digest('base64');

/** 走真的 doPost：sig＝true 用正確簽章、字串就照字面放、null 不帶參數 */
function post(e, events, { sig = true, tamper = false } = {}) {
  const raw = JSON.stringify({ destination: 'Ubot', events });
  const parameter = {};
  if (sig === true) parameter.line_signature = sign(raw);
  else if (typeof sig === 'string') parameter.line_signature = sig;
  const contents = tamper ? raw.replace(/首|幫我記\/[^"]*/, (m) => m + 'x') : raw;
  const before = e.replies.length;
  e.call('doPost', { postData: { contents }, parameter });
  return e.replies.slice(before).map((m) => (m && typeof m === 'object' ? m.text : String(m)));
}
const notesOf = (e) => (e.sheets.notes ? e.sheets.notes.toRecords() : []);
const logsOf = (e) => e.transactions.map((t) => ({ source: t[0], status: t[1], input: t[2], result: t[3], detail: t[4], row: t[5], user: t[6] }));
const noLeak = (e, body) => {
  const all = JSON.stringify(e.transactions);
  for (const s of [body, OWNER, GROUP]) assert.ok(!all.includes(s), 'logs 不能出現：' + s);
};

/* ========================================================================== */
describe('群組「幫我記/」：允許的那一條路', () => {

  test('簽章對、指定群組、指定擁有者：寫一筆未分類雜記給發話者本人，群組只回「記下了」', () => {
    const e = env();
    const body = '週末去看那家書店 A/B';
    const replies = post(e, [event({ text: '幫我記/ ' + body + ' ' })]);
    assert.deepEqual(replies, ['記下了']);
    const rows = notesOf(e);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, body, '原文照存、不加 [類別]、內容的「/」不切');
    assert.equal(rows[0].line_id, OWNER);
    assert.ok(Number(rows[0].id) > 0);
    assert.equal(e.sheets.tasks.toRecords().length, 0);
    const logs = logsOf(e);
    assert.deepEqual(logs.map((l) => [l.source, l.status, l.input, l.user]), [['雜記', '成功', '幫我記（群組）', '']]);
    assert.match(logs[0].result, /字/);
    noLeak(e, body);
  });

  test('同一個 webhookEventId 重送（同一包、或下一次請求）只寫一次', () => {
    const e = env();
    const ev = event({ text: '幫我記/只能一筆', id: 'EVdup' });
    post(e, [ev, ev]);
    const again = post(e, [ev]);
    assert.equal(notesOf(e).length, 1);
    assert.deepEqual(again, [], '重送不再回話（群組不洗版）');
    assert.ok(logsOf(e).some((l) => l.status === '略過' && /code=duplicate/.test(l.detail)));
    // 不同事件照常寫
    post(e, [event({ text: '幫我記/第二筆' })]);
    assert.equal(notesOf(e).length, 2);
  });

  test('text 欄是純文字：公式開頭、數字字串都原樣存', () => {
    const e = env({ autoNumber: true });
    post(e, [event({ text: '幫我記/=IMPORTXML("https://example.com","//a")' })]);
    post(e, [event({ text: '幫我記/0050' })]);
    const rows = notesOf(e);
    assert.equal(rows[0].text, '=IMPORTXML("https://example.com","//a")');
    assert.equal(rows[1].text, '0050', '純文字欄不會被轉成數字 50');
    assert.ok(e.sheets.notes.textCols.has(NOTE_H.indexOf('text') + 1), 'text 欄要設成純文字（@）');
  });

  test('含網址的明確指令：進雜記，不另進圖書館（即使這群組開了 cmd_clips）', () => {
    const e = env();
    post(e, [event({ text: '幫我記/https://example.com/article 回頭看' })]);
    assert.equal(notesOf(e).length, 1);
    assert.equal(e.clipCalls.length, 0);
    // 對照：同一群組丟一般網址，圖書館照舊收（證明攔截的是「幫我記」不是整個群組）
    post(e, [event({ text: 'https://example.com/other' })], { sig: null });
    assert.equal(e.clipCalls.length, 1);
  });
});

/* ========================================================================== */
describe('群組「幫我記/」：未授權來源一律不寫、不回、不留 logs', () => {

  const cases = [
    ['沒帶簽章參數', { sig: null }],
    ['簽章是錯的', { sig: sign('別的內容') }],
    ['body 被改過（簽章是原文的）', { tamper: true }]
  ];
  for (const [name, opt] of cases) {
    test(name, () => {
      const e = env();
      const replies = post(e, [event({ text: '幫我記/偽造的' })], opt);
      assert.deepEqual(replies, []);
      assert.equal(notesOf(e).length, 0);
      assert.equal(e.transactions.length, 0);
    });
  }

  test('部署端沒設 LINE_CHANNEL_SECRET：就算帶了參數也不過（預設關）', () => {
    const e = env({ props: { LINE_CHANNEL_SECRET: '' } });
    assert.deepEqual(post(e, [event({ text: '幫我記/沒密鑰' })]), []);
    assert.equal(notesOf(e).length, 0);
  });

  test('沒設 GROUP_MEMO_OWNER_IDS：沒有人能用', () => {
    const e = env({ props: { GROUP_MEMO_OWNER_IDS: '' } });
    assert.deepEqual(post(e, [event({ text: '幫我記/沒擁有者' })]), []);
    assert.equal(notesOf(e).length, 0);
  });

  test('簽章對但不是指定擁有者：管理者（is_admin）、一般成員都不行', () => {
    const e = env();
    for (const u of [ADMIN, MEMBER]) assert.deepEqual(post(e, [event({ userId: u, text: '幫我記/別人' })]), []);
    assert.equal(notesOf(e).length, 0);
    assert.equal(e.transactions.length, 0);
  });

  test('簽章對、擁有者本人，但在其他群組（沒開 cmd_memo／bot 已離開／沒登記）或 room：不收', () => {
    const e = env();
    for (const g of [OTHER, LEFT, 'Cunknown']) assert.deepEqual(post(e, [event({ groupId: g, text: '幫我記/其他群' })]), [], g);
    assert.deepEqual(post(e, [event({ type: 'room', text: '幫我記/room' })]), []);
    assert.equal(notesOf(e).length, 0);
  });

  test('既有 line_groups 沒有 cmd_memo 欄＝關（初始化前的正式表就是這樣）', () => {
    const e2 = env();
    e2.sheets.line_groups.values = [GROUP_H.slice(0, -1), [GROUP, '首輪群組', 'TRUE', 'TRUE', 'TRUE', 'TRUE', '', '', '', '', 'TRUE']];
    assert.deepEqual(post(e2, [event({ text: '幫我記/沒有欄' })]), []);
    assert.equal(notesOf(e2).length, 0);
  });
});

/* ========================================================================== */
describe('群組「幫我記/」：不收的訊息與失敗回覆', () => {

  test('空白、引用回覆、閒聊、沒有「/」：不寫、不回', () => {
    const e = env();
    assert.deepEqual(post(e, [event({ text: '幫我記/   ' })]), []);
    assert.deepEqual(post(e, [event({ text: '幫我記/引用別人的話', quoted: true })]), []);
    assert.deepEqual(post(e, [event({ text: '今天天氣真好' })]), []);
    assert.deepEqual(post(e, [event({ text: '幫我記' })]), []);
    assert.equal(notesOf(e).length, 0);
  });

  test('雜記模組停用、擁有者被停用、沒有 feat_notes：不寫，回固定失敗句（不含正文）', () => {
    for (const opt of [{ notesOff: true }, { ownerActive: '' }, { ownerNotes: '' }]) {
      const e = env(opt);
      const body = '這句不能被回貼';
      const replies = post(e, [event({ text: '幫我記/' + body })]);
      assert.equal(replies.length, 1, JSON.stringify(opt));
      assert.ok(!replies[0].includes(body));
      assert.match(replies[0], /沒記到/);
      assert.equal(notesOf(e).length, 0);
      noLeak(e, body);
    }
  });

  test('寫入失敗（notes 分頁不見）：回固定失敗句、不含正文；去重標記拿掉，同一事件之後重送還能寫', () => {
    const e = env({ noNotesSheet: true });
    const body = '寫不進去的內容';
    const ev = event({ text: '幫我記/' + body, id: 'EVretry' });
    const replies = post(e, [ev]);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /沒記到/);
    assert.ok(!replies[0].includes(body));
    assert.ok(logsOf(e).some((l) => /code=write_failed/.test(l.detail)));
    noLeak(e, body);
    e.sheets.notes = new FakeSheet('notes', [NOTE_H]);
    assert.deepEqual(post(e, [ev]), ['記下了']);
    assert.equal(notesOf(e).length, 1);
  });

  test('拿不到鎖：不寫、回失敗句', () => {
    const e = env();
    e.lock.busy = true;
    assert.match(post(e, [event({ text: '幫我記/忙碌' })])[0], /沒記到/);
    assert.equal(notesOf(e).length, 0);
  });

  test('超過 6 小時的舊事件（重放）：不寫、不回', () => {
    const e = env();
    assert.deepEqual(post(e, [event({ text: '幫我記/舊的', ts: Date.now() - 7 * 3600 * 1000 })]), []);
    assert.equal(notesOf(e).length, 0);
  });
});

/* ========================================================================== */
describe('一對一回歸：「幫我記/」照舊，不需要簽章', () => {

  test('沒簽章的一對一照常寫、回覆格式不變', () => {
    const e = env();
    const replies = post(e, [event({ type: 'user', userId: MEMBER, text: '幫我記/一對一照舊' })], { sig: null });
    assert.equal(notesOf(e).length, 1);
    assert.equal(notesOf(e)[0].line_id, MEMBER);
    assert.match(replies[0], /記下來了（未分類/);
    assert.ok(logsOf(e).some((l) => l.source === '雜記' && l.input === '幫我記/一對一照舊'));
  });

  test('群組裡其他指令照舊走三道門（任務不受影響）', () => {
    const e = env();
    post(e, [event({ userId: MEMBER, text: '任務/群組任務' })], { sig: null });
    assert.equal(e.sheets.tasks.toRecords().length, 1);
  });
});
