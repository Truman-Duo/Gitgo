import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import {Box,ScrollBox,Text,type DOMElement,type ScrollBoxHandle} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import {revokeSharedLesson,shareLesson} from "../backend/tools.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {useStagedForm} from "../hooks/useStagedForm.js";
import {applyTextOp,type UseTextInputReturn} from "../hooks/useTextInput.js";
import {matchChord} from "../input/bindings.js";
import {isBindingAction} from "../input/router.js";
import {useManagedInput,useScrollInput} from "../input/runtime.js";
import {PageFrame,useCopy} from "../ui/PageFrame.js";
import {pages,standardKey} from "../ui/pageContract.js";
import type {FooterConfig} from "./CommandBar.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {FormFieldRow,fieldLabelWidth} from "./FormFieldRow.js";
import {PageActions} from "../ui/PageActions.js";
import {SelectionRow,SelectionText} from "./Selection.js";

export type ShareableLesson = {id:string;trigger:string;rule:string;tech_stack?:string;content_version:string;
  sharing_scope:"project"|"user_shared";can_revoke_share?:boolean};
const fields = ["trigger","rule","tech_stack"] as const;
const labels = {trigger:{en:"Trigger",zh:"触发条件"},rule:{en:"Rule",zh:"规则"},tech_stack:{en:"Technology",zh:"适用技术"}};
const cancel = {id:0,enabled:true,label:{en:"Back",zh:"返回"}};

export function LessonSharing({client,project,items,width,input,onFooter,onDismiss,onChanged,interactive}: {
  client:BackendClient;project:string;items:ShareableLesson[];width:number;input:UseTextInputReturn;
  onFooter:(config:FooterConfig|null)=>void;onDismiss:()=>void;onChanged:()=>Promise<void>;interactive:boolean;
}) {
  const t = useCopy();
  const [index,setIndex] = useState(0);
  const [source,setSource] = useState<ShareableLesson|null>(null);
  const [preview,setPreview] = useState(false);
  const [action,setAction] = useState(0);
  const [busy,setBusy] = useState(false);
  const inFlight = useRef(false);
  const scroll = useRef<ScrollBoxHandle>(null);
  const selectedRow = useRef<DOMElement>(null);
  const form = useStagedForm({trigger:"",rule:"",tech_stack:""},fields,[],input);
  const feedback = useFeedback({kind:"page",id:`lesson-sharing:${project}`});
  const selected = Math.min(index,Math.max(0,items.length - 1));
  const revoking = source?.sharing_scope === "user_shared";
  useLayoutEffect(()=>{if(!source&&selectedRow.current)scroll.current?.scrollIntoView(selectedRow.current);},[source,selected,width,items.length]);
  useScrollInput(scroll,interactive&&!form.editing);
  useEffect(() => {
    onFooter(form.editing ? {kind:"normal",cmdInput:input,statusText:"",cmdResult:"",suggestions:[],suggestionIdx:0} : {hidden:true});
    return () => onFooter(null);
  },[onFooter,input,form.editing]);
  const back = () => {
    feedback.clear();
    if (form.editing) form.cancel();
    else if (preview && !revoking && source) setPreview(false);
    else if (source) {setSource(null);setPreview(false);}
    else onDismiss();
  };
  const open = (item: ShareableLesson) => {
    setSource(item);setPreview(item.sharing_scope === "user_shared");setAction(0);
    form.reset({trigger:item.trigger,rule:item.rule,tech_stack:item.tech_stack ?? ""});
    scroll.current?.scrollTo(0);
  };
  const commit = async () => {
    if (!source || inFlight.current || revoking && !source.can_revoke_share) return;
    inFlight.current = true;setBusy(true);feedback.clear();
    try {
      const result = revoking ? await revokeSharedLesson(client,project,source.id)
        : await shareLesson(client,project,source.id,source.content_version,form.values);
      if (revoking) {
        if (typeof result?.revoked !== "boolean") throw new Error("LESSON_REVOKE_RECEIPT_UNAVAILABLE");
      } else if (result?.shared !== true) throw new Error("LESSON_SHARE_RECEIPT_UNAVAILABLE");
      await onChanged();
      setSource(null);setPreview(false);
      feedback.show(revoking ? (result.revoked
        ? t({en:"Sharing revoked",zh:"已撤回共享"})
        : t({en:"The share was already unavailable",zh:"共享已不可用"}))
        : t({en:"Shared with other projects in this profile",zh:"已共享到此配置下的其他项目"}),{tone:"success"});
    } catch(error) {
      feedback.show(error instanceof Error ? error.message : String(error),{tone:"error"});
    } finally {inFlight.current=false;setBusy(false);}
  };
  const activateReview=(index:number)=>{if(index===0)back();else void commit();};
  useManagedInput((text,key) => {
    if (inFlight.current) return true;
    if (matchChord("escape",text,key)) {back();return true;}
    if (preview) {
      if (matchChord("leftRight",text,key)) setAction(matchChord("left",text,key) ? 0 : 1);
      else if (matchChord("enter",text,key)) activateReview(action);
      else return false;
      return true;
    }
    if (!source) {
      const command = standardKey(text,key);
      if (command==="up" || command==="down") setIndex(Math.max(0,Math.min(items.length-1,selected+(command==="up"?-1:1))));
      else if (command==="activate" && items[selected]) open(items[selected]!);
      else return false;
      return true;
    }
    if (isBindingAction("form.save",text,key)) {
      const value = form.current;
      const missing = fields.findIndex(field=>!value[field].trim());
      form.confirm({trigger:value.trigger.trim(),rule:value.rule.trim(),tech_stack:value.tech_stack.trim()});
      if (missing>=0) {
        form.select(missing);
        const label=t(labels[fields[missing]!]);
        feedback.show(t({en:`Enter ${label}`,zh:`请填写${label}`}),{tone:"error"});
      } else {setPreview(true);setAction(0);feedback.clear();}
    } else if (matchChord("enter",text,key)) form.editing ? form.confirm() : form.begin();
    else if (!form.editing && (matchChord("tabAny",text,key) || matchChord("upDown",text,key))) form.move(key.shift||key.upArrow?-1:1);
    else if (form.editing) {
      if (key.backspace) applyTextOp({op:"delete_back"},input);
      else if (key.delete) applyTextOp({op:"delete_forward"},input);
      else if (key.leftArrow||key.rightArrow) applyTextOp({op:"move_cursor",delta:key.leftArrow?-1:1},input);
      else if (text && (!key.ctrl&&!key.meta || key.paste)) applyTextOp({op:"insert",text,paste:key.paste},input);
    }
    return true;
  },{isActive:interactive,bindingContext:"form",clipboard:form.editing,inputTarget:form.editing?form.field:""});

  const scope = (item:ShareableLesson) => item.sharing_scope==="user_shared"
    ? t({en:"Other projects in this profile",zh:"此配置下的其他项目"}) : t({en:"This project",zh:"本项目"});
  const activeLabel = revoking ? {en:"Revoke sharing",zh:"撤回共享"} : {en:"Share these fields",zh:"共享这些字段"};
  const allowed = !revoking || source?.can_revoke_share === true;
  const labelWidth=fieldLabelWidth(fields.map(field=>t(labels[field])),Math.max(1,width-12));
  return <PageFrame page={pages.lessons} width={width}>
    <Text bold>{t({en:"Experience sharing",zh:"经验共享"})}</Text>
    <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} minHeight={0} flexBasis={0}>
      {!source ? items.map((item,row)=><SelectionRow key={item.id} selected={selected===row}
        ref={selected===row?selectedRow:undefined} onSelect={interactive && !busy ? () => setIndex(row) : undefined}
        onActivate={() => open(item)}>
        <SelectionText wrap="truncate-end">{item.trigger} · {scope(item)}</SelectionText>
      </SelectionRow>) : preview ? <>
        <Text dimColor>{t({en:"Sharing scope",zh:"共享范围"})} · {t({en:"Other projects in this profile",zh:"此配置下的其他项目"})}</Text>
        {fields.map(field=><Box key={field} flexDirection="column"><Text bold>{t(labels[field])}</Text><Text>{form.values[field]}</Text></Box>)}
      </> : fields.map((field,row)=><FormFieldRow key={field} label={t(labels[field])} labelWidth={labelWidth}
        selected={form.field===field} editing={form.editing&&form.field===field}
        onSelect={interactive && !busy && !form.editing ? () => form.select(row) : undefined}
        onActivate={() => form.begin(row)}>
        <SelectionText wrap="truncate-end">{form.current[field]||"—"}</SelectionText>
      </FormFieldRow>)}
    </ScrollBox>
    {preview && <PageActions items={[cancel,{id:1,enabled:allowed&&!busy,label:activeLabel}]}
      selected={action} focused={interactive&&!busy} onSelect={interactive && !busy ? setAction : undefined} onActivate={activateReview}/>}
    <FeedbackMessage feedback={feedback.message}/>
  </PageFrame>;
}
