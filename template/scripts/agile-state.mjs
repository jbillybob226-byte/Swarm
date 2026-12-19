import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson } from './routes.mjs';
import { separate, validateTasks } from './worktree.mjs';
import { isTestPath } from './increment.mjs';

export const statePath = root => join(root,'.swarm','agile','state.json');
export const modes = ['interactive','autonomous'];
export const checkpoints = ['minimal','normal','frequent'];
export const sizes = ['auto','small','medium','large'];
export function choice(value,allowed) {
  if (!allowed.includes(value)) throw new Error('Choose '+allowed.join(', ')+'.');
  return value;
}
export function note(value,max=1200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Expected text of 1 to '+max+' characters.');
  return value.trim();
}
const strings = values => {
  if (!Array.isArray(values) || values.length>24) throw new Error('Use up to 24 text entries.');
  return values.map(value=>note(value));
};
export function priority(value) {
  if (!Number.isInteger(value) || value<1 || value>9999) throw new Error('Priority must be 1–9999. Lowest goes first.');
  return value;
}

export function initialState({size='auto',mode='interactive',frequency='normal',goal}={}) {
  return {version:1,enabled:true,paused:false,mode:choice(mode,modes),frequency:choice(frequency,checkpoints),
    size:choice(size,sizes),requirements:[],architecture:[],backlog:[],decisions:[],defects:[],history:[],
    sprint:null,discovery:goal ? [note(goal,6000)] : [],nextActions:[],serial:0};
}

export function validateGraph(entries) {
  if (!entries.length) return;
  validateTasks(entries);
  const map = new Map(entries.map(row=>[row.id,row]));
  const visiting = new Set(), done = new Set();
  function walk(id) {
    if (done.has(id)) return;
    if (!map.has(id)) throw new Error('Unknown prerequisite '+id);
    if (visiting.has(id)) throw new Error('Dependency cycle at '+id);
    visiting.add(id);
    const row = map.get(id);
    if (row.next) throw new Error('Keep explicit handoffs in a separate, normal wave.');
    if (!Array.isArray(row.dependsOn) || new Set(row.dependsOn).size !== row.dependsOn.length) throw new Error('Invalid dependencies for '+id);
    for (const dep of row.dependsOn) walk(dep);
    visiting.delete(id);
    done.add(id);
  }
  for (const id of map.keys()) walk(id);
}

// Copy only the public task contract. A proposed backlog cannot supply approval,
// completion, custom executables, model overrides or saved worktree identifiers.
export function appendPlan(state,plan,goal) {
  if (!Array.isArray(plan?.tasks) || !plan.tasks.length || plan.tasks.length>40) throw new Error('Plan must contain 1–40 tasks.');
  const requirements = strings(plan.requirements ?? (goal ? [goal.slice(0,1200)] : []));
  const architecture = strings(plan.architecture ?? []);
  const added = plan.tasks.map((task,index)=>{
    if (task.next) throw new Error('Explicit handoffs stay in the normal Swarm workflow.');
    const acceptance = strings(task.acceptance ?? [task.prompt?.slice(0,1200)]);
    if (!acceptance.length) throw new Error('Include acceptance criteria.');
    const tests = strings(task.tests ?? []);
    if (!tests.every(isTestPath)) throw new Error('Use explicit project-relative Node test files.');
    return {id:task.id,agent:task.agent,prompt:task.prompt,owned:task.owned,
      priority:priority(task.priority ?? state.backlog.length+index+1),
      acceptance,tests,dependsOn:strings(task.dependsOn ?? []),complex:task.complex === true,
      requirements:strings(task.requirements ?? requirements.slice(0,3)),status:'backlog',
      feedback:[],checks:[],attempts:0,failures:0,revision:0};
  });
  validateGraph([...state.backlog,...added]);
  for (const row of added) separate([row]);
  state.requirements.push(...requirements);
  state.architecture.push(...architecture);
  state.backlog.push(...added);
  return added;
}

export const ordered = state => [...state.backlog].sort((a,b)=>a.priority-b.priority);
export function item(state,id) {
  const task = state.backlog.find(row=>row.id === id);
  if (!task) throw new Error('Unknown task ID.');
  return task;
}
export const missing = (state,row) => row.dependsOn.filter(id=>item(state,id).status !== 'done');
export function scopeConflict(a,b) {
  try { separate([a,b]); return false; } catch { return true; }
}
export function startSprint(state) {
  const eligible = new Map();
  function included(row) {
    if (!eligible.has(row.id)) eligible.set(row.id,row.status!=='deferred' && row.dependsOn.every(id=>included(item(state,id))));
    return eligible.get(row.id);
  }
  const remaining = ordered(state).filter(t=>t.status !== 'done' && included(t));
  if (!remaining.length) return;
  const size = state.size !== 'auto' ? state.size : remaining.length===1 && !remaining[0].complex ?
    'small' : remaining.length<=4 ? 'medium' : 'large';
  const ids = new Set();
  const cap = ({small:1,medium:3,large:6})[size];
  function include(row) {
    if (row.status === 'done' || ids.has(row.id) || ids.size >= cap) return;
    for (const id of row.dependsOn) include(item(state,id));
    if (ids.size < cap) ids.add(row.id);
  }
  for (const row of remaining) include(row);
  state.sprint = {number:state.history.length+1,size,ids:[...ids],approved:false,started:new Date().toISOString()};
}

export function loadState(root) {
  if (!existsSync(statePath(root))) throw new Error('Enable Agile with agile on first.');
  const state = readJson(statePath(root));
  if (state.version !== 1) throw new Error('Unsupported Agile state version.');
  validateGraph(state.backlog);
  return state;
}
export function saveState(root,state) {
  state.updated = new Date().toISOString();
  state.nextActions = [
    ...state.decisions.filter(d=>d.status==='pending').map(d=>'Answer '+d.id+' for '+d.task),
    ...state.discovery.map(()=> 'Plan feature'),
    ...ordered(state).filter(t=>t.status!=='done').map(t=>{
      const wait = missing(state,t);
      return t.id+' — '+(wait.length ? 'waiting on '+wait.join(', ') : t.status);
    })
  ];
  const path = statePath(root);
  mkdirSync(dirname(path),{recursive:true});
  const temp = path+'.'+process.pid+'.tmp';
  writeFileSync(temp,JSON.stringify(state,null,2)+'\n',{mode:0o600,flush:true});
  renameSync(temp,path);
}
export function describe(state,full=false) {
  const sprint = state.sprint;
  const rows = ordered(state).map(t=>{
    const waits = missing(state,t);
    const status = waits.length ? 'blocked by '+waits.join(', ') : t.status;
    const tag = sprint?.ids.includes(t.id) ? '*' : ' ';
    return tag+' '+t.priority+'  '+t.id+'  '+status+(t.reason ? ' — '+t.reason : '')+
      (full ? '\n    '+t.prompt+'\n    Accept when '+t.acceptance.join(' | ')+
        (t.feedback.length ? '\n    Latest change • '+t.feedback.at(-1) : '')+
        (t.checks.length ? '\n    '+t.checks.at(-1).summary : '') : '');
  });
  return [state.enabled ? state.paused ? 'Paused' : 'Enabled' : 'Disabled',
    state.mode+' / '+state.frequency, sprint ? 'Sprint '+sprint.number+' ('+sprint.size+', marked *)' : 'No active sprint',
    state.backlog.filter(t=>t.status==='done').length+'/'+rows.length+' integrated',
    ...(state.usage ? ['Model attempts '+state.usage.attempts+' • reported tokens in/out '+state.usage.input+'/'+state.usage.output+
      ' • attempts without counts '+state.usage.unmetered] : []),
    ...rows,...state.discovery.map(g=>'To plan — '+g.slice(0,120)),
    ...state.decisions.filter(d=>d.status==='pending').map(d=>d.id+' waiting — '+d.task+' • '+d.fields.map(f=>f.description).join(' / '))
  ].join('\n');
}
