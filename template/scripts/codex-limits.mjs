import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { binary } from './process.mjs';

function windows(result) {
  // Only the default Codex bucket applies. Other models may have their own allowance.
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!bucket || (bucket.limitId != null && bucket.limitId !== 'codex')) return;
  const limits = [];
  for (const name of ['primary','secondary']) {
    if (bucket[name] == null) continue;
    const {usedPercent:percent, resetsAt, windowDurationMins:minutes} = bucket[name];
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) return;
    limits.push({name,percent,
      resetAt:Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e12 ? resetsAt * 1000 : 0,
      minutes:Number.isSafeInteger(minutes) && minutes > 0 ? minutes : 0});
  }
  if (limits.length) return limits;
}

// Read the existing Codex login without starting a model turn or requesting credentials.
// https://developers.openai.com/codex/app-server
export async function readCodexLimits({start = options => spawn(binary('codex'),['app-server','--stdio'],options),
  timeout = 12000} = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/(_API_KEY|_API_TOKEN|^OPENAI_BASE_URL|^SWARM_WORKERS_AI_TOKEN)$/i.test(name)));
  const child = start({env,cwd:homedir(),windowsHide:true,stdio:['pipe','pipe','ignore']});
  return new Promise((resolve,reject) => {
    let expected = 1, bytes = 0, done = false;
    const finish = limits => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      // Give the server a chance to shut down on EOF, then bound a stalled exit.
      if (child.pid && child.exitCode === null) {
        const force = setTimeout(() => child.kill('SIGKILL'),500);
        child.once('close',() => clearTimeout(force));
      }
      if (limits) resolve(limits);
      else reject(new Error('Codex usage limits unavailable.'));
    };
    const fail = () => finish();
    const timer = setTimeout(fail,timeout);
    child.once('error',fail);
    child.once('close',fail);
    child.stdin.on('error',fail);
    child.stdout.on('data',chunk => { if ((bytes += chunk.length) > 1_000_000) fail(); });
    const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
    const send = payload => child.stdin.write(JSON.stringify(payload) + '\n');
    lines.on('error',fail);
    lines.on('line',line => {
      if (done) return;
      let reply;
      try { reply = JSON.parse(line); } catch { return fail(); }
      if (reply?.id !== expected || reply.method) return;
      if (reply.error || !reply.result) return fail();
      if (expected === 2) return finish(windows(reply.result));
      expected = 2;
      send({method:'initialized'});
      send({id:2,method:'account/rateLimits/read'});
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'hackathon_swarm',title:'Swarm',version:'1.0.0'}}});
  });
}
