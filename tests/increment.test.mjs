import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { isTestPath, snapshot, testIncrement } from '../template/scripts/increment.mjs';
import { git, isFile } from '../template/scripts/process.mjs';

function project(t) {
  const tmp = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(tmp,'swarm-increment-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(base)),tmp);
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const root = join(base,'Test project');
  mkdirSync(join(root,'test'),{recursive:true});
  return root;
}

const good = 'import { test } from "node:test"; test("works",()=>{});';
const skipped = 'import { test } from "node:test"; test.skip("skip",()=>{});';

test('targeted Node tests run alone and ignore a package script',async t=>{
  const root = project(t);
  writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{test:'exit 1'}}));
  writeFileSync(join(root,'test','selected file.mjs'),good);
  writeFileSync(join(root,'bad.test.mjs'),'throw new Error("unrelated-private-output")');
  const result = await testIncrement(root,['test/selected file.mjs']);
  assert.equal(result.passed,true,result.summary);
  assert.ok(result.ms >= 0);
  assert.match(result.summary,/1 of 1/);
  const failed = await testIncrement(root,['bad.test.mjs']);
  assert.equal(failed.passed,false);
  assert.doesNotMatch(failed.summary,/unrelated-private-output/);
});

test('test selection rejects non-test files, arbitrary arguments and directory links',async t=>{
  const root = project(t);
  for (const path of ['test/unit.js','tests/feature.mjs','src/__tests__/component.ts','src/app.spec.cjs','test.js']) {
    assert.equal(isTestPath(path),true,path);
  }
  for (const path of ['.swarm/test.js','node_modules/x/test.js','../test.js','--import.test.js','test.js;echo']) {
    assert.equal(isTestPath(path),false,path);
  }
  const outside = dirname(root);
  const payload = 'import fs from "node:fs"; fs.writeFileSync("unexpected","");';
  writeFileSync(join(root,'app.mjs'),payload);
  writeFileSync(join(root,'--launch.test.mjs'),payload);
  writeFileSync(join(outside,'outside.test.mjs'),payload);
  symlinkSync(outside,join(root,'link'),process.platform === 'win32' ? 'junction' : 'dir');
  for (const names of ['bad',null,[1],['app.mjs'],['--launch.test.mjs'],['*.test.mjs'],['../outside.test.mjs'],
    [join(outside,'outside.test.mjs')],['link/outside.test.mjs'],['missing.test.cjs']]) {
    assert.equal((await testIncrement(root,names)).passed,false);
  }
  assert.equal(existsSync(join(root,'unexpected')),false);
});

test('default Node discovery rejects zero tests, skips and todos',async t=>{
  const root = project(t);
  assert.equal((await testIncrement(root)).passed,false);
  const file = join(root,'test','smoke.mjs');
  for (const code of [skipped,skipped.replace('test.skip','test.todo')]) {
    writeFileSync(file,code);
    assert.equal((await testIncrement(root)).passed,false);
  }
  writeFileSync(file,good);
  assert.equal((await testIncrement(root)).passed,true);
});

test('npm scripts honor standard counts and custom exit codes',
  {skip:!isFile(join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'))},async t=>{
    const root = project(t);
    const script = command=>writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{test:command}}));
    script('node --test --test-reporter=tap');
    assert.equal((await testIncrement(root)).passed,false);
    writeFileSync(join(root,'test','smoke.mjs'),skipped);
    assert.equal((await testIncrement(root)).passed,false);
    writeFileSync(join(root,'test','smoke.mjs'),good);
    assert.equal((await testIncrement(root)).passed,true);
    script('node custom.mjs');
    for (const output of ['Tests: 2 skipped, 2 total','No tests found','0 passing (12ms)']) {
      writeFileSync(join(root,'custom.mjs'),'console.log('+JSON.stringify(output)+')');
      assert.equal((await testIncrement(root)).passed,false);
    }
    writeFileSync(join(root,'custom.mjs'),'console.log("1 passing (12ms)\\n2 pending")');
    assert.equal((await testIncrement(root)).passed,true);
    writeFileSync(join(root,'custom.mjs'),'console.log("custom-check-ok")');
    const custom = await testIncrement(root);
    assert.equal(custom.passed,true);
    assert.equal(custom.summary,'npm test exited 0 (no counts)');
    writeFileSync(join(root,'custom.mjs'),'process.exitCode=1');
    assert.equal((await testIncrement(root)).passed,false);
  });

test('output overflow and timeout stop a test run',async t=>{
  const root = project(t);
  const path = join(root,'test','limit.mjs');
  writeFileSync(path,'console.log("X".repeat(2_100_000));');
  assert.match((await testIncrement(root)).summary,/output exceeded/);
  writeFileSync(path,'setTimeout(()=>{},10000);');
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>timer(fn,ms===60000 ? 100 : ms,...args));
  const timeout = await testIncrement(root);
  assert.equal(timeout.passed,false);
  assert.match(timeout.summary,/timed out/);
});

test('review snapshots bind HEAD, staged bytes, deletions and untracked content without staging',t=>{
  const root = project(t);
  const path = join(root,'test','example.bin');
  const extra = join(root,'test','extra.bin');
  writeFileSync(path,'base');
  git(root,['init','-b','main']);
  git(root,['add','test']);
  const commit = () => git(root,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','Fixture']);
  commit();
  const head = ()=>git(root,['rev-parse','HEAD']).trim();
  const wt = {path:root,head,base:head()};
  const capture = ()=>snapshot({id:'trial',owned:['test']},wt);
  const initial = capture();
  assert.deepEqual(initial.files,[]);
  assert.equal(initial.head,wt.base);
  writeFileSync(extra,Buffer.from([255,0]));
  const first = capture();
  assert.match(first.digest,/^[a-f0-9]{64}$/);
  assert.deepEqual(first.files,['test/extra.bin']);
  assert.deepEqual(capture(),first);
  assert.equal(git(root,['diff','--cached','--name-only']),'');
  writeFileSync(extra,Buffer.from([254,0]));
  assert.notEqual(capture().digest,first.digest);
  rmSync(path);
  const deleted = capture();
  writeFileSync(path,'');
  assert.notEqual(capture().digest,deleted.digest);
  const stage = value=>{
    writeFileSync(path,value);
    git(root,['add','test/example.bin']);
    writeFileSync(path,'base');
    const state = capture();
    assert.equal(git(root,['show',':test/example.bin']),value);
    return state;
  };
  const a = stage('one');
  const b = stage('two');
  assert.notEqual(a.digest,b.digest);
  commit();
  const committed = capture();
  assert.notEqual(committed.head,b.head);
  assert.notEqual(committed.digest,b.digest);
  writeFileSync(join(root,'outside.txt'),'forbidden');
  assert.throws(capture,/ownership/);
  mkdirSync(join(root,'.swarm'));
  writeFileSync(join(root,'.swarm','opencode.original.json'),'{}');
  assert.throws(capture,/worker has stopped/);
});
