import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendPlan, initialState, item, loadState, missing } from '../template/scripts/agile-state.mjs';
import { git } from '../template/scripts/process.mjs';
import { confirm } from '../template/scripts/routes.mjs';
import { Sprint } from '../template/scripts/sprint.mjs';
import { clean, initialize, worktree } from '../template/scripts/worktree.mjs';

const read = (path,name='feature.txt')=>readFileSync(join(path,name),'utf8');
const head = root=>git(root,['rev-parse','HEAD']).trim();
const merges = root=>Number(git(root,['rev-list','--count','--merges','HEAD']));
const target = 'test/feature.test.mjs';

function project(t,dependent=false) {
  const tmp = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(tmp,'swarm-review-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(base)),tmp);
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const template = fileURLToPath(new URL('../template/',import.meta.url));
  const root = initialize(template,join(base,'Reviewed increments'),true);
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'feature.txt'),'base');
  writeFileSync(join(root,target),[
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "test('feature was implemented',()=>assert.match(readFileSync('feature.txt','utf8'),/draft/));"
  ].join('\n'));
  git(root,['add','--all']);
  git(root,['commit','-m','Add local acceptance check']);
  const state = initialState();
  const tasks = [{id:'api',agent:'backend',owned:['feature.txt'],prompt:'Build a draft.',tests:[target]}];
  if (dependent) tasks.push({id:'ui',agent:'frontend',owned:['view.txt'],prompt:'Use the API.',dependsOn:['api'],tests:[target]});
  appendPlan(state,{tasks});
  return {root,state};
}

// Only this local function performs worker edits. Exercise the real terminal,
// Git branches, validation, review and recovery paths without any provider.
function launch(root,state,attempt,{review=()=> 'accept',test}={}) {
  const sprint = new Sprint(root,state,{attempt,test,write:()=>{
    queueMicrotask(()=>{
      for (const [id,{row}] of sprint.decisions.waiting) {
        sprint.decisions.answer(row.kind==='Increment review' ? review(row) : '1',id);
      }
    });
  }});
  return sprint;
}

test('Astra escalation requires confirmation, a qualifying reason, run permission and owner selection',async t=>{
  const {root,state}=project(t);
  const row=item(state,'api');
  const wt=worktree(root,row,true);
  state.astra={model:'openai/gpt-6.3-astra',entitlement:'chatgpt'};
  const choices=[];
  let option='astra';
  const engine=new Sprint(root,state,{write:()=>{},attempt:async (_,task,tree,config)=>{
    choices.push(config.routes[task.agent][0].model);
    return {status:'quota',final:''};
  }});
  let asked=0;
  engine.decisions.gate=async ()=>{asked++;return option;};
  row.complex=true;
  await engine.implement(row,wt);
  confirm(root,state.astra,true);
  await engine.implement(row,wt);
  engine.allowPlus=true;
  row.complex=false;
  await engine.implement(row,wt);
  assert.equal(asked,0);
  row.failures=2;
  option='normal';
  await engine.implement(row,wt);
  option='astra';
  await engine.implement(row,wt);
  assert.equal(asked,2);
  assert.deepEqual(choices,[...Array(4).fill('opencode/deepseek-v4.1-flash-free'),state.astra.model]);
});

test('rejection preserves an uncommitted draft and each requested revision is tested before acceptance',async t=>{
  const {root,state} = project(t);
  const base = head(root);
  const runs = [];
  const attempt = async (_,task,wt,config,{interaction})=>{
    const text = read(wt.path);
    runs.push({text,rework:interaction.rework,prompt:task.prompt});
    writeFileSync(join(wt.path,'feature.txt'),text+'|draft'+runs.length);
    return {final:'Local draft '+runs.length};
  };
  assert.equal(await launch(root,state,attempt,{review:()=> 'reject'}).run(),false);
  const saved = loadState(root);
  const rejected = item(saved,'api');
  const wt = worktree(root,rejected);
  assert.equal(rejected.status,'blocked');
  assert.equal(rejected.tip,undefined);
  assert.equal(rejected.approval,undefined);
  assert.equal(wt.head(),base);
  assert.equal(head(root),base);
  assert.equal(read(root),'base');
  assert.equal(read(wt.path),'base|draft1');
  assert.equal(clean(wt.path),false);
  assert.equal(merges(root),0);

  const replies = ['revise support a second format','accept'];
  const resumed = launch(root,saved,attempt,{review:()=>replies.shift() || 'reject'});
  resumed.control('/change api retain the original format');
  assert.equal(await resumed.run(),true,rejected.reason);
  assert.deepEqual(runs.map(r=>r.text),['base','base|draft1','base|draft1|draft2']);
  assert.deepEqual(runs.map(r=>r.rework),[false,true,true]);
  assert.match(runs[1].prompt,/retain the original format/);
  assert.match(runs[2].prompt,/support a second format/);
  const row = item(loadState(root),'api');
  const evidence = row.checks.filter(c=>c.phase==='increment');
  assert.equal(new Set(evidence.map(c=>c.digest)).size,3);
  assert.ok(row.checks.every(c=>c.passed));
  assert.equal(row.approval.digest,evidence.at(-1).digest);
  assert.equal(row.status,'done');
  assert.equal(read(root),'base|draft1|draft2|draft3');
  assert.equal(merges(root),1);
  assert.ok(clean(root));
});

test('an accepted final increment completes even when it used the last dispatch',async t=>{
  const {root,state}=project(t);
  const log=[];
  const sprint=launch(root,state,async (_,row,wt)=>{
    writeFileSync(join(wt.path,row.owned[0]),'final draft');
    return {final:'Ready.'};
  });
  const write=sprint.write;
  sprint.write=value=>{log.push(value);write(value);};
  sprint.budget=1;
  assert.equal(await sprint.run(),true,log.join('\n'));
  assert.equal(sprint.budget,0);
  assert.equal(item(loadState(root),'api').status,'done');
  assert.ok(log.every(line=>!line.includes('budget reached')));
});

test('an edit between testing and approval invalidates the acceptance and blocks replay',async t=>{
  const {root,state} = project(t);
  const base = head(root);
  let tree, attempts=0;
  const attempt = async (_,task,wt)=>{
    tree=wt;
    attempts++;
    writeFileSync(join(wt.path,'feature.txt'),'tested draft');
    return {final:'Ready to review.'};
  };
  const sprint = launch(root,state,attempt,{review:()=>{
    writeFileSync(join(tree.path,'feature.txt'),'unreviewed draft');
    return 'accept';
  }});
  assert.equal(await sprint.run(),false);
  const saved = loadState(root);
  const row = item(saved,'api');
  assert.equal(row.status,'blocked');
  assert.match(row.reason,/changed/i);
  assert.equal(row.checks.at(-1).passed,true);
  assert.equal(row.approval,undefined);
  assert.equal(row.tip,undefined);
  assert.equal(tree.head(),base);
  const again = launch(root,saved,attempt);
  again.control('/retry api');
  assert.equal(await again.run(),false);
  assert.equal(attempts,1);
  assert.equal(read(tree.path),'unreviewed draft');
  assert.equal(head(root),base);
  assert.equal(merges(root),0);
});

test('failed full suite preserves the merge and withholds dependents until recovery verifies it',async t=>{
  const {root,state} = project(t,true);
  const events = [];
  let fullRuns=0, dependencyBase;
  const attempt = async (_,task,wt)=>{
    events.push(task.id);
    if (task.id==='ui') dependencyBase=wt.base;
    writeFileSync(join(wt.path,task.owned[0]),task.id+' draft');
    return {final:'Completed '+task.id};
  };
  const check = async (cwd,tests)=>{
    const full = cwd===root;
    events.push(full ? 'suite' : 'increment');
    assert.deepEqual(tests,full ? [] : [target]);
    const passed = !full || ++fullRuns>1;
    return {passed,summary:passed ? 'Passed' : 'Fixture failure',ms:1};
  };
  assert.equal(await launch(root,state,attempt,{test:check}).run(),false);
  const blocked = loadState(root);
  const firstMerge = head(root);
  const api = item(blocked,'api'), ui = item(blocked,'ui');
  assert.deepEqual(events,['api','increment','suite']);
  assert.equal(blocked.integrationFailure,'api');
  assert.equal(api.status,'blocked');
  assert.equal(api.checks.at(-1).passed,false);
  assert.equal(merges(root),1);
  assert.equal(read(root),'api draft');
  assert.deepEqual(missing(blocked,ui),['api']);
  assert.throws(()=>worktree(root,ui),/No recorded worktree/);
  assert.ok(clean(root));

  assert.equal(await launch(root,blocked,attempt,{test:check}).run(),true);
  const saved = loadState(root);
  assert.deepEqual(events,['api','increment','suite','suite','ui','increment','suite']);
  assert.equal(dependencyBase,firstMerge);
  assert.equal(saved.integrationFailure,undefined);
  assert.equal(item(saved,'api').integrated,firstMerge);
  assert.equal(item(saved,'api').checks.at(-1).passed,true);
  assert.equal(saved.defects.find(d=>d.task==='api').resolved,firstMerge);
  assert.ok(saved.backlog.every(row=>row.status==='done'));
  assert.equal(merges(root),2);
  assert.equal(read(root,'view.txt'),'ui draft');
  assert.ok(clean(root));
});
