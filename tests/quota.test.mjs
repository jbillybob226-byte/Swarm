import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git } from '../template/scripts/process.mjs';
import { classify, confirm, routes } from '../template/scripts/routes.mjs';
import { pauseKey, readVault, routeKeys, updateVault } from '../template/scripts/keys.mjs';
import { blockedUntil, fiveHours, goWindows, quotaDeadline, quotaReport, refreshMeters,
  retryAfterMs, routeAvailability } from '../template/scripts/quota.mjs';
import { attemptTask, parseRun, probeKeys } from '../template/scripts/runner.mjs';
import { initialize, worktree } from '../template/scripts/worktree.mjs';

const now = Date.parse('2026-10-01T00:00:00Z');
const primary = {model:'opencode/mock',entitlement:'confirmed-free'};
const fallback = {model:'mistral/mock',entitlement:'confirmed-free'};
const plus = {model:'openai/gpt-test',entitlement:'chatgpt'};
const api = {...plus,entitlement:'api-key'};
const config = {timeoutSeconds:30,cooldownSeconds:90,routes:{backend:[primary,fallback]}};
const key = (label,service = 'opencode') => ({label,service,id:label.repeat(64),sealed:'ff',windowMinutes:300});
const ok = {code:0,exited:true,final:'SWARM_READY',finished:true};
const quota = {code:1,exited:true,errorStatus:429};

function fixture(t,keys) {
  const tmp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(tmp,'swarm-quota-'));
  const previous = process.env.SWARM_KEYS_DIR;
  process.env.SWARM_KEYS_DIR = join(dir,'keys');
  t.after(()=>{
    if (previous === undefined) delete process.env.SWARM_KEYS_DIR;
    else process.env.SWARM_KEYS_DIR = previous;
    assert.equal(dirname(realpathSync.native(dir)),tmp);
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  updateVault(vault=>vault.keys = keys);
  return dir;
}

test('both error formats, structured status, and bounded retry headers',()=>{
  const event = error=>parseRun({stdout:JSON.stringify({type:'error',error}),stderr:'',code:1});
  for (const [statusCode,status] of [[401,'auth'],[402,'billing'],[503,'unavailable']]) {
    assert.equal(classify(event({data:{statusCode,responseHeaders:{'x-rate-limit-limit':'20'}}})),status);
  }
  const result = event({status:429,retryAfterMs:234567,type:'provider.go-limit'});
  assert.equal(result.retryAfterMs,234567);
  assert.equal(classify(result),'quota');
  assert.equal(classify(event({type:'provider.chatgpt-limit'})),'quota');
  assert.equal(classify({...ok,failureText:'Warning: run took 429 ms'}),'ok');
  const delay = responseHeaders=>retryAfterMs({responseHeaders},now);
  assert.equal(delay({'Retry-After':'1e18'}),0);
  assert.equal(delay({'retry-after':new Date(now+120000).toUTCString()}),120000);
  assert.equal(delay({'X-RateLimit-Reset-Tokens':'1h2m3.5s','Retry-After':'60'}),3723500);
  assert.equal(delay({'RateLimit-Reset':(now+120000)/1000}),120000);
  assert.equal(quotaDeadline(config,plus,null,0,now),now+fiveHours);
  assert.equal(quotaDeadline(config,primary,{windowMinutes:60},0,now),now+3600000);
  assert.equal(quotaDeadline(config,primary,null,0,now),now+90000);
});

test('Go and Codex usage checks cache readings, honor all windows and preserve evidence on failure',async t=>{
  const go = key('a','opencode-go');
  fixture(t,[go,key('b','openai')]);
  const usage = {};
  for (const [name,hours] of [['rolling',1],['weekly',12],['monthly',30]]) {
    usage[name] = {percent:100,status:'rate-limited',resetsAt:new Date(now+hours*3600000).toISOString()};
  }
  assert.throws(()=>goWindows({usage:{}}));
  let calls = 0;
  const options = {now:()=>now,chatgpt:true,readGo:async ()=>{ calls++; return goWindows({usage}); },
    readCodex:async ()=>[{name:'primary',percent:100,resetAt:now+fiveHours}]};
  await refreshMeters(options);
  await refreshMeters(options);
  assert.equal(calls,1);
  assert.equal(blockedUntil(readVault().keys[0]),now+30*3600000);
  assert.equal(routeAvailability(plus,config,{})[0].until,0);
  assert.equal(routeAvailability(plus,{...config,sharedCodexQuota:true},{})[0].until,now+fiveHours);
  assert.deepEqual(routeKeys(plus),[null]);
  assert.equal(routeKeys(api)[0].label,'b');
  await refreshMeters({...options,now:()=>now+300001,readGo:async ()=>{throw new Error('offline');}});
  assert.equal(quotaReport(now)[0].meter.status,'unknown');
  assert.equal(blockedUntil(readVault().keys[0]),now+30*3600000);
  pauseKey(go,'quota',now+fiveHours);
  await refreshMeters({...options,now:()=>now+600002,readGo:async ()=>[{percent:50}]});
  assert.equal(blockedUntil(readVault().keys[0]),now+fiveHours);
});

test('active probes can release an estimated pause but cannot shorten Retry-After or re-enable auth failures',async t=>{
  const keys = ['a','b','c'].map(label=>key(label));
  const root = fixture(t,keys);
  mkdirSync(join(root,'.swarm'));
  pauseKey(keys[0],'quota',now+fiveHours,now+90000);
  pauseKey(keys[1],'quota',now+600000);
  pauseKey(keys[2],'auth');
  let requests = 0;
  const drive = async ({key,probe})=>{
    assert.equal(key.label,'a');
    assert.equal(probe,true);
    requests++;
    return ok;
  };
  await probeKeys(root,config,primary,{drive,now:()=>now+500});
  assert.equal(requests,0);
  await probeKeys(root,config,primary,{drive,now:()=>now+180000});
  assert.equal(requests,1);
  assert.deepEqual(quotaReport(now+180000).map(row=>row.status),['eligible','cooldown','auth']);
});

test('quota state is visible to queued tasks, earliest recovery wins and edits stop rotation',async t=>{
  const dir = fixture(t,[key('a'),key('b'),key('c','mistral')]);
  const root = initialize(fileURLToPath(new URL('../template/',import.meta.url)),join(dir,'project'),true);
  mkdirSync(join(root,'.swarm'));
  writeFileSync(join(root,'ARCHITECTURE.md'),'Offline rotation check');
  const task = {id:'job',agent:'backend',owned:['src'],prompt:'mock'};
  const queued = {...task,id:'queued'};
  git(root,['add','ARCHITECTURE.md']);
  git(root,['commit','-m','Test contract']);
  const wt = worktree(root,task,true);
  const second = worktree(root,queued,true);
  confirm(root,primary,true);
  confirm(root,fallback,true);
  const attempts = [];
  const result = await attemptTask(root,task,wt,config,{now:()=>now,drive:async ({key,onQuota})=>{
    attempts.push(key.label);
    if (key.label === 'a') {
      onQuota(360000);
      onQuota(100000);
      const other = await attemptTask(root,queued,second,config,{now:()=>now,exact:primary.model,drive:async ({key})=>{
        assert.equal(key.label,'b');
        return {...quota,retryAfterMs:200000};
      }});
      assert.equal(other.pausedUntil,now+200000);
    }
    return {...quota,retryAfterMs:360000};
  }});
  assert.deepEqual(attempts,['a','c']);
  assert.equal(result.pausedUntil,now+200000);
  const blocked = await attemptTask(root,task,wt,config,{now:()=>now+120000,drive:assert.fail});
  assert.equal(blocked.status,'cooldown');
  const recovered = await attemptTask(root,task,wt,config,{now:()=>now+200001,drive:async ()=>ok});
  assert.equal(recovered.outcomes[0].keyLabel,'b');
  const edited = await attemptTask(root,task,wt,config,{now:()=>now+400000,
    drive:async ()=>({...quota,editAttempted:true})});
  assert.equal(edited.outcomes.length,1);
  assert.equal(edited.outcomes[0].keyLabel,'a');
  const stopped = await attemptTask(root,task,wt,config,{now:()=>now+400000,
    drive:async ()=>({...quota,exited:false})});
  assert.equal(stopped.status,'exit-unverified');
  assert.equal(stopped.outcomes.length,1);
});

test('exact API routes cannot quietly use the saved login or an unvalidated role',t=>{
  const root = fixture(t,[]);
  assert.deepEqual(routeKeys(api),[]);
  assert.deepEqual(routeKeys(primary),[null]);
  const template = fileURLToPath(new URL('../template/',import.meta.url));
  const settings = routes(template);
  settings.routes.backend = [{model:'opencode-go/mock',entitlement:'api-key'}];
  const save = ()=>writeFileSync(join(root,'routes.json'),JSON.stringify(settings));
  save();
  assert.equal(routes(root).routes.backend[0].entitlement,'api-key');
  settings.routes.extra = [api];
  save();
  assert.throws(()=>routes(root),/Unknown route role/);
});
