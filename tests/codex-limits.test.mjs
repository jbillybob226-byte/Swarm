import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { readCodexLimits } from '../template/scripts/codex-limits.mjs';

// Always run a local Node stub. Even a broken handshake must never reach the account.
function readFake(reply) {
  const script = `
    const lines = require('node:readline').createInterface({input:process.stdin});
    const send = message => console.log(JSON.stringify(message));
    let step = 0;
    lines.on('line',line => {
      const req = JSON.parse(line);
      if (step++ === 0 && req.method === 'initialize' && req.params?.clientInfo?.name) {
        send({method:'account/updated',params:{}});
        send({id:req.id,result:{userAgent:'stub'}});
      } else if (step === 2 && req.method === 'initialized' && req.id == null) {
        return;
      } else if (step === 3 && req.method === 'account/rateLimits/read') {
        send({id:999,error:{message:'unrelated'}});
        send({id:req.id,...${JSON.stringify(reply)}});
      } else process.exit(1);
    });
  `;
  return readCodexLimits({start:options => spawn(process.execPath,['-e',script],options)});
}

test('Codex quota handshake returns only default rolling and weekly windows',async () => {
  const result = {rateLimitsByLimitId:{
    other:{primary:{usedPercent:80}},
    codex:{limitId:'codex',
      primary:{usedPercent:100,windowDurationMins:300,resetsAt:1800000000},
      secondary:{usedPercent:25,windowDurationMins:10080,resetsAt:1800090000}}
  }};
  assert.deepEqual(await readFake({result}),[
    {name:'primary',percent:100,minutes:300,resetAt:1800000000000},
    {name:'secondary',percent:25,minutes:10080,resetAt:1800090000000}
  ]);
});

test('legacy single-bucket response allows zero usage and missing timing',async () => {
  assert.deepEqual(await readFake({result:{rateLimits:{primary:{usedPercent:0},secondary:null}}}),
    [{name:'primary',percent:0,minutes:0,resetAt:0}]);
});

test('unknown allowance and RPC errors fail without leaking server data',async () => {
  for (const reply of [{error:{message:'sensitive'}},{result:{rateLimits:{}}},
    {result:{rateLimits:{primary:{usedPercent:null}}}},
    {result:{rateLimits:{limitId:'unrelated',primary:{usedPercent:100}}}}]) {
    await assert.rejects(readFake(reply),{message:'Codex usage limits unavailable.'});
  }
});

test('stalled server times out and shuts down',async () => {
  const start = options => spawn(process.execPath,['-e','process.stdin.resume()'],options);
  await assert.rejects(readCodexLimits({start,timeout:50}),/limits unavailable/);
});

test('an early exit or invalid protocol cannot masquerade as remaining quota',async () => {
  for (const script of ['process.exit(1)', 'console.log("malformed")',
    'process.stdout.write("x".repeat(1_000_001))']) {
    const start = options => spawn(process.execPath,['-e',script],options);
    await assert.rejects(readCodexLimits({start}),/limits unavailable/);
  }
});
