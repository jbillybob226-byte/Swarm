import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { confirm, routes } from './routes.mjs';
import { inside, lock, tasks } from './worktree.mjs';
import { appendPlan, describe, initialState, loadState, saveState, statePath } from './agile-state.mjs';
import { safe } from './decisions.mjs';
import { Sprint } from './sprint.mjs';

const help = [
  'agile on [--goal "outcome" | --brief TASKS.md | --tasks tasks.json]',
  '         [--size auto|small|medium|large] [--mode interactive|autonomous]',
  '         [--checkpoints minimal|normal|frequent]',
  'agile run | resume [--workers 1..3] [--use-chatgpt-quota]',
  'agile status | backlog | off | pause | import <file> [--replace-goal] | defer ID',
  'agile priority ID N | change ID "feedback" | criteria ID "acceptance" | feature "goal" | architecture "decision" | retry ID',
  'agile mode interactive|autonomous | checkpoints minimal|normal|frequent',
  'agile astra <exact OpenAI Astra model> --no-overage | astra off',
  'During execution type /help. /stop saves pending work. Every local merge needs acceptance.'
].join('\n');

function options(args,allowed) {
  const result={};
  for (let i=0;i<args.length;i++) {
    const key=args[i];
    if (!allowed.includes(key)) throw new Error('Unexpected option. See agile help.');
    if (key==='--use-chatgpt-quota') result[key]=true;
    else {
      const value=args[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing '+key+' value.');
      result[key]=value;
    }
  }
  return result;
}

function setup(root,args) {
  if (existsSync(statePath(root))) {
    if (args.length) throw new Error('Existing backlog retained. Use agile feature, import, mode or checkpoints.');
    const state=loadState(root);
    state.enabled=true;
    return state;
  }
  const opts=options(args,['--goal','--brief','--tasks','--size','--mode','--checkpoints']);
  if (['--goal','--brief','--tasks'].filter(k=>opts[k]).length>1) throw new Error('Choose one plan source.');
  let goal=opts['--goal'];
  if (opts['--brief']) {
    const file=realpathSync.native(resolve(root,opts['--brief']));
    if (!inside(root,file)) throw new Error('Choose a project brief inside the checkout.');
    goal=readFileSync(file,'utf8').trim();
    if (!goal) throw new Error('The brief is empty.');
  }
  const state=initialState({goal:goal && safe(goal),size:opts['--size'],mode:opts['--mode'],frequency:opts['--checkpoints']});
  if (!goal) appendPlan(state,{tasks:tasks(root,opts['--tasks'])});
  return state;
}

async function terminal(root,state,args) {
  const opts=options(args,['--workers','--use-chatgpt-quota']);
  const engine=new Sprint(root,state,{allowPlus:!!opts['--use-chatgpt-quota'],
    workers:opts['--workers'] ? Number(opts['--workers']) : undefined});
  const lines=createInterface({input:process.stdin,output:process.stdout,terminal:!!process.stdin.isTTY});
  const stop=()=>{ if (!engine.stopper.signal.aborted) engine.control('stop'); };
  const input=line=>{
    const value=line.trim();
    if (!value) return;
    try {
      if (value.startsWith('/')) engine.control(safe(value));
      else if (engine.decisions.waiting.size>1) throw new Error('Multiple decisions are pending. Use /answer qN <answer> to select one.');
      else engine.decisions.answer(value);
    } catch (error) { console.error(safe(error.message)); }
  };
  lines.on('line',input);
  lines.on('SIGINT',stop);
  lines.on('close',stop);
  process.on('SIGINT',stop);
  try {
    if (!await engine.run()) {
      console.log('Work retained. Inspect agile status before resuming.');
      process.exitCode=1;
    }
  } finally {
    process.off('SIGINT',stop);
    lines.off('close',stop);
    lines.close();
    console.log(safe(describe(state)));
  }
}

export async function agile(root,[verb='help',...args]) {
  if (verb==='help') return console.log(help);
  if (['status','backlog'].includes(verb)) {
    if (!existsSync(statePath(root))) return console.log('Agile is off. Use agile on to initialize.');
    return console.log(safe(describe(loadState(root),verb==='backlog')));
  }
  const unlock=lock(root);
  try {
    const state=verb==='on' ? setup(root,args) : loadState(root);
    if (verb==='run' || verb==='resume') {
      if (!state.enabled) throw new Error('Enable Agile with agile on.');
      if (state.paused && verb!=='resume') throw new Error('Paused. Use agile resume.');
      state.paused=false;
      saveState(root,state);
      return await terminal(root,state,args);
    }
    if (verb==='off') state.enabled=false;
    else if (verb==='import') {
      if (args.length!==1 && !(args.length===2 && args[1]==='--replace-goal' && state.discovery.length)) {
        throw new Error('Supply a task file. --replace-goal requires a pending goal.');
      }
      appendPlan(state,{tasks:tasks(root,args[0])});
      if (args[1]==='--replace-goal') {
        state.discovery.shift();
        for (const d of state.decisions) if (d.task==='discovery-'+state.discoveryID && d.status==='pending') d.status='expired';
        delete state.discoveryID;
      }
    } else if (verb==='defer') {
      const row=state.backlog.find(t=>t.id===args[0]);
      if (!row || row.tip || ['done','integrating','running','waiting'].includes(row.status) || state.integrationFailure) {
        throw new Error('Only an inactive, uncommitted increment can be deferred. Resolve any pending integration first.');
      }
      row.status='deferred';
      delete row.retryAfter;
      state.sprint=null;
    } else if (verb==='astra') {
      if (args[0]==='off') delete state.astra;
      else {
        const model=args[0];
        if (!/^openai\/gpt-[a-z0-9.-]+-astra(?:#[a-z0-9-]+)?$/.test(model) || args[1]!=='--no-overage') {
          throw new Error('Verify access, allowance and no overage for the exact OpenAI Astra model first.');
        }
        if (Object.values(routes(root).routes).flat().some(r=>r.model===model && r.entitlement!=='chatgpt')) {
          throw new Error('Astra escalation requires an independent ChatGPT entitlement.');
        }
        state.astra={model,entitlement:'chatgpt'};
        confirm(root,state.astra,true);
      }
    } else if (verb!=='on') {
      if (!['mode','checkpoints','priority','feature','architecture','retry','change','criteria','pause'].includes(verb)) throw new Error(help);
      new Sprint(root,state).control(safe([verb,...args].join(' ')));
    }
    saveState(root,state);
    console.log(safe(describe(state)));
  } finally { unlock(); }
}
