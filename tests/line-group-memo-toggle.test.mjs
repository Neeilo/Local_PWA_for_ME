/**
 * NL-1216-GROUP-MEMO 續做三：App 群組設定的「📝 幫我記」＝本人綁定唯一群組（沿用既有群組指令的權限架構）
 *
 * 盯的事（為什麼）：
 *   - Neil 拍板「沿用舊架構」：開關不再以驗簽／轉送層／登入 LINE 後台當前置。
 *     但「誰的雜記、哪一個群組」不能放寬：開＝管理者親手把「自己」綁到一個群組，
 *     不能替別人綁、綁了別人不能改綁、一次只能一個群組。只靠前端灰掉按鈕沒用，後端 groupSet_ 要擋
 *   - 續做四：本人與群組由部署端設定（GROUP_MEMO_OWNER_IDS／GROUP_MEMO_GROUP_IDS 各剛好一個）。
 *     沒設、設了不只一個 → 誰都不能開、不能寫；不能靠「誰先按」決定本人，也不能讓本人挑別的群組
 *   - 關永遠可以（出事要能立刻關）；別人關不會解除綁定（不能趁機改綁成自己）；本人關＝解除
 *   - 舊表沒有 cmd_memo 欄＝關，要開才補欄；bot 已離開的群組不能開
 *   - App 顯示跟後端同一套規則（adminView／groupSet 回 memo），且不外洩本人的 line_id
 *   - 去重不能只靠 CacheService：事件鍵跟雜記同一次寫進 notes；App 編輯也洗不掉
 *   - 從 App 綁定到 LINE 群組寫進雜記，整條路離線跑一遍
 *
 * 全部用合成資料（假 ID、example.com）。跑法：npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadCodeGs, FakeSheet } from './fake-apps-script.mjs';
import { loadFrontend } from './fake-browser.mjs';

const OWNER = 'Uowner-synthetic';          // 管理者、有 feat_notes：會親手綁定的本人
const ADMIN_ID = 'Uadmin-synthetic';       // 另一位管理者
const NONOTE_ID = 'Unonote-synthetic';     // 管理者但沒有雜記權限
const GROUP = 'Cgroup-memo';
const GROUP2 = 'Cgroup-second';
const who = (id, admin = 'TRUE', notes = 'TRUE') => ({ line_id: id, user: { line_id: id, is_active: 'TRUE', is_admin: admin, feat_notes: notes } });
const ME = who(OWNER);
const ADMIN = who(ADMIN_ID);
const NONOTE = who(NONOTE_ID, 'TRUE', '');
const MEMBER = who('Umember-synthetic', '');
const USER_H = ['line_id', 'display_name', 'is_active', 'is_admin', 'feat_tasks', 'feat_notes'];
// 舊表：沒有 cmd_memo 欄（正式環境部署 #130 後的樣子）
const OLD_GROUP_H = ['group_id', 'name', 'is_active', 'cmd_expense', 'cmd_tasks', 'cmd_query', 'joined_at', 'left_at', 'created_at', 'updated_at', 'cmd_clips'];
const NOTE_H = ['id', 'text', 'created_at', 'line_id', 'del', 'archive', 'board'];
// 部署端設定的唯一本人／唯一群組（合成 ID）。沒設＝整個功能關，所以多數測試預設帶著
const CFG = { GROUP_MEMO_OWNER_IDS: OWNER, GROUP_MEMO_GROUP_IDS: GROUP };
const bind = (group_id, owner_id) => JSON.stringify({ group_id, owner_id, at: '2026-12-17T00:00:00Z' });

function env({ props = {}, groupHeaders = OLD_GROUP_H, leftAt = '', cfg = CFG } = {}) {
  const replies = [];
  const row = (gid, name, left) => groupHeaders.map((h) => ({ group_id: gid, name, is_active: 'TRUE', left_at: left }[h] ?? ''));
  const e = loadCodeGs({
    cache: true, propsWritable: true, extraFiles: ['line-router.gs', 'sheet-guide.gs'],
    sheets: {
      line_users: new FakeSheet('line_users', [USER_H, [OWNER, '本人', 'TRUE', 'TRUE', 'TRUE', 'TRUE'], [ADMIN_ID, '管理者', 'TRUE', 'TRUE', 'TRUE', 'TRUE'],
        ['Umember-synthetic', '成員 A', 'TRUE', '', 'TRUE', 'TRUE']]),
      line_groups: new FakeSheet('line_groups', [groupHeaders, row(GROUP, '首輪群組', leftAt), row(GROUP2, '第二群組', '')]),
      notes: new FakeSheet('notes', [NOTE_H]),
      tasks: new FakeSheet('tasks', [['id', 'text', 'is_completed', 'created_at', 'priority', 'line_id', 'kind', 'origin_chat']]),
      logs: new FakeSheet('logs', [['id', 'ts', 'source', 'status', 'input', 'result', 'detail', 'target_row', 'user_id']])
    },
    properties: Object.assign({}, cfg, props),
    overrides: { lineReply_: (_t, msg) => { replies.push(msg); } }
  });
  e.replies = replies;
  return e;
}
const groupRec = (e, i = 0) => e.sheets.line_groups.toRecords()[i];
const binding = (e) => (e.properties.group_memo_binding ? JSON.parse(e.properties.group_memo_binding) : null);
let seq = 0;
function post(e, text, { id, userId = OWNER, groupId = GROUP } = {}) {
  const ev = { type: 'message', replyToken: 'rt', webhookEventId: id || ('EV' + (++seq)), timestamp: Date.now(),
    source: { type: 'group', groupId, userId }, message: { id: 'm' + (++seq), type: 'text', text } };
  const before = e.replies.length;
  e.call('doPost', { postData: { contents: JSON.stringify({ destination: 'Ubot', events: [ev] }) }, parameter: {} });
  return e.replies.slice(before).map((m) => (m && typeof m === 'object' ? m.text : String(m)));
}

/* ========================================================================== */
describe('後端：groupSet 的 cmd_memo＝本人綁定', () => {

  test('本人開：舊表補欄寫 TRUE、綁定寫進指令碼屬性（綁的是 caller 自己）；其他欄位不動', () => {
    const e = env();
    const before = groupRec(e);
    const r = e.call('groupSet_', ME, GROUP, 'cmd_memo', true);
    assert.deepEqual([r.success, r.value], [true, 'TRUE']);
    assert.equal(e.sheets.line_groups.values[0].at(-1), 'cmd_memo', '補在最後一欄');
    assert.equal(groupRec(e).cmd_memo, 'TRUE');
    for (const h of ['is_active', 'cmd_expense', 'cmd_clips']) assert.equal(groupRec(e)[h], before[h], h + ' 不能被動到');
    assert.deepEqual([binding(e).group_id, binding(e).owner_id], [GROUP, OWNER]);
    assert.deepEqual([r.memo.bound, r.memo.mine, r.memo.group_id], [true, true, GROUP]);
    assert.ok(!JSON.stringify(r.memo).includes(OWNER), 'memo 不回本人的 line_id');
    assert.ok(e.transactions.some((t) => t[0] === '設定' && t[1] === '成功' && /綁定本人/.test(t[3])));
  });

  test('不能替別人綁、不能改綁：別的管理者開同一群組或別的群組都被擋（memo_bound_other），綁定不變', () => {
    const e = env();
    e.call('groupSet_', ME, GROUP, 'cmd_memo', true);
    for (const g of [GROUP, GROUP2]) {
      const r = e.call('groupSet_', ADMIN, g, 'cmd_memo', true);
      assert.equal(r.error, 'memo_bound_other', g);
      assert.deepEqual([r.memo.bound, r.memo.mine], [true, false]);
    }
    assert.equal(binding(e).owner_id, OWNER);
    assert.equal(groupRec(e, 1).cmd_memo, '');
    assert.ok(e.transactions.some((t) => t[1] === '失敗' && /另一位成員/.test(t[3])));
  });

  test('唯一群組：本人已綁 A，再開 B 被擋（memo_other_group）；關掉 A 後開 B 仍被擋（B 不是核准群組）', () => {
    const e = env();
    e.call('groupSet_', ME, GROUP, 'cmd_memo', true);
    assert.equal(e.call('groupSet_', ME, GROUP2, 'cmd_memo', true).error, 'memo_other_group');
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', false).success, true);
    assert.equal(binding(e), null, '本人關＝解除綁定');
    assert.equal(e.call('groupSet_', ME, GROUP2, 'cmd_memo', true).error, 'memo_group_not_allowed');
    assert.equal(binding(e), null);
    assert.deepEqual([groupRec(e, 0).cmd_memo, groupRec(e, 1).cmd_memo], ['', '']);
  });

  test('別的管理者可以關（出事能立刻關），但綁定留著：他不能接著改綁成自己', () => {
    const e = env();
    e.call('groupSet_', ME, GROUP, 'cmd_memo', true);
    const off = e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false);
    assert.deepEqual([off.success, off.value], [true, '']);
    assert.equal(groupRec(e).cmd_memo, '');
    assert.equal(binding(e).owner_id, OWNER);
    assert.equal(e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', true).error, 'memo_bound_other');
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', true).success, true, '本人可以再開回來');
  });

  test('非管理者 forbidden；管理者但沒有雜記權限 memo_owner_only；都不補欄、不綁定', () => {
    const e = env();
    assert.equal(e.call('groupSet_', MEMBER, GROUP, 'cmd_memo', true).error, 'forbidden');
    assert.equal(e.call('groupSet_', NONOTE, GROUP, 'cmd_memo', true).error, 'memo_owner_only');
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'));
    assert.equal(binding(e), null);
  });

  test('續做四：其他管理者先開（還沒人綁）→ memo_owner_only，不綁定、不補欄；本人之後照常能綁', () => {
    const e = env();
    for (const g of [GROUP, GROUP2]) {
      const r = e.call('groupSet_', ADMIN, g, 'cmd_memo', true);
      assert.equal(r.error, 'memo_owner_only', g);
      assert.deepEqual([r.memo.bound, r.memo.can_claim], [false, false]);
    }
    assert.equal(binding(e), null);
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'));
    assert.ok(e.transactions.some((t) => t[1] === '失敗' && /部署端指定的本人/.test(t[3])));
    assert.deepEqual(post(e, '幫我記/搶先的人', { userId: ADMIN_ID }), []);
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', true).success, true);
    assert.equal(binding(e).owner_id, OWNER);
  });

  test('續做四：本人點錯群組（第一次綁就選了非核准的群組）→ memo_group_not_allowed，不綁定、不補欄、不寫', () => {
    const e = env();
    const r = e.call('groupSet_', ME, GROUP2, 'cmd_memo', true);
    assert.equal(r.error, 'memo_group_not_allowed');
    assert.deepEqual([r.memo.bound, r.memo.allowed_ids], [false, [GROUP]]);
    assert.equal(binding(e), null);
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'));
    assert.deepEqual(post(e, '幫我記/點錯', { groupId: GROUP2 }), []);
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', true).success, true, '改點核准的群組就可以');
  });

  test('續做四：部署端設定缺失或不唯一＝誰都不能開（本人也不行），不退回「任何管理者」', () => {
    const cases = [
      {}, { GROUP_MEMO_OWNER_IDS: OWNER }, { GROUP_MEMO_GROUP_IDS: GROUP },
      { GROUP_MEMO_OWNER_IDS: OWNER + ',' + ADMIN_ID, GROUP_MEMO_GROUP_IDS: GROUP },
      { GROUP_MEMO_OWNER_IDS: OWNER, GROUP_MEMO_GROUP_IDS: GROUP + ' ' + GROUP2 }
    ];
    for (const cfg of cases) {
      for (const [who_, g] of [[ME, GROUP], [ADMIN, GROUP], [ADMIN, GROUP2]]) {
        const e = env({ cfg });
        const r = e.call('groupSet_', who_, g, 'cmd_memo', true);
        assert.ok(['memo_owner_only', 'memo_group_not_allowed'].includes(r.error), JSON.stringify(cfg) + ' ' + who_.line_id + ' ' + r.error);
        assert.equal(binding(e), null);
        assert.deepEqual(r.memo.allowed_ids.length <= 1, true);
      }
      assert.equal(env({ cfg }).call('adminView_', ME, 'groups').memo.can_claim, cfg.GROUP_MEMO_OWNER_IDS === OWNER && cfg.GROUP_MEMO_GROUP_IDS === GROUP);
    }
  });

  test('續做四：留著一筆跟部署端設定不一致的綁定（例如別人先前綁的）＝當沒綁：不收、本人可以重新綁', () => {
    const e = env({ props: { group_memo_binding: bind(GROUP2, ADMIN_ID) } });
    assert.deepEqual(post(e, '幫我記/舊綁定', { userId: ADMIN_ID, groupId: GROUP2 }), []);
    assert.equal(e.call('adminView_', ME, 'groups').memo.bound, false);
    assert.equal(e.call('groupSet_', ADMIN, GROUP2, 'cmd_memo', true).error, 'memo_owner_only');
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', true).success, true);
    assert.deepEqual([binding(e).group_id, binding(e).owner_id], [GROUP, OWNER]);
  });

  test('bot 已離開的群組不能開；拿不到鎖回 busy、不綁定', () => {
    assert.equal(env({ leftAt: '2026-09-01T00:00:00Z' }).call('groupSet_', ME, GROUP, 'cmd_memo', true).error, 'group_left');
    const e = env();
    e.lock.busy = true;
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', true).error, 'busy');
    assert.equal(binding(e), null);
  });

  test('關永遠可以：沒綁定、舊表沒欄位時關＝什麼都不寫；Sheet 上手動勾的也能關', () => {
    const e = env();
    assert.deepEqual([e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false).success], [true]);
    assert.ok(!e.sheets.line_groups.values[0].includes('cmd_memo'), '關不需要補欄');
    const e2 = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo') });
    e2.sheets.line_groups.values[1][OLD_GROUP_H.length] = 'TRUE';
    assert.equal(e2.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false).success, true);
    assert.equal(groupRec(e2).cmd_memo, '');
  });

  test('其他群組開關（cmd_clips 等）不受影響：照舊只要管理者', () => {
    const e = env();
    const r = e.call('groupSet_', ADMIN, GROUP, 'cmd_clips', true);
    assert.deepEqual([r.success, r.value], [true, 'TRUE']);
    assert.equal(r.memo, undefined);
  });
});

/* ========================================================================== */
describe('後端：adminView 的 memo（App 跟後端同一套規則）', () => {

  test('沒綁定：bound=false；本人 can_claim、其他管理者與沒雜記權限的不行；allowed_ids＝核准的那一個群組', () => {
    const e = env();
    const v = e.call('adminView_', ME, 'groups').memo;
    assert.deepEqual([v.bound, v.mine, v.group_id, v.can_claim, v.allowed_ids], [false, false, '', true, [GROUP]]);
    assert.equal(e.call('adminView_', ADMIN, 'groups').memo.can_claim, false);
    assert.equal(e.call('adminView_', NONOTE, 'groups').memo.can_claim, false);
    const none = env({ cfg: {} }).call('adminView_', ME, 'groups').memo;
    assert.deepEqual([none.can_claim, none.allowed_ids], [false, []], '沒設定：全部未開放');
    assert.equal(groupRec(e).cmd_memo ?? '', '');
  });

  test('綁定後：本人 mine=true；別人 mine=false；不回本人 line_id；綁的群組不在表上就不回 id', () => {
    const e = env({ props: { group_memo_binding: bind(GROUP, OWNER) } });
    assert.equal(e.call('adminView_', ME, 'groups').memo.mine, true);
    const other = e.call('adminView_', ADMIN, 'groups').memo;
    assert.deepEqual([other.bound, other.mine, other.group_id], [true, false, GROUP]);
    assert.ok(!JSON.stringify(other).includes(OWNER));
    const gone = env({ cfg: { GROUP_MEMO_OWNER_IDS: OWNER, GROUP_MEMO_GROUP_IDS: 'Cnot-in-sheet' }, props: { group_memo_binding: bind('Cnot-in-sheet', OWNER) } }).call('adminView_', ME, 'groups').memo;
    assert.deepEqual([gone.bound, gone.group_id, gone.allowed_ids], [true, '', []]);
  });

  test('核准群組不在表上：allowed_ids＝[]（不外洩設定裡的 id）；設了兩個群組＝不唯一，也是 []', () => {
    assert.deepEqual(env({ cfg: { GROUP_MEMO_OWNER_IDS: OWNER, GROUP_MEMO_GROUP_IDS: 'Cnot-in-sheet' } }).call('adminView_', ME, 'groups').memo.allowed_ids, []);
    assert.deepEqual(env({ cfg: { GROUP_MEMO_OWNER_IDS: OWNER, GROUP_MEMO_GROUP_IDS: GROUP + ',Cnot-in-sheet' } }).call('adminView_', ME, 'groups').memo.allowed_ids, []);
  });

  test('舊的接通判定已拿掉：不再回 ready／verified_at、不再讀簽章時間', () => {
    const v = env({ props: { group_memo_sig_ok_at: new Date().toISOString() } }).call('adminView_', ME, 'groups').memo;
    assert.ok(!('ready' in v) && !('verified_at' in v));
  });
});

/* ========================================================================== */
describe('整條路：App 綁定 → LINE 群組「幫我記/」→ 本人的雜記', () => {

  test('綁定前不收；本人在 App 開了，立刻能寫（不等群組快取）；別人、別的群組照樣不收', () => {
    const e = env();
    assert.deepEqual(post(e, '幫我記/綁定前'), []);
    assert.equal(e.call('groupSet_', ME, GROUP, 'cmd_memo', true).success, true);
    assert.deepEqual(post(e, '幫我記/綁定後'), ['記下了']);
    assert.deepEqual(post(e, '幫我記/管理者', { userId: ADMIN_ID }), []);
    assert.deepEqual(post(e, '幫我記/成員', { userId: 'Umember-synthetic' }), []);
    assert.deepEqual(post(e, '幫我記/第二群', { groupId: GROUP2 }), []);
    const rows = e.sheets.notes.toRecords();
    assert.deepEqual(rows.map((r) => [r.text, r.line_id]), [['綁定後', OWNER]]);
  });

  test('本人在 App 關掉：立刻不收；別人關掉：也立刻不收', () => {
    const e = env();
    e.call('groupSet_', ME, GROUP, 'cmd_memo', true);
    e.call('groupSet_', ADMIN, GROUP, 'cmd_memo', false);
    assert.deepEqual(post(e, '幫我記/別人關了'), []);
    e.call('groupSet_', ME, GROUP, 'cmd_memo', true);
    e.call('groupSet_', ME, GROUP, 'cmd_memo', false);
    assert.deepEqual(post(e, '幫我記/本人關了'), []);
    assert.equal(e.sheets.notes.toRecords().length, 0);
  });

  test('群組其他指令（任務）照舊；本人一對一「幫我記/」照舊不需要綁定', () => {
    const e = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo') });
    e.sheets.line_groups.values[1][OLD_GROUP_H.indexOf('cmd_tasks')] = 'TRUE';
    post(e, '任務/群組任務', { userId: 'Umember-synthetic' });
    assert.equal(e.sheets.tasks.toRecords().length, 1);
    const ev = { type: 'message', replyToken: 'rt', webhookEventId: 'EV1on1', timestamp: Date.now(),
      source: { type: 'user', userId: OWNER }, message: { id: 'm1on1', type: 'text', text: '幫我記/一對一' } };
    e.call('doPost', { postData: { contents: JSON.stringify({ events: [ev] }) }, parameter: {} });
    assert.equal(e.sheets.notes.toRecords().length, 1);
  });
});

/* ========================================================================== */
describe('可靠去重：事件鍵跟雜記同一次落地', () => {

  function ready() {
    const e = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo'), props: { group_memo_binding: bind(GROUP, OWNER) } });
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
  const html = (row, memo) => loadFrontend().call('sysGroupsHtml', { rows: [row], memo });

  test('沒綁定、本人能綁：一般開關（關著），按下去會送 groupSet', () => {
    assert.match(html(ROW, { bound: false, can_claim: true, allowed_ids: ['Cg'] }), /class="" onclick="setGroupFlag\(0,'cmd_memo'\)">📝 幫我記<\/button>/);
  });

  test('綁在這個群組且是本人：亮暗跟著雲端值', () => {
    const memo = { bound: true, mine: true, group_id: 'Cg', can_claim: true, allowed_ids: ['Cg'] };
    assert.match(html(Object.assign({}, ROW, { cmd_memo: 'TRUE' }), memo), /class="on" onclick="setGroupFlag\(0,'cmd_memo'\)">📝 幫我記<\/button>/);
    assert.match(html(ROW, memo), /class="" onclick="setGroupFlag\(0,'cmd_memo'\)">📝 幫我記<\/button>/);
  });

  test('擋下的狀態都 disabled、不送開啟：他人綁定／已綁別的群組／不能當本人／不在名單／bot 已離開／舊後端', () => {
    const cases = [
      [{ bound: true, mine: false, group_id: 'Cg', can_claim: true }, '已由他人綁定'],
      [{ bound: true, mine: true, group_id: 'Cother', can_claim: true }, '已綁定其他群組'],
      [{ bound: true, mine: false, group_id: '', can_claim: true }, '已綁定其他群組'],
      [{ bound: false, can_claim: false }, '未開放'],
      [{ bound: false, can_claim: true, allowed_ids: ['Cother'] }, '未開放'],
      [{ bound: false, can_claim: true, allowed_ids: [] }, '未開放'],
      [{ bound: false, can_claim: true, allowed_ids: null }, '未開放'],
      [{ bound: false, can_claim: true }, '未開放'],
      [undefined, '未開放']
    ];
    for (const [memo, label] of cases) {
      const h = html(ROW, memo);
      assert.match(h, new RegExp('<button class="" disabled[^>]*>📝 幫我記・' + label + '</button>'), JSON.stringify(memo));
      assert.doesNotMatch(h, /setGroupFlag\(0,'cmd_memo'\)/);
    }
    assert.match(html(Object.assign({}, ROW, { left_at: '2026-09-01' }), { bound: false, can_claim: true, allowed_ids: ['Cg'] }), /disabled[^>]*>📝 幫我記・未開放/);
  });

  test('擋下但已經開著（例如 Sheet 上手動勾的）：仍可以按下去關掉', () => {
    assert.match(html(Object.assign({}, ROW, { cmd_memo: 'TRUE' }), { bound: true, mine: false, group_id: 'Cg' }),
      /class="on" onclick="setGroupFlag\(0,'cmd_memo'\)"[^>]*>📝 幫我記・已由他人綁定/);
  });

  function front(reply, { confirmed = true } = {}) {
    const sent = [];
    const e = loadFrontend({ fetchImpl: ({ body }) => { sent.push(body); return { json: () => Promise.resolve(reply) }; } });
    e.raw('myLineId = "' + OWNER + '"; deviceToken = "tok"; localOnly = false; syncFromCloud = function(){}');
    e.raw('roster = [{line_id:"' + OWNER + '", is_active:"TRUE", is_admin:"TRUE"}]; rosterStatus = "ok"');
    e.raw('sysData.groups = {rows:[{group_id:"Cg", name:"首輪群組", is_active:"TRUE", cmd_memo:""}], memo:{bound:false, can_claim:true, allowed_ids:["Cg"]}}');
    if (!confirmed) e.raw('confirm = function(){ return false; }');
    return { e, sent };
  }

  test('第一次綁定要本人確認；取消就不送、不改畫面', async () => {
    const { e, sent } = front({ success: true, value: 'TRUE' }, { confirmed: false });
    await e.callRaw('setGroupFlag', 0, 'cmd_memo');
    assert.equal(sent.filter((b) => b.action === 'groupSet').length, 0);
    assert.equal(e.raw('sysData.groups.rows[0].cmd_memo'), '');
  });

  test('綁定成功：送 groupSet（trigger=write）、畫面改成開、memo 換成後端回的', async () => {
    const memo = { bound: true, mine: true, group_id: 'Cg', can_claim: true, allowed_ids: ['Cg'] };
    const { e, sent } = front({ success: true, value: 'TRUE', memo });
    await e.callRaw('setGroupFlag', 0, 'cmd_memo');
    const g = sent.find((b) => b.action === 'groupSet');
    assert.deepEqual([g.field, g.value, g.trigger], ['cmd_memo', true, 'write']);
    assert.equal(e.raw('sysData.groups.rows[0].cmd_memo'), 'TRUE');
    assert.equal(e.raw('sysData.groups.memo.mine'), true);
  });

  test('後端擋下（memo_bound_other）：改回關、memo 換成後端回的、講明原因', async () => {
    const { e } = front({ error: 'memo_bound_other', memo: { bound: true, mine: false, group_id: 'Cg', can_claim: true } });
    await e.callRaw('setGroupFlag', 0, 'cmd_memo');
    assert.equal(e.raw('sysData.groups.rows[0].cmd_memo'), '');
    assert.equal(e.raw('sysData.groups.memo.bound'), true);
    assert.ok(e.toasts.some((t) => /另一位成員/.test(t)));
  });
});

/* ========================================================================== */
describe('續做二：src_event 由伺服器保留（App 編輯不能洗掉或偽造）', () => {

  function ready() {
    const e = env({ groupHeaders: OLD_GROUP_H.concat('cmd_memo'), props: { group_memo_binding: bind(GROUP, OWNER) } });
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
