import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { git } from './process.mjs';
import { readJson, readOnly, roles } from './routes.mjs';

export function initialize(template, target, fixture = false) {
  const root = resolve(target);
  if (existsSync(root)) throw new Error('Choose a new project directory.');
  const fromTemplate = relative(template,root);
  if (fromTemplate && !fromTemplate.startsWith('..') && !isAbsolute(fromTemplate)) {
    throw new Error('Create the project outside the template directory.');
  }
  let parent = dirname(root);
  while (!existsSync(parent)) parent = dirname(parent);
  if (git(parent,['rev-parse','--is-inside-work-tree'],{accept:[0,128]}).trim() === 'true') {
    throw new Error('Choose a path outside existing Git worktrees.');
  }
  cpSync(template,root,{recursive:true,errorOnExist:true,force:false,filter: source =>
    !['.git','.swarm','node_modules'].includes(basename(source))});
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

const reserved = /^(?:\.git(?:ignore|attributes|modules)?|\.swarm|\.opencode|\.claude|\.env(?:\..*)?|.*\.env(?:\..*)?|secrets|credentials\.json|auth\.json|\.npmrc|.*\.(?:pem|pfx|p12|key|jks|keystore)|opencode\.jsonc?|AGENTS\.md|TASKS\.md|ARCHITECTURE\.md|tasks\.json|routes\.json|Swarm\.ps1|scripts|bench)$/i;
const pathPart = /^[a-zA-Z0-9._@ -]+$/;
const idPattern = /^[a-z][a-z0-9-]{0,39}$/;
export const googleHandoff = next => typeof next === 'string' && /^(?:gemini|antigravity)$/i.test(next);

function managedPath(path) {
  if (typeof path !== 'string' || isAbsolute(path) || path.length > 180) return false;
  return path.split('/').every(part => part && part !== '.' && part !== '..' &&
    pathPart.test(part) && !reserved.test(part) && !/[ .]$/.test(part));
}

export function tasks(root, file = 'tasks.json') {
  const path = resolve(root,file);
  if (relative(root,path).startsWith('..') || isAbsolute(relative(root,path))) throw new Error('Task file must be inside the project.');
  const entries = readJson(path).tasks;
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('Task list is empty.');
  const ids = new Set();
  for (const task of entries) {
    if (!idPattern.test(task.id) || ids.has(task.id) || !roles.includes(task.agent) ||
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
  const root = resolve(git(process.cwd(),['rev-parse','--show-toplevel']).trim());
  if (!existsSync(join(root,'routes.json')) || !existsSync(join(root,'scripts','swarm.mjs'))) {
    throw new Error('Run this command inside an initialized hackathon project.');
  }
  return root;
}

function meta(root, id) { return join(root,'.swarm',id + '.json'); }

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
  const common = resolve(root,git(root,['rev-parse','--git-common-dir']).trim());
  const own = resolve(root,git(root,['rev-parse','--git-dir']).trim());
  if (common.toLowerCase() !== own.toLowerCase()) throw new Error('Use the main project checkout for this command.');
}

export function worktree(root, task, create = false) {
  assertProjectCheckout(root);
  const branch = 'swarm/' + task.id;
  const path = join(dirname(root),basename(root) + '.worktrees',task.id);
  const head = () => git(path,['rev-parse','HEAD']).trim();
  if (!existsSync(meta(root,task.id))) {
    if (!create) throw new Error('No recorded worktree for ' + task.id);
    if (!clean(root)) throw new Error('Commit project changes before creating worktrees.');
    if (existsSync(path)) throw new Error('Worktree path exists; inspect it before continuing.');
    const base = git(root,['rev-parse','HEAD']).trim();
    const parent = dirname(path);
    mkdirSync(parent,{recursive:true});
    if (realpathSync(parent).toLowerCase() !== resolve(parent).toLowerCase()) throw new Error('Worktree parent resolves through a link.');
    git(root,['worktree','add','-b',branch,path,base]);
    writeFileSync(meta(root,task.id),JSON.stringify({base,branch,owned:task.owned,agent:task.agent}),{flag:'wx'});
  }
  const saved = readJson(meta(root,task.id));
  if (saved.branch !== branch || !/^[a-f0-9]{40,64}$/.test(saved.base) ||
      JSON.stringify(saved.owned) !== JSON.stringify(task.owned) || saved.agent !== task.agent) {
    throw new Error('Recorded task scope differs. Use a fresh task ID for the revised packet.');
  }
  if (!existsSync(path) || realpathSync(path).toLowerCase() !== resolve(path).toLowerCase() ||
      git(path,['branch','--show-current']).trim() !== branch ||
      resolve(path,git(path,['rev-parse','--git-common-dir']).trim()).toLowerCase() !==
      resolve(root,git(root,['rev-parse','--git-common-dir']).trim()).toLowerCase()) {
    throw new Error('Worktree identity check failed for ' + task.id);
  }
  return {branch,path,base:saved.base,head};
}

export function changed(path, base) {
  const difference = git(path,['diff','--name-only','-z','--no-renames',base,'--']);
  const untracked = git(path,['ls-files','--others','--exclude-standard','-z']);
  return [...new Set((difference + untracked).split('\0').filter(Boolean))];
}

export function validateDiff(task, wt) {
  const files = changed(wt.path,wt.base);
  if (!files.every(file => owns(task,file))) throw new Error('File ownership check failed for ' + task.id);
  const summary = git(wt.path,['diff','--summary',wt.base,'--']);
  const index = git(wt.path,['ls-files','--stage','-z']).split('\0');
  if (/\b(?:120000|160000)\b/.test(summary) || index.some(item => /^(?:120000|160000) /.test(item)) ||
      files.some(file => {
        const path = join(wt.path,file);
        return existsSync(path) && (lstatSync(path).isSymbolicLink() ||
          realpathSync(path).toLowerCase() !== resolve(path).toLowerCase());
      })) {
    throw new Error('Symlinks and submodules are excluded from managed task changes.');
  }
  return files;
}

export function commit(root, task) {
  const wt = worktree(root,task);
  const files = validateDiff(task,wt);
  if (clean(wt.path)) throw new Error('No uncommitted changes for ' + task.id);
  if (!files.length) throw new Error('No task changes to stage.');
  git(wt.path,['--literal-pathspecs','add','-A','--',...files]);
  validateDiff(task,wt);
  git(wt.path,['commit','-m','Implement ' + task.id]);
  return wt.head();
}

export async function integrate(root, entries, check) {
  assertProjectCheckout(root);
  if (!clean(root)) throw new Error('Integration requires a clean main checkout.');
  if (git(root,['branch','--show-current']).trim() !== 'main') throw new Error('Integrate from main.');
  const branches = entries.map(task => {
    if (readOnly.has(task.agent)) throw new Error('Read-only tasks have no implementation branch to merge.');
    const wt = worktree(root,task);
    if (!clean(wt.path)) throw new Error('Commit and review ' + task.id + ' before integrating.');
    if (wt.head() === wt.base) throw new Error('No committed changes for ' + task.id);
    git(wt.path,['merge-base','--is-ancestor',wt.base,wt.head()]);
    validateDiff(task,wt);
    return wt;
  });
  for (const wt of branches) {
    try { git(root,['merge','--no-ff','--no-edit',wt.branch]); }
    catch (error) {
      throw new Error(error.message + '\nIntegration stopped. Inspect git status. Resolve and commit the conflict, or inspect and run git merge --abort yourself.');
    }
    const passed = await check();
    if (!passed) throw new Error('Tests failed after merging ' + wt.branch + '. Integration stopped with the merge preserved.');
  }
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
