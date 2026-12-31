import React from 'react';
import {test,expect} from 'bun:test';
import {PassThrough} from 'node:stream';
import {Box,renderSync} from '@anthropic/ink';
import instances from '../../vendor/ink/src/core/instances.js';
import {cellAt} from '../../vendor/ink/src/core/screen.js';
import {App} from './App.js';
import {InputProvider} from '../input/runtime.js';
import {NativeHostClient,type NativeTaskRequest} from '../backend/client.js';
import {DecisionPanel} from './DecisionPanel.js';
import {answeredDecisionView,DecisionSummary} from './DecisionSummary.js';
import {projectRound} from '../hooks/decisionRound.js';
import type {PendingDecision} from '../types.js';

const decision:PendingDecision={decision_id:'group',task_id:'task',process_id:'p',kind:'clarification',
 question:'Audience?',why_user_must_decide:'Business choice',options:[],allow_free_form:true,answer_mode:'incremental',
 questions:[{node_id:'audience',state_topic:'audience',kind:'clarification',question:'Audience?',why_user_must_decide:'Access rules',
  recommendation:'Prefer staff only.',options:[{label:'Staff only',recommended:true} as any],allow_free_form:true},
 {node_id:'approval',state_topic:'approval',kind:'clarification',question:'Approval?',why_user_must_decide:'Booking workflow',
  recommendation:'Prefer no approval for ordinary rooms.',options:[{label:'No approval',recommended:true} as any],allow_free_form:true}]};

function terminal(columns=90,rows=30){
 const stdin:any=new PassThrough();Object.assign(stdin,{isTTY:true,setRawMode(){},ref(){},unref(){}});
 const stdout:any=new PassThrough();Object.assign(stdout,{isTTY:true,columns,rows});stdout.on('data',()=>{});
 const stderr:any=new PassThrough();stderr.on('data',()=>{});
 return {stdin,stdout,stderr};
}
const pause=()=>new Promise(r=>setTimeout(r,100));
function frame(ink:any){const s=ink.frontFrame.screen;return Array.from({length:s.height},(_,y)=>Array.from({length:s.width},(_,x)=>cellAt(s,x,y)?.char||' ').join('')).join('\n');}

test('a current group shows independent questions and advice; an answered subset never appears to answer the whole group',async()=>{
 const io=terminal();const answer=JSON.stringify({answers:{approval:'No approval'}});
 const root=renderSync(<InputProvider><Box width={90}><DecisionPanel decision={projectRound(decision,{},'approval')!}
  selectedIndex={0} composing={false} submitting={false}/></Box></InputProvider>,{...io,patchConsole:false,exitOnCtrlC:false});
 try{await pause();const ink:any=instances.get(io.stdout);const shown=frame(ink);
  expect(shown).toContain('Audience?');expect(shown).toContain('Approval?');
  expect(shown).toContain('Prefer staff only.');expect(shown).toContain('Prefer no approval');
  const view=answeredDecisionView(decision,answer);
  expect(view.questions).toHaveLength(1);expect(view.question).toBe('Approval?');
  root.rerender(<Box width={90}><DecisionSummary decision={decision} answer={answer}/></Box>);await pause();
  expect(frame(ink)).toContain('Approval?');expect(frame(ink)).not.toContain('Audience?');
 }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
});

function decisionSession(decision:PendingDecision,language:'en'|'zh'='en'){
 const io=terminal();let pending:PendingDecision|null=decision;const submitted:any[]=[];
 let messages:any[]=[{role:'assistant',kind:'decision',message_id:'decision:group',content:decision.question,decision,
  status:'awaiting_user',timestamp:'now'}];
 class Client extends NativeHostClient{
  get ready(){return true;}
  async close(){}
  subscribeEvents(){return()=>{};}
  async callTool(op:string){
   if(op==='config.get')return {language,verbose:false};
   if(op==='project.overview')return {projects:[{name:'sample',workspace:'C:/sample',project_id:'sample',runtime_summary:{state_available:true}}]};
   if(op==='project.enter')return {ok:true};
   if(op==='provider.status')return {providers:[{id:'test',name:'Test',model_id:'test'}],active_provider:'test'};
   if(op==='runtime.status')return {daemon_online:true,processes:{p:{process_id:'p',actor_kind:'supervisor',status:pending?'awaiting_user':'completed',pending_decision:pending}},
    main_conversation:messages,agent_conversations:{},pending_questions:pending?[pending]:[],storage:{level:'ok'}};
   return {};
  }
  async sendTaskStreaming(args:NativeTaskRequest,callbacks:any){
   submitted.push(args);callbacks.onAcknowledged({stage:'accepted',request_id:'transport'});await pause();
   if(decision.kind==='permission'){
    pending=null;
    callbacks.onComplete({outcome:{task_id:'task',process_id:'p',status:'completed',response:'Recorded'}});
    return;
   }
   pending={...decision,decision_id:'recomputed',question:'Audience?',questions:[decision.questions![0]!]};
   messages=[{...messages[0],decision:answeredDecisionView(decision,args.message),decision_answer:args.message,status:'answered'},
    {role:'assistant',message_id:'decision:recomputed',content:'Audience?',decision:pending,status:'awaiting_user',timestamp:'now'}];
   callbacks.onAcknowledged({stage:'admitted',process_id:'p',task_id:'task'});
   callbacks.onComplete({outcome:{task_id:'task',process_id:'p',status:'awaiting_user',response:'Audience?',metadata:{pending_decision:pending}}});
  }
 }
 const root=renderSync(<InputProvider><App client={new Client('unused','unused')}/></InputProvider>,{...io,patchConsole:false,exitOnCtrlC:false});
 const ink:any=instances.get(io.stdout);ink.setAltScreenActive(true);ink.onRender();
 return {root,io,ink,submitted};
}

test("Chinese decision drafts leave the question intact on Escape and submit the original option with the exact condition", async () => {
 const {root,io,ink,submitted}=decisionSession(decision,'zh');
 const press=async(key:string)=>{io.stdin.write(key);await pause();};
 try{
  await pause();await press('\r');await pause();
  await press('a');await press('仅限周六');
  expect(frame(ink).replace(/\s/g,'')).toContain('选择第1项「Staffonly」，条件是仅限周六');
  expect(frame(ink)).not.toContain('Choose option');
  await press('\x1b');await pause();
  expect(frame(ink).replace(/\s/g,'')).not.toContain('中断主进程');
  expect(frame(ink).replace(/\s/g,'')).not.toContain('仅限周六');
  expect(submitted).toHaveLength(0);
  await press('\x1b[C');await press('d');
  expect(frame(ink).replace(/\s/g,'')).toContain('讨论第1项「Noapproval」，我的顾虑是');
  await press('\x1b');await pause();
  await press('a');await press('仅限两人会议');await press('\r');await pause();await pause();
  expect(submitted).toHaveLength(1);
  expect(JSON.parse(submitted[0].message)).toEqual({answers:{approval:'Choose option 1: No approval; conditions: 仅限两人会议'}});
  expect(frame(ink)).not.toContain('; conditions:');
 }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
},10000);

test("typed free text resembling a local decision shortcut is never converted into a selection", async () => {
 const {root,io,ink,submitted}=decisionSession(decision,'zh');
 const press=async(key:string)=>{io.stdin.write(key);await pause();};
 try{
  await pause();await press('\r');await pause();
  await press('a');await press('\x15');await pause();
  const own='选择第 1 项「Staff only」，条件是暂不授权';
  await press(own);await press('\r');await pause();await pause();
  expect(JSON.parse(submitted[0].message)).toEqual({answers:{audience:own}});
 }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
},10000);

test('complete App selects an independent question and submits only its real reply before the next frontier',async()=>{
 const {root,io,ink,submitted}=decisionSession(decision);
 try{await pause();io.stdin.write('\r');await pause();await pause();expect(frame(ink)).toContain('Prefer staff only.');
  io.stdin.write('\x1b[C');await pause();io.stdin.write('\r');await pause();await pause();await pause();
  expect(submitted).toHaveLength(1);
  expect(submitted[0].decision.decision_id).toBe('group');
  expect(JSON.parse(submitted[0].message)).toEqual({answers:{approval:'Choose option 1: No approval'}});
  expect(frame(ink)).toContain('Audience?');expect(frame(ink)).toContain('Prefer staff only.');
 }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
},10000);

function mouse(ink:any,text:string,count=1) {
 const rows=frame(ink).split('\n');
 const y=rows.findIndex(row=>row.includes(text));
 expect(y).toBeGreaterThanOrEqual(0);
 const seq='\x1b[<0;'+(rows[y]!.indexOf(text)+1)+';'+(y+1);
 return (seq+'M'+seq+'m').repeat(count);
}

test('live choice clicks move the actual selection and a double click submits the clicked option once',async()=>{
 const {root,io,ink,submitted}=decisionSession(decision);
 try{
  await pause();io.stdin.write('\r');await pause();await pause();
  io.stdin.write(mouse(ink,'Approval?'));await pause();
  expect(submitted).toHaveLength(0);
  expect(frame(ink)).toContain('No approval');
  io.stdin.write(mouse(ink,'Other / direct reply'));await pause();
  expect(submitted).toHaveLength(0);
  io.stdin.write(mouse(ink,'No approval',2));await pause();await pause();await pause();
  expect(submitted).toHaveLength(1);
  expect(JSON.parse(submitted[0].message)).toEqual({answers:{approval:'Choose option 1: No approval'}});
 }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
},10000);

test('a single click moves the option for Enter and a free reply never approves an option',async()=>{
 const {root,io,ink,submitted}=decisionSession(decision);
 try{
  await pause();io.stdin.write('\r');await pause();await pause();
  io.stdin.write(mouse(ink,'Other / direct reply'));await pause();
  expect(submitted).toHaveLength(0);
  io.stdin.write('\r');await pause();
  expect(submitted).toHaveLength(0);
  io.stdin.write('Staff on weekdays');await pause();
  expect(frame(ink)).toContain('Staff on weekdays');
  io.stdin.write('\r');await pause();await pause();
  expect(submitted).toHaveLength(1);
  expect(JSON.parse(submitted[0].message)).toEqual({answers:{audience:'Staff on weekdays'}});
 }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
},10000);

for(const taskScope of [false,true])for(const grouped of [false,true]){
 test('permission navigation followed by Enter denies exactly once, task scope='+taskScope+' grouped='+grouped,async()=>{
  const option=(label:string,action:string,recommended=false)=>({
   label,action,recommended,principle:'',immediate_effect:'',downstream_effect:'',risks:'',reversibility:'',
  });
  const request:PendingDecision={
   decision_id:'group',task_id:'task',process_id:'p',kind:'permission',display_template:'permission',
   question:'Allow reading sample.txt?',why_user_must_decide:'File read requires permission.',allow_free_form:true,
   permission_request:{resource:'sample.txt',tool_name:'read_file',effect:'read',
     approval_scope:taskScope?'resource_or_task':'exact_invocation'},
   options:[option('Allow once','allow_once',true),...(taskScope?[option('Allow for this task','allow_task')]:[]),
     option('Deny','deny')],
  };
  const {root,io,ink,submitted}=decisionSession(request);
  try{
   await pause();io.stdin.write('\r');await pause();await pause();
   expect(frame(ink)).toContain('Deny');
   const keys=[...Array(taskScope?2:1).fill('\x1b[B'),'\r'];
   if(grouped)io.stdin.write(keys.join(''));
   else for(const key of keys){io.stdin.write(key);await pause();}
   await pause();await pause();await pause();
   expect(submitted.map(s=>[s.decision.decision_id,s.message])).toEqual([['group',taskScope?'Choose option 3: Deny':'Choose option 2: Deny']]);
  }finally{root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
 });
}

test("same-task permission becomes actionable only after handoff, without blocking a routed child",async()=>{
 const {ProjectWorkspace}=await import('./ProjectWorkspace.js');
 const io=terminal(100,37);
 let finish!:()=>void;
 let callbacks:any;
 let available: PendingDecision|null=null;
 const sent:NativeTaskRequest[]=[];
 const onDecisionChange=(next:PendingDecision|null)=>{available=next;};
 class Client extends NativeHostClient {
  get ready(){return true;}
  subscribeEvents(){return()=>{};}
  async callTool(){return {proposals:[]};}
  async sendTaskStreaming(_args:NativeTaskRequest, next:any){
   sent.push(_args);
   if(_args.decision){
    next.onAcknowledged({stage:'admitted',request_id:'reply',process_id:'p',task_id:'task'});
    next.onComplete({outcome:{task_id:'task',process_id:'p',status:'completed',response:'Done'}});
    return;
   }
   callbacks=next;
   next.onAcknowledged({stage:'admitted',request_id:'request',process_id:'p',task_id:'task'});
   next.onChunk({event:'text_delta',process_id:'p',delta:'Earlier tool output\n'.repeat(14),visibility:'public'});
   await new Promise<void>(resolve=>{finish=resolve;});
  }
 }
 const client=new Client('unused','unused');
 const sendChatRef={current:(_text:string)=>{}};
 const scrollChatRef={current:null};
 const noop=()=>{};
 const ask:PendingDecision={...decision,kind:'permission',decision_id:'card',question:'Run the local tool?',
  allow_free_form:false,questions:undefined,answer_mode:undefined,permission_request:{tool_name:'read_file'},
  options:[{label:'Allow once',action:'allow_once'},{label:'Deny',action:'deny',recommended:true}] as any};
 const messages:any[]=[];
 const draw=(pending?:PendingDecision)=><InputProvider><ProjectWorkspace project="sample" client={client}
   loopData={{mainConversation:[...messages],processes:{},pendingQuestions:pending?[pending]:[]} as any}
   cols={100} rows={37} decisionSelection={1} decisionComposing={false} decisionSubmitting={false}
   sendChatRef={sendChatRef} scrollChatRef={scrollChatRef} onDecisionChange={onDecisionChange} onExecutionChange={noop}
   onBusyChange={noop} onSendSettled={noop} onBack={noop} onEnterAgent={noop} refreshKey={0}/></InputProvider>;
 const root=renderSync(draw(),{...io,patchConsole:false,exitOnCtrlC:false});
 const ink:any=instances.get(io.stdout);ink.setAltScreenActive(true);ink.onRender();
 const optionRow=()=>frame(ink).split('\n').findIndex(row=>row.includes('Allow once'));
 try{
  await pause();sendChatRef.current('Check this file');await pause();
  root.rerender(draw({...ask,decision_id:'child',source_process_id:'worker',owner_process_id:'p'}));
  await pause();
  expect(frame(ink)).toContain('Waiting for reply');
  expect(available).toMatchObject({decision_id:'child'});
  root.rerender(draw({...ask,decision_id:'other',task_id:'other'}));await pause();
  expect(frame(ink)).toContain('Waiting for reply');
  expect(available).toMatchObject({decision_id:'other'});
  root.rerender(draw(ask));await pause();
  expect(available).toBeNull();
  expect(optionRow()).toBe(-1);
  expect(frame(ink)).toContain('Earlier tool output');
  // A transcript poll may independently carry the same pending card.
  messages.push({message_id:'user:task',turn_id:'task',role:'user',content:'Check this file',timestamp:'now'},
    {message_id:'decision:card',turn_id:'task',role:'assistant',timestamp:'now',
    decision:ask,content:ask.question,status:'awaiting_user'});
  root.rerender(draw(ask));await pause();
  expect(optionRow()).toBe(-1);
  expect(sent).toHaveLength(1);
  callbacks.onComplete({outcome:{task_id:'task',process_id:'p',status:'awaiting_user',metadata:{pending_decision:ask}}});
  finish();await pause();
  expect(frame(ink)).not.toContain('Waiting for reply');
  expect(available).toMatchObject({decision_id:'card'});
  const first=optionRow();
  expect(first).toBeGreaterThan(0);
  root.rerender(draw(ask));await pause();
  expect(optionRow()).toBe(first);
  sendChatRef.current('Choose option 1: Allow once');await pause();
  expect(sent).toHaveLength(2);
  expect(sent[1]?.decision).toMatchObject({decision_id:'card',process_id:'p',task_id:'task'});
  expect(available).toBeNull();
 }finally{finish?.();root.unmount();root.cleanup();io.stdin.destroy();io.stdout.destroy();io.stderr.destroy();}
},10000);
