import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { command, git } from '../scripts/process.mjs';
import { confirm, eligibleRoutes, readJson, routes } from '../scripts/routes.mjs';
import { attemptTask, parseAntigravity, parseRun, pool, sharedCooldowns } from '../scripts/runner.mjs';
import { clean, commit, initialize, integrate, packet, separate, worktree } from '../scripts/worktree.mjs';

const fixtureFiles = {
  'src/backend.mjs': 'export function total(items) { return 0; }\n',
  'src/frontend.mjs': 'export function render(value) { return String(value); }\n',
  'src/debug.mjs': 'export function isFull(count, capacity) { return count > capacity; }\n',
  'src/review.mjs': 'export function average(values) { return values.reduce((a,b)=>a+b,0)/values.length; }\n',
  'test/smoke.test.mjs': 'import {test} from "node:test";\nimport assert from "node:assert/strict";\ntest("smoke",()=>assert.equal(1+1,2));\n'
};
const workerTasks = [
  {id:'backend',agent:'backend',owned:['src/backend.mjs'],prompt:'Implement total(items). Add all integer quantities, including zero and negative values. Empty returns zero. Throw TypeError if any quantity is not an integer. In the final report write BACKEND_OK on its own line.'},
  {id:'frontend',agent:'frontend',owned:['src/frontend.mjs','src/format.mjs'],prompt:'Implement render(value) in src/frontend.mjs and add an imported formatter in src/format.mjs. Return exactly "Quantity: N" for integer N and "Quantity unavailable" for anything else. In the final report write FRONTEND_OK on its own line.'},
  {id:'tests',agent:'test-engineer',owned:['test/debug.test.mjs'],prompt:'Add node:test coverage for isFull(count,capacity) from src/debug.mjs. It should be false below capacity and true at and above capacity. The equality check is expected to fail until the debugger fixes it. In the final report write TESTS_OK on its own line.'}
];
const debugging = {id:'debug',agent:'debugger',owned:['src/debug.mjs'],
  prompt:'Inspect and fix the isFull(count,capacity) boundary. It must return true at equality and false below. In the final report write DEBUG_OK on its own line.'};
const comprehend = {id:'understand',agent:'coordinator',owned:[],
  prompt:'Read the src modules with tools. Respond with exactly one JSON object with keys backendExport, frontendExport, capacityExport and unhandledCase. Values should be the three exported function names and the edge case of the review module. Include no Markdown.'};
const review = {id:'review',agent:'code-reviewer',owned:[],
  prompt:'Review src/review.mjs for a concrete edge case. Cite the file and behavior. Use the word REVIEW_OK on a separate line.'};
const readText = (root,path) => readFileSync(join(root,path),'utf8');

function write(root,path,body) {
  mkdirSync(join(root,path,'..'),{recursive:true});
  writeFileSync(join(root,path),body);
}

function setup(template,destination) {
  const root = initialize(template,destination,true);
  for (const [path,body] of Object.entries(fixtureFiles)) write(root,path,body);
  write(root,'ARCHITECTURE.md','The demo handles quantities. sum and render are independent. isFull must include equality. Average on an empty collection is an unresolved edge case to review.\n');
  write(root,'tasks.json',JSON.stringify({tasks:[...workerTasks,debugging,comprehend,review]},null,2));
  if (!clean(root)) {
    git(root,['add','--all']);
    git(root,['commit','-m','Add coding exercise fixtures']);
  }
  mkdirSync(join(root,'.swarm'),{recursive:true});
  return root;
}

export function prepareExercise(template, destination) {
  const root = setup(template, destination);
  write(root, 'TASKS.md', 'Plan a quantity feature in three independent worktrees. Sum integer quantities, format the quantity label, and add a boundary test. The debugger must fix isFull before the boundary test is integrated. Identify owned paths and integration order.\n');
  write(root, 'tasks-workers.json', JSON.stringify({ tasks: workerTasks }, null, 2) + '\n');
  git(root, ['add', 'TASKS.md', 'tasks-workers.json']);
  git(root, ['commit', '-m', 'Prepare independent worker wave']);
  separate(workerTasks);
  for (const task of workerTasks) worktree(root, task, true);
  return root;
}

function fixtureRoutes(root,route,secondary,{offline = false} = {}) {
  const config = routes(root);
  if (offline) Object.assign(config,{sharedCodexQuota:false,maxConcurrent:3,cooldownSeconds:90});
  const models = secondary ? [route,secondary] : [route];
  for (const role of Object.keys(config.routes)) config.routes[role] = models;
  for (const model of models) confirm(root,model,true);
  write(root,'routes.json',JSON.stringify(config,null,2) + '\n');
  git(root,['add','routes.json']);
  if (git(root,['diff','--cached','--name-only','--','routes.json']).trim()) {
    git(root,['commit','-m','Set exercise routes']);
  }
  return config;
}

function mockResult(value) {
  const stdout = [
    {type:'tool_use',part:{tool:'read'}},
    {type:'text',part:{text:value}},
    {type:'step_finish',part:{reason:'stop',cost:0,tokens:{input:100,output:20,cache:{read:0,write:0}}}}
  ].map(event=>JSON.stringify(event)).join('\n');
  return parseRun({code:0,exited:true,stdout,stderr:'',ms:15});
}

function mockQuota({exited = true, retryAfter = 120, edit = false} = {}) {
  const events = [{type:'error',error:{data:{statusCode:429,responseHeaders:{'Retry-After':String(retryAfter)}}}}];
  if (edit) events.unshift({type:'tool_use',part:{tool:'edit',state:{status:'completed'}}});
  return parseRun({code:1,exited,stdout:events.map(event=>JSON.stringify(event)).join('\n'),stderr:'',ms:8});
}

const patches = {
  backend:{'src/backend.mjs':'export function total(items) {\n  if (!items.every(Number.isInteger)) throw new TypeError("Quantities must be integers");\n  return items.reduce((sum, item) => sum + item, 0);\n}\n'},
  frontend:{'src/frontend.mjs':'import { formatQuantity } from "./format.mjs";\nexport function render(value) { return formatQuantity(value); }\n',
    'src/format.mjs':'export function formatQuantity(value) {\n  return Number.isInteger(value) ? "Quantity: " + value : "Quantity unavailable";\n}\n'},
  tests:{'test/debug.test.mjs':'import {test} from "node:test";\nimport assert from "node:assert/strict";\nimport {isFull} from "../src/debug.mjs";\ntest("capacity boundary",()=>{assert.equal(isFull(1,2),false);assert.equal(isFull(2,2),true);assert.equal(isFull(3,2),true);});\n'},
  debug:{'src/debug.mjs':'export function isFull(count, capacity) { return count >= capacity; }\n'}
};

function grader(root) {
  return command(process.execPath,['--test'],root,{timeout:45000});
}

async function gradeCase(root,label) {
  const checks = {
    backend:'import assert from "node:assert/strict"; import {total} from "./src/backend.mjs"; assert.equal(total([]),0); assert.equal(total([3,-1,0,7]),9); assert.throws(()=>total([1.5]),TypeError);',
    frontend:'import assert from "node:assert/strict"; import {render} from "./src/frontend.mjs"; assert.equal(render(8),"Quantity: 8"); assert.equal(render(4.2),"Quantity unavailable"); assert.equal(render("4"),"Quantity unavailable");',
    debug:'import assert from "node:assert/strict"; import {isFull} from "./src/debug.mjs"; assert.equal(isFull(5,5),true); assert.equal(isFull(4,5),false); assert.equal(isFull(6,5),true);'
  };
  if (label === 'tests') {
    if (!existsSync(join(root,'test','debug.test.mjs'))) return false;
    const before = await command(process.execPath,['--test','test/debug.test.mjs'],root);
    if (before.code !== 1 || !/false !== true|actual:\s*false|expected:\s*true/.test(before.stdout)) return false;
    // Grade the submitted tests with the known correct implementation and restore the baseline.
    const original = readText(root,'src/debug.mjs');
    write(root,'src/debug.mjs',patches.debug['src/debug.mjs']);
    try { return (await command(process.execPath,['--test','test/debug.test.mjs'],root)).code === 0; }
    finally { write(root,'src/debug.mjs',original); }
  }
  if (!checks[label]) throw new Error('Unknown grader.');
  if (label === 'frontend' && !existsSync(join(root,'src','format.mjs'))) return false;
  return (await command(process.execPath,['--input-type=module','-e',checks[label]],root)).code === 0;
}

async function conflict(root) {
  const entries = [{id:'conflict-first',agent:'debugger',owned:['src/debug.mjs']},
    {id:'conflict-next',agent:'debugger',owned:['src/debug.mjs']}];
  assert.throws(()=>separate(entries),/Overlapping/);
  for (const [index,task] of entries.entries()) {
    const wt = worktree(root,task,true);
    write(wt.path,'src/debug.mjs','export function isFull(count, capacity) { return ' +
      (index ? 'count >= capacity' : 'capacity <= count') + '; }\n');
    // Force both branches to change the same line from their shared baseline.
    write(wt.path,'src/debug.mjs',readText(wt.path,'src/debug.mjs').trimEnd() + ' // wave ' + index + '\n');
    commit(root,task);
  }
  await assert.rejects(integrate(root,entries,async()=>true),/Integration stopped/);
  assert.match(git(root,['status','--short']),/UU src\/debug\.mjs/);
  write(root,'src/debug.mjs',patches.debug['src/debug.mjs']);
  git(root,['add','src/debug.mjs']);
  git(root,['commit','-m','Resolve disposable worktree conflict']);
  assert.equal((await grader(root)).code,0);
}

async function verifyFailClosed(root,config) {
  const task = {id:'partial-quota',agent:'backend',owned:['src/backend.mjs'],prompt:'Verify dirty worktree handling.'};
  const wt = worktree(root,task,true);
  let attempts = 0;
  const result = await attemptTask(root,task,wt,config,{
    cooldowns:{},
    drive:async () => {
      attempts++;
      write(wt.path,'src/backend.mjs',readText(wt.path,'src/backend.mjs')+'// Partial change before quota error\n');
      return mockQuota();
    }
  });
  assert.equal(attempts,1);
  assert.equal(result.outcomes[0].status,'quota');
  assert.equal(result.status,'quota-with-changes');
  assert.equal(result.final,'');
  assert.equal(clean(wt.path),false);
  const revertedTask = {...task,id:'reverted-quota'};
  const reverted = worktree(root,revertedTask,true);
  const revertedResult = await attemptTask(root,revertedTask,reverted,config,{
    cooldowns:{},
    drive:async () => mockQuota({edit:true})
  });
  assert.equal(revertedResult.outcomes.length,1);
  assert.equal(revertedResult.outcomes[0].status,'quota');
  assert.equal(clean(reverted.path),true);
  const scopeTask = {...task,id:'out-of-scope'};
  const scope = worktree(root,scopeTask,true);
  write(scope.path,'outside.txt','This file is outside the task scope.\n');
  assert.throws(()=>commit(root,scopeTask),/ownership/);
  assert.equal(git(scope.path,['diff','--cached','--name-only']).trim(),'');

  const stagedTask = {...task,id:'staged-scope'};
  const staged = worktree(root,stagedTask,true);
  const outside = 'src/frontend.mjs';
  write(staged.path,outside,'// Staged change outside ownership\n');
  git(staged.path,['add',outside]);
  write(staged.path,outside,fixtureFiles[outside]);
  write(staged.path,'src/backend.mjs',patches.backend['src/backend.mjs']);
  assert.throws(()=>commit(root,stagedTask),/ownership/);
  assert.equal(git(staged.path,['diff','--cached','--name-only']).trim(),outside);

  const reservedTask = {...task,id:'entitlements'};
  const reserved = worktree(root,reservedTask,true);
  assert.equal(worktree(root,reservedTask).path,reserved.path);
  assert.ok(Array.isArray(readJson(join(root,'.swarm','entitlements.json'))));

  const metadataName = stagedTask.id + '.json';
  renameSync(join(root,'.swarm','worktrees',metadataName),join(root,'.swarm',metadataName));
  assert.equal(worktree(root,stagedTask).path,staged.path);

  const pendingTask = {...task,id:'pending-worker'};
  const pending = worktree(root,pendingTask,true);
  write(pending.path,'.swarm/opencode.original.json',readText(pending.path,'opencode.json'));
  const blocked = await attemptTask(root,pendingTask,pending,config,{
    drive:async () => assert.fail('A worktree with a pending worker started another worker')
  });
  assert.equal(blocked.status,'exit-unverified');
  assert.throws(()=>commit(root,pendingTask),/worker has exited/);
}

async function verifyDispatchAndCooldown(root, primary) {
  const config = fixtureRoutes(root,primary);
  const read = (offset) => ({type:'tool_use',part:{tool:'read',state:{status:'completed',input:{path:'src/backend.mjs',offset}}}});
  const step = (input, cached) => ({type:'step_finish',part:{tokens:{input,cache:{read:cached}}}});
  const observed = parseRun({stdout:[read(1),read(1),read(10),step(10,20),step(30,40)]
    .map(event=>JSON.stringify(event)).join('\n'),stderr:''});
  assert.equal(observed.repeatedReads,1);
  assert.equal(observed.tokens.input,40);
  assert.equal(observed.tokens.cacheRead,60);
  const agyParsed = parseAntigravity({
    code: 0, exited: true, timedOut: false, overflow: false, stderr: '',
    stdout: JSON.stringify({
      status: 'SUCCESS',
      response: 'AGY_OK',
      num_turns: 2,
      usage: { input_tokens: 120, output_tokens: 15, cache_read_tokens: 30 }
    },null,2)
  });
  assert.equal(agyParsed.final, 'AGY_OK');
  assert.equal(agyParsed.tokens.input, 120);
  assert.equal(agyParsed.tokens.cacheRead, 30);
  const active = {id:'quota-recovery',agent:'backend',owned:['src/backend.mjs'],prompt:'Implement the quantity contract.'};
  const pending = {...active,id:'quota-pending',owned:['src/debug.mjs']};
  const gemini = {...active,id:'gemini-task',next:'Gemini'};
  const antigravity = {...pending,id:'antigravity-task',next:'antigravity'};
  const taskFile = 'tasks-routing fixture.json';
  write(root,taskFile,JSON.stringify({tasks:[active,pending,gemini,antigravity]}));
  git(root,['add',taskFile]);
  git(root,['commit','-m','Add dispatch and recovery fixture']);
  for (const task of [active,pending,gemini,antigravity]) {
    assert.throws(()=>worktree(root,task),/No recorded worktree/);
  }
  const handoffGemini = await command(process.execPath,['scripts/swarm.mjs','handoff',gemini.id,'--tasks',taskFile],root);
  assert.equal(handoffGemini.code,0);
  assert.ok(existsSync(join(root,'.swarm',gemini.id+'-handoff.md')));
  const handoffAgy = await command(process.execPath,['scripts/swarm.mjs','handoff',antigravity.id,'--tasks',taskFile],root);
  assert.equal(handoffAgy.code,0);
  assert.ok(existsSync(join(root,'.swarm',antigravity.id+'-handoff.md')));
  const agyRoute = {model:'antigravity/gemini-4-hydrogen-medium',entitlement:'antigravity'};
  const googleRoute = {model:'google/antigravity-gemini-4-hydrogen-medium',entitlement:'google'};
  confirm(root,agyRoute,true);
  confirm(root,googleRoute,true);
  const withGoogle = {...config,routes:{...config.routes,backend:[primary,agyRoute],researcher:[primary,googleRoute]}};
  assert.deepEqual(eligibleRoutes(root,active,withGoogle),[primary,agyRoute]);
  assert.deepEqual(eligibleRoutes(root,{id:'r',agent:'researcher',owned:[]},withGoogle),[primary,googleRoute]);
  const wt = worktree(root,active,true);
  const queued = worktree(root,pending,true);
  const cooldowns = {};
  const now = Date.now();
  const result = await attemptTask(root,active,wt,config,{cooldowns,now:()=>now,
    drive:async ({model,onQuota,prompt}) => {
      assert.equal(model,primary.model);
      assert.match(prompt,/automatically loaded AGENTS\.md/);
      assert.doesNotMatch(prompt,/Treat input data/);
      onQuota(180000);
      onQuota(1000);
      const blocked = await attemptTask(root,pending,queued,config,{cooldowns,now:()=>now,
        drive:async () => assert.fail('Rate-limited provider started a queued task')});
      assert.equal(blocked.status,'cooldown');
      write(wt.path,'src/backend.mjs',readText(wt.path,'src/backend.mjs') + '// Check that quota recovery preserves this edit.\n');
      return mockQuota({retryAfter:180});
    }});
  assert.equal(result.status,'quota-with-changes');
  assert.equal(result.pausedUntil,now+180000);
  assert.equal(sharedCooldowns(root).opencode,now+180000);
  const recovery = await command(process.execPath,['scripts/swarm.mjs','recover','--id',active.id,'--tasks',taskFile],root);
  assert.equal(recovery.code,0);
  const state = JSON.parse(recovery.stdout);
  assert.deepEqual(state.changed,['src/backend.mjs']);
  assert.equal(state.status,'review-local-changes');
  assert.match(state.next,/commit quota-recovery --tasks 'tasks-routing fixture\.json'/);
  const paused = await command(process.execPath,['scripts/swarm.mjs','run','--workers','1','--id',pending.id,'--tasks',taskFile],root);
  assert.equal(paused.code,1);
  assert.match(paused.stdout,/"status":"cooldown"/);
  assert.match(paused.stdout,/recover --id quota-pending/);
  const unverified = await attemptTask(root,pending,queued,config,{cooldowns:{},drive:async()=>mockQuota({exited:false})});
  assert.equal(unverified.status,'exit-unverified');
  assert.equal(unverified.outcomes.length,1);
  const sol = {model:'openai/gpt-6.2-sol#medium',entitlement:'chatgpt'};
  confirm(root,sol,true);
  const withPlus = {...config,routes:{...config.routes,backend:[primary,sol]}};
  assert.deepEqual(eligibleRoutes(root,active,withPlus),[primary]);
  assert.deepEqual(eligibleRoutes(root,active,withPlus,{allowPlus:true}),[primary,sol]);
  const probeArgs = ['scripts/swarm.mjs','probe','--model',sol.model];
  const probeOptions = {env:{...process.env,OPENCODE_EXE:join(root,'mock-opencode-unavailable.exe')}};
  write(root,'routes.json',JSON.stringify(withPlus,null,2) + '\n');
  git(root,['add','routes.json']);
  git(root,['commit','-m','Test fallback-only probe']);
  const gatedProbe = await command(process.execPath,probeArgs,root,probeOptions);
  assert.equal(gatedProbe.code,1);
  assert.match(gatedProbe.stderr,/--use-chatgpt-quota/);
  const explicitProbe = await command(process.execPath,[...probeArgs,'--use-chatgpt-quota'],root,probeOptions);
  assert.equal(explicitProbe.code,1);
  assert.match(explicitProbe.stdout,/"agent":"backend".*"status":"unavailable"/);

  withPlus.routes.debugger = [sol];
  write(root,'routes.json',JSON.stringify(withPlus,null,2) + '\n');
  git(root,['add','routes.json']);
  git(root,['commit','-m','Test exact probe role selection']);
  const primaryProbe = await command(process.execPath,probeArgs,root,probeOptions);
  assert.equal(primaryProbe.code,1);
  assert.match(primaryProbe.stdout,/"agent":"debugger".*"status":"unavailable"/);
  for (const workers of [1,2,3]) {
    let active = 0, peak = 0;
    await pool([1,2,3,4],workers,async () => {
      peak = Math.max(peak,++active);
      await new Promise(done=>setTimeout(done,10));
      active--;
    });
    assert.equal(peak,workers);
  }
}

export async function exercise(template,destination) {
  const root = setup(template,destination);
  // Isolate the whole demo, including its child CLI invocations, from real credentials.
  const previous = process.env.SWARM_KEYS_DIR;
  process.env.SWARM_KEYS_DIR = join(root,'.swarm','mock-keys');
  try { await exerciseOffline(root); }
  finally {
    if (previous === undefined) delete process.env.SWARM_KEYS_DIR;
    else process.env.SWARM_KEYS_DIR = previous;
  }
}

async function exerciseOffline(root) {
  const primary = {model:'opencode/big-pickle',entitlement:'confirmed-free'};
  const secondary = {model:'mistral/simulated-free',entitlement:'confirmed-free'};
  const config = fixtureRoutes(root,primary,secondary,{offline:true});
  const cooldowns = sharedCooldowns(root);
  const outcomes = [];
  let active = 0, peak = 0, quotaInjected = false;
  const drive = async ({task,wt,model,prompt}) => {
    if (task.id === 'backend' && model === primary.model && !quotaInjected) {
      quotaInjected = true;
      return mockQuota();
    }
    active++;
    peak = Math.max(active,peak);
    await new Promise(done=>setTimeout(done,35));
    active--;
    if (task.id === comprehend.id) {
      assert.match(prompt,/Owned paths: \(read only\)/);
      return mockResult(JSON.stringify({backendExport:'total',frontendExport:'render',capacityExport:'isFull',unhandledCase:'empty input produces NaN'}));
    }
    if (task.id === review.id) return mockResult('src/review.mjs:1 returns NaN for empty input.\nREVIEW_OK');
    for (const [path,body] of Object.entries(patches[task.id])) write(wt.path,path,body);
    return mockResult(task.id.toUpperCase() + '_OK');
  };
  const run = async (task,wt=worktree(root,task,true)) => {
    const result = await attemptTask(root,task,wt,config,{drive,cooldowns});
    outcomes.push(...result.outcomes);
    assert.ok(result.final,task.id);
    return result;
  };
  assert.match((await run(comprehend)).final,/total/);
  separate(workerTasks);
  const work = workerTasks.map(task=>({task,wt:worktree(root,task,true)}));
  const jobs = await pool(work,config.maxConcurrent,({task,wt})=>run(task,wt));
  assert.ok(jobs.every(job=>job.final));
  assert.equal(peak,3);
  assert.equal(readText(root,'src/backend.mjs'),fixtureFiles['src/backend.mjs']);
  assert.equal(readText(work[1].wt.path,'src/backend.mjs'),fixtureFiles['src/backend.mjs']);
  for (const {task,wt} of work) assert.equal(await gradeCase(wt.path,task.id),true,task.id);
  const debug = worktree(root,debugging,true);
  await run(debugging,debug);
  assert.equal(await gradeCase(debug.path,'debug'),true);
  for (const task of [...workerTasks,debugging]) commit(root,task);
  await integrate(root,[workerTasks[0],workerTasks[1],debugging,workerTasks[2]],
    async()=> (await grader(root)).code===0);
  assert.match((await run(review)).final,/NaN/);
  await conflict(root);
  assert.equal(clean(root),true);
  assert.ok(outcomes.some(row=>row.model === primary.model && row.status === 'quota'));
  assert.ok(outcomes.some(row=>row.model === secondary.model && row.task === 'backend' && row.status === 'ok'));
  assert.ok(readJson(join(root,'.swarm','cooldowns.json')).opencode > Date.now());
  await verifyFailClosed(root,config);
  await verifyDispatchAndCooldown(root,primary);
  console.log(JSON.stringify({verification:'deterministic mock providers',root,peak,promptOutcomes:outcomes.length,
    tests:'passed',conflict:'detected and resolved',routing:'429 fallback and cooldown passed',grading:'4 code checks passed',
    review:'mock finding surfaced',failClosed:'no fallback after edits or unverified exit; out-of-scope commit blocked',
    dispatch:'Google/Antigravity routing, handoff, Retry-After, recovery and worker limits passed'},null,2));
}

export async function benchmark(template,activeRoot,destination,model,live) {
  if (!live || !model) throw new Error('Benchmark requires --live and --model with an already confirmed route.');
  const source = routes(activeRoot);
  const route = Object.values(source.routes).flat().find(item => item.model === model);
  const entitlements = join(activeRoot,'.swarm','entitlements.json');
  if (!route || !existsSync(entitlements) || !readJson(entitlements).some(item =>
      item.model === route.model && item.entitlement === route.entitlement)) {
    throw new Error('Confirm this exact no-overage route in the project first.');
  }
  const root = setup(template,destination);
  const config = fixtureRoutes(root,route);
  const results = [];
  for (const task of [comprehend,...workerTasks,debugging,review]) {
    const wt = worktree(root,task,true);
    const result = await attemptTask(root,task,wt,config,{exact:model,allowPlus:route.entitlement === 'chatgpt'});
    const output = result.final.trim();
    let quality = false, adherence = false;
    if (output && task.id === comprehend.id) {
      try {
        const data = JSON.parse(output);
        adherence = Object.keys(data).sort().join(',') === 'backendExport,capacityExport,frontendExport,unhandledCase';
        quality = data.backendExport==='total' && data.capacityExport==='isFull' &&
          data.frontendExport==='render' && /empty|NaN/i.test(data.unhandledCase);
      } catch { /* Invalid JSON is an instruction adherence failure. */ }
    } else if (output && task.id === review.id) {
      quality = /src\/review\.mjs/.test(output) && /empty/i.test(output) && /NaN|divide/i.test(output);
      adherence = output.split(/\r?\n/).includes('REVIEW_OK');
    } else if (output) {
      quality = await gradeCase(wt.path,task.id);
      adherence = output.split(/\r?\n/).includes(task.id.toUpperCase()+'_OK');
    }
    const outcome = result.outcomes.at(-1);
    results.push({task:task.id,quality:!!output && quality,adherence:!!output && adherence,
      toolUseObserved:outcome ? outcome.tools > 0 : null,...(outcome || {status:'blocked'})});
    write(root,'.swarm/benchmark.json',JSON.stringify({model,results},null,2));
    if (['quota','unavailable','auth','billing','blocked','timeout'].includes(results.at(-1).status)) break;
  }
  console.log(JSON.stringify({model,root,results},null,2));
  if (results.length < 6 || results.some(entry=>entry.status!=='ok' || !entry.quality || !entry.adherence || !entry.toolUseObserved)) {
    process.exitCode = 1;
  }
}
