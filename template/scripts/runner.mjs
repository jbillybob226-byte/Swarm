import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { binary, command, git } from './process.mjs';
import { classify, eligibleRoutes, readOnly, usageLog } from './routes.mjs';
import { clean, packet, pendingWorker, validateDiff } from './worktree.mjs';

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function retryAfterMs(error) {
  const headers = error?.data?.responseHeaders ?? error?.responseHeaders ?? {};
  const header = Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string' && typeof value !== 'number') return 0;
  return numeric(Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now());
}

function eventFrom(line) {
  try { return JSON.parse(line); } catch { return null; }
}

const eventStatus = event => Number(event.error?.data?.statusCode ?? event.error?.statusCode ?? event.statusCode);

export function parseRun(result) {
  const output = { ...result, failureText:result.stderr, tokens:{input:0,output:0,cacheRead:0,cacheWrite:0},
    cost:0, tokenReports:0, costReports:0, tools:0, toolErrors:0, permissionDenials:0, editAttempted:false, repeatedReads:0,
    steps:0, final:'', finished:false };
  const reads = new Set();
  for (const line of result.stdout.split(/\r?\n/)) {
    const event = eventFrom(line);
    if (!event || typeof event !== 'object') continue;
    const part = event.part || {};
    if (event.type === 'text' && typeof (part.text ?? event.text) === 'string') {
      output.final += part.text ?? event.text;
    }
    if (event.type === 'error') {
      output.failed = true;
      output.failureText += ' ' + JSON.stringify(event.error ?? event);
      output.errorStatus = eventStatus(event) || output.errorStatus;
      output.retryAfterMs = Math.max(output.retryAfterMs || 0,retryAfterMs(event.error));
    }
    if (event.type === 'tool_use') {
      output.tools++;
      if (['edit','write','patch','apply_patch'].includes(part.tool)) output.editAttempted = true;
      const {path,filePath,offset,limit} = part.state?.input ?? {};
      if (part.tool === 'read' && part.state?.status === 'completed' && typeof (path ?? filePath) === 'string') {
        const key = JSON.stringify([(path ?? filePath).replaceAll('\\','/'),offset ?? 1,limit ?? null]);
        if (reads.has(key)) output.repeatedReads++;
        reads.add(key);
      }
      if (part.state?.status === 'error') {
        output.toolErrors++;
        if (/permission|denied|rejected|blocked/i.test(part.state.error ?? '')) output.permissionDenials++;
      }
    }
    if (event.type !== 'step_finish') continue;
    output.steps++;
    output.finished = part.reason === 'stop' || part.reason === 'end_turn' || part.reason === 'completed';
    const tokens = part.tokens || event.tokens;
    const cost = part.cost ?? event.cost;
    if (tokens && typeof tokens === 'object') {
      output.tokenReports++;
      output.tokens.input += numeric(tokens.input);
      output.tokens.output += numeric(tokens.output);
      output.tokens.cacheRead += numeric(tokens.cache?.read);
      output.tokens.cacheWrite += numeric(tokens.cache?.write);
    }
    if (typeof cost === 'number') { output.costReports++; output.cost += numeric(cost); }
  }
  return output;
}

function scopedConfig(original, task, model) {
  const config = JSON.parse(original.toString('utf8').replace(/^\uFEFF/,''));
  const provider = model.split('/')[0];
  const base = config.permissions || [];
  const inspection = ['read','glob','grep'].map(action => ({action,resource:'*',effect:'allow'}));
  const edits = task.owned.flatMap(path => [path,path+'/**'].map(resource => ({action:'edit', resource, effect:'allow'})));
  const protectedEdits = base.filter(rule => rule.action === 'read' && rule.effect === 'deny')
    .map(rule => ({...rule,action:'edit'}));
  const checks = ['git status --short','git diff --stat'];
  if (task.agent === 'code-reviewer') checks.push('git diff --no-ext-diff '+(task.reviewBase || task.base)+' HEAD');
  config.automations = false;
  config.tool_output = {...config.tool_output,max_lines:250,max_bytes:16384};
  config.policies = [
    ...(config.policies || []),
    {action:'experimental.permission.save',resource:'*',effect:'deny'},
    {action:'tool.use',resource:'subagent:*',effect:'deny'},
    {action:'provider.use',resource:'*',effect:'deny'},
    {action:'provider.use',resource:provider,effect:'allow'}
  ];
  config.model = model;
  config.permissions = [
    ...inspection,
    ...base,
    {action:'execute',resource:'*',effect:'deny'},
    ...edits,
    ...protectedEdits,
    ...checks.map(resource => ({action:'shell',resource,effect:'allow'}))
  ];
  if (task.probe) {
    config.agents = {...config.agents, 'connectivity-check': {
      description:'Checks access to the selected model', mode:'primary', steps:1,
      system:'Reply with exactly SWARM_READY.',
      permissions:[{action:'*',resource:'*',effect:'deny'}]
    }};
  }
  return JSON.stringify(config,null,2);
}

function providerEnv() {
  const entries = Object.entries(process.env).filter(([key]) =>
    !/^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|OPENCODE_CONFIG(?:_DIR|_CONTENT)?|OPENCODE_DISABLE_PROJECT_CONFIG|OPENCODE_SERVER_.*)$/i.test(key));
  return Object.fromEntries(entries);
}

export async function runOpenCode({ task, wt, model, prompt, timeout, probe = false, onQuota }) {
  const cwd = wt.path;
  const path = join(cwd,'opencode.json');
  const original = readFileSync(path);
  const exe = binary('opencode');
  // The launcher owns this temporary config. Restore exact original bytes after each attempt.
  const backup = join(cwd,'.swarm','opencode.original.json');
  mkdirSync(join(cwd,'.swarm'),{recursive:true});
  writeFileSync(backup,original,{flag:'wx'});
  let result;
  try {
    writeFileSync(path,scopedConfig(original,{...task,base:wt.base,probe,owned:probe ? [] : task.owned},model));
    result = await command(exe,['run','--standalone','--archived','--format','json',
      '--agent',probe ? 'connectivity-check' : task.agent,'--model',model,'--',prompt], cwd,{timeout,env:providerEnv(),
      onStdoutLine: line => {
        const event = eventFrom(line);
        if (event?.type === 'error' && classify({errorStatus:eventStatus(event),failureText:JSON.stringify(event.error)}) === 'quota') {
          onQuota?.(retryAfterMs(event.error));
        }
      }});
    return parseRun(result);
  } finally {
    if (!result || result.exited) {
      writeFileSync(path,original);
      rmSync(backup);
    }
  }
}

const cooldownFile = root => join(root,'.swarm','cooldowns.json');
function readCooldowns(root) {
  const path = cooldownFile(root);
  return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : {};
}

export function parseAntigravity(result) {
  const stdout = result.stdout.trim();
  const isReport = data => data && typeof data === 'object' && ('response' in data || 'status' in data);
  const whole = eventFrom(stdout);
  const data = isReport(whole) ? whole : stdout.split(/\r?\n/).reverse().map(eventFrom).find(isReport);
  const usage = data?.usage ?? {};
  const hasUsage = typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number';
  const ok = result.code === 0 && !result.timedOut && !result.overflow && (!data || data.status === 'SUCCESS');
  const final = typeof data?.response === 'string' ? data.response : (ok ? result.stdout : '');
  const failureText = [result.stderr, data?.error ? JSON.stringify(data.error) : '', !ok ? result.stdout : ''].filter(Boolean).join(' ');
  return {
    ...result,
    failed: !ok,
    failureText,
    tokens: {
      input: numeric(usage.input_tokens),
      output: numeric(usage.output_tokens),
      cacheRead: numeric(usage.cache_read_tokens),
      cacheWrite: 0
    },
    cost: 0,
    tokenReports: hasUsage ? 1 : 0,
    costReports: 0,
    tools: numeric(data?.num_turns),
    toolErrors: 0,
    permissionDenials: 0,
    editAttempted: false,
    repeatedReads: 0,
    steps: numeric(data?.num_turns),
    final,
    finished: ok
  };
}

export function defaultAntigravityModel(task) {
  return readOnly.has(task.agent) && task.agent === 'researcher'
    ? 'antigravity/gemini-4-hydrogen-low'
    : 'antigravity/gemini-4-hydrogen-medium';
}

export async function runAntigravity({ task, wt, model, prompt, timeout, probe = false, onQuota }) {
  const exe = binary('agy');
  const agyModel = (model || defaultAntigravityModel(task)).replace(/^antigravity\//, '');
  const isReadOnly = probe || readOnly.has(task.agent) || task.owned.length === 0;
  const args = [
    '--output-format', 'json',
    '--model', agyModel,
    '--mode', isReadOnly ? 'plan' : 'accept-edits',
    ...(isReadOnly ? [] : ['--dangerously-skip-permissions']),
    '--sandbox',
    ...(probe ? ['--disable-slash-commands'] : []),
    '--print-timeout', Math.max(1, Math.ceil(timeout / 1000)) + 's',
    '-p', prompt
  ];
  const result = await command(exe, args, wt.path, { timeout, env: providerEnv() });
  const parsed = parseAntigravity(result);
  if (result.exited && !isReadOnly && !clean(wt.path)) parsed.editAttempted = true;
  if (classify(parsed) === 'quota') onQuota?.(0);
  return parsed;
}

async function defaultDrive(args) {
  try {
    return await (args.model.startsWith('antigravity/') ? runAntigravity(args) : runOpenCode(args));
  } catch (error) {
    if (error.code !== 'SWARM_TOOL_UNAVAILABLE') throw error;
    return parseRun({code:1,exited:true,spawnFailed:true,stdout:'',stderr:error.message,ms:0});
  }
}

export async function attemptTask(root, task, wt, config, {
  drive = defaultDrive, exact, probe = false, cooldowns = readCooldowns(root), now = Date.now,
  allowPlus = false
} = {}) {
  const chain = eligibleRoutes(root,task,config,{exact,allowPlus});
  const startHead = wt.head();
  if (pendingWorker(wt)) return {outcomes:[],final:'',status:'exit-unverified'};
  if (!clean(wt.path)) return {outcomes:[],final:'',status:'worktree-has-changes'};
  const outcomes = [];
  let pausedUntil;
  // A fallback is a new session and is only safe before any edits. Never retry the same provider here.
  for (const route of chain) {
    const {model,entitlement} = route;
    const provider = model.split('/')[0];
    if ((cooldowns[provider] ?? 0) > now()) {
      pausedUntil = Math.min(pausedUntil ?? Infinity,cooldowns[provider]);
      continue;
    }
    let sawQuota = false;
    const pause = (delay = 0) => {
      sawQuota = true;
      cooldowns[provider] = Math.max(cooldowns[provider] ?? 0,now() + Math.max(config.cooldownSeconds*1000,delay));
    };
    const result = await drive({task,wt,model,prompt:probe ? 'Reply with exactly SWARM_READY.' :
      packet(root,task,wt,{managedOpenCode:!model.startsWith('antigravity/')}),
      timeout:config.timeoutSeconds*1000,probe,onQuota:pause});
    if (!sawQuota && classify(result) === 'quota') pause(result.retryAfterMs);
    if (sawQuota) writeFileSync(cooldownFile(root),JSON.stringify(cooldowns,null,2) + '\n');
    let denied = false;
    if (result.exited) {
      try { validateDiff(task,wt); } catch { denied = true; }
      denied ||= startHead !== wt.head();
    }
    const status = result.exited ? classify({...result,denied}) : 'exit-unverified';
    let outcome = {task:task.id,agent:task.agent,model,entitlement,status,ms:result.ms,
      input:result.tokenReports ? result.tokens.input : null,output:result.tokenReports ? result.tokens.output : null,
      cacheRead:result.tokenReports ? result.tokens.cacheRead : null,cacheWrite:result.tokenReports ? result.tokens.cacheWrite : null,
      catalogCost:result.costReports ? result.cost : null,usageMayBePartial:!result.finished,
      tools:result.tools,toolErrors:result.toolErrors,permissionDenials:result.permissionDenials,steps:result.steps,
      repeatedReads:result.repeatedReads};
    if (status === 'ok' && probe && result.final.trim() !== 'SWARM_READY') outcome = {...outcome,status:'probe-mismatch'};
    usageLog(root,outcome);
    outcomes.push(outcome);
    if (!result.exited) return {outcomes,final:'',status:'exit-unverified',pausedUntil:cooldowns[provider]};
    if (outcome.status === 'ok') return {outcomes,final:result.final};
    if (!clean(wt.path) || wt.head() !== startHead) return {outcomes,final:'',
      status:sawQuota ? 'quota-with-changes' : status,pausedUntil:cooldowns[provider]};
    if (!['quota','auth','unavailable','billing'].includes(status) || result.editAttempted || startHead !== wt.base) break;
  }
  return {outcomes,final:'',status:outcomes.at(-1)?.status ?? (pausedUntil ? 'cooldown' : 'no-confirmed-route'),
    pausedUntil:pausedUntil ?? (outcomes.length ? cooldowns[outcomes.at(-1).model.split('/')[0]] : undefined)};
}

export async function pool(entries, count, handle) {
  const results = new Array(entries.length);
  let index = 0;
  await Promise.all(Array.from({length:Math.min(count,entries.length)},async () => {
    while (index < entries.length) {
      const current = index++;
      try { results[current] = await handle(entries[current]); }
      catch (error) { results[current] = {error:error.message}; }
    }
  }));
  return results;
}

export function sharedCooldowns(root) { return readCooldowns(root); }

export function reviewPrompt(base) {
  if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error('Use a resolved integration base commit.');
  return 'Review the integrated branch against ' + base + '. Read git diff and tests. Return findings with file and line.';
}

export async function codex(root, task, wt) {
  if (pendingWorker(wt)) return {status:'exit-unverified',final:''};
  if (!clean(wt.path)) throw new Error('Start with a clean worktree.');
  const head = wt.head();
  const exe = binary('codex');
  const auth = await command(exe,['login','status'],wt.path,{timeout:15000,env:providerEnv()});
  if (auth.code !== 0 || !/Logged in using ChatGPT/i.test(auth.stdout + auth.stderr)) {
    throw new Error('Codex CLI ChatGPT login is required.');
  }
  const windowsSandbox = process.platform === 'win32' ? ['-c','windows.sandbox="unelevated"'] : [];
  const result = await command(exe,['-a','never',...windowsSandbox,'exec','--ignore-user-config','--ephemeral',
    '--sandbox',task.owned.length ? 'workspace-write' : 'read-only',
    '--json','--color','never','-'],wt.path,{input:packet(root,task,wt),timeout:240000,env:providerEnv()});
  let denied = false;
  if (result.exited) {
    try { validateDiff(task,wt); } catch { denied = true; }
    denied ||= head !== wt.head();
  }
  let final = '', usage, toolCalls = 0, toolErrors = 0, failed = false;
  for (const line of result.stdout.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') final = event.item.text;
    if (event.type === 'item.completed' && event.item?.type === 'command_execution') {
      toolCalls++;
      if (event.item.exit_code !== 0) toolErrors++;
    }
    if (event.type === 'turn.completed') usage = event.usage;
    if (event.type === 'turn.failed' || event.type === 'error') failed = true;
  }
  const status = !result.exited ? 'exit-unverified' : classify({...result,failed,final,denied});
  usageLog(root,{task:task.id,agent:task.agent,model:'codex/default',entitlement:'chatgpt',status,ms:result.ms,
    input:usage?.input_tokens ?? null,output:usage?.output_tokens ?? null,cacheRead:usage?.cached_input_tokens ?? null,
    tools:toolCalls,toolErrors});
  return {status,final:status === 'ok' ? final : ''};
}

export async function antigravity(root, task, wt, { model, timeout = 240000 } = {}) {
  if (pendingWorker(wt)) return {status:'exit-unverified',final:''};
  if (!clean(wt.path)) throw new Error('Start with a clean worktree.');
  const head = wt.head();
  const chosen = model || defaultAntigravityModel(task);
  const result = await runAntigravity({ task, wt, model: chosen, prompt: packet(root, task, wt), timeout });
  let denied = false;
  if (result.exited) {
    try { validateDiff(task,wt); } catch { denied = true; }
    denied ||= head !== wt.head();
  }
  const status = !result.exited ? 'exit-unverified' : classify({...result,denied});
  usageLog(root, {
    task: task.id, agent: task.agent, model: chosen, entitlement: 'antigravity', status, ms: result.ms,
    input: result.tokenReports ? result.tokens.input : null,
    output: result.tokenReports ? result.tokens.output : null,
    cacheRead: result.tokenReports ? result.tokens.cacheRead : null,
    tools: result.tools, toolErrors: result.toolErrors
  });
  return { status, final: status === 'ok' ? result.final : '' };
}

export function verifyBase(root, ref) {
  return git(root,['rev-parse','--verify','--end-of-options',ref+'^{commit}']).trim();
}
