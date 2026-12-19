import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const roles = ['coordinator','backend','frontend','test-engineer','debugger','code-reviewer','researcher'];
export const readOnly = new Set(['coordinator','code-reviewer','researcher']);
const plusRoles = new Set(['coordinator','debugger','code-reviewer']);
const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
export { readJson };

export function routes(root) {
  const config = readJson(join(root,'routes.json'));
  for (const [key,min,max] of [['maxConcurrent',1,3],['timeoutSeconds',20,900],['cooldownSeconds',30,3600]]) {
    if (!Number.isInteger(config[key]) || config[key]<min || config[key]>max) throw new Error('Invalid ' + key);
  }
  const premium = /^openai\/gpt-[a-z0-9.-]+(?:#[a-z0-9-]+)?$/;
  const go = /^opencode-go\/[a-z0-9@/_.:-]+(?:#[a-z0-9-]+)?$/;
  if (config.sharedCodexQuota !== undefined && typeof config.sharedCodexQuota !== 'boolean') throw new Error('Invalid sharedCodexQuota');
  if (Object.keys(config.routes ?? {}).some(role=>!roles.includes(role))) throw new Error('Unknown route role.');
  const entitlements = new Map();
  const limited = /^(?:opencode|mistral)\/[a-z0-9@/_.:-]+$/;
  const google = /^google\/[a-z0-9@/_.:-]+(?:#[a-z0-9-]+)?$/;
  const antigravity = /^antigravity\/gemini-[a-z0-9.-]+$/;
  for (const role of roles) {
    const chain = config.routes?.[role];
    if (!Array.isArray(chain) || chain.length > 3) throw new Error('Invalid route list for ' + role);
    for (const route of chain) {
      const { model, entitlement } = route;
      if (typeof model !== 'string' || !((entitlement === 'chatgpt' && premium.test(model)) ||
        (entitlement === 'api-key' && (premium.test(model) || go.test(model))) ||
        (entitlement === 'confirmed-free' && (limited.test(model) || google.test(model))) ||
        (entitlement === 'google' && google.test(model)) ||
        (entitlement === 'antigravity' && antigravity.test(model)))) {
        throw new Error('Unsupported route or entitlement for ' + role);
      }
      if (entitlements.has(model) && entitlements.get(model) !== entitlement) throw new Error('Use one entitlement per model.');
      entitlements.set(model,entitlement);
    }
    if (new Set(chain.map(route => route.model.split('/')[0])).size !== chain.length) {
      throw new Error('Use distinct providers for fallbacks in ' + role);
    }
  }
  return config;
}

export function isConfirmed(root, route) {
  const path = join(root,'.swarm','entitlements.json');
  return existsSync(path) && readJson(path).some(item => item.model === route.model && item.entitlement === route.entitlement);
}

export function eligibleRoutes(root, task, config, {exact, allowPlus = false} = {}) {
  const chain = config.routes[task.agent];
  return chain.filter(route => (!exact || exact === route.model) && isConfirmed(root,route) &&
    (route.entitlement !== 'chatgpt' || allowPlus || (route === chain[0] && plusRoles.has(task.agent))));
}

export function confirm(root, route, enabled) {
  const path = join(root,'.swarm','entitlements.json');
  const other = existsSync(path) ? readJson(path).filter(item => item.model !== route.model) : [];
  if (enabled) other.push({model:route.model,entitlement:route.entitlement});
  writeFileSync(path, JSON.stringify(other,null,2) + '\n');
}

export function classify(result) {
  if (result.timedOut) return 'timeout';
  if (result.overflow) return 'output-limit';
  if (result.denied) return 'scope-violation';
  if (result.errorStatus === 401 || result.errorStatus === 403) return 'auth';
  if (result.errorStatus === 402) return 'billing';
  if (result.errorStatus === 429) return 'quota';
  if (result.spawnFailed || [500,502,503,504].includes(result.errorStatus)) return 'unavailable';
  const message = result.code === 0 && !result.failed && !result.errorStatus ? '' : result.failureText || '';
  if (/\binsufficient.quota\b|billing|payment.required|provider\.(?:model-)?budget-limit/i.test(message)) return 'billing';
  if (/unauthorized|forbidden|missing.*credential|not authenticated|provider\.auth|invalid.api.key/i.test(message)) return 'auth';
  if (/\b429\b|rate.limit|resource.exhausted|usage.limit|quota.exhausted|too many requests|provider\.(?:quota|(?:chatgpt(?:-workspace)?|free|go)-limit)/i.test(message)) return 'quota';
  if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|EACCES|model not found|unable to connect|service unavailable|provider\.(?:no-route|transport)/i.test(message)) return 'unavailable';
  if (result.errorStatus || result.failed || result.code !== 0) return 'error';
  return result.final?.trim() ? 'ok' : 'incomplete';
}

export function usageLog(root, entry) {
  appendFileSync(join(root,'.swarm','usage.jsonl'), JSON.stringify({time:new Date().toISOString(),...entry}) + '\n');
}

