import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { appendPlan, describe, initialState, item, loadState, missing, ordered, priority, saveState,
  scopeConflict, startSprint, statePath } from '../template/scripts/agile-state.mjs';
import { answersFor, Decisions, safe } from '../template/scripts/decisions.mjs';

const task = (id,extra={}) => ({id,agent:'backend',owned:['src/'+id],prompt:'Implement '+id,...extra});
const field = (key,description,type='string') => ({key,description,title:'Select',type,
  options:['blue','red','green'].map(value=>({label:value,value}))});

function project(t) {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp,'swarm-agile-state-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(root)),temp);
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  return root;
}

function terminal(state,root) {
  const controller = new AbortController();
  const output = [];
  const decisions = new Decisions(state,()=>saveState(root,state),message=>output.push(message),controller.signal);
  return {controller,output,decisions};
}

test('plans preserve only task contract fields and cannot grant approval or choose executables',()=>{
  const state = initialState({goal:'  Build search  '});
  assert.deepEqual(state.discovery,['Build search']);
  assert.equal(state.mode,'interactive');
  assert.equal(state.paused,false);
  const [row] = appendPlan(state,{requirements:['  Show results '],architecture:['Use pagination'],tasks:[
    task('search',{tests:['test/search.test.mjs'],status:'done',approved:true,checks:['fake'],attempts:12,
      revision:9,feedback:['fake'],model:'arbitrary',command:'arbitrary',worktree:'elsewhere',nextAction:'merge'})
  ]});
  assert.equal(row.status,'backlog');
  assert.deepEqual(row.checks,[]);
  assert.deepEqual(row.feedback,[]);
  assert.equal(row.attempts,0);
  assert.equal(row.revision,0);
  assert.deepEqual(row.requirements,['Show results']);
  assert.deepEqual(row.tests,['test/search.test.mjs']);
  assert.deepEqual(row.acceptance,[row.prompt]);
  for (const key of ['approved','model','command','worktree','nextAction']) assert.equal(key in row,false);
  for (const invalid of [{mode:'invalid'},{size:'huge'},{frequency:'none'}]) {
    assert.throws(()=>initialState(invalid));
  }
  for (const value of [0,-1,1.5,'1',10000]) assert.throws(()=>priority(value));
  assert.equal(priority(9999),9999);
});

test('unsafe paths, handoffs, malformed ownership, invalid priorities and broken graphs fail atomically',()=>{
  const state = initialState();
  appendPlan(state,{tasks:[task('base')]});
  const before = structuredClone(state);
  const invalid = [
    [],[task('base')],[task('one'),task('one')],[task('one',{acceptance:[]})],
    [task('one',{owned:['src/../secret']})],[task('one',{owned:['.swarm/agile/state.json']})],
    [task('one',{agent:'researcher'})],[task('one',{next:'copilot'})],[task('one',{priority:0})],
    [task('one',{dependsOn:['absent']})],[task('one',{dependsOn:['base','base']})],
    [task('one',{dependsOn:['one']})],
    [task('one',{dependsOn:['two']}),task('two',{dependsOn:['three']}),task('three',{dependsOn:['one']})],
    ...['../escape.test.mjs','--import.test.js','test/*.js','test/a.js; echo','C:/test/a.mjs','app.js','.swarm/test.js']
      .map(path=>[task('one',{tests:[path]})])
  ];
  for (const tasks of invalid) {
    assert.throws(()=>appendPlan(state,{tasks,requirements:['do not add'],architecture:['do not add']}));
    assert.deepEqual(state,before);
  }
  assert.equal(scopeConflict(task('api'),task('child',{owned:['SRC/API/file.js']})),true);
  assert.equal(scopeConflict(task('api'),task('api-v2')),false);
});

test('priority chooses the first goal and topology orders its prerequisites within the sprint limit',()=>{
  const state = initialState({size:'medium'});
  appendPlan(state,{tasks:[
    task('other',{priority:2}),task('ui',{priority:1,dependsOn:['api','schema']}),
    task('api',{priority:8,dependsOn:['schema']}),task('schema',{priority:9})
  ]});
  assert.deepEqual(ordered(state).map(t=>t.id),['ui','other','api','schema']);
  startSprint(state);
  assert.deepEqual(state.sprint.ids,['schema','api','ui']);
  assert.equal(state.sprint.approved,false);
  assert.deepEqual(missing(state,item(state,'ui')),['api','schema']);
  assert.match(describe(state,true),/blocked by api, schema/);
  item(state,'schema').status='done';
  item(state,'api').status='review';
  assert.deepEqual(missing(state,item(state,'ui')),['api']);
  item(state,'api').status='done';
  assert.deepEqual(missing(state,item(state,'ui')),[]);
  item(state,'ui').status='done';
  state.history.push(state.sprint);
  startSprint(state);
  assert.equal(state.sprint.number,2);
  assert.deepEqual(state.sprint.ids,['other']);
});

test('small sprints keep prerequisites first and automatic sizing bounds each wave',()=>{
  const state = initialState({size:'small'});
  appendPlan(state,{tasks:[task('first',{dependsOn:['later']}),task('later')]});
  startSprint(state);
  assert.deepEqual(state.sprint.ids,['later']);
  for (const [count,complex,size,limit] of [[1,false,'small',1],[1,true,'medium',1],[4,false,'medium',3],[8,false,'large',6]]) {
    const auto = initialState();
    appendPlan(auto,{tasks:Array.from({length:count},(_,i)=>task('job'+i,{complex}))});
    startSprint(auto);
    assert.equal(auto.sprint.size,size);
    assert.equal(auto.sprint.ids.length,limit);
  }
});

test('a saved sprint resumes with its blockers and rejects a changed version or dependency cycle',t=>{
  const root = project(t);
  assert.throws(()=>loadState(root));
  const state = initialState({mode:'autonomous',frequency:'frequent'});
  appendPlan(state,{tasks:[task('api'),task('ui',{dependsOn:['api']})]});
  startSprint(state);
  state.paused=true;
  saveState(root,state);
  const loaded = loadState(root);
  assert.deepEqual(loaded,state);
  assert.match(describe(loaded),/Paused/);
  assert.ok(loaded.nextActions.some(line=>line.includes('waiting on api')));
  writeFileSync(statePath(root),JSON.stringify({...state,version:100}));
  assert.throws(()=>loadState(root),/version/i);
  item(state,'api').dependsOn=['ui'];
  writeFileSync(statePath(root),JSON.stringify(state));
  assert.throws(()=>loadState(root),/cycle/i);
});

test('a full sprint stops expanding additional shared dependency chains',()=>{
  const state = initialState({size:'small'});
  const tasks = Array.from({length:30},(_,i)=>task('step'+i,{
    dependsOn:i<2 ? [] : ['step'+(i-1),'step'+(i-2)]
  }));
  appendPlan(state,{tasks});
  let reads = 0;
  for (const row of state.backlog) {
    const dependencies = row.dependsOn;
    Object.defineProperty(row,'dependsOn',{get() {
      assert.ok(++reads<500,'Repeated expansion after reaching capacity');
      return dependencies;
    }});
  }
  startSprint(state);
  assert.deepEqual(state.sprint.ids,['step0']);
});

test('gate answers require an explicit option, preserve revision instructions and stay out of worker answers',async t=>{
  const root = project(t);
  const state = initialState();
  const {decisions} = terminal(state,root);
  const gate = decisions.gate('api','review','Review changes',[['accept','Accept'],['revise','Request changes']]);
  const question = decisions.question('ui',{fields:[field('q0','Which color?')]});
  assert.throws(()=>decisions.answer('unknown'));
  assert.throws(()=>decisions.answer('1','not-pending'));
  assert.equal(state.decisions[0].status,'pending');
  decisions.answer('2','q2');
  assert.deepEqual(await question,{q0:'red'});
  decisions.answer('revise handle an empty list');
  assert.equal(await gate,'revise handle an empty list');
  assert.equal(answersFor(state,'api'),'');
  assert.match(answersFor(state,'ui'),/red/);
  assert.throws(()=>decisions.answer('accept','q1'));
  assert.ok(loadState(root).decisions.every(d=>d.status==='answered'));
});

test('interruption expires approval gates and resumes only unanswered product questions',async t=>{
  const root = project(t);
  const state = initialState();
  const first = terminal(state,root);
  const request = first.decisions.question('ui',{id:'private-provider-handle',fields:[
    field('q0','Favorite color?'),field('q1','Other colors?','multiselect')
  ]});
  const gate = first.decisions.gate('api','review','Approve?',[['yes','Approve'],['no','Reject']]);
  first.decisions.answer('1');
  const interrupted = [assert.rejects(request,/interrupted/i),assert.rejects(gate,/interrupted/i)];
  first.controller.abort();
  await Promise.all(interrupted);
  assert.doesNotMatch(readFileSync(statePath(root),'utf8'),/private-provider-handle/);
  const loaded = loadState(root);
  assert.equal(loaded.decisions[1].status,'expired');
  const pending = loaded.decisions[0];
  assert.equal(pending.status,'pending');
  assert.deepEqual(pending.answer,{q0:'blue'});
  const second = terminal(loaded,root);
  const resumed = second.decisions.wait(pending);
  assert.match(second.output.at(-1),/Other colors/);
  assert.throws(()=>second.decisions.answer('yes','q2'));
  second.decisions.answer('2, green');
  assert.deepEqual(await resumed,{q0:'blue',q1:['red','green']});
  const finished = loadState(root);
  assert.equal(finished.nextActions.length,0);
  assert.match(answersFor(finished,'ui'),/Favorite color.*blue.*Other colors.*red.*green/);
});

test('unsafe question shapes are rejected and synthetic credentials are redacted from output and state',async t=>{
  const root = project(t);
  const state = initialState();
  const {decisions,output} = terminal(state,root);
  for (const fields of [[],[field('__proto__','unsafe')],[field('q0','secret','password')],
    [field('q0','A'),field('q0','B')],
    Array.from({length:11},(_,i)=>field('q'+i,'extra'))]) {
    await assert.rejects(decisions.question('ui',{fields}));
  }
  assert.equal(state.decisions.length,0);
  const dummy = 'sk-synthetic-example-token-12345';
  assert.equal(safe('\x1b[31mHello\x1b[0m\x07'),'Hello');
  const ask = decisions.question('ui',{fields:[field('q0','Do not print '+dummy)]});
  decisions.answer('Never repeat '+dummy);
  assert.match((await ask).q0,/\[redacted\]/);
  assert.ok(!output.join('').includes(dummy));
  assert.ok(!readFileSync(statePath(root),'utf8').includes(dummy));
});

test('an aborted request leaves no phantom gate and long answers retain complete recent records',async t=>{
  const state = initialState();
  const {decisions} = terminal(state,project(t));
  await assert.rejects(decisions.gate('ui','review','Approve?',[['yes','Approve']],AbortSignal.abort()));
  assert.equal(state.decisions.length,0);
  const request = decisions.question('ui',{fields:[field('q0','first'),field('q1','second'),field('q2','last')]});
  for (const letter of ['A','B','C']) decisions.answer(letter.repeat(1900));
  await request;
  const data = answersFor(state,'ui').trim().split('\n').at(-1);
  assert.ok(data.length<=5000);
  assert.deepEqual(JSON.parse(data).at(-1),['last','C'.repeat(1900)]);
});
