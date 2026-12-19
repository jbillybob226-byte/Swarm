import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git } from '../template/scripts/process.mjs';
import { clean, initialize, worktree } from '../template/scripts/worktree.mjs';

// OPENCODE_EXE points to node.exe. Its first argument, "run", is this local
// script in the disposable worktree. Only hashes of dummy keys enter Git.
function fakeOpenCode(labels) {
  const { appendFileSync, existsSync, readFileSync } = require('node:fs');
  const assert = require('node:assert/strict');
  const env = process.env;
  const model = process.argv[process.argv.indexOf('--model')+1];
  const variable = model === 'opencode/mock' ? 'OPENCODE_API_KEY' : 'OPENAI_API_KEY';
  assert.deepEqual(Object.keys(env).filter(name=>/(_API_KEY|_TOKEN|^SWARM_KEYS_DIR)$/i.test(name)),[variable]);
  const secret = env[variable];
  const label = labels[require('node:crypto').createHash('sha256').update(secret).digest('hex')];
  assert.ok(label);
  assert.equal(model,label === 'third' ? 'openai/gpt-mock' : 'opencode/mock');
  assert.ok(!process.argv.join(' ').includes(secret));
  for (const path of ['opencode.json','.swarm/opencode.original.json']) {
    assert.ok(!readFileSync(path,'utf8').includes(secret));
  }
  const trace = '.swarm/mock.jsonl';
  const repeated = existsSync(trace) && readFileSync(trace,'utf8').includes('"label":"second"');
  const profile = require('node:path').dirname(env.XDG_DATA_HOME);
  assert.ok(existsSync(profile));
  appendFileSync(trace,JSON.stringify({label,profile})+'\n');
  const emit = event => console.log(JSON.stringify(event));
  if (label === 'first' || (label === 'second' && repeated)) {
    const responseHeaders = label === 'first' ? {'Retry-After':'420'} : {};
    emit({type:'error',error:{data:{statusCode:429,message:secret,responseHeaders}}});
    process.exitCode = 1;
  } else {
    emit({type:'text',part:{text:label+' '+secret+' '+secret.slice(0,8)}});
    emit({type:'text',part:{text:secret.slice(8)}});
    emit({type:'step_finish',part:{reason:'stop'}});
  }
}

test('DPAPI keys rotate before model fallback and stay out of reports and files',
  {skip:process.platform !== 'win32'},t=>{
    const temp = realpathSync.native(tmpdir());
    const base = mkdtempSync(join(temp,'swarm-test-keys-'));
    t.after(()=>{
      assert.equal(dirname(realpathSync.native(base)),temp);
      rmSync(base,{recursive:true,force:true,maxRetries:4});
    });
    const template = fileURLToPath(new URL('../template/',import.meta.url));
    const root = initialize(template,join(base,'Test project'),true);
    const task = {id:'job',agent:'backend',owned:['src'],prompt:'Return a short response.'};
    const config = JSON.parse(readFileSync(join(root,'routes.json'),'utf8'));
    const chain = [{model:'opencode/mock',entitlement:'confirmed-free'},
      {model:'openai/gpt-mock',entitlement:'api-key'}];
    for (const role of Object.keys(config.routes)) config.routes[role] = role === task.agent ? chain : [];
    const keys = ['first','second','third'].map(label=>({label,value:randomBytes(24).toString('hex')}));
    const labels = Object.fromEntries(keys.map(({label,value})=>[createHash('sha256').update(value).digest('hex'),label]));
    writeFileSync(join(root,'run'),'('+fakeOpenCode.toString()+')('+JSON.stringify(labels)+');\n');
    writeFileSync(join(root,'routes.json'),JSON.stringify(config));
    writeFileSync(join(root,'tasks.json'),JSON.stringify({tasks:[task]}));
    writeFileSync(join(root,'ARCHITECTURE.md'),'Offline worker test.\n');
    git(root,['add','--all']);
    git(root,['commit','-m','Local worker fixture']);

    const env = {SWARM_KEYS_DIR:join(base,'vault'),OPENCODE_EXE:process.execPath,
      OPENCODE_API_KEY:'unused',OPENAI_API_KEY:'unused',MISTRAL_API_KEY:'unused',EXAMPLE_TOKEN:'unused'};
    for (const name of ['SystemRoot','WINDIR','PATH','PATHEXT','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','COMSPEC']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    function checkRedaction(text) {
      for (const {value} of keys) assert.ok(!text.includes(value),'A key reached the output or a file');
    }
    function cli(args,input) {
      const result = spawnSync(process.execPath,['scripts/swarm.mjs',...args],
        {cwd:root,env,input,encoding:'utf8',windowsHide:true,timeout:30000});
      assert.ifError(result.error);
      checkRedaction(result.stdout+result.stderr);
      assert.equal(result.status,0,result.stderr+result.stdout);
      return result.stdout;
    }
    for (const {label,value} of keys) {
      cli(['keys','add',label === 'third' ? 'openai' : 'opencode',label,'--stdin','--no-overage'],value+'\r\n');
    }
    for (const route of chain) cli(['confirm',route.model,'--no-overage']);
    const wt = worktree(root,task,true);
    const original = readFileSync(join(wt.path,'opencode.json'));
    const start = Date.now();
    assert.match(cli(['run','--id',task.id]),/second \[redacted\] \[redacted\]/);
    const between = Date.now();
    assert.match(cli(['run','--id',task.id]),/third \[redacted\] \[redacted\]/);
    const end = Date.now();
    const vault = readFileSync(join(env.SWARM_KEYS_DIR,'vault.json'),'utf8');
    const usage = readFileSync(join(root,'.swarm','usage.jsonl'),'utf8');
    const trace = readFileSync(join(wt.path,'.swarm','mock.jsonl'),'utf8');
    checkRedaction(vault+usage+trace);
    const [first,second,third] = JSON.parse(vault).keys;
    assert.ok(first.until >= start+420000 && first.until <= between+420000);
    assert.ok(second.until >= between+18000000 && second.until <= end+18000000);
    assert.equal(third.until,undefined);
    const rows = text => text.trim().split(/\r?\n/).map(line=>JSON.parse(line));
    assert.deepEqual(rows(usage).map(({keyLabel,status})=>[keyLabel,status]),
      [['first','quota'],['second','ok'],['second','quota'],['third','ok']]);
    const attempts = rows(trace);
    assert.deepEqual(attempts.map(row=>row.label),['first','second','second','third']);
    assert.equal(new Set(attempts.map(row=>row.profile)).size,4);
    assert.ok(attempts.every(row=>!existsSync(row.profile)));
    assert.deepEqual(readFileSync(join(wt.path,'opencode.json')),original);
    assert.ok(!existsSync(join(wt.path,'.swarm','opencode.original.json')));
    assert.ok(clean(wt.path));
    const state = JSON.parse(cli(['recover','--id',task.id,'--model',chain[0].model]));
    assert.equal(state.status,'cooldown');
    assert.equal(Date.parse(state.retryAfter),first.until);
    assert.match(state.next,/--model 'opencode\/mock'/);
    assert.equal(JSON.parse(cli(['recover',task.id])).status,'ready-to-retry');
    cli(['keys','reset','opencode','first']);
    const listed = cli(['keys','list']);
    assert.equal(JSON.parse(listed)[0].status,'eligible');
    assert.ok(!listed.includes(first.sealed) && !listed.includes(first.id));
    cli(['keys','remove','opencode','first']);
    assert.deepEqual(JSON.parse(cli(['keys','list'])).map(row=>row.label),['second','third']);
  });
