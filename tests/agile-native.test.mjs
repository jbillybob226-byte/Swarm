import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initialState, loadState } from '../template/scripts/agile-state.mjs';
import { binary, git } from '../template/scripts/process.mjs';
import { confirm, routes } from '../template/scripts/routes.mjs';
import { attemptTask, runOpenCode } from '../template/scripts/runner.mjs';
import { Sprint } from '../template/scripts/sprint.mjs';
import { clean, initialize } from '../template/scripts/worktree.mjs';

const goal = 'Choose a fruit and its colors, then save the selection.';
const plan = {requirements:[goal],architecture:[],tasks:[{
  id:'paint',agent:'backend',owned:['result.txt'],prompt:'Ask for the fruit and colors, then edit result.txt.',
  acceptance:['The file contains the selected fruit and colors.'],tests:['test/demo.test.mjs']
}]};

function question(header,question,labels,multiple=false) {
  const options = labels.map(label=>({label,description:'Choose '+label}));
  return {name:'question',input:{questions:[{header,question,options,multiple}]}};
}

function nextTurn(agent,messages) {
  const results = messages.filter(m=>m.role === 'tool').map(m=>m.content);
  if (agent === 'coordinator') {
    if (!results.length) return question('Format','How should the choice be saved?',['JSON','Plain text']);
    if (results.length===1) return question('Location','Where should '+(results[0].includes('Plain text') ? 'plain text' : 'JSON')+' go?',['log.txt','result.txt']);
    return {content:JSON.stringify({...plan,architecture:[results[1].includes('result.txt') ? 'Use result.txt' : 'Use log.txt']})};
  }
  if (!results.length) return question('Fruit','Which fruit?',['Apple','Pear']);
  const fruit = results[0].includes('Pear') ? 'Pear' : 'Apple';
  if (results.length === 1) return question('Colors','Which colors for '+fruit+'?',['Red','Green','Blue'],true);
  const colors = ['Red','Green','Blue'].filter(value=>results[1].includes(value));
  const newString = fruit+' in '+colors.join(' and ');
  if (results.length === 2) return {name:'edit',input:{path:'result.txt',oldString:'PENDING',newString}};
  return {content:'Saved '+newString};
}

// One local Chat Completions endpoint for the planning and implementation agents.
async function modelServer(t,calls) {
  const server = createServer(async (req,res)=>{
    try {
      const [,agent] = req.url.match(/^\/(coordinator|backend)\/chat\/completions$/);
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      const {messages} = JSON.parse(body);
      calls.push(agent);
      const {name,input,content} = nextTurn(agent,messages);
      const id = 'call_'+messages.length;
      const call = {index:0,id,type:'function',function:{name,arguments:JSON.stringify(input)}};
      const chunk = (delta,finish_reason=null) => 'data: '+JSON.stringify({
        id,object:'chat.completion.chunk',model:'mock',created:Math.floor(Date.now()/1000),
        choices:[{index:0,delta,finish_reason}],
        ...(finish_reason ? {usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}} : {})
      })+'\n\n';
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      if (name && agent==='coordinator') res.write(chunk({role:'assistant',content:'I need one decision.'}));
      res.write(chunk({role:'assistant',...(name ? {tool_calls:[call]} : {content})}));
      res.write(chunk({},name ? 'tool_calls' : 'stop'));
      res.end('data: [DONE]\n\n');
    } catch {
      res.writeHead(400);
      res.end('Invalid fixture request');
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close(); server.closeAllConnections();});
  return 'http://127.0.0.1:'+server.address().port;
}

function isolatedEnv(base) {
  const env = {
    MOCK_KEY:'offline', OPENCODE_DISABLE_AUTOUPDATE:'1', OPENCODE_DISABLE_MODELS_FETCH:'1',
    OPENCODE_DISABLE_CLAUDE_CODE:'1', OPENCODE_DISABLE_FFF:'1', OPENCODE_DISABLE_LSP_DOWNLOAD:'1',
    HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1', NO_PROXY:'127.0.0.1,localhost'
  };
  for (const name of ['SystemRoot','WINDIR','PATH','PATHEXT','COMSPEC','OS','PROCESSOR_ARCHITECTURE']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const name of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP',
    'XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME']) {
    env[name] = join(base,name);
    mkdirSync(env[name]);
  }
  env.OPENCODE_TEST_HOME = env.HOME;
  return env;
}

function localDrive(exe,env,url) {
  return async args=>{
    assert.equal(args.model,'opencode/mock');
    assert.ok(!args.key);
    const path = join(args.wt.path,'opencode.json');
    const saved = readFileSync(path);
    const config = JSON.parse(saved);
    config.providers = {loop:{name:'Loopback',package:'@opencode/ai/providers/openai-compatible',env:['MOCK_KEY'],
      settings:{baseURL:url+'/'+args.task.agent},
      models:{mock:{name:'Mock',modelID:'mock',capabilities:{tools:true,input:['text'],output:['text']}}}}};
    const fixture = JSON.stringify(config);
    // This single-worker test runs in its own test process. Use the real
    // scoped permission and sprint-lead configuration with a private profile.
    const originalEnv = process.env;
    try {
      process.env = {...env,OPENCODE_EXE:exe,SWARM_KEYS_DIR:originalEnv.SWARM_KEYS_DIR};
      writeFileSync(path,fixture);
      const result = await runOpenCode({...args,model:'loop/mock',timeout:30000});
      assert.equal(readFileSync(path,'utf8'),fixture);
      return result;
    } finally {
      process.env = originalEnv;
      writeFileSync(path,saved);
    }
  };
}

function project(base) {
  const template = fileURLToPath(new URL('../template/',import.meta.url));
  const root = initialize(template,join(base,'Local sprint'),true);
  const route = {model:'opencode/mock',entitlement:'confirmed-free'};
  const config = routes(root);
  config.maxConcurrent = 1;
  for (const role of Object.keys(config.routes)) config.routes[role] = ['backend','coordinator'].includes(role) ? [route] : [];
  writeFileSync(join(root,'routes.json'),JSON.stringify(config));
  writeFileSync(join(root,'ARCHITECTURE.md'),'Store the chosen text in result.txt.\n');
  writeFileSync(join(root,'result.txt'),'PENDING');
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'test','demo.test.mjs'),[
    "import {test} from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import {readFileSync} from 'node:fs';",
    "test('owner choice',()=>assert.equal(readFileSync('result.txt','utf8'),'Pear in Red and Blue'));"
  ].join('\n'));
  git(root,['add','--all']);
  git(root,['commit','-m','Add sprint acceptance test']);
  mkdirSync(join(root,'.swarm'),{recursive:true});
  confirm(root,route,true);
  return root;
}

test('local OpenCode sprint plans, asks twice, tests and integrates the approved increment',{timeout:90000},async t=>{
  let exe;
  try { exe = binary('opencode'); }
  catch (error) {
    if (error.code !== 'SWARM_TOOL_UNAVAILABLE' || process.env.OPENCODE_EXE) throw error;
    return t.skip('Install OpenCode 2.5.1 or set OPENCODE_EXE to run the local sprint test.');
  }
  const temp = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(temp,'swarm-sprint-'));
  const previous = process.env.SWARM_KEYS_DIR;
  process.env.SWARM_KEYS_DIR = join(base,'vault');
  t.after(()=>{
    if (previous === undefined) delete process.env.SWARM_KEYS_DIR;
    else process.env.SWARM_KEYS_DIR = previous;
    assert.equal(dirname(realpathSync.native(base)),temp);
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const root = project(base);
  const calls=[],packets=[];
  const drive = localDrive(exe,isolatedEnv(base),await modelServer(t,calls));
  const attempt = (dir,task,wt,config,opts)=>attemptTask(dir,task,wt,config,{...opts,drive:args=>{
    packets.push(args.prompt);
    return drive(args);
  }});
  const transcript = [];
  const sprint = new Sprint(root,initialState({goal,frequency:'frequent'}),{attempt,write:text=>{
    transcript.push(text);
    queueMicrotask(()=>{
      for (const [id,{row}] of sprint.decisions.waiting) {
        if (row.kind === 'question' && row.fields[0].title === 'Fruit') sprint.control('priority paint 3');
        const answer = row.kind !== 'question' ? '1' : row.fields[0].type === 'multiselect' ? '1,3' : '2';
        sprint.decisions.answer(answer,id);
      }
    });
  }});
  const completed = await sprint.run();
  assert.equal(completed,true,transcript.join('\n'));
  const saved = loadState(root);
  const [task] = saved.backlog;
  assert.equal(task.status,'done');
  assert.equal(task.priority,3);
  assert.equal(saved.history.length,1);
  assert.equal(saved.usage.attempts,2);
  assert.equal(packets.length,2);
  assert.ok(packets.every(p=>p.length<4000 && !p.includes('"backlog":')));
  assert.deepEqual(calls,['coordinator','coordinator','coordinator','backend','backend','backend','backend']);
  assert.deepEqual(saved.usage,{attempts:2,input:700,output:140,unmetered:0});
  t.diagnostic(JSON.stringify({packetCharacters:packets.map(p=>p.length),requests:calls.length,usage:saved.usage}));
  assert.ok(saved.decisions.every(row=>row.status === 'answered'));
  assert.deepEqual(saved.decisions.filter(row=>row.kind !== 'question').map(row=>row.answer.q0),
    ['approve','test','accept','continue']);
  const answers = saved.decisions.filter(row=>row.kind === 'question');
  assert.deepEqual(answers.map(row=>row.answer.q0),['Plain text','result.txt','Pear',['Red','Blue']]);
  assert.equal(answers[1].fields[0].description,'Where should plain text go?');
  assert.equal(answers[3].fields[0].description,'Which colors for Pear?');
  assert.deepEqual(saved.architecture,['Use result.txt']);
  assert.deepEqual(task.checks.map(check=>[check.phase,check.passed]),[['increment',true],['integration',true]]);
  assert.equal(task.approval.digest,task.checks[0].digest);
  assert.equal(task.integrated,git(root,['rev-parse','HEAD']).trim());
  assert.equal(git(root,['branch','--show-current']).trim(),'main');
  assert.equal(git(root,['show','HEAD:result.txt']),'Pear in Red and Blue');
  assert.equal(git(root,['rev-list','--count','--merges','HEAD']).trim(),'1');
  assert.ok(clean(root));
});
