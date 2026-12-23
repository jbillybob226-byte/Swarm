import { git } from './process.mjs';
import { isConfirmed, readOnly, routes } from './routes.mjs';
import { attemptTask, sharedCooldowns } from './runner.mjs';
import { clean, commit, integrate, pendingWorker, worktree } from './worktree.mjs';
import { isTestPath, snapshot, testIncrement } from './increment.mjs';
import { answersFor, Decisions, safe } from './decisions.mjs';
import { appendPlan, checkpoints, choice, describe, item, missing, modes, note, ordered,
  priority, saveState, scopeConflict, startSprint } from './agile-state.mjs';

const head = path=>git(path,['rev-parse','HEAD']).trim();
const contains = (path,tip,ref='HEAD')=>git(path,['merge-base',tip,ref],{accept:[0,1]}).trim()===tip;
const testNames = row => row.tests.join(', ') || 'project suite';
const done = row => row.status==='done';
const commands = '/status  /backlog  /priority ID N  /change ID text  /criteria ID text  /feature text  /architecture text  /retry ID  /pause  /resume  /mode interactive|autonomous  /checkpoints minimal|normal|frequent  /answer qN text  /stop';
const hold = ['hold','Save progress and revisit later.'];
const policy = state=>[
  'Product owner decisions go through the coordinator via the question tool. Never invent owner approval.',
  'Ask before significant architecture, cost or dependency changes, ambiguous requirements, subjective design, materially different options or high rework risk.',
  'Batch related questions. Give concise context, trade-offs and a recommended first option. Decide routine reversible details yourself.',
  'Mode '+state.mode+'. '+(state.mode==='autonomous' || state.frequency==='minimal' ?
    'Ask only at material decision points.' : state.frequency==='frequent' ?
      'Confirm important assumptions at each meaningful milestone.' : 'Group decisions by increment.'),
  'Do not commit, integrate, install, delegate or run tests. The coordinator handles these steps.'
].join('\n');

function discoveryPrompt(state,goal) {
  return [policy(state),'You are technical lead. Discover missing requirements with question before planning.',
    'Return ONLY a JSON object. No Markdown. Create independently testable vertical increments, ordered by priority. Minimize tasks.',
    'Use a single implementation for a small job. Separate dependent slices. No overlapping paths in parallel. Use existing project tests if sufficient.',
    'In each task include only the relevant confirmed decisions and requirements in its prompt or requirements array.',
    'Example shape {"requirements":["..."],"architecture":["agreed decision"],"tasks":[{"id":"slice","agent":"backend","owned":["src/a.js"],"prompt":"specific change","acceptance":["observable behavior"],"priority":1,"dependsOn":[],"tests":["test/a.test.js"],"complex":false}]}',
    'Use backend, frontend, test-engineer or debugger. Tests are relative Node test paths, [] for the project test suite. No command strings.',
    'Existing IDs (do not reuse) '+state.backlog.map(t=>t.id).join(', '),
    'Current architectural decisions '+JSON.stringify(state.architecture.slice(-5)),
    'Recent verified work '+JSON.stringify(state.backlog.filter(done).slice(-4).map(t=>[t.id,t.summary?.slice(0,160)])),
    'Current goal '+goal].join('\n');
}
function workerPrompt(state,row) {
  return [policy(state),row.prompt,'Acceptance '+JSON.stringify(row.acceptance),
    'Requirements '+JSON.stringify(row.requirements),'Checks '+testNames(row),
    'Prerequisites '+JSON.stringify(row.dependsOn.map(id=>[id,item(state,id).summary?.slice(0,240)])),
    'Architecture '+JSON.stringify(state.architecture.slice(-4)),
    'Prior attempt '+JSON.stringify([row.summary?.slice(-360),row.checks.at(-1)?.summary]),
    'Owner revisions supersede older requirements '+JSON.stringify(row.feedback.slice(-4)),
    'Return a brief report of behavior and gaps.'].join('\n');
}

export class Sprint {
  constructor(root,state,{write=console.log,attempt=attemptTask,test=testIncrement,allowPlus=false,workers}={}) {
    this.root=root;
    this.state=state;
    this.write=value=>write(safe(value));
    this.save=()=>saveState(root,state);
    this.stopper=new AbortController();
    this.decisions=new Decisions(state,this.save,this.write,this.stopper.signal);
    this.attempt=attempt;
    this.test=test;
    this.config={...routes(root),sharedCodexQuota:false};
    this.cooldowns=sharedCooldowns(root);
    this.allowPlus=allowPlus;
    this.limit=workers ?? this.config.maxConcurrent;
    if (!Number.isInteger(this.limit) || this.limit<1 || this.limit>this.config.maxConcurrent) throw new Error('Workers must be within the configured concurrency limit.');
    this.jobs=new Map();
    this.merging=Promise.resolve();
    this.budget=24;
  }

  control(line) {
    const [cmd,id,...rest]=line.trim().replace(/^\//,'').split(/\s+/);
    const state=this.state;
    const target=()=>item(state,id);
    if (cmd==='help') return this.write(commands);
    if (cmd==='status' || cmd==='backlog') return this.write(describe(state,cmd==='backlog'));
    if (cmd==='answer') return this.decisions.answer(rest.join(' '),id);
    if (cmd==='pause') state.paused=true;
    else if (cmd==='resume') state.paused=false;
    else if (cmd==='stop') {state.paused=true; this.stopper.abort();}
    else if (cmd==='mode') state.mode=choice(id,modes);
    else if (cmd==='checkpoints') state.frequency=choice(id,checkpoints);
    else if (cmd==='feature' || cmd==='architecture') {
      const text=note([id,...rest].join(' '));
      if (cmd==='feature') state.discovery.push(text);
      else {
        state.architecture.push(text);
        if (state.sprint && !state.sprint.approved) state.sprint.revised=true;
        for (const task of state.backlog) if (!done(task) && task.status!=='integrating') task.revision++;
      }
    } else if (cmd==='priority') {
      const task=target();
      task.priority=priority(Number(rest[0]));
      if (state.sprint && !state.sprint.approved) {state.sprint=null; startSprint(state);}
    } else if (cmd==='change' || cmd==='criteria' || cmd==='retry') {
      const task=target();
      if (done(task) || task.status==='integrating' || task.tip) throw new Error('Use /feature for a follow-up to committed work.');
      if (cmd!=='retry') {
        const text=note(rest.join(' '));
        if (cmd==='criteria') task.acceptance=[text];
        else task.feedback.push(text);
        task.revision++;
      } else if (this.jobs.has(id)) throw new Error('This task is active.');
      task.reason=undefined;
      delete task.retryAfter;
      if (!this.jobs.has(id)) {
        task.status=cmd==='retry' && task.resumeAt ? task.resumeAt : 'backlog';
        delete task.resumeAt;
      }
      if (state.sprint && !state.sprint.approved) state.sprint.revised=true;
    } else throw new Error('Unknown control. '+commands);
    this.save();
    this.write('Saved '+cmd+'.');
    this.wake?.();
  }

  async ready() {
    while (this.state.paused && !this.stopper.signal.aborted) {
      await new Promise(resolve=>{
        const previous=this.wake;
        this.wake=()=>{ this.wake=null; previous?.(); resolve(); };
      });
    }
    this.stopper.signal.throwIfAborted();
  }

  async dispatch(task,wt,row,planning=false,astra=false) {
    const state=this.state;
    const config=astra ? {...this.config,routes:{...this.config.routes,[task.agent]:[state.astra]}} : this.config;
    const id=planning ? 'discovery-'+state.discoveryID : row.id;
    let count=0;
    const interaction={planning,signal:this.stopper.signal,rework:!!row?.draft,
      context:()=>answersFor(state,id),
      ask:async (form,active)=>{
        if (++count>8) throw new Error('Question budget reached.');
        if (row) row.status='waiting';
        this.save();
        const answer=await this.decisions.question(id,form,active);
        await this.ready();
        if (row) row.status='running';
        this.save();
        return answer;
      }};
    const result=await this.attempt(this.root,task,wt,config,{allowPlus:this.allowPlus,cooldowns:this.cooldowns,interaction});
    const usage=state.usage ??= {attempts:0,input:0,output:0,unmetered:0};
    for (const entry of result.outcomes || []) {
      usage.attempts++;
      if (entry.input==null || entry.output==null) usage.unmetered++;
      usage.input+=entry.input || 0;
      usage.output+=entry.output || 0;
    }
    this.save();
    return result;
  }

  async discover() {
    const state=this.state;
    const goal=state.discovery[0];
    state.discoveryID ??= ++state.serial;
    await this.resumeQuestions('discovery-'+state.discoveryID);
    const task={id:'plan-'+Date.now().toString(36),agent:'coordinator',owned:[],prompt:discoveryPrompt(state,goal)};
    const wt=worktree(this.root,task,true);
    const result=await this.dispatch(task,wt,null,true);
    if (!result.final) throw new Error('Planning stopped ('+result.status+'). Goal and decisions retained.');
    let plan;
    try { plan=JSON.parse(safe(result.final).trim().replace(/^```(?:json)?\s*|\s*```$/g,'')); }
    catch { throw new Error('Coordinator returned invalid plan JSON. No work dispatched. Resume or use agile import <file> --replace-goal.'); }
    appendPlan(state,plan,goal);
    state.discovery.shift();
    delete state.discoveryID;
    this.save();
  }

  async approveSprint() {
    const state=this.state, sprint=state.sprint;
    if (sprint.approved) return true;
    sprint.revised=false;
    const rows=ordered(state).filter(t=>sprint.ids.includes(t.id));
    const details=rows.map(t=>[t.id+' ('+t.agent+') • '+t.owned.join(', ')+' • after '+(t.dependsOn.join(', ') || 'none'),
      t.prompt,...t.feedback,'Accept when '+t.acceptance.join(' / '),'Tests '+testNames(t)].join('\n')).join('\n\n');
    const answer=await this.decisions.gate('sprint-'+sprint.number,'Plan and test approval',
      'Review these scopes and trusted checks. Integration runs the full project suite. Use /change or /priority to revise.\n'+
      state.architecture.slice(-4).join('\n')+'\n'+details,
      [['approve','Recommended if scope and test code are trusted. Each merge still needs acceptance.'],hold]);
    if (answer!=='approve') return false;
    if (state.sprint!==sprint || sprint.revised) return this.approveSprint();
    sprint.approved=true;
    this.save();
    return true;
  }

  block(row,reason,defect=false) {
    row.reason=safe(reason).slice(0,500);
    row.status='blocked';
    if (defect) {
      row.failures++;
      this.state.defects.push({task:row.id,reason:row.reason,at:new Date().toISOString()});
    }
    this.write(row.id+' blocked — '+row.reason);
    this.save();
  }

  async implement(row,wt) {
    const state=this.state;
    const revision=row.revision;
    const eligible=state.astra && this.allowPlus && (row.complex || row.failures>=2) && isConfirmed(this.root,state.astra);
    let astra=false;
    if (eligible) {
      const answer=await this.decisions.gate(row.id,'Escalation',
        (row.complex ? 'Complex increment' : 'Repeated failures')+'. Astra uses the confirmed ChatGPT allowance.',
        [['astra','Recommended for deeper reasoning, with greater allowance use.'],['normal','Use usual worker routing.'],hold]);
      if (answer==='hold') return this.block(row,'Escalation deferred.');
      astra=answer==='astra';
    }
    await this.ready();
    if (row.revision!==revision) {row.status='backlog'; return;}
    if (wt.head()!==wt.base) return this.block(row,'A prior commit exists. Inspect before resuming.');
    if (row.draft ? snapshot(row,wt).digest!==row.draft : !clean(wt.path)) return this.block(row,'Unrecognized local changes. Inspect the worktree.');
    delete row.retryAfter;
    row.status='running';
    row.attempts++;
    this.save();
    const task={...row,prompt:workerPrompt(state,row)};
    const result=await this.dispatch(task,wt,row,false,astra);
    if (pendingWorker(wt)) return this.block(row,'Worker exit unverified. Inspect the worktree and backup.');
    const snap=snapshot(row,wt);
    if (snap.head!==wt.base) return this.block(row,'Unexpected worktree commit. Inspect it before continuing.');
    if (snap.files.length) row.draft=snap.digest;
    else delete row.draft;
    if (this.stopper.signal.aborted) {row.status='interrupted'; return;}
    if (row.revision!==revision) {row.status='backlog'; this.write(row.id+' changed during implementation. Scheduling a revision.'); return;}
    if (!result.final) {
      if (!row.draft && ['quota','cooldown'].includes(result.status)) row.retryAfter=result.pausedUntil;
      return this.block(row,(result.status || 'worker failed')+(result.pausedUntil ? ' until '+new Date(result.pausedUntil).toISOString() : ''),
        !['quota','auth','billing','cooldown','no-confirmed-route','no-usable-key'].includes(result.status));
    }
    if (!snap.files.length && !readOnly.has(row.agent)) return this.block(row,'No implementation changes to validate.',true);
    row.summary=safe(result.final).slice(-1800);
    row.status='testing';
    row.builtRevision=revision;
    row.reason=undefined;
    this.save();
  }

  async review(row,wt) {
    if (row.builtRevision!==row.revision) {row.status='backlog'; return;}
    const snap=snapshot(row,wt);
    if (snap.head!==wt.base || (row.draft && snap.digest!==row.draft)) return this.block(row,'Draft changed outside Swarm. Inspect before retrying.');
    const description=wt.path+'\n'+snap.files.join(', ')+'\n'+row.summary;
    if (row.status==='testing') {
      const changedTests=snap.files.some(path=>isTestPath(path) || /(?:^|\/)(?:tests?|__tests__|package\.json)(?:\/|$)/i.test(path));
      if (changedTests || (this.state.frequency==='frequent' && this.state.mode==='interactive')) {
        const answer=await this.decisions.gate(row.id,'Test checkpoint',description+'\nReview changed code before running '+testNames(row)+'.',
          [['test','Run the approved checks after inspection.'],hold]);
        if (answer!=='test') {
          row.resumeAt='testing';
          return this.block(row,'Testing deferred. Retry to revisit the checkpoint.');
        }
      }
      await this.ready();
      if (row.revision!==row.builtRevision) {row.status='backlog'; return;}
      if (snapshot(row,wt).digest!==snap.digest) return this.block(row,'Changed before testing.');
      const check=await this.test(wt.path,row.tests);
      row.checks.push({...check,phase:'increment',digest:snap.digest,at:new Date().toISOString()});
      if (!check.passed) return this.block(row,check.summary,true);
      if (snapshot(row,wt).digest!==snap.digest) return this.block(row,'Testing changed the proposed increment.');
      row.status='review';
      this.save();
    }
    const check=row.checks.at(-1);
    if (!check?.passed || check.digest!==snap.digest) return this.block(row,'Missing current test evidence.');
    if (row.revision!==row.builtRevision) {row.status='backlog'; return;}
    await this.ready();
    const answer=await this.decisions.gate(row.id,'Increment review',
      description+'\nAcceptance • '+row.acceptance.join(' / ')+'\nFeedback • '+row.feedback.slice(-2).join(' / ')+
      '\n'+check.summary+'\nInspect the worktree, including untracked files. To request changes enter revise <feedback>.',
      [['accept',readOnly.has(row.agent) ? 'Accept the report.' : 'Recommended if satisfied. Commit, merge locally and run the full suite.'],
        ['revise','Keep the draft for changes.'],['reject','Block this increment and keep the draft.'],hold]);
    await this.ready();
    if (row.revision!==row.builtRevision) {row.status='backlog'; return;}
    if (/^revise\s+/i.test(answer)) {
      row.feedback.push(answer.slice(7));
      row.revision++;
      row.status='backlog';
      return;
    }
    if (answer!=='accept') {
      if (answer==='hold') row.resumeAt='review';
      return this.block(row,'Review '+answer+'. Use /change with feedback or retry after inspection.');
    }
    if (readOnly.has(row.agent)) {row.status='done'; return;}
    // Only one accepted increment can mutate main or run its full suite at a time.
    const job=this.merging.then(async ()=>{
      await this.ready();
      if (this.state.integrationFailure) {
        row.resumeAt='review';
        return this.block(row,'Fix the previous integration before merging.');
      }
      if (row.revision!==row.builtRevision) {row.status='backlog'; return;}
      if (!clean(this.root) || git(this.root,['branch','--show-current']).trim()!=='main' ||
          snapshot(row,wt).digest!==snap.digest) return this.block(row,'Changed after review. Inspect again.');
      row.status='integrating';
      row.approval={digest:snap.digest,revision:row.revision,at:new Date().toISOString()};
      this.save();
      row.tip=commit(this.root,row);
      this.save();
      await this.merge(row);
    });
    this.merging=job.catch(()=>{});
    await job;
  }

  async merge(row) {
    const check=async ()=>{
      const tested=head(this.root);
      const report=await this.test(this.root,[]);
      if (head(this.root)!==tested || git(this.root,['branch','--show-current']).trim()!=='main' || !clean(this.root)) {
        report.passed=false;
        report.summary='Main changed during integration checks. Inspect and rerun.';
      }
      row.checks.push({...report,phase:'integration',head:tested,at:new Date().toISOString()});
      this.save();
      return report.passed;
    };
    try {
      if (contains(this.root,row.tip)) {
        if (!clean(this.root) || !await check()) throw new Error('Inspect main and fix the failed integration.');
      } else {
        const wt=worktree(this.root,row);
        if (!row.approval || wt.head()!==row.tip) throw new Error('The accepted commit changed.');
        await integrate(this.root,[row],check);
      }
      if (!clean(this.root) || !contains(this.root,row.tip)) throw new Error('Verify integration and test changes on main.');
      row.status='done';
      row.reason=undefined;
      row.integrated=head(this.root);
      delete this.state.integrationFailure;
      for (const d of this.state.defects) if (d.task===row.id && !d.resolved) d.resolved=row.integrated;
      this.write(row.id+' integrated and verified • '+row.integrated.slice(0,10));
      this.save();
    } catch (error) {
      this.state.integrationFailure=row.id;
      this.block(row,error.message,true);
    }
  }

  async job(row) {
    try {
      await this.resumeQuestions(row.id);
      await this.ready();
      const wt=worktree(this.root,row,true);
      if (pendingWorker(wt)) return this.block(row,'Worker exit unverified. Check the worktree backup.');
      for (const id of row.dependsOn) {
        const tip=item(this.state,id).tip;
        if (tip && !contains(wt.path,tip,wt.base)) return this.block(row,'Stale worktree predates '+id+'. Use a new task ID.');
      }
      if (row.status==='backlog') {
        await this.implement(row,wt);
      }
      if (['review','testing'].includes(row.status)) await this.review(row,wt);
    } catch (error) {
      if (!this.stopper.signal.aborted) this.block(row,error.message);
      else if (['running','waiting'].includes(row.status)) row.status='interrupted';
    } finally { this.save(); }
  }

  async wave() {
    const state=this.state;
    const rows=()=>ordered(state).filter(t=>state.sprint.ids.includes(t.id));
    for (;;) {
      await this.ready();
      if (!state.integrationFailure && !rows().some(t=>t.status==='integrating')) {
        for (const row of rows()) {
          if (this.jobs.size>=this.limit || !this.budget) break;
          if (this.jobs.has(row.id) || !['backlog','testing','review'].includes(row.status) || missing(state,row).length) continue;
          if (rows().some(other=>other!==row && !done(other) && (this.jobs.has(other.id) || other.draft) && scopeConflict(row,other))) continue;
          this.budget--;
          this.write('Sprint '+state.sprint.number+' • '+row.id+' • '+row.status);
          const job=this.job(row).finally(()=>this.jobs.delete(row.id));
          this.jobs.set(row.id,job);
        }
      }
      if (!this.jobs.size) return rows().every(done);
      await Promise.race(this.jobs.values());
    }
  }

  async resumeQuestions(task) {
    // A restarted session has no live provider form. Collect only this task's
    // unfinished answers and supply them to its next run through context().
    const pending=this.state.decisions.filter(d=>d.status==='pending' && d.kind==='question' && d.task===task);
    for (const d of pending) await this.decisions.wait(d);
  }

  async recover() {
    const state=this.state;
    for (const d of state.decisions.filter(d=>d.status==='pending')) {
      if (d.kind!=='question') d.status='expired';
    }
    if (state.integrationFailure) {
      const row=item(state,state.integrationFailure);
      this.write('Rechecking previously accepted integration of '+row.id);
      await this.merge(row);
      if (state.integrationFailure) return false;
    }
    for (const row of state.backlog) {
      if (row.status==='integrating') {
        if (!row.tip) {this.block(row,'Interrupted during commit. Inspect branch and approval before recovery.'); return false;}
        await this.merge(row);
        if (state.integrationFailure) return false;
      }
      if (['running','waiting','interrupted'].includes(row.status)) row.status='backlog';
      if (row.retryAfter && row.retryAfter<=Date.now() && row.status==='blocked' && !row.draft) {
        row.status='backlog';
        delete row.retryAfter;
      }
      if (done(row) && row.tip && !contains(this.root,row.tip)) throw new Error('Main no longer contains '+row.id+'. Inspect Git history.');
    }
    return true;
  }

  async run() {
    const state=this.state;
    if (!state.enabled) throw new Error('Agile is disabled. Use agile on.');
    if (git(this.root,['branch','--show-current']).trim()!=='main' || !clean(this.root)) throw new Error('Start with a clean main checkout.');
    this.write('Coordinator ready. '+commands);
    try {
      if (!await this.recover()) return false;
      for (;;) {
        await this.ready();
        if (!state.sprint) {
          if (state.discovery.length && this.budget>0) {this.budget--; await this.discover();}
          startSprint(state);
          this.save();
          if (!state.sprint) {
            if (!state.discovery.length) return true;
            this.write('Dispatch budget reached. Review progress before resuming.');
            return false;
          }
        }
        if (!this.budget && !state.sprint.ids.every(id=>done(item(state,id)))) {
          this.write('Dispatch budget reached. Review progress before resuming.');
          return false;
        }
        if (!await this.approveSprint()) return false;
        if (!await this.wave()) {
          if (!this.budget) this.write('Dispatch budget reached. Review progress before resuming.');
          return false;
        }
        const sprint=state.sprint;
        const review=sprint.ids.map(id=>item(state,id)).map(t=>t.id+' • '+t.summary?.slice(0,220)+' • '+t.checks.at(-1)?.summary).join('\n');
        this.write('Sprint '+sprint.number+' complete\n'+review);
        let next='continue';
        if (state.mode==='interactive' && (sprint.size!=='small' || state.frequency==='frequent')) {
          next=await this.decisions.gate('sprint-'+sprint.number,'Sprint review',
            'Use /feature for feedback or /priority to reorder the backlog, then choose the next step.',
            [['continue','Plan the next increment if work remains.'],['finish','End this execution and retain the backlog.']]);
        }
        state.history.push({...sprint,finished:new Date().toISOString()});
        state.sprint=null;
        this.save();
        if (next==='finish') return true;
      }
    } catch (error) {
      if (!this.stopper.signal.aborted) throw error;
      return false;
    } finally {
      if (this.jobs.size) this.stopper.abort();
      await Promise.allSettled([...this.jobs.values()]);
      this.save();
    }
  }
}
