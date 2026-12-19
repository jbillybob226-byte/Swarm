import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { binary, command, git } from './process.mjs';
import { classify, eligibleRoutes, readOnly, usageLog } from './routes.mjs';
import { clean, packet, pendingWorker, validateDiff } from './worktree.mjs';
import { findKey, keyVariables, pauseKey, readVault, routeKeys, unlockKey, updateVault } from './keys.mjs';
import { quotaDeadline, refreshMeters, retryAfterMs, routeAvailability } from './quota.mjs';

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function eventFrom(line) {
  try { return JSON.parse(line); } catch { return null; }
}

const eventStatus = event => Number(event.error?.data?.statusCode ?? event.error?.statusCode ??
  event.error?.status ?? event.error?.response?.status ?? event.statusCode);
const errorMessage = event => JSON.stringify(event.error ?? event,
  (name,value)=>/^(?:headers|responseHeaders|requestHeaders)$/i.test(name) ? undefined : value);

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
      output.failureText += ' ' + errorMessage(event);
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

function scopedConfig(original, task, model, interaction) {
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
  if (interaction) {
    config.permissions.push({action:'question',resource:'*',effect:'allow'});
    if (interaction.planning) {
      config.agents = {...config.agents,'sprint-lead':{
        description:'Read-only Swarm technical lead',mode:'primary',steps:12,
        system:'You are the coordinator. Use question for product owner decisions. Follow the requested output schema. Do not implement or delegate.'
      }};
    }
  }
  if (task.probe) {
    config.agents = {...config.agents, 'connectivity-check': {
      description:'Checks access to the selected model', mode:'primary', steps:1,
      system:'Reply with exactly SWARM_READY.',
      permissions:[{action:'*',resource:'*',effect:'deny'}]
    }};
  }
  return JSON.stringify(config,null,2);
}

export function providerEnv(key,secret,profile) {
  const entries = Object.entries(process.env).filter(([key]) =>
    !/^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|OPENCODE_CONFIG(?:_DIR|_CONTENT)?|OPENCODE_DISABLE_PROJECT_CONFIG|OPENCODE_SERVER_.*)$/i.test(key));
  if (!key) return Object.fromEntries(entries);
  // Saved OpenCode connections take precedence over environment credentials.
  const env = Object.fromEntries(entries.filter(([name])=>
    !/^(?:OPENCODE_|OPENAI_|MISTRAL_|SWARM_|XDG_|CODEX_)|(?:_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS)$/i.test(name)));
  for (const part of ['DATA','CONFIG','CACHE','STATE']) env['XDG_'+part+'_HOME'] = join(profile,part);
  env[keyVariables.get(key.service)] = secret;
  return env;
}

export async function runOpenCode({ task, wt, model, prompt, timeout, probe = false, onQuota, key, interaction }) {
  const cwd = wt.path;
  const path = join(cwd,'opencode.json');
  const original = readFileSync(path);
  const exe = binary('opencode');
  // The launcher owns this temporary config. Restore exact original bytes after each attempt.
  const backup = join(cwd,'.swarm','opencode.original.json');
  mkdirSync(join(cwd,'.swarm'),{recursive:true});
  writeFileSync(backup,original,{flag:'wx'});
  let result, profile;
  try {
    const config = scopedConfig(original,{...task,base:wt.base,probe,owned:probe ? [] : task.owned},model,interaction);
    if (key) {
      const settings = JSON.parse(config);
      const extraConfig = ['opencode.jsonc','.opencode/opencode.json','.opencode/opencode.jsonc']
        .some(file=>existsSync(join(cwd,file)));
      if (extraConfig || key.service !== model.split('/')[0] || settings.providers?.[key.service] || settings.provider?.[key.service]) {
        throw new Error('Stored keys require the matching built-in provider without project overrides.');
      }
      profile = mkdtempSync(join(tmpdir(),'swarm-profile-'));
    }
    const secret = key && unlockKey(key);
    writeFileSync(path,config);
    if (interaction) {
      const {nativeRun} = await import('./native.mjs');
      const ask = (form,active) => interaction.ask(secret ? JSON.parse(JSON.stringify(form).split(secret).join('[redacted]')) : form,active);
      result = await nativeRun({exe,cwd,env:providerEnv(key,secret,profile),prompt,model,timeout,
        agent:interaction.planning ? 'sprint-lead' : task.agent,signal:interaction.signal,ask,
        onStdoutLine:line=>{
          const event = eventFrom(line);
          if (event?.type === 'error' && classify({errorStatus:eventStatus(event),failureText:errorMessage(event)}) === 'quota') {
            onQuota?.(retryAfterMs(event.error));
          }
        }});
    } else result = await command(exe,['run','--standalone','--archived','--format','json',
      '--agent',probe ? 'connectivity-check' : task.agent,'--model',model,'--',prompt], cwd,{timeout,env:providerEnv(key,secret,profile),
      onStdoutLine: line => {
        const event = eventFrom(line);
        if (event?.type === 'error' && classify({errorStatus:eventStatus(event),failureText:errorMessage(event)}) === 'quota') {
          onQuota?.(retryAfterMs(event.error));
        }
      }});
    if (secret) {
      result.stdout = result.stdout.split(secret).join('[redacted]');
      result.stderr = result.stderr.split(secret).join('[redacted]');
    }
    const parsed = parseRun(result);
    if (secret) parsed.final = parsed.final.split(secret).join('[redacted]');
    return parsed;
  } finally {
    if (!result || result.exited) {
      writeFileSync(path,original);
      rmSync(backup);
      if (profile) rmSync(profile,{recursive:true,force:true,maxRetries:3});
    }
  }
}

const cooldownFile = root => join(root,'.swarm','cooldowns.json');
function readCooldowns(root) {
  const path = cooldownFile(root);
  return existsSync(path) ? JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')) : {};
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
  allowPlus = false, interaction
} = {}) {
  const chain = eligibleRoutes(root,task,config,{exact,allowPlus})
    .filter(route=>!interaction || keyVariables.has(route.model.split('/')[0]));
  const startHead = wt.head();
  if (pendingWorker(wt)) return {outcomes:[],final:'',status:'exit-unverified'};
  const startedDirty = !clean(wt.path);
  if (startedDirty && !interaction?.rework) return {outcomes:[],final:'',status:'worktree-has-changes'};
  if (startedDirty) validateDiff(task,wt);
  const outcomes = [];
  let pausedUntil;
  const remember = until => {
    if (Number.isFinite(until)) pausedUntil = Math.min(pausedUntil ?? Infinity,until);
  };
  if (drive === defaultDrive) await refreshMeters({
    go:chain.some(route=>route.model.startsWith('opencode-go/')),
    chatgpt:!interaction && config.sharedCodexQuota && chain.some(route=>route.entitlement === 'chatgpt')
  });
  // Freeze the order, but check availability immediately before each launch:
  // another worker or project can pause or remove a key during an attempt.
  const vault = readVault();
  const candidates = chain.flatMap(route=>routeKeys(route,vault).map(key=>({route,id:key?.id})));
  for (const {route,id} of candidates) {
    if (interaction?.signal?.aborted) return {outcomes,final:'',status:'interrupted'};
    const {model,entitlement} = route;
    const provider = model.split('/')[0];
    const candidate = routeAvailability(route,config,cooldowns).find(row=>row.key?.id === id);
    if (!candidate) continue;
    const {key,until} = candidate;
    if (until > now()) { remember(until); continue; }
    let deadline, storeError;
    const pause = (delay = 0) => {
      deadline = Math.max(deadline || 0,quotaDeadline(config,route,key,delay,now()));
      // This can be a stream callback. Propagate persistence failures after the worker exits.
      try {
        if (key) pauseKey(key,'quota',deadline,delay ? deadline : now()+config.cooldownSeconds*1000);
        else {
          const estimated = route.entitlement === 'chatgpt' && !delay;
          const retryFloor = estimated ? now()+config.cooldownSeconds*1000 : deadline;
          if (estimated) {
            cooldowns.openaiEstimate = {until:deadline,retryFloor};
          }
          cooldowns[provider] = Math.max(cooldowns[provider] || 0,retryFloor);
          writeFileSync(cooldownFile(root),JSON.stringify(cooldowns,null,2) + '\n');
        }
      } catch (error) { storeError = error; }
    };
    const result = await drive({task,wt,model,key,prompt:probe ? 'Reply with exactly SWARM_READY.' :
      packet(root,task,wt,{managedOpenCode:!model.startsWith('antigravity/')})+(interaction?.context?.() || ''),
      timeout:config.timeoutSeconds*1000,probe,onQuota:pause,interaction});
    if (!deadline && classify(result) === 'quota') pause(result.retryAfterMs);
    if (storeError) throw storeError;
    if (deadline) remember(deadline);
    let denied = false;
    if (result.exited) {
      try { validateDiff(task,wt); } catch { denied = true; }
      denied ||= startHead !== wt.head();
    }
    const status = result.exited ? classify({...result,denied}) : 'exit-unverified';
    if (key && ['auth','billing'].includes(status)) pauseKey(key,status);
    let outcome = {task:task.id,agent:task.agent,model,entitlement,keyLabel:key?.label,status,ms:result.ms,
      input:result.tokenReports ? result.tokens.input : null,output:result.tokenReports ? result.tokens.output : null,
      cacheRead:result.tokenReports ? result.tokens.cacheRead : null,cacheWrite:result.tokenReports ? result.tokens.cacheWrite : null,
      catalogCost:result.costReports ? result.cost : null,usageMayBePartial:!result.finished,
      tools:result.tools,toolErrors:result.toolErrors,permissionDenials:result.permissionDenials,steps:result.steps,
      repeatedReads:result.repeatedReads};
    if (status === 'ok' && probe && result.final.trim() !== 'SWARM_READY') outcome = {...outcome,status:'probe-mismatch'};
    usageLog(root,outcome);
    outcomes.push(outcome);
    if (!result.exited) return {outcomes,final:'',status:'exit-unverified',pausedUntil:deadline};
    if (outcome.status === 'ok') return {outcomes,final:result.final};
    if (!clean(wt.path) || wt.head() !== startHead) return {outcomes,final:'',
      status:deadline ? 'quota-with-changes' : status,pausedUntil:deadline};
    if (!['quota','auth','unavailable','billing'].includes(status) || startedDirty || result.editAttempted || startHead !== wt.base) break;
  }
  return {outcomes,final:'',status:outcomes.at(-1)?.status ??
    (pausedUntil ? 'cooldown' : chain.length ? 'no-usable-key' : 'no-confirmed-route'),pausedUntil};
}

// Explicit probes use a disposable, tool-denied directory, never a user's worktree.
export async function probeKeys(root,config,route,{drive = defaultDrive,now = Date.now} = {}) {
  const keys = routeKeys(route).filter(Boolean);
  if (!keys.length) throw new Error('This probe requires a stored key for the selected API route.');
  for (const row of keys) {
    const key = findKey(readVault(),row);
    const started = now();
    if (!key || key.disabled || key.retryFloor > started || key.meter?.until > started) continue;
    const path = mkdtempSync(join(tmpdir(),'swarm-key-probe-'));
    let result;
    try {
      writeFileSync(join(path,'opencode.json'),JSON.stringify({share:'disabled',snapshots:false,
        permissions:[{action:'*',resource:'*',effect:'deny'}],
        policies:['plugin.use','mcp.use','skill.use'].map(action=>({action,resource:'*',effect:'deny'}))}));
      result = await drive({key,task:{agent:'coordinator',owned:[]},wt:{path},model:route.model,
        probe:true,prompt:'Reply with exactly SWARM_READY.',timeout:Math.min(config.timeoutSeconds,60)*1000});
    } finally {
      if (!result || result.exited) rmSync(path,{recursive:true,force:true,maxRetries:3});
    }
    if (!result.exited) throw new Error('Probe exit unverified. Inspect '+path+' before retrying.');
    let status = classify(result);
    if (status === 'ok' && result.final.trim() !== 'SWARM_READY') status = 'probe-mismatch';
    if (status === 'quota') {
      const until = quotaDeadline(config,route,key,result.retryAfterMs,now());
      pauseKey(key,status,until,result.retryAfterMs ? until : now()+config.cooldownSeconds*1000);
    } else if (status === 'auth' || status === 'billing') pauseKey(key,status);
    updateVault(vault=>{
      const current = findKey(vault,key);
      if (!current) return;
      current.lastProbe = {checkedAt:started,model:route.model,status};
      if (status === 'ok' && current.until === key.until && !(current.retryFloor > started)) {
        delete current.until;
        delete current.retryFloor;
      }
    });
    usageLog(root,{task:'key-probe',model:route.model,keyLabel:key.label,status,ms:result.ms,
      input:result.tokens?.input,output:result.tokens?.output,catalogCost:result.costReports ? result.cost : null});
  }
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
  await refreshMeters({go:false,chatgpt:true});
  const reset = readVault().codex?.until;
  if (reset > Date.now()) return {status:'cooldown',final:'',pausedUntil:reset};
  const input = packet(root,task,wt);
  const marker = join(wt.path,'.swarm','codex.pending');
  mkdirSync(join(wt.path,'.swarm'),{recursive:true});
  writeFileSync(marker,String(process.pid),{flag:'wx'});
  const windowsSandbox = process.platform === 'win32' ? ['-c','windows.sandbox="unelevated"'] : [];
  const result = await command(exe,['-a','never',...windowsSandbox,'exec','--ignore-user-config','--ephemeral',
    '--sandbox',task.owned.length ? 'workspace-write' : 'read-only',
    '--json','--color','never','-'],wt.path,{input,timeout:240000,env:providerEnv()});
  if (result.exited) rmSync(marker);
  let denied = false;
  if (result.exited) {
    try { validateDiff(task,wt); } catch { denied = true; }
    denied ||= head !== wt.head();
  }
  let final = '', usage, toolCalls = 0, toolErrors = 0, failed = false, failureText = result.stderr;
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
    if (event.type === 'turn.failed' || event.type === 'error') {
      failed = true;
      failureText += ' ' + errorMessage(event);
    }
  }
  const status = !result.exited ? 'exit-unverified' : classify({...result,failed,failureText,final,denied});
  usageLog(root,{task:task.id,agent:task.agent,model:'codex/default',entitlement:'chatgpt',status,ms:result.ms,
    input:usage?.input_tokens ?? null,output:usage?.output_tokens ?? null,cacheRead:usage?.cached_input_tokens ?? null,
    tools:toolCalls,toolErrors});
  if (status === 'quota') {
    await refreshMeters({go:false,chatgpt:true,force:true});
    const meter = readVault().codex;
    if (meter?.until > Date.now()) return {status,final:'',pausedUntil:meter.until};
  }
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
