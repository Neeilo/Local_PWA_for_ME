// 正文更新若走整列覆寫，舊畫面會復活刪除列、清掉提醒或 LINE 去重鍵。
// 串接實際前端與 GAS handler，驗證只有雲端確認後才換掉正文。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFrontend } from './fake-browser.mjs';
import { FakeSheet, loadCodeGs } from './fake-apps-script.mjs';

function setup(sheet, extra={}) {
  const row={id:'1', text:sheet==='notes'?'[分類] 原文':'原文', line_id:'A', created_at:'2026-01-01',
    board:'', del:'', archive:'', ...sheet==='notes'?{src_event:'event-a'}:{
      kind:'todo', is_completed:'', due_date:'2030-02-01', recur_interval:2, recur_unit:'週',
      notified:'TRUE', origin_chat:'group-a', priority:'H'}, ...extra};
  const table=new FakeSheet(sheet,[Object.keys(row),Object.values(row)]);
  const gas=loadCodeGs({tokens:{test:'A'},sheets:{
    line_users:new FakeSheet('line_users',[['line_id','is_active','feat_tasks','feat_notes'],['A','TRUE','TRUE','TRUE']]),
    [sheet]:table, logs:new FakeSheet('logs',[['id']])}});
  // 只給正文單格原生文字介面。禁止退回一般 setValues，不能靠格式通過。
  gas.read(`SpreadsheetApp.newRichTextValue=()=>({
    setText(text){return {build:()=>({getText:()=>text})}}
  })`);
  const range=table.getRange.bind(table);
  table.getRange=(...args)=>{
    const cell=range(...args);
    if(cell.col===2 && cell.numCols===1){
      cell.setValues=()=>assert.fail('正文不可走會解析公式的 setValues');
      cell.setRichTextValue=value=>{table.values[cell.row-1][1]=value.getText()};
      cell.getFormula=()=>table.formula || '';
      cell.getValue=()=>table.readBack ?? cell.getValues()[0][0];
    }
    return cell;
  };
  const post=body=>JSON.parse(gas.call('handlePwaSync_',{postData:{contents:JSON.stringify({...body,token:'test'})}}).body);
  const edit=(text,prev=row.text)=>post({action:'upsert',trigger:'write',sheet:'',text_sheet:sheet,previous_text:prev,record:{id:'1',text}});
  const app=loadFrontend({fetchImpl:({body})=>({json:async()=>post(body)})});
  const read=post({action:'readMany',sheets:[sheet],trigger:'manual'});
  assert.equal(read.text_edit,true);
  app.raw(`myLineId='A'; localOnly=false; textEditSupported=${read.text_edit}; state=EMPTY_STATE();
    state.${sheet}=[FROM_CLOUD.${sheet}(${JSON.stringify(row)})]`);
  return {row,table,app,edit,post};
}

for(const [sheet,kind] of [['notes',''],['tasks','todo'],['tasks','reminder']]){
  test('重畫、連按儲存與跨端重讀只變正文 '+(kind||sheet),async()=>{
    const {app:a,table,row,post}=setup(sheet,kind?{kind}:{});
    const notes=sheet==='notes', draft=notes?'noteText':'taskText';
    a.call(notes?'openNoteEdit':'openTaskEdit',1);
    a.raw(draft+'.value="新文\\n第二行"');
    a.call(notes?'renderNotes':'renderTasks');
    assert.match(a.read(notes?'noteEditHtml(state.notes[0])':'taskEditHtml(state.tasks[0])'),/新文\n第二行/);
    if(!notes) a.raw(`document.getElementById=id=>({value:({editTaskDue:'2030-02-01',editTaskKind:'${kind}',editTaskRecurUnit:'週',editTaskRecurN:'2'})[id],style:{},classList:{toggle(){},add(){},remove(){}}})`);
    const save=()=>a.raw(notes?"saveText('notes',noteText)":"saveTaskEdit()");
    const pending=save();
    save();
    assert.equal(a.read('state.'+sheet+'[0].txt'),row.text);
    await pending;
    const text=(notes?'[分類] ':'')+'新文\n第二行';
    assert.equal(a.read(draft),null);
    assert.equal(a.calls.length,1);
    assert.equal(a.calls[0].body.trigger,'write');
    assert.deepEqual(table.toRecords(),[{...row,text}]);
    assert.equal(post({action:'readMany',sheets:[sheet],trigger:'manual'}).data[sheet][0].text,text);
  });
}

test('已完成仍能編日期，唯讀白板、已刪、封存、缺列與過期草稿不可寫',()=>{
  for(const extra of [{is_completed:'TRUE'},{board:'TRUE',line_id:'B'},{del:'TRUE'},{archive:'TRUE'},{}]){
    const {app,table,row,edit}=setup('tasks',extra);
    if(extra.is_completed || extra.board){
      app.call('openTaskEdit',1);
      assert.equal(app.read('taskText'),null);
      if(extra.is_completed) assert.match(app.read('taskEditHtml(state.tasks[0])'),/editTaskDue/);
    }
    assert.ok(edit('新文',Object.keys(extra).length?row.text:'舊版').error);
    assert.deepEqual(table.toRecords(),[row]);
    table.deleteRow(2);
    assert.ok(edit('新文').error);
    assert.equal(table.getLastRow(),1);
  }
});

test('取消、空白、舊後端不送，衝突保留輸入，分類和去重鍵不變',async()=>{
  const {app:a,table,edit}=setup('notes');
  a.call('openNoteEdit',1);
  a.call('closeNoteEdit');
  a.call('openNoteEdit',1);
  await a.raw("noteText.value='  '; saveText('notes',noteText)");
  await a.raw("textEditSupported=false; noteText.value='草稿'; saveText('notes',noteText)");
  assert.equal(a.calls.length,0);
  assert.ok(edit('[其他] 新文').error);
  assert.ok(edit('[分類] ').error);
  assert.ok(edit('[分類] 另一版').success);
  await a.raw("textEditSupported=true; saveText('notes',noteText)");
  assert.equal(a.read('noteText.value'),'草稿');
  assert.equal(table.toRecords()[0].text,'[分類] 另一版');
  assert.equal(table.toRecords()[0].src_event,'event-a');
});

test('白板雜記不可編，過期任務草稿不能改已完成項目',async()=>{
  const {app,edit}=setup('notes',{board:'TRUE',line_id:'B'});
  app.call('openNoteEdit',1);
  assert.equal(app.read('noteText'),null);
  assert.equal(edit('[分類] 新文').reason,'not_owner');
  const {app:a}=setup('tasks');
  a.call('openTaskEdit',1);
  await a.raw("taskText.value='新文'; state.tasks[0].done=true; saveTaskEdit()");
  assert.equal(a.calls.length,0);
  assert.doesNotMatch(a.read('taskEditHtml(state.tasks[0])'),/textarea/);
});

// 完整混版驗證見 docs/API.md。淺層 checkout 仍逐筆檢查送出的 wire 格式。
for(const sheet of ['notes','tasks']){
  test('新前端讀過支援標記後切到舊 GAS，不能覆蓋、復活或新增 '+sheet,async()=>{
    const old=process.env.EDIT_TEXT_BASE ? await import(process.env.EDIT_TEXT_BASE) : null;
    for(const mode of ['live','deleted','missing']){
      const {app:a,row,table,post}=setup(sheet);
      if(mode==='deleted') table.values[1][Object.keys(row).indexOf('del')]='TRUE';
      if(mode==='missing') table.deleteRow(2);
      const before=structuredClone(table.values);
      const backend=old && old.loadCodeGs({tokens:{test:'A'},sheets:{
        line_users:new FakeSheet('line_users',[['line_id','is_active','feat_tasks','feat_notes'],['A','TRUE','TRUE','TRUE']]),
        [sheet]:table, logs:new FakeSheet('logs',[['id']])}});
      let response, sent;
      a.set('fetch',async(url,options)=>{
        const body=sent=JSON.parse(options.body);
        if(backend) response=JSON.parse(backend.call('handlePwaSync_',
          {postData:{contents:JSON.stringify({...body,token:'test'})}}).body);
        else {
          // CI 淺層 checkout 不能讀基準 commit，仍用實際的一般 upsert 驗證空表名。
          const {text_sheet,previous_text,...legacy}=body;
          response=post(legacy);
        }
        return {json:async()=>response};
      });
      const notes=sheet==='notes', draft=notes?'noteText':'taskText';
      a.call(notes?'openNoteEdit':'openTaskEdit',1);
      a.raw(draft+".value='新文'");
      await a.raw("saveText('"+sheet+"',"+draft+")");
      assert.deepEqual(table.values,before);
      assert.equal(sent.sheet,'');
      assert.equal(sent.text_sheet,sheet);
      assert.equal(response.error,'sheet_not_found');
      assert.equal(a.read(draft+'.value'),'新文');
    }
  });
}

test('純文字等號、單引號、前導零與換行讀回不變，公式或不同值不可確認成功',()=>{
  for(const text of ['=1+2',"'=1+2",'00123','=1+2\n第二行']){
    const {edit,post}=setup('notes',{text:'原文'});
    assert.ok(edit(text).success);
    assert.equal(post({action:'readMany',sheets:['notes'],trigger:'manual'}).data.notes[0].text,text);
  }
  for(const fault of [{formula:'=1+2'},{readBack:3}]){
    const {table,edit}=setup('tasks');
    Object.assign(table,fault);
    assert.equal(edit('=1+2').error,'text_unconfirmed');
  }
});

test('錯誤的正文請求不可轉為一般 upsert，也不能改寫其他表',()=>{
  const {row,table,post}=setup('tasks');
  const body={action:'upsert',sheet:'',text_sheet:'tasks',previous_text:row.text,record:{id:'1',text:'新文'}};
  for(const fields of [{sheet:'tasks'},{text_sheet:'line_users'},{previous_text:undefined},{text_sheet:undefined}]){
    assert.equal(post({...body,...fields}).error,'invalid_text_edit');
    assert.deepEqual(table.toRecords(),[row]);
  }
});
