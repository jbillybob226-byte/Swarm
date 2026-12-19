import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initialize } from '../template/scripts/worktree.mjs';
import { git } from '../template/scripts/process.mjs';
import { loadState, startSprint } from '../template/scripts/agile-state.mjs';

test('terminal persists controls and stops at unconfirmed routes without any external CLI',async t=>{
  const temp=realpathSync.native(tmpdir());
  const base=mkdtempSync(join(temp,'swarm-cli-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(base)),temp);
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const template=fileURLToPath(new URL('../template/',import.meta.url));
  const cwd=initialize(template,join(base,'CLI project'),true);
  const task=(id,dependsOn=[])=>({id,agent:'backend',prompt:'Create '+id,owned:[id+'.txt'],dependsOn});
  writeFileSync(join(cwd,'tasks.json'),JSON.stringify({tasks:[task('fruit'),task('color',['fruit']),task('docs')]}));
  writeFileSync(join(cwd,'ARCHITECTURE.md'),'Disposable tests.');
  git(cwd,['add','--all']);
  git(cwd,['commit','-m','Local task definitions']);
  const entry=['scripts/swarm.mjs','agile'];
  const options={cwd,windowsHide:true,env:{...process.env,SWARM_KEYS_DIR:join(base,'keys'),
    OPENCODE_EXE:join(base,'missing.exe'),CODEX_EXE:join(base,'absent.exe')}};
  function cli(...args) {
    const proc=spawnSync(process.execPath,[...entry,...args],{...options,encoding:'utf8',timeout:15000});
    assert.equal(proc.status,0,proc.stderr);
    return proc.stdout;
  }
  assert.match(cli('status'),/off/);
  cli('on','--goal','Name the fruit','--size','medium');
  cli('import','tasks.json','--replace-goal');
  cli('priority','docs','1');
  cli('criteria','docs','Matches the owner guide');
  cli('mode','autonomous');
  cli('checkpoints','minimal');
  cli('pause');
  assert.match(cli('backlog'),/Matches the owner guide/);
  assert.equal(loadState(cwd).discovery.length,0);
  const child=spawn(process.execPath,[...entry,'resume'],{...options,timeout:30000});
  let text='',approved=false;
  child.stderr.on('data',data=>{text+=data;});
  child.stdout.on('data',data=>{
    text+=data;
    if (!approved && /Plan and test approval/.test(text)) {
      approved=true;
      child.stdin.write('/architecture No external packages\n/answer q1 approve\n');
    } else if (approved && /q2 • Plan and test approval/.test(text) && !text.includes('[reapproved]')) {
      text+='[reapproved]';
      child.stdin.write('/answer q2 approve\n');
    }
  });
  const [code]=await once(child,'close');
  assert.equal(code,1,text);
  assert.ok(approved,text);
  assert.match(text,/no-confirmed-route/);
  const state=loadState(cwd);
  assert.equal(state.mode,'autonomous');
  assert.deepEqual(state.architecture,['No external packages']);
  assert.ok(!existsSync(join(cwd,'.swarm','run.lock')));
  assert.equal(state.usage.attempts,0);
  cli('defer','fruit');
  const next=loadState(cwd);
  startSprint(next);
  assert.deepEqual(next.sprint.ids,['docs']);
  cli('retry','fruit');
  cli('off');
  assert.match(cli('status'),/Disabled/);
  cli('on');
  assert.equal(loadState(cwd).backlog.length,3);
});
