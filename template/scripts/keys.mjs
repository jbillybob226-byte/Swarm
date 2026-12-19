import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const keyVariables = new Map([
  ['opencode','OPENCODE_API_KEY'], ['opencode-go','OPENCODE_API_KEY'],
  ['mistral','MISTRAL_API_KEY'], ['openai','OPENAI_API_KEY']
]);
const validLabel = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const helper = fileURLToPath(new URL('./protect.ps1',import.meta.url));

function directory() {
  const path = process.env.SWARM_KEYS_DIR ||
    (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'HackathonSwarm','keys'));
  if (!path || !isAbsolute(path)) throw new Error('A local, absolute Swarm key directory is required.');
  return path;
}

function dpapi(operation,input) {
  const exe = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const result = spawnSync(exe,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,operation],
    {input,encoding:'utf8',windowsHide:true,timeout:15000});
  if (result.status !== 0 || !result.stdout) throw new Error('Windows key protection failed. Use the original Windows account and PC.');
  return result.stdout;
}

const fingerprint = value => createHash('sha256').update(value).digest('hex');
export function unlockKey(key) {
  const value = dpapi('open',key.sealed);
  if (fingerprint(value) !== key.id) throw new Error('The stored API key could not be verified.');
  return value;
}

export function readVault() {
  const path = join(directory(),'vault.json');
  let vault;
  try { vault = JSON.parse(readFileSync(path,'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {version:1,keys:[]};
    throw new Error('Cannot read Swarm vault.json. Check the file and its permissions.');
  }
  if (vault?.version !== 1 || !Array.isArray(vault.keys) || vault.keys.some(key =>
    !keyVariables.has(key?.service) || typeof key.label !== 'string' || !validLabel.test(key.label) ||
    typeof key.id !== 'string' || !/^[a-f0-9]{64}$/.test(key.id) || typeof key.sealed !== 'string' ||
    !/^[a-f0-9]+$/i.test(key.sealed) || !validWindow(key.windowMinutes) ||
    [key.until,key.retryFloor,key.meter?.until].some(t=>t !== undefined && (!Number.isFinite(t) || t < 0 || t > 8.64e15)))) {
    throw new Error('Invalid Swarm key store. Refusing to use another login.');
  }
  return vault;
}

// All projects share this file. Keep critical sections synchronous and short:
// no credential prompts, external processes or network requests under the lock.
export function updateVault(change) {
  const dir = directory();
  mkdirSync(dir,{recursive:true,mode:0o700});
  const lock = join(dir,'vault.lock');
  const temp = join(dir,randomUUID()+'.tmp');
  const deadline = Date.now()+3000;
  for (;;) {
    try { writeFileSync(lock,String(process.pid),{flag:'wx'}); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('Key store busy. Check the process in vault.lock before clearing a stale lock.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
    }
  }
  try {
    const vault = readVault();
    change(vault);
    writeFileSync(temp,JSON.stringify(vault,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(temp,join(dir,'vault.json'));
  } finally {
    try { rmSync(temp,{force:true}); } finally { rmSync(lock); }
  }
}

const validWindow = value => Number.isInteger(value) && value >= 1 && value <= 44640;
export function manageKey([action,service,label,...flags]) {
  if (!keyVariables.has(service) || !validLabel.test(label || '')) {
    throw new Error('Use keys add/remove/reset <opencode|opencode-go|mistral|openai> <short-public-label>.');
  }
  let added;
  if (action === 'add') {
    if (!flags.includes('--no-overage')) throw new Error('Verify access and overage settings for this key, then pass --no-overage.');
    const index = flags.indexOf('--window-minutes');
    const windowMinutes = index < 0 ? 300 : Number(flags[index+1]);
    if (!validWindow(windowMinutes)) throw new Error('Use a window between 1 and 44640 minutes.');
    if (process.stdin.isTTY) throw new Error('Use .\\Swarm.ps1 for the hidden prompt or pipe one key with --stdin.');
    const input = readFileSync(0,'utf8').replace(/[\r\n]+$/,'');
    const value = flags.includes('--stdin') ? input : dpapi('open',input);
    if (!/^[!-~]{8,4096}$/.test(value) || value === label) {
      throw new Error('Provide one API key without spaces, separate from its public label.');
    }
    added = {service,label,windowMinutes,id:fingerprint(value),sealed:flags.includes('--stdin') ? dpapi('seal',value) : input};
  }
  updateVault(vault => {
    const index = vault.keys.findIndex(key=>key.service === service && key.label.toLowerCase() === label.toLowerCase());
    if (added) {
      if (index >= 0 || vault.keys.some(key=>key.service === service && key.id === added.id)) {
        throw new Error('Duplicate label or key for this service.');
      }
      vault.keys.push(added);
    } else {
      if (index < 0) throw new Error('No matching key.');
      if (action === 'remove') vault.keys.splice(index,1);
      else if (action === 'reset') {
        const {service,label,id,sealed,windowMinutes} = vault.keys[index];
        vault.keys[index] = {service,label,id,sealed,windowMinutes};
      } else throw new Error('Unknown key command.');
    }
  });
  console.log(JSON.stringify({action,service,label}));
}

export function routeKeys(route,vault = readVault()) {
  // OAuth login and API billing are distinct even for the same model name.
  if (route.entitlement === 'chatgpt') return [null];
  const service = route.model.split('/')[0];
  const keys = vault.keys.filter(key=>key.service === service);
  return keys.length || route.entitlement === 'api-key' ? keys : [null];
}

export function findKey(vault,key) {
  return vault.keys.find(row=>row.id === key.id && row.service === key.service);
}

export function pauseKey(key,reason,until,retryFloor = until) {
  updateVault(vault=>{
    const current = findKey(vault,key);
    if (!current) return;
    if (reason === 'auth' || reason === 'billing') current.disabled = reason;
    else {
      current.until = Math.max(current.until || 0,until);
      current.retryFloor = Math.max(current.retryFloor || 0,retryFloor);
    }
  });
}
