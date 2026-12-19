import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { nativeRun } from '../template/scripts/native.mjs';
import { binary } from '../template/scripts/process.mjs';
import { parseRun } from '../template/scripts/runner.mjs';

// Run the installed CLI against only the local Chat Completions fixture. Avoid
// inheriting user profiles, service credentials, extensions or other providers.
function isolatedEnv(base) {
  const env = {
    LOCAL_MOCK_API_KEY:'offline', OPENCODE_DISABLE_MODELS_FETCH:'1', OPENCODE_DISABLE_AUTOUPDATE:'1',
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

function question(header,question,labels,multiple = false) {
  const options = labels.map(label=>({label,description:'Choose '+label}));
  return {name:'question',args:{questions:[{header,question,options,multiple}]}};
}

// Each round depends on the tool results sent back by OpenCode. Losing either
// answer or starting a fresh conversation cannot produce the expected edit.
function response(request) {
  if (!request.tools?.length) return {text:'Local title'};
  const replies = request.messages.filter(m=>m.role === 'tool').map(m=>m.content);
  if (!replies.length) return question('Fruit','Which fruit?',['Apple','Pear']);
  const fruit = replies[0].includes('Pear') ? 'Pear' : 'Apple';
  if (replies.length === 1) return question('Colors','Which colors for '+fruit+'?',['Red','Green','Blue'],true);
  const colors = ['Red','Green','Blue'].filter(name=>replies[1].includes(name));
  const result = fruit+' in '+colors.join(' and ');
  if (replies.length === 2) return {name:'edit',args:{path:'result.txt',oldString:'PENDING',newString:result}};
  return {text:'Saved '+result};
}

async function loopback(t,onTurn) {
  const server = createServer(async (req,res)=>{
    try {
      assert.equal(req.url,'/v1/chat/completions');
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      if (request.tools?.length) onTurn?.();
      const {name,args,text} = response(request);
      const id = 'call_'+request.messages.length;
      const call = {index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}};
      const chunk = (delta,finish_reason=null) => 'data: '+JSON.stringify({
        id,object:'chat.completion.chunk',model:'mock',created:Math.floor(Date.now()/1000),
        choices:[{index:0,delta,finish_reason}]
      })+'\n\n';
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write(chunk({role:'assistant',...(name ? {tool_calls:[call]} : {content:text})}));
      res.write(chunk({},name ? 'tool_calls' : 'stop'));
      res.end('data: [DONE]\n\n');
    } catch (error) {
      res.writeHead(400);
      res.end(error.message);
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{ server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:'+server.address().port+'/v1';
}

async function fixture(t,onTurn) {
  let exe;
  try { exe = binary('opencode'); }
  catch (error) {
    if (error.code !== 'SWARM_TOOL_UNAVAILABLE' || process.env.OPENCODE_EXE) throw error;
    t.skip('Install OpenCode 2.5.1 or set OPENCODE_EXE to run the native question test.');
    return;
  }
  const temp = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(temp,'swarm-native-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(base)),temp);
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const cwd = join(base,'Local project');
  mkdirSync(cwd);
  const baseURL = await loopback(t,onTurn);
  const model = 'loop/mock';
  writeFileSync(join(cwd,'result.txt'),'PENDING');
  writeFileSync(join(cwd,'opencode.json'),JSON.stringify({
    model,automations:false,share:'disabled',snapshots:false,formatter:false,lsp:false,
    providers:{loop:{
      name:'Loopback',package:'@opencode/ai/providers/openai-compatible',
      env:['LOCAL_MOCK_API_KEY'],settings:{baseURL},
      models:{mock:{name:'Mock',modelID:'mock',capabilities:{tools:true,input:['text'],output:['text']}}}
    }},
    permissions:[
      {action:'*',resource:'*',effect:'deny'},
      {action:'question',resource:'*',effect:'allow'},
      {action:'edit',resource:'result.txt',effect:'allow'}
    ],
    policies:[
      {action:'provider.use',resource:'*',effect:'deny'},
      {action:'provider.use',resource:'loop',effect:'allow'},
      ...['mcp.use','plugin.use','skill.use'].map(action=>({action,resource:'*',effect:'deny'}))
    ]
  }));
  return {exe,cwd,env:isolatedEnv(base),agent:'build',model,timeout:30000,prompt:'Ask twice, then edit result.txt.'};
}

test('OpenCode asks twice in one turn, uses both answers and performs a real scoped edit',async t=>{
  const options = await fixture(t);
  if (!options) return;
  const forms = [];
  const result = await nativeRun({...options,signal:t.signal,ask:async form=>{
    forms.push(form);
    const [field] = form.fields;
    return {[field.key]:field.type === 'multiselect' ? ['Red','Blue'] : 'Pear'};
  }});
  const parsed = parseRun(result);
  assert.equal(result.code,0,result.stderr);
  assert.equal(result.exited,true);
  assert.equal(forms.length,2);
  assert.ok(forms[0].sessionID);
  assert.equal(forms[0].sessionID,forms[1].sessionID);
  assert.notEqual(forms[0].id,forms[1].id);
  assert.equal(forms[0].fields[0].type,'string');
  assert.equal(forms[1].fields[0].type,'multiselect');
  assert.equal(forms[1].fields[0].description,'Which colors for Pear?');
  assert.equal(parsed.final,'Saved Pear in Red and Blue');
  assert.equal(parsed.tools,3);
  assert.equal(parsed.editAttempted,true);
  assert.equal(readFileSync(join(options.cwd,'result.txt'),'utf8'),'Pear in Red and Blue');
});

test('cancelling an unanswered native question stops the worker before another request',async t=>{
  let turns = 0;
  const options = await fixture(t,()=>turns++);
  if (!options) return;
  const controller = new AbortController();
  const result = await nativeRun({...options,signal:controller.signal,ask:()=>{
    setImmediate(()=>controller.abort());
    return new Promise(()=>{});
  }});
  assert.equal(result.code,1);
  assert.equal(result.aborted,true);
  assert.equal(result.exited,true);
  assert.equal(turns,1);
  assert.equal(readFileSync(join(options.cwd,'result.txt'),'utf8'),'PENDING');
});
