import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendPlan, initialState, item, loadState, missing } from '../template/scripts/agile-state.mjs';
import { git } from '../template/scripts/process.mjs';
import { Sprint } from '../template/scripts/sprint.mjs';
import { clean, initialize, worktree } from '../template/scripts/worktree.mjs';

const read = (root,file)=>readFileSync(join(root,file),'utf8');
const task = (id,path,priority,dependsOn=[])=>({
  id,agent:'backend',prompt:'Implement '+id,owned:[path],priority,dependsOn,tests:['test/smoke.test.mjs']
});
function fixture(t,tasks) {
  const temp=realpathSync.native(tmpdir());
  const base=mkdtempSync(join(temp,'swarm-scheduling-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(base)),temp);
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const template=fileURLToPath(new URL('../template/',import.meta.url));
  const root=initialize(template,join(base,'Scheduling'),true);
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'test/smoke.test.mjs'),[
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { existsSync,readFileSync } from 'node:fs';",
    "test('view follows selection',()=>{",
    "  if (existsSync('color.txt')) assert.equal(readFileSync('color.txt','utf8'),'blue');",
    "  if (existsSync('view.txt')) assert.equal(readFileSync('view.txt','utf8'),'View: blue');",
    "  if (existsSync('docs.txt')) assert.equal(readFileSync('docs.txt','utf8'),'ready');",
    "});"
  ].join('\n'));
  git(root,['add','--all']);
  git(root,['commit','-m','Add fixture checks']);
  const state=initialState({size:'large'});
  appendPlan(state,{tasks});
  return {root,state};
}

const form={fields:[{key:'q0',type:'string',title:'Color',description:'Choose a color.',
  options:['red','blue'].map(value=>({label:value,value}))}]};

// Keep the worker question open while accepting other decisions by ID. The
// driver replaces only inference. Tests, scopes, commits and merges are real.
function launch(root,state,attempt,release) {
  const log=[];
  const sprint=new Sprint(root,state,{workers:2,attempt,write:text=>{
    log.push(text);
    queueMicrotask(()=>{
      for (const [id,{row}] of sprint.decisions.waiting) {
        if (row.kind!=='question') sprint.control('/answer '+id+' 1');
        else release(sprint,id);
      }
    });
  }});
  return {sprint,log};
}

test('independent work integrates during a question, then the dependent starts at the verified merge', {timeout:90000},async t=>{
  const {root,state}=fixture(t,[
    task('color','color.txt',1),task('view','view.txt',2,['color']),task('docs','docs.txt',3)
  ]);
  const events=[];
  let questionID,held=false,seen,viewBase;
  const attempt=async (_,row,wt,config,{interaction})=>{
    events.push('start '+row.id);
    let content='ready';
    if (row.id==='color') {
      const answer=await interaction.ask(form);
      events.push('answered');
      content=answer.q0;
    } else if (row.id==='view') {
      viewBase=wt.base;
      content='View: '+read(wt.path,'color.txt');
    }
    writeFileSync(join(wt.path,row.owned[0]),content);
    return {final:'Implemented '+row.id};
  };
  const {sprint,log}=launch(root,state,attempt,(engine,id)=>{
    if (held || item(state,'docs').status!=='done') return;
    held=true;
    questionID=id;
    const saved=loadState(root);
    seen={
      waiting:item(saved,'color').status,
      decision:saved.decisions.find(d=>d.id===id).status,
      blocked:missing(saved,item(saved,'view')),
      docs:read(root,'docs.txt'),
      premature:existsSync(join(root+'.worktrees','view'))
    };
    engine.control('/pause');
    engine.control('/answer '+id+' 2');
    setImmediate(()=>{
      events.push('resume');
      engine.control('/resume');
    });
  });
  assert.equal(await sprint.run(),true,log.join('\n'));
  const saved=loadState(root);
  assert.deepEqual(seen,{waiting:'waiting',decision:'pending',blocked:['color'],docs:'ready',premature:false});
  assert.deepEqual(events,['start color','start docs','resume','answered','start view']);
  assert.equal(saved.decisions.find(d=>d.id===questionID).answer.q0,'blue');
  assert.equal(viewBase,item(saved,'color').integrated);
  assert.equal(read(root,'view.txt'),'View: blue');
  assert.ok(saved.backlog.every(row=>row.attempts===1 && row.status==='done' && row.checks.every(c=>c.passed)));
  assert.ok(clean(root));
});

test('priority changes affect the next free slot while nested scopes wait for their owner', {timeout:90000},async t=>{
  const {root,state}=fixture(t,[
    task('owner','src',1),task('overlap','src/later.txt',2),task('first','first.txt',3),
    task('ordinary','ordinary.txt',4),task('urgent','urgent.txt',5)
  ]);
  const order=[];
  let overlapState,submitted=false;
  const attempt=async (_,row,wt,config,{interaction})=>{
    order.push(row.id);
    if (row.id==='owner') {
      await interaction.ask(form);
      mkdirSync(join(wt.path,'src'));
      writeFileSync(join(wt.path,'src/first.txt'),'initial');
    } else {
      if (row.id==='first') sprint.control('/priority urgent 1');
      if (row.id==='overlap') overlapState=item(state,'owner').status;
      writeFileSync(join(wt.path,row.owned[0]),row.id);
    }
    return {final:'Completed '+row.id};
  };
  const {sprint,log}=launch(root,state,attempt,(engine,id)=>{
    if (!submitted && item(state,'urgent').status==='done') {
      submitted=true;
      engine.control('/answer '+id+' red');
    }
  });
  assert.equal(await sprint.run(),true,log.join('\n'));
  const saved=loadState(root);
  assert.deepEqual(order.slice(0,3),['owner','first','urgent']);
  assert.equal(item(saved,'urgent').priority,1);
  assert.equal(overlapState,'done');
  const later=worktree(root,item(saved,'overlap'));
  const first=item(saved,'owner').integrated;
  assert.equal(git(root,['merge-base',first,later.base]).trim(),first);
  assert.equal(read(root,'src/first.txt'),'initial');
  assert.equal(read(root,'src/later.txt'),'overlap');
  assert.ok(clean(root));
});
