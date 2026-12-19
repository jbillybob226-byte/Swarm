import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { manageKey, readVault } from './keys.mjs';
import { quotaReport, refreshMeters, routeAvailability } from './quota.mjs';
import { binary, command, git, isFile } from './process.mjs';
import { classify, confirm, eligibleRoutes, isConfirmed, routes } from './routes.mjs';
import { antigravity, attemptTask, codex, pool, probeKeys, sharedCooldowns, verifyBase } from './runner.mjs';
import { assertProjectCheckout, clean, commit, googleHandoff, initialize, inside, integrate, lock, packet, pendingWorker, projectRoot, separate, tasks, validateDiff, worktree } from './worktree.mjs';

const template = dirname(dirname(fileURLToPath(import.meta.url)));
const [action = 'help', ...args] = process.argv.slice(2);
const has = flag => args.includes(flag);
const selected = flag => {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  if (!args[at+1] || args[at+1].startsWith('--')) throw new Error('Missing value for ' + flag);
  return args[at+1];
};

function summary(record) { console.log(JSON.stringify(record)); }

function present(text) {
  let safe = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  for (const [key,value] of Object.entries(process.env)) {
    if (value?.length >= 8 && /KEY|TOKEN|SECRET|PASSWORD/i.test(key)) safe = safe.split(value).join('[redacted]');
  }
  safe = safe.replace(/\b(?:sk-(?:proj-)?|nvapi-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{14,}\b/g,'[redacted]');
  console.log(safe.slice(0,6000));
}

export async function check(root) {
  const hasPackage = isFile(join(root,'package.json'));
  const npmCli = join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  if (hasPackage && !isFile(npmCli)) {
    throw new Error('The Node installation needs npm to run this project test script.');
  }
  const testArgs = hasPackage ? [npmCli,'run','test'] : ['--test','--test-reporter=tap'];
  const result = await command(process.execPath,testArgs,root);
  const lines = result.stdout.split(/\r?\n/);
  const totals = lines.filter(line => /^# (tests|pass|fail|skipped|duration_ms)\s+[\d.]+$/.test(line));
  if (result.code !== 0 || result.timedOut || result.overflow) {
    for (const line of totals) console.log(line);
    console.log(result.timedOut ? 'Test command timed out.' : result.overflow ? 'Test command exceeded the output limit.' :
      'Test command failed. Run the project test command to inspect its output.');
    return false;
  }
  if (!hasPackage && !lines.some(line => /^# tests [1-9]/.test(line))) {
    console.log('No Node tests found. Add an acceptance test before integration.');
    return false;
  }
  for (const line of totals) console.log(line);
  console.log('Test command passed.');
  return true;
}

async function health(root) {
  let exe;
  try { exe = binary('opencode'); } catch (error) { summary({opencode:error.message}); }
  if (exe) {
    const probes = [['version',['--version']],['config',['debug','config','--standalone']],
      ['agents',['debug','agents','--standalone']],['auth',['auth','list','--standalone','--format','json']],
      ['models',['models','--standalone']]];
    await Promise.all(probes.map(async ([label,argv]) => {
      const result = await command(exe,argv,root,{timeout:18000});
      if (result.code !== 0 || result.timedOut || result.overflow) {
        summary({probe:label,status:classify({...result,failureText:result.stderr + ' ' + result.stdout})});
        return;
      }
      const info = {probe:label,status:'ok'};
      if (label === 'version') info.version = result.stdout.match(/\d+\.\d+\.\d+/)?.[0];
      if (label === 'models') {
        const wanted = new Set(Object.values(routes(root).routes).flat().map(route => route.model.split('#')[0]).filter(m => !m.startsWith('antigravity/')));
        info.configuredModelsListed = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => wanted.has(line));
      }
      if (label === 'agents') info.configuredAgents = Object.keys(routes(root).routes).filter(name =>
        new RegExp('(^|[^a-z0-9-])' + name + '([^a-z0-9-]|$)','i').test(result.stdout));
      summary(info);
    }));
  }
  try {
    const agyExe = binary('agy');
    const agyModels = await command(agyExe, ['models'], root, { timeout: 15000 });
    const wantedAgy = new Set(Object.values(routes(root).routes).flat().map(r => r.model).filter(m => m.startsWith('antigravity/')).map(m => m.replace(/^antigravity\//, '')));
    const listedAgy = agyModels.stdout.split(/\r?\n/).map(l => l.split(/\s+/)[0].trim()).filter(m => wantedAgy.has(m));
    summary({ probe: 'antigravity', status: agyModels.code === 0 ? 'ok' : 'unavailable', configuredModelsListed: listedAgy });
  } catch { summary({ probe: 'antigravity', status: 'unavailable' }); }
  try {
    const result = await command(binary('codex'),['login','status'],root,{timeout:12000});
    summary({probe:'codex-oauth',status:result.code === 0 && /Logged in using ChatGPT/i.test(result.stdout+result.stderr) ? 'confirmed' : 'unverified'});
  } catch { summary({probe:'codex-oauth',status:'unavailable'}); }
  await Promise.all(['chatgpt.com','opencode.ai','models.dev','api.deepseek.com','generativelanguage.googleapis.com'].map(async host => {
    try { await lookup(host); summary({dns:host,status:'ok'}); }
    catch (error) { summary({dns:host,status:error.code || 'failed'}); }
  }));
}

const psQuote = value => "'" + value.replaceAll("'","''") + "'";
const taskFileArg = file => file ? ' --tasks ' + psQuote(file) : '';
const modelArg = exact => exact ? ' --model ' + psQuote(exact) : '';

function showResult(task,result,wt,file,{temporary = false, allowPlus = false, exact} = {}) {
  for (const outcome of result.outcomes || []) summary(outcome);
  if (result.error) console.log(task.id + ': ' + result.error);
  if (result.final) present(result.final);
  else if (wt) {
    const recovery = temporary ? undefined : '.\\Swarm.ps1 recover --id ' + task.id +
      (allowPlus ? ' --use-chatgpt-quota' : '') + modelArg(exact) + taskFileArg(file);
    summary({task:task.id,worktree:wt.path,status:result.status ?? 'error',
      retryAfter:result.pausedUntil ? new Date(result.pausedUntil).toISOString() : undefined,recovery});
    console.log(temporary ? 'Inspect the reported worktree before retrying the original command.' :
      'From the main checkout, run ' + recovery);
  }
  return Boolean(result.final);
}

async function keysCommand() {
  const [verb = 'list'] = args;
  if (['add','remove','reset'].includes(verb)) return manageKey(args);
  if (verb === 'list') return summary(quotaReport());
  if (!['check','watch'].includes(verb)) throw new Error('Use keys add, remove, reset, list, check or watch.');
  const minutes = Number(selected('--interval-minutes') ?? 15);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('Use a check interval from 1 to 1440 minutes.');
  const model = selected('--probe');
  do {
    if (model) {
      const root = projectRoot();
      assertProjectCheckout(root);
      const config = routes(root);
      const route = Object.values(config.routes).flat().find(item=>item.model === model && isConfirmed(root,item));
      if (!route || route.entitlement === 'chatgpt') throw new Error('Select an exact confirmed API model for --probe.');
      await refreshMeters({go:model.startsWith('opencode-go/'),chatgpt:has('--chatgpt'),force:true});
      await probeKeys(root,config,route);
    } else await refreshMeters({chatgpt:has('--chatgpt'),force:true});
    summary(quotaReport());
    if (verb !== 'watch') return;
    await sleep(minutes*60000);
  } while (true);
}

async function main() {
  if (action === 'agile' && (!args.length || args[0]==='help')) {
    return (await import('./agile.mjs')).agile(undefined,args);
  }
  if (action === 'keys') return keysCommand();
  if (action === 'help') {
    console.log('Commands: agile, keys, health, connect, confirm, revoke, probe, run, recover, plan, review, prepare, handoff, codex, antigravity, gemini, commit, integrate, test, usage, benchmark, demo, prepare-exercise');
    console.log('keys add <opencode|opencode-go|mistral|openai> <label> --no-overage [--window-minutes 300] | remove/reset <service> <label> | list');
    console.log('keys check/watch [--chatgpt] [--interval-minutes 15] [--probe <confirmed-api-model> (uses live quota)]');
    return;
  }
  if (action === 'init') {
    if (args.length !== 1) throw new Error('Supply a new project path.');
    console.log(initialize(template,args[0]));
    return;
  }
  if (['demo','benchmark','prepare-exercise'].includes(action)) {
    const { exercise, benchmark, prepareExercise } = await import('../bench/benchmark.mjs');
    const destination = selected('--path');
    if (!destination) throw new Error('Pass --path with a new disposable project path.');
    if (action === 'demo') await exercise(template,destination);
    else if (action === 'prepare-exercise') console.log(prepareExercise(template,destination));
    else await benchmark(template,projectRoot(),destination,selected('--model'),has('--live'));
    return;
  }
  const root = projectRoot();
  assertProjectCheckout(root);
  if (action === 'agile') return (await import('./agile.mjs')).agile(root,args);
  if (action === 'health') return health(root);
  if (action === 'connect') {
    if (!['openai','opencode','mistral','google'].includes(args[0])) throw new Error('Use openai, opencode, mistral, or google.');
    const result = spawnSync(binary('opencode'),['auth','login',args[0]],{cwd:root,stdio:'inherit'});
    if (result.status !== 0) throw new Error('Provider sign-in did not complete.');
    return;
  }
  if (action === 'test') { process.exitCode = (await check(root)) ? 0 : 1; return; }
  if (action === 'usage') {
    const path = join(root,'.swarm','usage.jsonl');
    if (existsSync(path)) {
      for (const line of readFileSync(path,'utf8').split(/\r?\n/)) {
        if (line.trim()) summary(JSON.parse(line));
      }
    } else console.log('No metered runs recorded.');
    return;
  }
  const unlock = lock(root);
  try {
    const config = routes(root);
    if (action === 'confirm' || action === 'revoke') {
      const route = Object.values(config.routes).flat().find(item => item.model === args[0]);
      if (!route) throw new Error('Add the exact model and entitlement to routes.json first.');
      if (action === 'confirm' && !has('--no-overage')) {
        throw new Error('Check the selected authentication method, access terms, current model price and provider overages, then pass --no-overage.');
      }
      confirm(root,route,action === 'confirm');
      console.log(action + ' ' + route.model);
      return;
    }
    const file = selected('--tasks');
    const list = ['plan','review','probe'].includes(action) ? [] : tasks(root,file);
    const id = selected('--id') ?? (['prepare','handoff','commit','codex','antigravity','gemini','recover'].includes(action) ? args[0] : undefined);
    const one = list.find(task => task.id === id);
    if (id && !one) throw new Error('No task with that ID.');
    const selectedTasks = one ? [one] : list;
    if (action === 'prepare' || action === 'handoff') {
      if (!one) throw new Error('Supply a task ID.');
      const wt = worktree(root,one,true);
      if (action === 'prepare') return summary({task:one.id,branch:wt.branch,worktree:wt.path,base:wt.base});
      const path = join(root,'.swarm',one.id+'-handoff.md');
      writeFileSync(path,['Worktree: '+wt.path,'Branch: '+wt.branch,'Engine: '+(one.next || 'manual'),packet(root,one,wt)].join('\n\n'));
      console.log(path);
      return;
    }
    if (action === 'recover') {
      if (!one) throw new Error('Supply a task ID.');
      const wt = worktree(root,one);
      if (pendingWorker(wt)) {
        summary({task:one.id,worktree:wt.path,status:'exit-unverified',next:'Verify the worker has stopped. Restore the OpenCode backup or clear the Codex pending marker. See the Swarm user manual.'});
        process.exitCode = 1;
        return;
      }
      let changed;
      try { changed = validateDiff(one,wt); }
      catch {
        summary({task:one.id,worktree:wt.path,status:'scope-violation',next:'Inspect the worktree and correct ownership violations before committing.'});
        process.exitCode = 1;
        return;
      }
      const dirty = !clean(wt.path);
      const committed = !dirty && wt.head() !== wt.base;
      const base = {task:one.id,worktree:wt.path,changed};
      if (dirty || committed) {
        return summary({...base,status:dirty ? 'review-local-changes' : 'ready-for-integration',
          next:(dirty ? '.\\Swarm.ps1 commit ' : '.\\Swarm.ps1 integrate ') + one.id + taskFileArg(file)});
      }
      const cooldowns = sharedCooldowns(root);
      const allowPlus = has('--use-chatgpt-quota');
      if (one.next) {
        const next = googleHandoff(one.next) ? '.\\Swarm.ps1 antigravity ' + one.id :
          one.next === 'codex' ? '.\\Swarm.ps1 codex ' + one.id + ' --use-chatgpt-quota' :
          '.\\Swarm.ps1 handoff ' + one.id;
        return summary({...base,status:'ready-for-handoff',next:next + taskFileArg(file)});
      }
      const exact = selected('--model');
      const options = eligibleRoutes(root,one,config,{allowPlus,exact});
      const vault = readVault();
      const retryAt = Math.min(...options.flatMap(route=>routeAvailability(route,config,cooldowns,vault).map(row=>row.until)));
      summary({...base,status:!options.length ? 'no-confirmed-route' : !Number.isFinite(retryAt) ? 'no-usable-key' :
          retryAt > Date.now() ? 'cooldown' : 'ready-to-retry',
        retryAfter:Number.isFinite(retryAt) && retryAt > Date.now() ? new Date(retryAt).toISOString() : undefined,
        next:'.\\Swarm.ps1 run --id ' + one.id + ' --workers 1' + (allowPlus ? ' --use-chatgpt-quota' : '') + modelArg(exact) + taskFileArg(file)});
      return;
    }
    if (action === 'codex') {
      if (!one || !has('--use-chatgpt-quota')) throw new Error('Supply a task ID and --use-chatgpt-quota.');
      const wt = worktree(root,one,true);
      const result = await codex(root,one,wt);
      if (result.final) present(result.final);
      if (result.pausedUntil) summary({retryAfter:new Date(result.pausedUntil).toISOString()});
      console.log(result.status);
      process.exitCode = result.status === 'ok' ? 0 : 1;
      return;
    }
    if (action === 'antigravity' || action === 'gemini') {
      if (!one) throw new Error('Supply a task ID.');
      const wt = worktree(root,one,true);
      const result = await antigravity(root,one,wt,{model:selected('--model'),timeout:config.timeoutSeconds*1000});
      if (result.final) present(result.final);
      console.log(result.status);
      process.exitCode = result.status === 'ok' ? 0 : 1;
      return;
    }
    if (action === 'commit') {
      if (!one) throw new Error('Supply a task ID.');
      console.log(commit(root,one));
      return;
    }
    if (action === 'integrate') {
      const taskFlag = args.indexOf('--tasks');
      const ids = args.filter((arg,index) => !arg.startsWith('--') && (taskFlag < 0 || index !== taskFlag + 1));
      if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Supply unique, reviewed task IDs in merge order.');
      const entries = ids.map(value => {
        const task = list.find(item => item.id === value);
        if (!task) throw new Error('Task was not found: ' + value);
        return task;
      });
      await integrate(root,entries,() => check(root));
      return;
    }
    if (['plan','review','probe'].includes(action)) {
      if (!id && !selected('--id')) {
        const uid = Date.now().toString(36);
        const base = action === 'review' ? verifyBase(root,selected('--base') || 'HEAD^') : undefined;
        const brief = resolve(root,selected('--brief') || 'TASKS.md');
        if (action === 'plan' && (!inside(root,brief) || (existsSync(brief) && !inside(root,realpathSync.native(brief))))) {
          throw new Error('The brief must be inside the project.');
        }
        const task = {
          id: action+'-'+uid, owned: [], agent: action === 'review' ? 'code-reviewer' : 'coordinator',
          reviewBase: base,
          prompt: action === 'review' ? 'Inspect git diff --no-ext-diff '+base+' HEAD and relevant tests.' :
            action === 'plan' ? readFileSync(brief,'utf8').slice(0,8000) : ''
        };
        const exact = selected('--model');
        const allowPlus = has('--use-chatgpt-quota');
        if (action === 'probe' && !exact) throw new Error('Supply the exact confirmed model using --model.');
        if (action === 'probe') {
          task.agent = Object.keys(config.routes).find(agent => eligibleRoutes(root,{agent},config,{exact,allowPlus}).length);
          if (!task.agent) {
            const confirmed = Object.values(config.routes).flat().some(route => route.model === exact && isConfirmed(root,route));
            throw new Error(confirmed ? 'Pass --use-chatgpt-quota to probe this confirmed ChatGPT fallback.' :
              'Confirm that route before sending a probe.');
          }
        }
        const wt = worktree(root,task,true);
        const result = await attemptTask(root,task,wt,config,{exact,probe:action==='probe',allowPlus});
        process.exitCode = showResult(task,result,wt,undefined,{temporary:true}) ? 0 : 1;
        return;
      }
    }
    if (action !== 'run') throw new Error('Unknown command. Run help.');
    const workers = selected('--workers') ?? String(config.maxConcurrent);
    if (!/^[1-3]$/.test(workers)) throw new Error('--workers must be 1, 2, or 3.');
    const entries = selectedTasks.filter(task => !task.next || googleHandoff(task.next));
    if (!entries.length) throw new Error('No managed or Antigravity tasks in this wave.');
    separate(entries);
    const ready = entries.map(task => ({task,wt:worktree(root,task,true)}));
    const cooldowns = sharedCooldowns(root);
    // A mixed wave historically applies --model to explicit handoffs only.
    const exact = entries.some(task=>googleHandoff(task.next)) ? undefined : selected('--model');
    const results = await pool(ready,Number(workers),async ({task,wt}) => {
      if (googleHandoff(task.next)) {
        const res = await antigravity(root,task,wt,{model:selected('--model'),timeout:config.timeoutSeconds*1000});
        return {final:res.final,status:res.status,outcomes:[{task:task.id,agent:task.agent,model:'antigravity',status:res.status}]};
      }
      return attemptTask(root,task,wt,config,{cooldowns,exact,allowPlus:has('--use-chatgpt-quota')});
    });
    process.exitCode = results.map((result,index) => showResult(entries[index],result,ready[index].wt,file,
      {exact,allowPlus:has('--use-chatgpt-quota')})).every(Boolean) ? 0 : 1;
  } finally { unlock(); }
}

const isEntrypoint = process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
if (isEntrypoint) main().catch(error => { console.error(error.message); process.exitCode = 1; });
