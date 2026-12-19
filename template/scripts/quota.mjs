import { findKey, readVault, routeKeys, unlockKey, updateVault } from './keys.mjs';

export const fiveHours = 300 * 60000;
const maxDelay = 366 * 86400000;
const validDelay = n => Number.isFinite(n) && n > 0 && n <= maxDelay ? n : 0;

export function retryAfterMs(error,now = Date.now()) {
  const headers = error?.data?.responseHeaders ?? error?.responseHeaders ?? error?.response?.headers ?? {};
  let delay = Math.max(validDelay(Number(error?.retryAfterMs)),validDelay(Number(error?.data?.retryAfterMs)));
  for (const [header,raw] of Object.entries(headers)) {
    const value = String(Array.isArray(raw) ? raw[0] : raw).trim();
    const name = header.toLowerCase();
    let ms;
    if (name === 'retry-after') ms = Number.isFinite(Number(value)) ? Number(value)*1000 : Date.parse(value)-now;
    else if (name === 'retry-after-ms') ms = Number(value);
    else if (/^(?:x-)?ratelimit-reset(?:-requests|-tokens)?$/.test(name)) {
      if (/^\d+$/.test(value)) {
        const n = Number(value);
        ms = n > 1e12 ? n-now : n > 1e9 ? n*1000-now : n*1000;
      } else if (/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(value)) {
        ms = 0;
        for (const [,n,unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) {
          ms += Number(n)*({ms:1,s:1000,m:60000,h:3600000,d:86400000})[unit];
        }
      } else ms = Date.parse(value)-now;
    }
    delay = Math.max(delay,validDelay(ms));
  }
  return delay;
}

export function quotaDeadline(config,route,key,delay,now) {
  const fallback = key ? key.windowMinutes*60000 : route.entitlement === 'chatgpt' ? fiveHours : 0;
  return now + Math.max(config.cooldownSeconds*1000,validDelay(delay) || fallback);
}

export function blockedUntil(key) {
  if (key.disabled) return Infinity;
  return Math.max(key.until || 0,key.meter?.until || 0);
}

export function routeAvailability(route,config,cooldowns,vault = readVault()) {
  const provider = route.model.split('/')[0];
  const shared = config.sharedCodexQuota && route.entitlement === 'chatgpt' ? vault.codex : null;
  const estimate = route.entitlement === 'chatgpt' ? cooldowns.openaiEstimate : null;
  const estimatedUntil = shared?.status === 'available' && shared.checkedAt >= estimate?.retryFloor ? 0 : estimate?.until;
  return routeKeys(route,vault).map(key=>({
    key, until:key ? blockedUntil(key) : Math.max(cooldowns[provider] || 0,shared?.until || 0,estimatedUntil || 0)
  }));
}

export function goWindows(data) {
  return ['rolling','weekly','monthly'].map(name=>{
    const row = data?.usage?.[name];
    const resetAt = Date.parse(row?.resetsAt);
    if (!['ok','rate-limited'].includes(row?.status) || !Number.isFinite(resetAt) ||
        !Number.isFinite(row.percent) || row.percent < 0 || row.percent > 100) throw new Error('Unknown Go usage format.');
    return {name,percent:row.percent,resetAt,limited:row.status === 'rate-limited'};
  });
}

async function readGoLimits(key) {
  const token = unlockKey(key);
  const response = await fetch('https://opencode.ai/inference/go/v1/usage',{
    redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+token}
  });
  if (!response.ok) throw new Error('Usage lookup failed.');
  return goWindows(await response.json());
}

// Never substitute token counts, a model listing, or a successful login for a quota reading.
// A failed poll preserves the last known reset. A fresh poll cannot undo a worker's Retry-After.
const pendingChecks = new Map();
export function refreshMeters(options = {}) {
  // A wave can launch three workers in the same tick. Share their in-flight reads.
  if (options.force || options.readGo || options.readCodex) return poll(options);
  const id = JSON.stringify([process.env.SWARM_KEYS_DIR,options.go ?? true,!!options.chatgpt]);
  if (!pendingChecks.has(id)) pendingChecks.set(id,poll(options).finally(()=>pendingChecks.delete(id)));
  return pendingChecks.get(id);
}

async function poll({go = true,chatgpt = false,force = false,
  readGo = readGoLimits,readCodex = async ()=>(await import('./codex-limits.mjs')).readCodexLimits(),now = Date.now} = {}) {
  if (!go && !chatgpt) return;
  const vault = readVault();
  const keys = go ? vault.keys.filter(key=>key.service === 'opencode-go' && !key.disabled) : [];
  if (chatgpt) keys.push(null);
  for (const key of keys) {
    const previous = key ? key.meter : vault.codex;
    const checkedAt = now();
    if (!force && previous && checkedAt - previous.checkedAt < 300000 &&
        !(previous.until > 0 && previous.until <= checkedAt)) continue;
    let meter;
    try {
      const windows = key ? await readGo(key) : await readCodex();
      const exhausted = windows.filter(row=>row.limited ?? row.percent >= 100);
      const until = Math.max(0,...exhausted.map(row=>row.resetAt > checkedAt ? row.resetAt : checkedAt+fiveHours));
      meter = {checkedAt,windows,until,status:until ? 'exhausted' : 'available'};
    } catch {
      meter = {checkedAt,until:0,status:'unknown'};
    }
    updateVault(latest=>{
      const target = key ? findKey(latest,key) : latest;
      const field = key ? 'meter' : 'codex';
      if (!target || target[field]?.checkedAt > checkedAt) return;
      if (meter.status === 'unknown' && target[field]?.until > checkedAt) meter.until = target[field].until;
      target[field] = meter;
      if (key && meter.status === 'available' && target.until === key.until && !(target.retryFloor > checkedAt)) {
        delete target.until;
        delete target.retryFloor;
      }
    });
  }
}

function meterReport(meter) {
  if (!meter) return {status:'unknown'};
  return {status:meter.status,checkedAt:new Date(meter.checkedAt).toISOString(),
    windows:meter.windows?.map(({name,minutes,percent,resetAt})=>({
      name,minutes,usedPercent:percent,remainingPercent:100-percent,
      resetAt:resetAt ? new Date(resetAt).toISOString() : undefined
    }))};
}

export function quotaReport(now = Date.now()) {
  const vault = readVault();
  const rows = vault.keys.map(key=>{
    const until = blockedUntil(key);
    const status = key.disabled || (until > now ? 'cooldown' : 'eligible');
    return {service:key.service,label:key.label,windowMinutes:key.windowMinutes,status,
      retryAfter:Number.isFinite(until) && until > now ? new Date(until).toISOString() : undefined,
      lastProbe:key.lastProbe && {...key.lastProbe,checkedAt:new Date(key.lastProbe.checkedAt).toISOString()},
      meter:meterReport(key.meter)};
  });
  if (vault.codex) rows.push({service:'codex',meter:meterReport(vault.codex)});
  return rows;
}
