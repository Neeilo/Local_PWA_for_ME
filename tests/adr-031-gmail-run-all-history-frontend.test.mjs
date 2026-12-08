/**
 * ADR-031 後續票（前端）：▶️ 立即執行的「全部歷史」
 *
 * 為什麼有這批測試（全部歷史會真的處理這條規則所有舊信，而且分批跑）：
 *  - 確認區多一個「全部歷史」，3／7／30 與預設 3 天不變；選了全部歷史要清楚提醒「沒有日期下限、可能較久、會真的處理、分批」
 *  - 送 days:'all'、trigger:'manual'；第一批不帶游標
 *  - 雲端回 complete:false：畫面寫「還沒掃完」＋「繼續掃」，toast 不能說掃完；complete 沒帶也當沒掃完
 *  - 按「繼續掃」帶 before＝上一批的 next_before；只有 complete:true 才顯示「全部歷史已掃完」
 *  - 新錯誤碼 invalid_cursor、unsupported_subject_kw 講人話
 *
 * 跑法：npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFrontend } from './fake-browser.mjs';

const ME = 'Uneil';
const reply = (obj) => ({ json: () => Promise.resolve(obj) });
const ALL_FEATS = { feat_expense: 'TRUE', feat_tasks: 'TRUE', feat_notes: 'TRUE', feat_clips: 'TRUE', feat_stock: 'TRUE', feat_gmail: 'TRUE', feat_ui_v2: 'TRUE' };
const ADMIN = Object.assign({ line_id: ME, display_name: 'Neil', is_active: 'TRUE', is_admin: 'TRUE' }, ALL_FEATS);
const MEMBER = Object.assign({}, ADMIN, { is_admin: '' });
const MOD_IDS = ['expenses', 'plans', 'stocks', 'tasks', 'reminders', 'board', 'notes', 'mail', 'library'];
const mods = (off = []) => MOD_IDS.map((id, i) => ({ module_id: id, name: id, category: '生產力', icon: '•', enabled: !off.includes(id), sort: (i + 1) * 10 }));
const USAGE = { usd: 0.15, at: '2026-10-20T01:00:00.000Z', error: '', done: 3, total: 3, rate: 1 };

function withElements(e) {
  e.raw(`__els = {}; __moved = [];
    document.getElementById = function(id){
      return __els[id] || (__els[id] = { id, value:'', innerHTML:'', textContent:'', hidden:false, disabled:false, dataset:{}, style:{},
        classList:{add(){},remove(){},toggle(){},contains:()=>false}, addEventListener(){},
        appendChild(n){ __moved.push(id + '<-' + n.id); },
        querySelectorAll:()=>[], querySelector:()=>null, setAttribute(){}, removeAttribute(){}, focus(){} });
    }`);
  return (id) => e.read('__els[' + JSON.stringify(id) + '] || {}');
}

function env({ v2 = true, user = ADMIN, off = [], handler = {} } = {}) {
  const e = loadFrontend({ storage: v2 ? { 'personal-os-ui': 'v2' } : {}, fetchImpl: ({ body }) => {
    if (!body) return null;
    const h = handler[body.action];
    if (h === undefined) return null;
    return reply(typeof h === 'function' ? h(body) : h);
  } });
  const el = withElements(e);
  e.raw(`deviceToken = "tok"; localOnly = false; outbox = []; myLineId = "${ME}";`);
  e.raw('roster = ' + JSON.stringify([user]));
  e.call('applyModules', mods(off));
  return { e, el };
}
const sent = (e, action) => e.calls.filter((c) => c.body && c.body.action === action);
async function settle(n = 30) { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); }

const RULE_ON = { rule_id: 10050, source_name: '電子報 A', mail_type: 'newsletter', from: 'news@example.com', subject_kw: '', label: '', parser: '', is_active: 'TRUE' };
const RULE_OFF = { rule_id: 10060, source_name: '停用的 B', mail_type: 'newsletter', from: 'off@example.org', subject_kw: '', label: '', parser: '', is_active: 'FALSE' };
const RULES = { success: true, rules: [RULE_ON, RULE_OFF], parsers: [], mail_types: ['bill', 'etag', 'newsletter'] };
const OK = { success: true, rule_id: '10050', source_name: '電子報 A', days: 3, processed: 2, saved: 0, notes: [],
  archive: { live: false, archived: 0, dry_run: 1, skipped: 0, failed: 0 },
  items: [{ msg_id: 'm1', subject: '本週精選', status: '🏷️ 僅標籤', inbox_action_status: 'dry_run' },
          { msg_id: 'm2', subject: '<img src=x onerror=alert(1)>', status: '✅ 已解析', inbox_action_status: 'kept' }] };

async function openRules(handler, opts = {}) {
  const { e, el } = env(Object.assign({ handler: Object.assign({ gmailView: RULES }, handler) }, opts));
  e.call('renderSettings');
  e.call('toggleFold', 'gmailRules');
  await settle();
  return { e, el, html: () => el('mailRulesBody').innerHTML };
}


const OK_ALL = (o = {}) => Object.assign({}, OK, { days: 'all', complete: true, next_before: null }, o);
const CURSOR = Date.UTC(2023, 4, 10, 4, 0, 0);

/* ========================================================================== */
describe('確認區', () => {

  test('多一個「全部歷史」；預設仍是 3 天、3／7／30 都在；還沒選時不顯示全部歷史的提醒', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    const h = html();
    assert.match(h, /class="sel" onclick="pickGmailRunDays\(3\)">近 3 天/);
    assert.match(h, /近 7 天/);
    assert.match(h, /近 30 天/);
    assert.match(h, /class="" onclick="pickGmailRunDays\('all'\)">全部歷史/);
    assert.doesNotMatch(h, /沒有日期下限/);
  });

  test('選全部歷史：提醒沒有日期下限、可能較久、會真的處理、分批「繼續掃」；還沒送', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK_ALL() });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    const h = html();
    assert.match(h, /class="sel" onclick="pickGmailRunDays\('all'\)">全部歷史/);
    assert.match(h, /沒有日期下限/);
    assert.match(h, /真的處理/);
    assert.match(h, /可能要好幾分鐘/);
    assert.match(h, /繼續掃/);
    assert.equal(sent(e, 'gmailRunRule').length, 0);
  });

  test('送 days:"all"、trigger:"manual"，第一批不帶游標；等待畫面寫全部歷史', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { e, html } = await openRules({ gmailRunRule: () => gate });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    const p = e.callRaw('runGmailRule');
    await settle(3);
    assert.match(html(), /正在處理全部歷史的信/);
    const s = sent(e, 'gmailRunRule');
    assert.equal(s.length, 1);
    assert.equal(s[0].body.days, 'all');
    assert.equal(s[0].body.trigger, 'manual');
    assert.ok(!('before' in s[0].body));
    release(OK_ALL()); await p; await settle();
  });

  test('3／7／30 天不帶游標、結果畫面不變', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 30);
    await e.callRaw('runGmailRule');
    assert.ok(!('before' in sent(e, 'gmailRunRule')[0].body));
    assert.doesNotMatch(html(), /掃完|繼續掃/);
  });
});

/* ========================================================================== */
describe('分批結果', () => {

  test('complete:false → 「還沒掃完」＋日期＋「繼續掃」；toast 不說掃完', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK_ALL({ complete: false, next_before: CURSOR }) });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    await e.callRaw('runGmailRule');
    const h = html();
    assert.match(h, /這批處理 2 封（全部歷史）/);
    assert.match(h, /⏸️ 還沒掃完：2023-05-10（含）以前的信還沒看完/);
    assert.match(h, /onclick="continueGmailRun\(\)">▶️ 繼續掃/);
    assert.doesNotMatch(h, /已掃完/);
    assert.ok(e.toasts.some((t) => /還沒掃完/.test(t)));
    assert.ok(!e.toasts.some((t) => /已掃完/.test(t)));
  });

  test('complete 沒帶（舊版雲端）也當沒掃完，不能顯示掃完', async () => {
    const r = OK_ALL(); delete r.complete; delete r.next_before;
    const { e, html } = await openRules({ gmailRunRule: r });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    await e.callRaw('runGmailRule');
    assert.match(html(), /還沒掃完/);
    assert.doesNotMatch(html(), /已掃完/);
    assert.match(html(), /disabled onclick="continueGmailRun\(\)"/, '沒有游標不能繼續');
  });

  test('繼續掃：帶 before＝next_before；最後一批 complete:true 才顯示已掃完', async () => {
    const replies = [OK_ALL({ complete: false, next_before: CURSOR }), OK_ALL({ complete: true, next_before: null, processed: 0, items: [] })];
    const { e, html } = await openRules({ gmailRunRule: () => replies.shift() });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    await e.callRaw('runGmailRule');
    await e.callRaw('continueGmailRun');
    const s = sent(e, 'gmailRunRule');
    assert.equal(s.length, 2);
    assert.equal(s[1].body.days, 'all');
    assert.equal(s[1].body.before, CURSOR);
    assert.equal(s[1].body.trigger, 'manual');
    assert.match(html(), /這批沒有新處理的信（全部歷史）/);
    assert.match(html(), /✅ 全部歷史已掃完/);
    assert.doesNotMatch(html(), /繼續掃/);
    assert.ok(e.toasts.some((t) => /全部歷史已掃完/.test(t)));
  });

  test('已掃完、或不是全部歷史時，continueGmailRun 不送', async () => {
    const { e } = await openRules({ gmailRunRule: OK_ALL() });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    await e.callRaw('runGmailRule');
    await e.callRaw('continueGmailRun');
    assert.equal(sent(e, 'gmailRunRule').length, 1);
  });

  test('invalid_cursor 講人話', async () => {
    const { e, html } = await openRules({ gmailRunRule: { error: 'invalid_cursor' } });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    await e.callRaw('runGmailRule');
    assert.match(html(), /續跑位置不對/);
  });

  test('unsupported_subject_kw 講人話', async () => {
    const { e, html } = await openRules({ gmailRunRule: { error: 'unsupported_subject_kw' } });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 'all');
    await e.callRaw('runGmailRule');
    assert.match(html(), /主旨關鍵字有「全部歷史」看不懂的寫法/);
  });
});
