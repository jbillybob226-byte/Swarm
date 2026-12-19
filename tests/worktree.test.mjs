import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git } from '../template/scripts/process.mjs';
import { clean, commit, initialize, integrate, tasks, worktree } from '../template/scripts/worktree.mjs';

function scratchDirectory(t) {
  const temp = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(temp,'swarm-worktree-'));
  t.after(() => {
    const dir = realpathSync.native(base);
    assert.equal(dirname(dir),temp);
    assert.match(basename(dir),/^swarm-worktree-[a-zA-Z0-9]+$/);
    rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  return base;
}

function fixture(t,exercise = true) {
  const base = scratchDirectory(t);
  const template = join(base,'starter');
  mkdirSync(join(template,'src'),{recursive:true});
  writeFileSync(join(template,'.gitignore'),'.swarm/\n.env*\n!.env.example\n');
  writeFileSync(join(template,'src','example.mjs'),'export const sample = 1;\n');
  writeFileSync(join(template,'.env.local'),'EXAMPLE=dummy\n');
  writeFileSync(join(template,'.env.example'),'EXAMPLE=\n');
  mkdirSync(join(template,'scripts'));
  writeFileSync(join(template,'scripts','user.test.mjs'),'// local test\n');
  writeFileSync(join(template,'scripts','swarm.mjs'),'// starter\n');
  const root = initialize(template,join(base,'New project'),exercise);
  if (exercise) {
    assert.equal(existsSync(join(root,'src')),false);
    assert.equal(existsSync(join(root,'scripts','user.test.mjs')),false);
    assert.ok(existsSync(join(root,'scripts','swarm.mjs')));
    assert.equal(existsSync(join(root,'.env.local')),false);
    mkdirSync(join(root,'src'));
    writeFileSync(join(root,'src','example.mjs'),'export const sample = 1;\n');
    git(root,['add','src']);
    git(root,['commit','-m','Fixture code']);
  }
  return root;
}

const task = {id:'feature',agent:'backend',owned:['src'],prompt:'Edit the sample.'};

test('demo fixtures include every starter runtime module',t => {
  const template = fileURLToPath(new URL('../template/',import.meta.url));
  const root = initialize(template,join(scratchDirectory(t),'Demo'),true);
  const runtime = dir => readdirSync(join(dir,'scripts')).filter(name => /\.(mjs|ps1)$/i.test(name)).sort();
  assert.deepEqual(runtime(root),runtime(template));
  const result = spawnSync(process.execPath,['scripts/swarm.mjs','help'],{cwd:root,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});

test('initialization omits local credentials and preserves example files',t => {
  const root = fixture(t,false);
  assert.equal(existsSync(join(root,'.env.local')),false);
  assert.equal(existsSync(join(root,'.env.example')),true);
  assert.ok(existsSync(join(root,'scripts','user.test.mjs')));
});

test('initializing on a missing drive returns an error promptly',{skip:process.platform !== 'win32'},t => {
  const drive = [...'ZYXWVUTSRQPONMLKJIHGFEDC'].map(letter => letter + ':\\').find(path => !existsSync(path));
  if (!drive) return t.skip('All drives present');
  const cli = fileURLToPath(new URL('../template/scripts/swarm.mjs',import.meta.url));
  const result = spawnSync(process.execPath,[cli,'init',join(drive,'new-project')],{timeout:2500,encoding:'utf8'});
  assert.ifError(result.error);
  assert.equal(result.status,1);
  assert.match(result.stderr,/unavailable/);
});

test('tasks reject Windows device names and invalid review refs',t => {
  const root = fixture(t);
  for (const entry of [{...task,id:'aux'},{...task,owned:['src/LPT1.js']},{...task,reviewBase:'HEAD~1'}]) {
    writeFileSync(join(root,'tasks.json'),JSON.stringify({tasks:[entry]}));
    assert.throws(()=>tasks(root),/Invalid task/);
  }
});

test('commit handles staged renames, prior deletions, and new work',t => {
  const root = fixture(t);
  const wt = worktree(root,task,true);
  git(wt.path,['mv','src/example.mjs','src/new.mjs']);
  commit(root,task);
  writeFileSync(join(wt.path,'src','new.mjs'),'export const sample = 2;\n');
  commit(root,task);
  assert.ok(clean(wt.path));
  assert.equal(git(wt.path,['show','HEAD:src/new.mjs']).trim(),'export const sample = 2;');
});

test('integration excludes unreviewed off-main history',async t => {
  const root = fixture(t);
  git(root,['switch','-c','unrelated']);
  writeFileSync(join(root,'extra.txt'),'unrelated');
  git(root,['add','extra.txt']);
  git(root,['commit','-m','Other work']);
  const wt = worktree(root,task,true);
  writeFileSync(join(wt.path,'src','feature.mjs'),'export const main = 1;\n');
  commit(root,task);
  git(root,['switch','main']);
  await assert.rejects(integrate(root,[task],async()=>true),/base.*main/);
  assert.equal(existsSync(join(root,'extra.txt')),false);
});

test('integration stops when a pending branch changes during earlier tests',async t => {
  const root = fixture(t);
  const wave = [task,{...task,id:'second'}];
  const trees = wave.map(entry => {
    const wt = worktree(root,entry,true);
    writeFileSync(join(wt.path,'src',entry.id+'.mjs'),'export const item = 1;\n');
    commit(root,entry);
    return wt;
  });
  let checks = 0;
  await assert.rejects(integrate(root,wave,async()=>{
    if (++checks === 1) {
      const path = trees[1].path;
      writeFileSync(join(path,'extra.txt'),'unreviewed');
      git(path,['add','extra.txt']);
      git(path,['commit','-m','Unexpected new commit']);
    }
    return true;
  }),/changed/);
  assert.equal(checks,1);
  assert.equal(existsSync(join(root,'extra.txt')),false);
});
