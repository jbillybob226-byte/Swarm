import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { aborted } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

// OpenCode 2.5.1's standalone transport. One authenticated loopback server per worker.
export async function nativeRun({exe,cwd,env,agent,model,prompt,timeout,ask,signal,onStdoutLine}) {
  const start = Date.now();
  const result = {code:1,stdout:'',stderr:'',exited:false,timedOut:false,overflow:false};
  if (signal?.aborted) return {...result,aborted:true,exited:true,ms:0};
  const password = randomBytes(32).toString('base64url');
  const headers = {authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64'),
    'content-type':'application/json'};
  const child = spawn(exe,['serve','--stdio','--hostname','127.0.0.1','--port','0'],
    {cwd,env:{...env,OPENCODE_PASSWORD:password},windowsHide:true,stdio:['pipe','pipe','ignore']});
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal,stop.signal]) : stop.signal;
  const closed = new Promise(resolve => {
    child.once('error',()=>{result.spawnFailed = !child.pid; stop.abort();});
    child.once('close',()=>{result.exited=true; stop.abort(); resolve();});
  });
  child.stdin.on('error',()=>stop.abort());
  child.stdout.on('error',()=>stop.abort());
  const tools = new Map();
  const interrupted = aborted(active,child);
  const ready = createInterface({input:child.stdout});
  ready.on('error',()=>stop.abort());
  let base, timer, deadline = start+timeout, bytes = 0, finished = false, leadText = '';
  function arm() {
    timer = setTimeout(()=>{result.timedOut=true; stop.abort();},deadline-Date.now());
  }
  function account(size) {
    if ((bytes += size) > 2_000_000) { result.overflow=true; stop.abort(); active.throwIfAborted(); }
  }
  function emit(type,part) {
    const line = JSON.stringify(type==='error' ? {type,error:part} : {type,part});
    result.stdout += line+'\n';
    onStdoutLine?.(line);
  }
  async function request(url,body,method='POST',abort=active) {
    const res = await fetch(url,{headers,body:JSON.stringify(body),method,signal:abort,redirect:'error'});
    if (!res.ok) { await res.body?.cancel(); throw new Error('OpenCode request failed.'); }
    const text = await res.text();
    return text ? JSON.parse(text).data : undefined;
  }
  try {
    arm();
    const [line] = await once(ready,'line',{signal:active});
    const {url} = JSON.parse(line);
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) throw new Error('Invalid local URL.');
    ready.close();
    child.stdout.resume();
    const slash = model.indexOf('/');
    const [id,variant] = model.slice(slash+1).split('#');
    const session = await request(url+'/api/session',{title:'Swarm '+agent,agent,location:{directory:cwd},
      model:{providerID:model.slice(0,slash),id,variant}});
    base = url+'/api/session/'+encodeURIComponent(session.id);
    await request(base,{archived:true},'PATCH');
    const events = await fetch(url+'/api/event',{headers:{...headers,accept:'text/event-stream'},
      signal:active,redirect:'error'});
    if (!events.ok || !events.headers.get('content-type')?.startsWith('text/event-stream')) {
      throw new Error('Event stream unavailable.');
    }
    await request(base+'/prompt',{text:prompt});
    let pending = '';
    for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
      account(chunk.length);
      const lines = (pending+chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const {type,data} = JSON.parse(line.slice(5));
        if ((type==='form.created' ? data.form.sessionID : data.sessionID) !== session.id) continue;
        const key = data.assistantMessageID+'/'+data.id;
        if (type === 'form.created') {
          const form = data.form, path = base+'/form/'+encodeURIComponent(form.id);
          if (form.metadata?.kind !== 'question') { await request(path,undefined,'DELETE'); continue; }
          clearTimeout(timer);
          const began = Date.now();
          let answer;
          try { answer = await Promise.race([ask(form,active),interrupted]); }
          catch { result.aborted=true; throw new Error('Question failed.'); }
          active.throwIfAborted();
          if (!answer) {result.aborted=true; throw new Error('Cancelled.');}
          deadline += Date.now()-began;
          arm();
          await request(path+'/reply',{answer});
        } else if (type === 'permission.asked') {
          await request(base+'/permission/'+encodeURIComponent(data.id)+'/reply',
            {decision:'reject',message:'Permission denied by Swarm.'});
        } else if (type === 'session.tool.input.started') {
          tools.set(key,{tool:data.name});
        } else if (type === 'session.tool.called' && tools.has(key)) {
          if (tools.get(key).tool === 'read') tools.get(key).input = data.input;
        } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
          const {tool,input} = tools.get(key) || {};
          emit('tool_use',{tool,state:{status:data.error?'error':'completed',input,error:data.error?.type}});
          tools.delete(key);
        } else if (type === 'session.text.ended') {
          if (agent==='sprint-lead') leadText+=data.text;
          else emit('text',{text:data.text});
        }
        else if (type === 'session.step.started') leadText='';
        else if (type === 'session.step.ended') emit('step_finish',{reason:data.finish,cost:data.cost,tokens:data.tokens});
        else if (type === 'session.execution.succeeded') {
          if (leadText) emit('text',{text:leadText});
          finished=true; result.code=0; return result;
        }
        else if (type === 'session.execution.failed' || type === 'session.execution.interrupted' ||
          (type === 'session.retry.scheduled' && data.error?.status===429)) {
          finished = type !== 'session.retry.scheduled';
          // Keep structured routing hints, never pass response bodies or provider messages to the terminal.
          const {type:kind,status,retryAfterMs} = data.error || {};
          emit('error',{type:kind || 'interrupted',status,retryAfterMs});
          return result;
        }
      }
    }
    throw new Error('Event stream closed.');
  } catch {
    if (signal?.aborted) result.aborted=true;
    result.stderr = result.aborted ? 'OpenCode interaction cancelled.' : 'OpenCode interaction failed.';
  } finally {
    clearTimeout(timer);
    ready.close();
    stop.abort();
    if (!finished && base && !result.exited) {
      await request(base+'/interrupt',{},'POST',AbortSignal.timeout(1000)).catch(()=>{});
    }
    child.stdin.end();
    await Promise.race([closed,sleep(1500,undefined,{ref:false})]);
    if (!result.exited) {
      child.kill('SIGKILL');
      await Promise.race([closed,sleep(1000,undefined,{ref:false})]);
    }
    if (!result.exited) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    }
    // Even a reverted or interrupted edit must suppress automatic retries.
    for (const {tool} of tools.values()) {
      emit('tool_use',{tool,state:{status:'error',error:'interrupted'}});
    }
    result.ms = Date.now()-start;
  }
  return result;
}
