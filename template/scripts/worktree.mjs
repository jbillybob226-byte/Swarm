import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git } from './process.mjs';
import { readJson, readOnly, roles } from './routes.mjs';

// The demo and benchmark also run from initialized projects. Keep user code,
// local credentials and unrelated tests out of those disposable repositories.
const fixtureFiles = new Set([
  '.gitattributes','.gitignore','AGENTS.md','Swarm.ps1','opencode.json','routes.json',
  '.opencode','.opencode/agents',...roles.map(role => '.opencode/agents/' + role + '.md'),
  'bench','bench/benchmark.mjs','scripts','scripts/process.mjs','scripts/routes.mjs',
  'scripts/runner.mjs','scripts/swarm.mjs','scripts/worktree.mjs','scripts/keys.mjs',
  'scripts/quota.mjs','scripts/protect.ps1','scripts/codex-limits.mjs',
  'scripts/agile-state.mjs','scripts/increment.mjs','scripts/native.mjs','scripts/agile.mjs','scripts/decisions.mjs','scripts/sprint.mjs'
]);
const credential = /^(?:.*\.env(?:\..*)?|secrets|credentials\.json|auth\.json|\.npmrc|.*\.(?:pem|pfx|p12|key|jks|keystore))$/i;

export function initialize(template, target, fixture = false) {
  const requested = resolve(target);
  if (existsSync(requested)) throw new Error('Choose a new project directory.');
  let parent = dirname(requested);
  while (!existsSync(parent)) {
    if (parent === dirname(parent)) throw new Error('The project drive or share is unavailable.');
    parent = dirname(parent);
  }
  // Windows may supply an 8.3 path (for example, in TEMP) while Git reports long names.
  const root = resolve(realpathSync.native(parent),relative(parent,requested));
  if (inside(realpathSync.native(template),root)) throw new Error('Create the project outside the template directory.');
  if (git(parent,['rev-parse','--is-inside-work-tree'],{accept:[0,128]}).trim() === 'true') {
    throw new Error('Choose a path outside existing Git worktrees.');
  }
  cpSync(template,root,{recursive:true,errorOnExist:true,force:false,filter: source => {
    const path = relative(template,source);
    if (!path) return true;
    if (fixture) return fixtureFiles.has(path.split(sep).join('/')) && !lstatSync(source).isSymbolicLink();
    const name = basename(source).toLowerCase();
    return !['.git','.swarm','node_modules'].includes(name) && (name === '.env.example' || !credential.test(name));
  }});
  if (fixture) writeFileSync(join(root,'TASKS.md'),'Plan the tasks in tasks.json against ARCHITECTURE.md.\n');
  git(root,['init','-b','main']);
  if (fixture) {
    git(root,['config','user.name','Swarm Validation']);
    git(root,['config','user.email','swarm-validation@example.invalid']);
  }
  const hasName = git(root,['config','--get','user.name'],{accept:[0,1]}).trim();
  const hasEmail = git(root,['config','--get','user.email'],{accept:[0,1]}).trim();
  if (hasName && hasEmail) {
    git(root,['add','--all']);
    git(root,['commit','-m','Initialize hackathon project']);
  } else {
    console.log('Project created. Set a Git author locally and commit the starter files before creating worktrees.');
  }
  return root;
}

const reserved = /^(?:\.git(?:ignore|attributes|modules)?|\.swarm|\.opencode|\.claude|opencode\.jsonc?|AGENTS\.md|TASKS\.md|ARCHITECTURE\.md|tasks\.json|routes\.json|Swarm\.ps1|scripts|bench)$/i;
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i;
const pathPart = /^[a-zA-Z0-9._@ -]+$/;
const idPattern = /^[a-z][a-z0-9-]{0,39}$/;
export const googleHandoff = next => typeof next === 'string' && /^(?:gemini|antigravity)$/i.test(next);

export function inside(root, path) {
  const within = relative(root,path);
  return within !== '..' && !within.startsWith('../') && !within.startsWith('..\\') && !isAbsolute(within);
}

function managedPath(path) {
  if (typeof path !== 'string' || isAbsolute(path) || path.length > 180) return false;
  return path.split('/').every(part => part && part !== '.' && part !== '..' &&
    pathPart.test(part) && !reserved.test(part) && !credential.test(part) && !deviceName.test(part) && !/[ .]$/.test(part));
}

export function tasks(root, file = 'tasks.json') {
  const path = resolve(root,file);
  if (!inside(root,path) || (existsSync(path) && !inside(realpathSync.native(root),realpathSync.native(path)))) {
    throw new Error('Task file must be inside the project.');
  }
  return validateTasks(readJson(path)?.tasks);
}

export function validateTasks(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('Task list is empty.');
  const ids = new Set();
  for (const task of entries) {
    if (typeof task?.id !== 'string' || !idPattern.test(task.id) || deviceName.test(task.id) || ids.has(task.id) || !roles.includes(task.agent) ||
        (task.reviewBase !== undefined && (typeof task.reviewBase !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(task.reviewBase))) ||
        typeof task.prompt !== 'string' || !task.prompt.trim() || task.prompt.length > 8000 ||
        !Array.isArray(task.owned) || task.owned.length > 24 || !task.owned.every(managedPath) ||
        (readOnly.has(task.agent) ? task.owned.length !== 0 : task.owned.length === 0) ||
        (task.next !== undefined && !googleHandoff(task.next) && !['codex','copilot'].includes(task.next))) {
      throw new Error('Invalid task packet. Check the ID, role, prompt and owned paths.');
    }
    ids.add(task.id);
  }
  return entries;
}

export function owns(task, path) {
  const key = path.toLowerCase();
  return managedPath(path) && task.owned.some(pattern => {
    const claimed = pattern.toLowerCase();
    return key === claimed || key.startsWith(claimed + '/');
  });
}

export function separate(entries) {
  const claims = [];
  for (const task of entries) {
    for (const name of task.owned) {
      const path = name.toLowerCase();
      if (claims.some(other => other === path || other.startsWith(path + '/') || path.startsWith(other + '/'))) {
        throw new Error('Overlapping ownership: ' + name);
      }
      claims.push(path);
    }
  }
}

export function projectRoot() {
  const root = realpathSync.native(git(process.cwd(),['rev-parse','--show-toplevel']).trim());
  if (!existsSync(join(root,'routes.json')) || !existsSync(join(root,'scripts','swarm.mjs'))) {
    throw new Error('Run this command inside an initialized hackathon project.');
  }
  return root;
}

function meta(root, id) {
  const legacy = join(root,'.swarm',id + '.json');
  const current = join(root,'.swarm','worktrees',id + '.json');
  if (!existsSync(current) && existsSync(legacy)) {
    if (!['entitlements','cooldowns'].includes(id) || readJson(legacy)?.branch === 'swarm/' + id) return legacy;
  }
  return current;
}

export function lock(root) {
  const dir = join(root,'.swarm');
  mkdirSync(dir,{recursive:true});
  const lockfile = join(dir,'run.lock');
  try { writeFileSync(lockfile,String(process.pid),{flag:'wx'}); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Project is locked. If a previous run crashed, confirm its process has exited before removing .swarm/run.lock.');
    throw error;
  }
  return () => rmSync(lockfile);
}

export function clean(cwd) {
  return git(cwd,['status','--porcelain=v1','--untracked-files=all','--ignore-submodules=none']).length === 0;
}

export function assertProjectCheckout(root) {
  const common = gitDir(root,'--git-common-dir');
  const own = gitDir(root,'--git-dir');
  if (common.toLowerCase() !== own.toLowerCase()) throw new Error('Use the main project checkout for this command.');
}

function gitDir(path, flag) {
  return realpathSync.native(resolve(path,git(path,['rev-parse',flag]).trim()));
}

export function worktree(root, task, create = false) {
  root = realpathSync.native(root);
  assertProjectCheckout(root);
  const branch = 'swarm/' + task.id;
  const path = join(dirname(root),basename(root) + '.worktrees',task.id);
  const head = () => git(path,['rev-parse','HEAD']).trim();
  const metadata = meta(root,task.id);
  if (!existsSync(metadata)) {
    if (!create) throw new Error('No recorded worktree for ' + task.id);
    if (!clean(root)) throw new Error('Commit project changes before creating worktrees.');
    if (existsSync(path)) throw new Error('Worktree path exists; inspect it before continuing.');
    const base = git(root,['rev-parse','HEAD']).trim();
    const parent = dirname(path);
    mkdirSync(parent,{recursive:true});
    if (realpathSync.native(parent).toLowerCase() !== resolve(parent).toLowerCase()) throw new Error('Worktree parent resolves through a link.');
    git(root,['worktree','add','-b',branch,path,base]);
    mkdirSync(dirname(metadata),{recursive:true});
    writeFileSync(metadata,JSON.stringify({base,branch,owned:task.owned,agent:task.agent}),{flag:'wx'});
  }
  const saved = readJson(metadata);
  if (saved.branch !== branch || !/^[a-f0-9]{40,64}$/.test(saved.base) ||
      JSON.stringify(saved.owned) !== JSON.stringify(task.owned) || saved.agent !== task.agent) {
    throw new Error('Recorded task scope differs. Use a fresh task ID for the revised packet.');
  }
  if (!existsSync(path) || realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase() ||
      git(path,['branch','--show-current']).trim() !== branch ||
      gitDir(path,'--git-common-dir').toLowerCase() !== gitDir(root,'--git-common-dir').toLowerCase()) {
    throw new Error('Worktree identity check failed for ' + task.id);
  }
  return {branch,path,base:saved.base,head};
}

function statusEntries(path) {
  return git(path,['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=none'])
    .split('\0').filter(Boolean);
}

export function changed(path, base) {
  const committed = git(path,['diff','--name-only','-z','--no-renames',base,'HEAD','--']);
  const local = statusEntries(path).map(entry => entry.slice(3));
  return [...new Set([...committed.split('\0'),...local].filter(Boolean))];
}

export function validateDiff(task, wt) {
  const files = changed(wt.path,wt.base);
  if (!files.every(file => owns(task,file))) throw new Error('File ownership check failed for ' + task.id);
  const summary = git(wt.path,['diff','--summary',wt.base,'--']);
  const index = git(wt.path,['ls-files','--stage','-z']).split('\0');
  if (/^ (?:create mode|delete mode|mode change .+ =>) (?:120000|160000) /m.test(summary) ||
      index.some(item => /^(?:120000|160000) /.test(item)) ||
      files.some(file => {
        const path = join(wt.path,file);
        const info = lstatSync(path,{throwIfNoEntry:false});
        return info && (info.isSymbolicLink() ||
          realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase());
      })) {
    throw new Error('Symlinks and submodules are excluded from managed task changes.');
  }
  return files;
}

export function commit(root, task) {
  const wt = worktree(root,task);
  assertWorkerStopped(wt);
  const local = statusEntries(wt.path);
  if (!local.length) throw new Error('No uncommitted changes for ' + task.id);
  const files = new Set(validateDiff(task,wt));
  // The second status column reports unstaged changes. Paths already deleted
  // from the index (including rename sources) cannot be passed to git add.
  const unstaged = local.filter(entry => entry[1] !== ' ').map(entry => entry.slice(3));
  if (!unstaged.every(file => files.has(file))) throw new Error('Worktree changed during validation.');
  if (unstaged.length) {
    git(wt.path,['--literal-pathspecs','add','-A','--pathspec-from-file=-','--pathspec-file-nul'],
      {input:unstaged.join('\0') + '\0'});
  }
  validateDiff(task,wt);
  git(wt.path,['commit','-m','Implement ' + task.id]);
  return wt.head();
}

export async function integrate(root, entries, check) {
  assertProjectCheckout(root);
  const branches = entries.map(task => {
    if (readOnly.has(task.agent)) throw new Error('Read-only tasks have no implementation branch to merge.');
    const wt = worktree(root,task);
    assertWorkerStopped(wt);
    if (!clean(wt.path)) throw new Error('Commit and review ' + task.id + ' before integrating.');
    const tip = wt.head();
    if (tip === wt.base) throw new Error('No committed changes for ' + task.id);
    git(wt.path,['merge-base','--is-ancestor',wt.base,tip]);
    validateDiff(task,wt);
    return {...wt,tip};
  });
  for (const wt of branches) {
    if (!clean(root)) throw new Error('Integration requires a clean main checkout.');
    if (git(root,['branch','--show-current']).trim() !== 'main') throw new Error('Integrate from main.');
    if (git(root,['merge-base',wt.base,'HEAD'],{accept:[0,1]}).trim() !== wt.base) {
      throw new Error('The base of ' + wt.branch + ' must be included in main before integration.');
    }
    assertWorkerStopped(wt);
    if (wt.head() !== wt.tip || !clean(wt.path)) throw new Error(wt.branch + ' changed during integration. Review it again.');
    try { git(root,['merge','--no-ff','-m','Merge ' + wt.branch,wt.tip]); }
    catch (error) {
      throw new Error(error.message + '\nIntegration stopped. Inspect git status. Resolve and commit the conflict, or inspect and run git merge --abort yourself.');
    }
    const passed = await check();
    if (!passed) throw new Error('Tests failed after merging ' + wt.branch + '. Integration stopped with the merge preserved.');
  }
}

export function pendingWorker(wt) {
  return existsSync(join(wt.path,'.swarm','opencode.original.json')) || existsSync(join(wt.path,'.swarm','codex.pending'));
}

function assertWorkerStopped(wt) {
  if (pendingWorker(wt)) throw new Error('Confirm the worker has exited and restore the OpenCode backup or clear the Codex pending marker.');
}

export function packet(root, task, wt, {managedOpenCode = false} = {}) {
  const contract = readFileSync(join(root,'ARCHITECTURE.md'),'utf8');
  const handoff = managedOpenCode ? '' : readFileSync(join(root,'AGENTS.md'),'utf8');
  if (contract.length > 7000 || handoff.length > 5000) throw new Error('Keep the architecture and project rules concise.');
  return [
    'Task ' + task.id + ' | role ' + task.agent,
    'Base commit: ' + wt.base,
    'Owned paths: ' + (task.owned.join(', ') || '(read only)'),
    'Use this worktree only. Do not commit. Return one short report: result, verified checks, remaining blockers.',
    managedOpenCode ? 'Follow the automatically loaded AGENTS.md. Use the contract below. Read only relevant files and avoid repeating identical reads. Report checks you actually ran. The launcher runs the acceptance tests.' : 'Project rules:\n' + handoff,
    'Architecture and contracts:\n' + contract,
    'Assignment and final response requirements:\n' + task.prompt
  ].join('\n\n');
}
