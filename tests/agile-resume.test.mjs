import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendPlan, initialState, item, loadState } from '../template/scripts/agile-state.mjs';
import { git } from '../template/scripts/process.mjs';
import { Sprint } from '../template/scripts/sprint.mjs';
import { clean, initialize } from '../template/scripts/worktree.mjs';

const task = (id,prompt,dependsOn=[])=>({id,agent:'backend',owned:[id+'.txt'],prompt,dependsOn,tests:['test/name.test.mjs']});
const field = (key,description)=>({key,description,type:'string',options:[]});
const read = (root,file)=>readFileSync(join(root,file),'utf8');

function project(t) {
  const tmp=realpathSync.native(tmpdir());
  const dir=mkdtempSync(join(tmp,'swarm-resume-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(dir)),tmp);
    rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  const root=initialize(fileURLToPath(new URL('../template/',import.meta.url)),join(dir,'Owner changes'),true);
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'test','name.test.mjs'),[
    "import {test} from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import {readFileSync} from 'node:fs';",
    "test('name',()=>assert.equal(readFileSync('name.txt','utf8'),'Pear'));"
  ].join('\n'));
  git(root,['add','--all']);
  git(root,['commit','-m','Add trusted acceptance test']);
  return root;
}

// Construct a new scheduler on each run. Only persisted state and real Git
// worktrees cross restarts. All model output and terminal input are local.
async function run(root,state,attempt,reply=()=> '1') {
  const sprint=new Sprint(root,state,{workers:1,attempt,write:()=>{
    queueMicrotask(()=>{
      for (const [id,{row}] of sprint.decisions.waiting) {
        const answer=reply(sprint,row);
        if (answer) sprint.decisions.answer(answer,id);
      }
    });
  }});
  if (state.paused) sprint.control('/resume');
  return sprint.run();
}

test('stop during a worker form preserves partial answers and resumes with task-local feedback',async t=>{
  const root=project(t);
  const state=initialState();
  appendPlan(state,{tasks:[task('name','Save a fruit.'),task('display','Render the label.',['name'])]});
  const calls=[];
  const attempt=async (_,row,wt,config,{interaction})=>{
    calls.push([row.id,interaction.context()]);
    if (row.id==='name') writeFileSync(join(wt.path,'name.txt'),'Pear');
    else if (calls.length===2) {
      await interaction.ask({fields:[field('q0','Which color?'),field('q1','Which size?')]});
      assert.fail('An interrupted worker must not continue.');
    } else {
      const answers=JSON.parse(interaction.context().trim().split('\n').at(-1));
      writeFileSync(join(wt.path,'display.txt'),answers.map(pair=>pair[1]).join(' '));
    }
    return {final:'Ready for review.'};
  };
  const first=await run(root,state,attempt,(sprint,row)=>{
    if (row.kind!=='question') return '1';
    if (row.answer.q0) {sprint.control('/stop'); return;}
    return 'Green';
  });
  assert.equal(first,false);
  const saved=loadState(root);
  const tip=item(saved,'name').tip;
  assert.equal(saved.paused,true);
  assert.equal(item(saved,'name').status,'done');
  assert.equal(item(saved,'display').status,'interrupted');
  const pending=saved.decisions.find(d=>d.status==='pending');
  assert.deepEqual(pending.answer,{q0:'Green'});
  assert.equal(await run(root,saved,attempt,(_,row)=>row.id===pending.id ? 'Large' : '1'),true);
  const completed=loadState(root);
  assert.deepEqual(calls.map(([id])=>id),['name','display','display']);
  assert.match(calls[2][1],/Which color.*Green.*Which size.*Large/);
  assert.equal(item(completed,'name').tip,tip);
  assert.equal(read(root,'display.txt'),'Green Large');
  assert.deepEqual(completed.decisions.find(d=>d.id===pending.id).answer,{q0:'Green',q1:'Large'});
  assert.equal(completed.decisions.filter(d=>d.kind==='Plan and test approval').length,1);
  assert.ok(clean(root));
});

test('restarts respect quota deadlines and a changed goal creates a separately approved sprint',async t=>{
  const root=project(t);
  const state=initialState({size:'medium'});
  appendPlan(state,{tasks:[task('name','Save a fruit.'),task('label','Render the name.',['name'])]});
  const calls=[];
  const until=Date.now()+3600000;
  const change='Show the label in uppercase as well.';
  const attempt=async (_,row,wt,config,{interaction})=>{
    calls.push([row.agent,row.id,row.prompt]);
    if (row.agent==='coordinator') {
      assert.ok(row.prompt.includes(change));
      return {final:JSON.stringify({requirements:[change],tasks:[task('uppercase',change,['label'])]})};
    }
    if (row.id==='label' && calls.length===2) {
      await interaction.ask({fields:[field('q0','Label prefix?')]});
      return {status:'quota',pausedUntil:until,final:''};
    }
    if (row.id==='label') assert.match(interaction.context(),/Label prefix.*Fruit/);
    if (row.id==='uppercase') assert.equal(interaction.context(),'');
    const text=row.id==='name' ? 'Pear' : row.id==='label' ? 'Fruit: Pear' : read(wt.path,'label.txt').toUpperCase();
    writeFileSync(join(wt.path,row.owned[0]),text);
    return {final:'Ready for review.'};
  };
  assert.equal(await run(root,state,attempt,(_,row)=>row.kind==='question' ? 'Fruit' : '1'),false);
  const blocked=loadState(root);
  assert.equal(item(blocked,'label').retryAfter,until);
  assert.equal(item(blocked,'label').failures,0);
  assert.equal(await run(root,blocked,attempt),false);
  assert.deepEqual(calls.map(call=>call[1]),['name','label']);
  t.mock.method(Date,'now',()=>until+1);
  const complete=await run(root,loadState(root),attempt,(sprint,row)=>{
    if (row.kind==='Sprint review' && row.task==='sprint-1') sprint.control('/feature '+change);
    return '1';
  });
  assert.equal(complete,true);
  const saved=loadState(root);
  assert.deepEqual(calls.filter(call=>call[0]!=='coordinator').map(call=>call[1]),['name','label','label','uppercase']);
  assert.equal(calls.filter(call=>call[0]==='coordinator').length,1);
  assert.equal(read(root,'uppercase.txt'),'FRUIT: PEAR');
  assert.deepEqual(saved.history.map(s=>s.ids),[['name','label'],['uppercase']]);
  assert.deepEqual(saved.decisions.filter(d=>d.kind==='Plan and test approval').map(d=>d.task),['sprint-1','sprint-2']);
  assert.deepEqual(saved.decisions.filter(d=>d.kind==='Increment review').map(d=>d.task),['name','label','uppercase']);
  assert.equal(saved.decisions.filter(d=>d.kind==='question').length,1);
  assert.ok(saved.backlog.every(t=>t.status==='done' && t.checks.every(c=>c.passed)));
  assert.ok(clean(root));
});
