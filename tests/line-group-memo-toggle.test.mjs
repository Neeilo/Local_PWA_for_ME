/**
 * NL-1216-GROUP-MEMO 續做：App 群組設定的「📝 幫我記」開關＋可靠去重
 *
 * 盯的事（為什麼）：
 *   - 部署後實測「群組設定沒有幫我記開關」，舊表也不會自己補 cmd_memo 欄。開關要看得到，
 *     但**後端沒確認 LINE 驗證接通前不能開**：只靠前端把按鈕灰掉，任何人直接送 groupSet 就能開
 *   - 「接通」不是有密鑰就算：轉送層沒接好，簽章永遠對不上。要 30 天內真的收過一個通過驗證的請求
 *   - 只有管理者能改；關永遠可以（出事要能立刻關）；舊表沒有 cmd_memo 欄＝關，要開才補欄
 *   - 去重不能只靠 CacheService（會被提早逐出）：事件鍵跟雜記同一次寫進 notes，
 *     快取清空後同一事件重送仍只有一筆
 *
 * 全部用合成資料（假 ID、example.com）。跑法：npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { loadCodeGs, FakeSheet } from './fake-apps-script.mjs';
import { loadFrontend } from './fake-browser.mjs';

const SECRET = 'test-channel-secret';
const OWNER = 'Uowner-synthetic';
const ADMIN_ID = 'Uadmin-synthetic';
const GROUP = 'Cgroup-memo';
const ADMIN = { line_id: ADMIN_ID, user: { line_id: ADMIN_ID, is_active: 'TRUE', is_admin: 'TRUE' } };
const MEMBER = { line_id: 'Umember-synthetic', user: { line_id: 'Umember-synthetic', is_active: 'TRUE', is_admin: '' } };
const USER_H = ['line_id', 'display_name', 'is_active', 'is_admin', 'feat_tasks', 'feat_notes'];
// 舊表：沒有 cmd_memo 欄（正式環境部署 #130 後的樣子）
const OLD_GROUP_H = ['group_id', 'name', 'is_active', 'cmd_expense', 'cmd_tasks', 'cmd_query', 'joined_at', 'left_at', 'created_at', 'updated_at', 'cmd_clips'];
const NOTE_H = ['id', 'text', 'created_at', 'line_id', 'del', 'archive', 'board'];
const DAY = 24 * 3600 * 1000;

function env({ props = {}, groupHeaders = OLD_GROUP_H, leftAt = '' } = {}) {
  const replies = [];
  const row = groupHeaders.map((h) => ({ group_id: GROUP, name: '首輪群組', is_active: 'TRUE', left_at: leftAt }[h] ?? ''));
  const e = loadCodeGs({
    cache: true, propsWritable: true, extraFiles: ['line-router.gs', 'sheet-guide.gs'],
    sheets: {
      line_users: new FakeSheet('line_users', [USER_H, [OWNER, '擁有者', 'TRUE', '', 'TRUE', 'TRUE'], [ADMIN_ID, '管理者', 'TRUE', 'TRUE', 'TRUE', 'TRUE']]),
      line_groups: new FakeSheet('line_groups', [groupHeaders, row]),
      notes: new FakeSheet('notes', [NOTE_H]),
      tasks: new FakeSheet('tasks', [['id', 'text', 'is_completed', 'created_at', 'priority', 'line_id', 'kind', 'origin_chat']]),
      logs: new FakeSheet('logs', [['id', 'ts', 'source', 'status', 'input', 'result', 'detail', 'target_row', 'user_id']])
    },
    properties: Object.assign({ LINE_CHANNEL_SECRET: SECRET, GROUP_MEMO_OWNER_IDS: OWNER, GROUP_MEMO_GROUP_IDS: GROUP }, props),
    overrides: { lineReply_: (_t, msg) => { replies.push(msg); } }
  });
  e.replies = replies;
  return e;
}
const groupRec = (e) => e.sheets.line_groups.toRecords()[0];
const sign = (raw) => createHmac('sha256', SECRET).update(raw, 'utf8').digest('base64');
let seq = 0;
function post(e, text, { id, sig = true } = {}) {
  const ev = { type: 'message', replyToken: 'rt', webhookEventId: id || ('EV' + (++seq)), timestamp: Date.now(),
    source: { type: 'group', groupId: GROUP, userId: OWNER }, message: { id: 'm' + (++seq), type: 'text', text } };
  const raw = JSON.stringify({ destination: 'Ubot', events: [ev] });
  const before = e.replies.length;
  e.call('doPost', { postData: { contents: raw }, parameter: sig ? { line_signature: sign(raw) } : {} });
  return e.replies.slice(before).map((m) => (m && typeof m === 'object' ? m.text : String(m)));
}

/* ========================================================================== */
describe('後端：接通了沒（groupMemoReadiness_）', () => {

  test('從沒收過驗證通過的請求＝尚未接通（只有密鑰不算）', () => {
    const r = env().call('groupMemoReadiness_');
    assert.deepEqual([r.ready, r.reason], [false, 'never_verified']);
  });

  test('沒密鑰、沒擁有者：尚未接通（各自給原因）', () => {
    assert.equal(env({ props: { LINE_CHANNEL_SECRET: '' } }).call('groupMemoReadiness_').reason, 'no_secret');
    assert.equal(env({ props: { GROUP_MEMO_OWNER_IDS: '' } }).call('groupMemoReadiness_').reason, 'no_owner');
  });

  test('收到一個簽章正確的請求 → 記下時間 → 接通；沒簽章的請求不算', () => {
    const e = env();
    post(e, '你好', { sig: false });
    assert.equal(e.properties.group_memo_sig_ok_at, undefined, '沒簽章不能讓它變接通');
    post(e, '你好');
    assert.ok(e.properties.group_memo_sig_ok_at, '通過驗證要記時間');
    assert.equal(e.call('groupMemoReadiness_').ready, true);
  });

  test('超過 30 天沒收過驗證通過的請求：又變尚未接通', () => {
    const e = env({ props: { group_memo_sig_ok_at: new Date(Date.now() - 31 * DAY).toISOString() } });
    assert.deepEqual([e.call('groupMemoReadiness_').ready, e.call('groupMemoReadiness_').reason], [false, 'verified_stale']);
  });

  test('adminView groups 帶 memo，不帶密鑰或擁有者 id', () => {
    const e = env();
    const out = e.call('adminView_', ADMIN, 'groups');
    assert.equal(out.success, true);
    assert.equal(out.memo.ready, false);
    assert.equal(out.rows[0].cmd_memo, '', '舊表沒這一欄也回空白（＝關）');
    const s = JSON.stringify(out.memo);
    assert.ok(!s.includes(SECRET) && !s.includes(OWNER));
  });
});

/* ========================================================================== */
describe('後端：groupSet 的 cmd_memo', () => {

  test('尚未接通：不能開（不寫表、不補欄、寫失敗 logs），就算直接送 API 也一樣', () => {
    const e = env();
    const r = e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true);
    assert.deepEqual([r.error, r.reason], ['memo_not_ready', 'never_verified']);
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'), '沒接通不補欄');
    assert.ok(e.transactions.some((t) => t[0] === '設定' && t[1] === '失敗' && /尚未接通/.test(t[3])));
  });

  test('非管理者：forbidden（接通了也一樣）', () => {
    const e = env({ props: { group_memo_sig_ok_at: new Date().toISOString() } });
    assert.equal(e.call('groupSet_', MEMBER, GROUP, 'cmd_memo', true).error, 'forbidden');
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'));
  });

  test('接通後：舊表補 cmd_memo 欄再寫 TRUE；其他欄位不動；再關掉回空白', () => {
    const e = env({ props: { group_memo_sig_ok_at: new Date().toISOString() } });
    const before = groupRec(e);
    const on = e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true);
    assert.deepEqual([on.success, on.value], [true, 'TRUE']);
    assert.equal(e.sheets.line_groups.values[0].at(-1), 'cmd_memo', '補在最後一欄');
    const after = groupRec(e);
    assert.equal(after.cmd_memo, 'TRUE');
    for (const h of ['is_active', 'cmd_expense', 'cmd_clips']) assert.equal(after[h], before[h], h + ' 不能被動到');
    const off = e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false);
    assert.deepEqual([off.success, off.value], [true, '']);
    assert.equal(groupRec(e).cmd_memo, '');
  });

  test('關永遠可以：沒接通時也能關；舊表沒欄位時關＝什麼都不寫', () => {
    const e = env();
    const off = e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false);
    assert.deepEqual([off.success, off.value], [true, '']);
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'), '關不需要補欄');
    const e2 = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo') });
    e2.sheets.line_groups.values[1][OLD_GROUP_H.length] = 'TRUE';   // 有人在 Sheet 上手動勾過
    assert.equal(e2.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false).success, true);
    assert.equal(groupRec(e2).cmd_memo, '');
  });

  test('bot 已離開的群組：接通了也不能開', () => {
    const e = env({ props: { group_memo_sig_ok_at: new Date().toISOString() }, leftAt: '2026-09-01T00:00:00Z' });
    assert.equal(e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true).error, 'group_left');
  });

  test('在 App 開了之後，LINE 群組「幫我記/」立刻能寫（不等群組快取過期）', () => {
    const e = env();
    post(e, '你好');                                     // 驗證通過一次 → 接通
    assert.deepEqual(post(e, '幫我記/開之前'), [], '還沒開：不收、不回');
    assert.equal(e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true).success, true);
    assert.deepEqual(post(e, '幫我記/開之後'), ['記下了']);
    assert.deepEqual(e.sheets.notes.toRecords().map((r) => r.text), ['開之後']);
  });
});

/* ========================================================================== */
describe('可靠去重：事件鍵跟雜記同一次落地', () => {

  function ready() {
    const e = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo') });
    e.sheets.line_groups.values[1][OLD_GROUP_H.length] = 'TRUE';
    return e;
  }

  test('寫進去的那一列帶 src_event＝line:<webhookEventId>；notes 舊表會補這一欄', () => {
    const e = ready();
    post(e, '幫我記/第一筆', { id: 'EVkey' });
    assert.equal(e.sheets.notes.values[0].at(-1), 'src_event');
    assert.equal(e.sheets.notes.toRecords()[0].src_event, 'line:EVkey');
  });

  test('快取被清空後，同一事件重送仍只有一筆、不再回話', () => {
    const e = ready();
    assert.deepEqual(post(e, '幫我記/只能一筆', { id: 'EVevict' }), ['記下了']);
    e.cache.evict('');                                   // 模擬 Google 提早逐出全部快取
    assert.deepEqual(post(e, '幫我記/只能一筆', { id: 'EVevict' }), []);
    assert.equal(e.sheets.notes.toRecords().length, 1);
    assert.ok(e.transactions.some((t) => t[1] === '略過' && /code=duplicate/.test(t[4])));
  });

  test('快取整個不能用：照樣靠 notes 去重，不會寫兩筆', () => {
    const e = ready();
    e.read('scriptCache_ = function () { return null; }, 0');
    assert.deepEqual(post(e, '幫我記/無快取', { id: 'EVnocache' }), ['記下了']);
    assert.deepEqual(post(e, '幫我記/無快取', { id: 'EVnocache' }), []);
    assert.equal(e.sheets.notes.toRecords().length, 1);
  });

  test('一對一「幫我記/」不帶 src_event（行為不變）', () => {
    const e = ready();
    e.sheets.notes.values[0].push('src_event');
    const ev = { type: 'message', replyToken: 'rt', webhookEventId: 'EV1to1', timestamp: Date.now(),
      source: { type: 'user', userId: OWNER }, message: { id: 'm1to1', type: 'text', text: '幫我記/一對一' } };
    e.call('doPost', { postData: { contents: JSON.stringify({ events: [ev] }) }, parameter: {} });
    const rows = e.sheets.notes.toRecords();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].src_event || '', '');
  });
});

/* ========================================================================== */
describe('前端：群組設定的「📝 幫我記」', () => {

  const ROW = { group_id: 'Cg', name: '首輪群組', is_active: 'TRUE', cmd_memo: '' };

  test('尚未接通：看得到「尚未接通」、按鈕 disabled、不能送開啟', () => {
    const front = loadFrontend();
    const html = front.call('sysGroupsHtml', { rows: [ROW], memo: { ready: false, reason: 'never_verified', allowed_ids: ['Cg'] } });
    assert.match(html, /<button class="" disabled[^>]*>📝 幫我記・尚未接通<\/button>/);
    assert.doesNotMatch(html, /setGroupFlag\(0,'cmd_memo'\)/);
  });

  test('後端沒回 memo（舊後端）也當不能開（未開放）', () => {
    const html = loadFrontend().call('sysGroupsHtml', { rows: [ROW] });
    assert.match(html, /disabled[^>]*>📝 幫我記・未開放/);
  });

  test('接通：一般開關，亮暗跟著雲端值；送的欄位在 GROUP_SET_FIELDS', () => {
    const front = loadFrontend();
    const off = front.call('sysGroupsHtml', { rows: [ROW], memo: { ready: true, allowed_ids: ['Cg'] } });
    assert.match(off, /class="" onclick="setGroupFlag\(0,'cmd_memo'\)">📝 幫我記<\/button>/);
    const on = front.call('sysGroupsHtml', { rows: [Object.assign({}, ROW, { cmd_memo: 'TRUE' })], memo: { ready: true, allowed_ids: ['Cg'] } });
    assert.match(on, /class="on" onclick="setGroupFlag\(0,'cmd_memo'\)">📝 幫我記<\/button>/);
    assert.ok(env().read('GROUP_SET_FIELDS').includes('cmd_memo'));
  });

  test('已經開著但尚未接通：顯示尚未接通，仍可以按下去關掉', () => {
    const html = loadFrontend().call('sysGroupsHtml', { rows: [Object.assign({}, ROW, { cmd_memo: 'TRUE' })], memo: { ready: false, allowed_ids: ['Cg'] } });
    assert.match(html, /class="on" onclick="setGroupFlag\(0,'cmd_memo'\)"[^>]*>📝 幫我記・尚未接通/);
  });

  test('後端回 memo_not_ready：畫面改回關、講明尚未接通', async () => {
    const sent = [];
    const e = loadFrontend({ fetchImpl: ({ body }) => { sent.push(body); return { json: () => Promise.resolve({ error: 'memo_not_ready', reason: 'verified_stale' }) }; } });
    e.raw('myLineId = "' + ADMIN_ID + '"; deviceToken = "tok"; localOnly = false; syncFromCloud = function(){}');
    e.raw('roster = [{line_id:"' + ADMIN_ID + '", is_active:"TRUE", is_admin:"TRUE"}]; rosterStatus = "ok"');
    e.raw('sysData.groups = {rows:[{group_id:"Cg", name:"首輪群組", is_active:"TRUE", cmd_memo:""}], memo:{ready:true, allowed_ids:["Cg"]}}');
    await e.callRaw('setGroupFlag', 0, 'cmd_memo');
    const g = sent.find((b) => b.action === 'groupSet');
    assert.deepEqual([g.field, g.value, g.trigger], ['cmd_memo', true, 'write']);
    assert.equal(e.raw('sysData.groups.rows[0].cmd_memo'), '');
    assert.equal(e.raw('sysData.groups.memo.ready'), false);
    assert.ok(e.toasts.some((t) => /尚未接通/.test(t)));
  });
});

/* ========================================================================== */
describe('續做二：src_event 由伺服器保留（App 編輯不能洗掉或偽造）', () => {

  function ready() {
    const e = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo') });
    e.sheets.line_groups.values[1][OLD_GROUP_H.length] = 'TRUE';
    return e;
  }
  const upsert = (e, record) => e.call('pwaUpsert_', { sheet: 'notes', action: 'upsert', record }, { line_id: OWNER, user: { line_id: OWNER, is_active: 'TRUE', feat_notes: 'TRUE' } }, e.sheets.notes);

  test('編輯既有群組雜記（不帶 src_event）→ 鍵還在；清空快取後同一事件重送仍只一筆', () => {
    const e = ready();
    assert.deepEqual(post(e, '幫我記/原文', { id: 'EVedit' }), ['記下了']);
    const rec = e.sheets.notes.toRecords()[0];
    const edited = Object.assign({}, rec, { text: '改過的內容' });
    delete edited.src_event;                              // 舊版 App 不知道這一欄
    upsert(e, edited);
    const after = e.sheets.notes.toRecords();
    assert.equal(after.length, 1);
    assert.deepEqual([after[0].text, after[0].src_event], ['改過的內容', 'line:EVedit']);
    e.cache.evict('');
    assert.deepEqual(post(e, '幫我記/原文', { id: 'EVedit' }), []);
    assert.equal(e.sheets.notes.toRecords().length, 1);
  });

  test('編輯時帶空白或別的 src_event：不採用，沿用雲端原值', () => {
    const e = ready();
    post(e, '幫我記/原文', { id: 'EVforge' });
    const rec = e.sheets.notes.toRecords()[0];
    upsert(e, Object.assign({}, rec, { src_event: '' }));
    assert.equal(e.sheets.notes.toRecords()[0].src_event, 'line:EVforge');
    upsert(e, Object.assign({}, rec, { src_event: 'line:EVother' }));
    assert.equal(e.sheets.notes.toRecords()[0].src_event, 'line:EVforge');
  });

  test('App 新增雜記帶 src_event：寫成空白（不能預先佔掉一個事件鍵）', () => {
    const e = ready();
    e.sheets.notes.values[0].push('src_event');
    upsert(e, { id: 9001, text: 'App 新增', created_at: '2026-12-16T00:00:00Z', line_id: OWNER, src_event: 'line:EVsquat' });
    assert.equal(e.sheets.notes.toRecords()[0].src_event, '');
    assert.deepEqual(post(e, '幫我記/之後才來', { id: 'EVsquat' }), ['記下了']);
    assert.equal(e.sheets.notes.toRecords().length, 2);
  });

  test('notes 沒有 src_event 欄：App 帶了也不補欄、不寫', () => {
    const e = ready();
    upsert(e, { id: 9002, text: '舊表', created_at: '2026-12-16T00:00:00Z', line_id: OWNER, src_event: 'line:x' });
    assert.ok(!e.sheets.notes.values[0].includes('src_event'));
    assert.equal(e.sheets.notes.toRecords().length, 1);
  });
});

/* ========================================================================== */
describe('續做二：只有明確允許的群組能開（GROUP_MEMO_GROUP_IDS）', () => {
  const NOW = () => new Date().toISOString();

  test('沒設允許名單：接通了也不能開（memo_group_not_allowed、寫失敗 logs、不補欄）；關照樣可以', () => {
    const e = env({ props: { group_memo_sig_ok_at: NOW(), GROUP_MEMO_GROUP_IDS: '' } });
    assert.equal(e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true).error, 'memo_group_not_allowed');
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'));
    assert.ok(e.transactions.some((t) => t[0] === '設定' && t[1] === '失敗' && /允許名單/.test(t[3])));
    assert.equal(e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false).success, true);
  });

  test('名單上是別的群組：不能開', () => {
    const e = env({ props: { group_memo_sig_ok_at: NOW(), GROUP_MEMO_GROUP_IDS: 'Cother-synthetic' } });
    assert.equal(e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true).error, 'memo_group_not_allowed');
  });

  test('adminView 的 memo.allowed_ids 只回表上有、且在名單的群組（名單上的其他 id 不外洩）', () => {
    const e = env({ props: { GROUP_MEMO_GROUP_IDS: GROUP + ',Cnot-in-sheet' } });
    assert.deepEqual(e.call('adminView_', ADMIN, 'groups').memo.allowed_ids, [GROUP]);
    assert.deepEqual(env({ props: { GROUP_MEMO_GROUP_IDS: '' } }).call('adminView_', ADMIN, 'groups').memo.allowed_ids, []);
  });

  test('Sheet 上手動勾了 cmd_memo、但群組不在名單：LINE 照樣不收、不回', () => {
    const e = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo'), props: { GROUP_MEMO_GROUP_IDS: 'Cother-synthetic' } });
    e.sheets.line_groups.values[1][OLD_GROUP_H.length] = 'TRUE';
    assert.deepEqual(post(e, '幫我記/不該進來'), []);
    assert.equal(e.sheets.notes.toRecords().length, 0);
  });

  const ROW = { group_id: 'Cg', name: '首輪群組', is_active: 'TRUE', cmd_memo: '' };
  test('前端：接通但不在 allowed_ids → disabled「未開放」；已開著仍可關', () => {
    const front = loadFrontend();
    const off = front.call('sysGroupsHtml', { rows: [ROW], memo: { ready: true, allowed_ids: [] } });
    assert.match(off, /<button class="" disabled[^>]*>📝 幫我記・未開放<\/button>/);
    assert.doesNotMatch(off, /setGroupFlag\(0,'cmd_memo'\)/);
    const on = front.call('sysGroupsHtml', { rows: [Object.assign({}, ROW, { cmd_memo: 'TRUE' })], memo: { ready: true } });
    assert.match(on, /class="on" onclick="setGroupFlag\(0,'cmd_memo'\)"[^>]*>📝 幫我記・未開放/);
  });

  test('前端：後端回 memo_group_not_allowed → 改回關、講明未列入允許名單', async () => {
    const sent = [];
    const e = loadFrontend({ fetchImpl: ({ body }) => { sent.push(body); return { json: () => Promise.resolve({ error: 'memo_group_not_allowed' }) }; } });
    e.raw('myLineId = "' + ADMIN_ID + '"; deviceToken = "tok"; localOnly = false; syncFromCloud = function(){}');
    e.raw('roster = [{line_id:"' + ADMIN_ID + '", is_active:"TRUE", is_admin:"TRUE"}]; rosterStatus = "ok"');
    e.raw('sysData.groups = {rows:[{group_id:"Cg", name:"首輪群組", is_active:"TRUE", cmd_memo:""}], memo:{ready:true, allowed_ids:["Cg"]}}');
    await e.callRaw('setGroupFlag', 0, 'cmd_memo');
    assert.ok(sent.some((b) => b.action === 'groupSet' && b.trigger === 'write'));
    assert.equal(e.raw('sysData.groups.rows[0].cmd_memo'), '');
    assert.equal(e.raw('sysData.groups.memo.allowed_ids.length'), 0);
    assert.ok(e.toasts.some((t) => /允許名單/.test(t)));
  });
});
