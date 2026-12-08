/**
 * ADR-031 #4（前端）：郵件頁 ⚙️ 信件規則的「▶️ 立即執行」
 *
 * 為什麼有這批測試（按下去會真的處理管理者的信箱）：
 *  - 只有 2.0 郵件頁、啟用中的規則列有 ▶️；停用的不顯示（D-4），1.0 設定頁不變
 *  - 一定先確認：顯示規則名、3／7／30 天（預設 3）、會真的貼標籤寫紀錄的提示；沒按「確定執行」不送
 *  - 送 gmailRunRule 帶 trigger:'manual'（效能可觀測性，AGENTS.md）；天數只會是 3／7／30
 *  - 執行中所有 ▶️ 停用、顯示等待，不能連按送出第二次
 *  - 結果：封數、逐封主旨／解析／去向；0 封＝沒有新信；busy／其他錯誤／離線都講原因
 *  - 規則名與主旨來自信件與 Sheet：要跳脫，不能被當成 HTML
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

/* ========================================================================== */
describe('哪裡有 ▶️', () => {

  test('2.0 郵件頁：只有啟用中的規則有 ▶️ 立即執行', async () => {
    const { html } = await openRules({});
    const h = html();
    assert.equal((h.match(/▶️ 立即執行/g) || []).length, 1);
    assert.match(h, /askGmailRun\('10050'\)/);
    assert.doesNotMatch(h, /askGmailRun\('10060'\)/);
  });

  test('1.0 設定▸信件規則：不出現 ▶️（1.0 不變）', async () => {
    const { e, el } = env({ v2: false, handler: { gmailView: RULES } });
    e.call('renderSettings');
    await e.callRaw('openSysTab', 'gmail');
    await settle();
    assert.match(el('sysBody').innerHTML, /電子報 A/);
    assert.doesNotMatch(el('sysBody').innerHTML, /立即執行/);
  });
});

/* ========================================================================== */
describe('確認窗', () => {

  test('先確認：規則名、3／7／30 天（預設 3）、真的處理的提示；這時還沒送', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    const h = html();
    assert.match(h, /立即執行「電子報 A」/);
    assert.match(h, /class="sel" onclick="pickGmailRunDays\(3\)">近 3 天/);
    assert.match(h, /近 7 天/);
    assert.match(h, /近 30 天/);
    assert.match(h, /會真的處理：貼 Gmail 標籤/);
    assert.match(h, /寫進 gmail_log/);
    assert.equal(sent(e, 'gmailRunRule').length, 0, '沒按確定不送');
  });

  test('取消 → 回到按鈕、不送', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    e.call('cancelGmailRun');
    assert.doesNotMatch(html(), /確定執行/);
    assert.equal(sent(e, 'gmailRunRule').length, 0);
  });

  test('選 7 天 → 送 gmailRunRule（rule_id、days 7、trigger manual）', async () => {
    const { e } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 7);
    await e.callRaw('runGmailRule');
    const s = sent(e, 'gmailRunRule');
    assert.equal(s.length, 1);
    assert.equal(s[0].body.rule_id, '10050');
    assert.equal(s[0].body.days, 7);
    assert.equal(s[0].body.trigger, 'manual');
  });

  test('不在選項裡的天數不會被選上（還是 3）', async () => {
    const { e } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    e.call('pickGmailRunDays', 14);
    await e.callRaw('runGmailRule');
    assert.equal(sent(e, 'gmailRunRule')[0].body.days, 3);
  });
});

/* ========================================================================== */
describe('執行中', () => {

  test('等待中顯示「執行中」，▶️ 停用；連按不會送第二次', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { e, html } = await openRules({ gmailRunRule: () => gate });    // 先不回，看畫面
    e.call('askGmailRun', '10050');
    const p = e.callRaw('runGmailRule');
    await settle(3);
    assert.match(html(), /<button class="btn ghost" disabled>⏳ 執行中…<\/button>/);
    e.call('askGmailRun', '10050');          // 連按：不能回到確認窗
    await e.callRaw('runGmailRule');         // 也不能再送
    assert.equal(sent(e, 'gmailRunRule').length, 1);
    release(OK);
    await p; await settle();
    assert.doesNotMatch(html(), /執行中/);
    assert.match(html(), /處理 2 封/);
  });

  test('執行中別條規則的 ▶️ 也停用', async () => {
    const two = Object.assign({}, RULES, { rules: [RULE_ON, Object.assign({}, RULE_OFF, { is_active: 'TRUE' })] });
    const { e, html } = await openRules({ gmailView: two, gmailRunRule: () => new Promise(() => {}) });
    e.call('askGmailRun', '10050');
    e.callRaw('runGmailRule');
    await settle(3);
    assert.match(html(), /<button class="btn ghost" disabled onclick="askGmailRun\('10060'\)">/);
    e.call('askGmailRun', '10060');
    assert.match(html(), /⏳ 執行中…/, '還停在原本那條的等待畫面');
  });
});

/* ========================================================================== */
describe('結果畫面', () => {

  test('封數＋逐封主旨／解析／去向；主旨要跳脫', async () => {
    const { e, html } = await openRules({ gmailRunRule: OK });
    e.call('askGmailRun', '10050');
    await e.callRaw('runGmailRule');
    const h = html();
    assert.match(h, /處理 2 封（近 3 天）/);
    assert.match(h, /本週精選/);
    assert.match(h, /🏷️ 僅標籤・🧪 預演：本來會封存/);
    assert.match(h, /✅ 已解析・📥 留下/);
    assert.ok(!h.includes('<img src=x'), '主旨不能變成 HTML');
    assert.match(h, /&lt;img/);
    assert.ok(e.toasts.some((t) => /處理了 2 封/.test(t)));
  });

  test('0 封 → 沒有新信', async () => {
    const { e, html } = await openRules({ gmailRunRule: Object.assign({}, OK, { processed: 0, items: [] }) });
    e.call('askGmailRun', '10050');
    await e.callRaw('runGmailRule');
    assert.match(html(), /沒有新信（近 3 天）/);
    assert.ok(e.toasts.some((t) => /沒有新信/.test(t)));
  });

  test('busy → 排程正在跑，稍後再按；按鈕回來可以再按', async () => {
    const { e, html } = await openRules({ gmailRunRule: { error: 'busy' } });
    e.call('askGmailRun', '10050');
    await e.callRaw('runGmailRule');
    assert.match(html(), /排程正在跑，稍後再按一次/);
    assert.match(html(), /askGmailRun\('10050'\)/);
    assert.doesNotMatch(html(), /disabled/);
  });

  test('其他錯誤講原因；不認得的錯誤碼照實顯示', async () => {
    for (const [code, re] of [['rule_inactive', /已停用/], ['run_failed', /執行到一半出錯/], ['weird_code', /weird_code/]]) {
      const { e, html } = await openRules({ gmailRunRule: { error: code } });
      e.call('askGmailRun', '10050');
      await e.callRaw('runGmailRule');
      assert.match(html(), re, code);
    }
  });

  test('離線／連不上 → 講沒有執行，不假裝成功', async () => {
    const { e, html } = await openRules({ gmailRunRule: () => Promise.reject(new Error('offline')) });
    e.call('askGmailRun', '10050');
    await e.callRaw('runGmailRule');
    assert.match(html(), /連不上雲端，沒有執行/);
    assert.ok(!e.toasts.some((t) => /處理了/.test(t)));
  });

  test('notes（例如封存失敗、推播結果）照實列出', async () => {
    const { e, html } = await openRules({ gmailRunRule: Object.assign({}, OK, { notes: ['m1 封存失敗（逾時），下一輪再試'] }) });
    e.call('askGmailRun', '10050');
    await e.callRaw('runGmailRule');
    assert.match(html(), /m1 封存失敗（逾時），下一輪再試/);
  });
});
