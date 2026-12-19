import { stripVTControlCharacters } from 'node:util';

// A single terminal owns all replies. Keep provider handles, handles to pending
// promises and secrets out of the durable record.
export function safe(text) {
  let value = stripVTControlCharacters(String(text)).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'');
  for (const [key,secret] of Object.entries(process.env)) {
    if (secret?.length>=8 && /KEY|TOKEN|SECRET|PASSWORD/i.test(key)) value = value.split(secret).join('[redacted]');
  }
  return value.replace(/\b(?:sk-(?:proj-)?|nvapi-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{14,}\b/g,'[redacted]');
}

function fieldView(field) {
  if (!['string','multiselect'].includes(field.type) || !/^q\d+$/.test(field.key) ||
      !Array.isArray(field.options) || field.options.length>20) throw new Error('Unsupported OpenCode question.');
  return {key:field.key,type:field.type,title:safe(field.title || 'Decision').slice(0,150),
    description:safe(field.description).slice(0,1800),options:field.options.map(o=>({
      value:safe(o.value).slice(0,300),label:safe(o.label).slice(0,300),description:safe(o.description || '').slice(0,600)
    }))};
}

export class Decisions {
  constructor(state,save,write,signal) {
    this.state=state;
    this.save=save;
    this.write=write;
    this.signal=signal;
    this.waiting=new Map();
  }
  async question(task,form,signal) {
    if (!form.fields?.length || form.fields.length>10) throw new Error('Expected 1–10 questions in a form.');
    if (new Set(form.fields.map(f=>f.key)).size !== form.fields.length) throw new Error('Duplicate question field.');
    return this.ask(task,'question',form.fields.map(fieldView),signal);
  }
  async gate(task,kind,description,options,signal) {
    const fields = [{key:'q0',type:'string',title:kind,description:safe(description),
      options:options.map(([value,description])=>({value,label:value,description}))}];
    const answers = await this.ask(task,kind,fields,signal);
    return answers.q0;
  }
  ask(task,kind,fields,signal) {
    this.signal.throwIfAborted();
    signal?.throwIfAborted();
    const row = {id:'q'+(++this.state.serial),task,kind,status:'pending',fields,answer:{}};
    this.state.decisions.push(row);
    return this.wait(row,signal);
  }
  wait(row,signal) {
    const active = signal ? AbortSignal.any([signal,this.signal]) : this.signal;
    active.throwIfAborted();
    this.save();
    return new Promise((resolve,reject)=>{
      const cancel = ()=>{
        this.waiting.delete(row.id);
        if (row.kind !== 'question') row.status='expired';
        this.save();
        reject(new Error('Decision interrupted.'));
        this.show();
      };
      active.addEventListener('abort',cancel,{once:true});
      this.waiting.set(row.id,{row,resolve:value=>{
        active.removeEventListener('abort',cancel);
        resolve(value);
      }});
      this.show(row.id);
    });
  }
  show(id = this.waiting.keys().next().value) {
    const row = this.waiting.get(id)?.row;
    if (!row) return;
    const field = row.fields.find(f=>!(f.key in row.answer));
    this.write(['\nCoordinator • '+row.task+' • '+id+' • '+field.title,field.description,
      ...field.options.map((o,i)=>(i+1)+') '+o.label+(o.description ? ' — '+o.description : '')),
      (field.type==='multiselect' ? 'Separate choices with commas. ' : '')+
      'Use /answer '+id+' <choice or text>.'+(this.waiting.size===1 ? ' A plain reply also works.' : ' Include the ID while multiple questions are open.')].join('\n'));
  }
  answer(input,id = this.waiting.keys().next().value) {
    if (input.length>2000) throw new Error('Use at most 2000 characters per answer.');
    const entry = this.waiting.get(id);
    if (!entry) throw new Error('No such pending question. Use /help for controls.');
    const {row} = entry;
    const field = row.fields.find(f=>!(f.key in row.answer));
    const pick = value=>{
      const text = safe(value.trim());
      if (!text || text.length>2000) throw new Error('Enter 1–2000 characters.');
      const option = /^\d+$/.test(text) ? field.options[Number(text)-1] :
        field.options.find(o=>o.value.toLowerCase()===text.toLowerCase());
      if (row.kind!=='question' && option?.value==='revise') throw new Error('Enter revise followed by the changes you want.');
      if (row.kind !== 'question' && !option && !(field.options.some(o=>o.value==='revise') && /^revise\s+\S/i.test(text))) {
        throw new Error('Select a listed option or enter a control command.');
      }
      return option?.value ?? text;
    };
    row.answer[field.key] = field.type==='multiselect' ? input.split(',').map(pick) : pick(input);
    if (row.fields.some(f=>!(f.key in row.answer))) { this.save(); this.show(id); return; }
    row.status='answered';
    row.at=new Date().toISOString();
    this.waiting.delete(id);
    this.save();
    entry.resolve(row.answer);
    this.show();
  }
}

export function answersFor(state,id) {
  const answers = state.decisions.filter(d=>d.task===id && d.kind==='question' && d.status==='answered')
    .flatMap(d=>d.fields.map(f=>[f.description,d.answer[f.key]])).slice(-10);
  while (answers.length>1 && JSON.stringify(answers).length>5000) answers.shift();
  return answers.length ? '\nProduct owner answers (most recent last)\n'+JSON.stringify(answers) : '';
}
