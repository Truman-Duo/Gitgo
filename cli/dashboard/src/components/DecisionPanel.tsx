import {SelectionText, selectionClick} from "./Selection.js";
import {applicationBindings} from "../input/router.js";
import {useCopy} from "../ui/PageFrame.js";
import React, { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Box, Text, getElementRect, type DOMElement } from "@anthropic/ink";
import {useContentViewport} from "../ui/ContentViewport.js";
import type { DecisionFocus, PendingDecision } from "../types.js";
import { AnimatedReveal } from "./AnimatedReveal.js";
import {permissionPresentation,searchChange} from "../ui/permissionPresentation.js";
import {approvalTime, decisionKey, projectRuntimeDecision, unavailableApproval} from "../ui/decisionCopy.js";
import {DecisionCardFrame,DecisionOption,DecisionSummaryText,answeredDecisionView} from "./DecisionSummary.js";
import type {ExpandedChange} from "../hooks/useDisclosureState.js";
import {DetailViewport} from "./DetailViewport.js";

type DecisionControls = {
  select: (index: number) => void;
  activate: (index: number) => void;
  selectQuestion?: (id: string) => void;
};
/** Live chat owns submission. Archived decisions are always read-only. */
export const ChatDecisionControls = React.createContext<(DecisionControls & {id: string; key?:string}) | undefined>(undefined);

type Props = {
  controls?: DecisionControls;
  decision: PendingDecision;
  selectedIndex: number;
  focusRef?: React.RefObject<DecisionFocus | null>;
  composing: boolean;
  submitting: boolean;
  active?: boolean;
  answer?: string | null;
  expanded?: boolean;
  onExpandedChange?: (value: ExpandedChange) => void;
};

export function DecisionPanel({
  decision: sourceDecision,
  controls,
  selectedIndex,
  focusRef,
  composing,
  submitting,
  active = true,
  answer,
  expanded: controlledExpanded,
  onExpandedChange,
}: Props) {
  const t=useCopy();
  const chat=React.useContext(ChatDecisionControls);
  const actions=active && !composing && !submitting
    ? controls ?? (chat?.id===sourceDecision.decision_id && (!chat.key || chat.key===decisionKey(sourceDecision)) ? chat : undefined) : undefined;
  const optionActions=(index:number)=>actions ? {
    onSelect:()=>actions.select(index),onActivate:()=>actions.activate(index),
  } : {};
  const original=!active&&answer ? answeredDecisionView(sourceDecision,answer) : sourceDecision;
  const now = active ? Date.now() : undefined;
  const decision = projectRuntimeDecision(original, t, now);
  const [localExpanded, setLocalExpanded] = useState(false);
  const expanded = controlledExpanded ?? localExpanded;
  const changeExpanded = (value:ExpandedChange) => {
    if (controlledExpanded === undefined) setLocalExpanded(value);
    onExpandedChange?.(value);
  };
  const toggle=()=>changeExpanded(current=>!current);
  const showOptions = active || expanded;
  const permission = decision.kind === "permission";
  const unavailable = unavailableApproval(decision, now);
  // Expiration does not emit a Host event. Wake this card at its deadline
  // even if the next status poll is far away. Never submit on a timer.
  const end = active && permission && !unavailable ? approvalTime(decision.permission_request?.expires_at) : undefined;
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (end === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const remaining = end - Date.now();
      if (remaining <= 0) redraw();
      else timer = setTimeout(check, Math.min(remaining, 2147483647));
    };
    check();
    return () => clearTimeout(timer);
  }, [end]);
  const manual = decision.kind === "manual_execution";
  const request=decision.permission_request;
  const permissionView=request && decision!==original && permission ? permissionPresentation(request,t) : undefined;
  const setting=permissionView?.setting;
  const manualSetting=manual && decision!==original && searchChange(decision.manual_unit?.tool_name,decision.manual_unit?.arguments,t);
  const hasDetail=!active || (!manual && decision.kind!=="clarification") || Boolean(manualSetting);
  const answered=!active && Boolean(answer);
  const viewport = useContentViewport();
  const selectedLabel = useRef<DOMElement>(null);
  const detailStart = useRef<DOMElement>(null);
  const previousSelection = useRef(selectedIndex);
  const seekOnChange = useRef<boolean | null>(null);
  const seek = (details: boolean) => {
    const view = viewport?.current;
    if (!view) return;
    if (details && detailStart.current) view.scrollToElement(detailStart.current);
    else if (selectedLabel.current) {
      if (view.getPendingDelta()) view.scrollTo(view.getRenderedScrollTop());
      view.scrollIntoView(selectedLabel.current);
    }
  };
  useImperativeHandle(focusRef, () => ({
    key: decisionKey(decision),
    index: selectedIndex,
    visible: () => {
      const label = selectedLabel.current;
      const view = viewport?.current;
      if (!label || view?.getPendingDelta()) return false;
      const bounds = getElementRect(label);
      if (!bounds) return false;
      // A clipped last line alone is not enough to identify a short choice.
      const height = label.yogaNode?.getComputedHeight() ?? bounds.height;
      return bounds.height >= height || Boolean(view && height > view.getViewportHeight());
    },
    reveal: () => seek(false),
    detailsOpen: (permission || Boolean(manualSetting)) && expanded,
    showDetails: (open: boolean) => {
      if (open === expanded) return seek(open);
      seekOnChange.current = open;
      changeExpanded(open);
    },
  }));
  // Never steal scrolling when a virtualized row remounts during browsing.
  useLayoutEffect(() => {
    // Details can move the selected label. Seek after the new rows commit.
    if (active && seekOnChange.current === expanded) seek(expanded);
    else if (active && previousSelection.current !== selectedIndex) seek(false);
    seekOnChange.current = null;
    previousSelection.current = selectedIndex;
  }, [active, selectedIndex, viewport, expanded]);
  const heading = !active ? t({en:"Decision",zh:"待确认事项"})
    : manual ? t({en:"Manual · next step",zh:"Manual · 下一步"})
    : unavailable ? t({en:"Approval unavailable",zh:"授权请求已失效"})
    : permission ? t({en:"Permission required",zh:"需要授权"})
    : decision.kind === "execution_policy" ? t({en:"Confirm rules",zh:"确认执行规则"})
    : t({en:"Information requested",zh:"需要补充信息"});
  const independentGroup=active && decision.answer_mode==="incremental" && (decision.questions?.length || 0)>1;
  return (
    <DecisionCardFrame>
      <Box onClick={hasDetail ? toggle : undefined} clickMode="action" flexDirection="column" minWidth={0} alignSelf={answered ? "auto" : "flex-start"}>
        {answered ? <DecisionSummaryText decision={sourceDecision} answer={answer!}
          layout="inline"/> : <Text bold>
          {heading}
          {active && (permission || manualSetting) ? <Text dimColor>{expanded
            ? t({en:" · ← Hide technical details",zh:" · ← 收起技术详情"}) : t({en:" · → Show technical details",zh:" · → 查看技术详情"})}</Text> : null}
        </Text>}
      </Box>
      <AnimatedReveal expanded={showOptions}>
       <DetailViewport enabled={!active} framed={false} onClose={()=>changeExpanded(false)}>
        {answered && expanded ? <DecisionSummaryText decision={sourceDecision} answer={answer!} layout="stacked"/> : null}
        {independentGroup ? decision.questions!.map(q=><Box key={q.node_id} flexDirection="column" marginBottom={1}>
          <Box alignSelf="flex-start" maxWidth="100%" onClick={actions?.selectQuestion ? ()=>actions.selectQuestion!(q.node_id) : undefined}>
            <SelectionText selected={q.node_id===(decision.active_question_id || decision.questions![0]!.node_id)} variant="block">{q.question}</SelectionText>
          </Box>
          {q.recommendation?<Text dimColor>{t({en:"Suggestion: ",zh:"建议："})}{q.recommendation}</Text>:null}
        </Box>) : !answered ? <Text bold>
          {decision.round_position ? `${decision.round_position} · ` : ""}
          {decision.question}
        </Text> : null}
        {!answered && !independentGroup && decision.questions &&
        decision.questions.length > 1 &&
        !decision.round_position
          ? decision.questions.map((q) => (
              <Text key={q.node_id}>{q.question}</Text>
            ))
          : null}
        {decision.materials?.length ? <Box flexDirection="column" marginTop={1}>
          <Text dimColor>{t({en:"Supplementary material",zh:"补充材料"})}</Text>
          {decision.materials.map(material => <Text key={material.reference}>{material.summary}</Text>)}
        </Box> : null}

        <Text dimColor>
          {unavailable ? t({en:"Current status",zh:"当前状态"}) : permission ? t({en:"Why approval is needed",zh:"为何需要授权"}) : manual ? t({en:"Advancement",zh:"推进方式"}) : t({en:"Information needed",zh:"需要补充的信息"})}:{" "}{decision.why_user_must_decide}
        </Text>
        {!independentGroup && decision.recommendation?<Text dimColor>{t({en:"Suggestion: ",zh:"建议："})}{decision.recommendation}</Text>:null}
        {manual && decision.manual_unit && (!manualSetting || expanded) ? <Box ref={detailStart} flexDirection="column">
          <Text>{decision.manual_unit.tool_name}</Text>
          <Text dimColor>{JSON.stringify(decision.manual_unit.arguments, null, 2).slice(0, 1200)}
            {JSON.stringify(decision.manual_unit.arguments, null, 2).length > 1200 ? "…" : ""}</Text>
        </Box> : null}
        {request?.tool_name==="configure_capability" && typeof decision.display_context?.setting_mode==="string"
          ? <Text>{t({en:"Web search applies to all projects using this configuration",
            zh:"网页搜索设置会影响使用此配置的所有项目"})}{!setting ? " · " + decision.display_context.setting_mode : ""}</Text> : null}
        {request && (!(setting || permissionView?.workbench) || expanded || unavailable) ? <Box ref={detailStart} flexDirection="column">
          {expanded && decision.task_id ? <Text dimColor>{t({en:"Task ",zh:"任务 "})}{decision.task_id}</Text> : null}
          {!permissionView && request.purpose ? <Text>{t({en:"Purpose: ",zh:"用途："})}{request.purpose}</Text> : null}
          <Text>{t({en:"Target: ",zh:"目标："})}{request.resource}</Text>
          <Text dimColor>{t({en:"Operation: ",zh:"操作："})}{request.tool_name} · {permissionView?.effect || request.effect}</Text>
          {request.arguments_preview ? <Text dimColor>
            {t({en:"Invocation: ",zh:"调用："})}{request.arguments_preview}
          </Text> : null}
          {expanded && request.api_details && request.api_details!==[request.tool_name,request.effect,request.resource].join(" · ")
            ? <Text dimColor>{t({en:"Technical details: ",zh:"技术详情："})}{request.api_details}</Text> : null}
        </Box> : null}
        <Box flexDirection="column" marginTop={1}>
          {decision.options.map((option, index) => {
            const selected = active && index === selectedIndex;
            return (
              <DecisionOption key={`${decision.decision_id}:${index}`} index={index} selected={selected}
                  labelRef={selected ? selectedLabel : undefined}
                  disabled={active && Boolean(unavailable) && option.action!=="deny"} {...optionActions(index)} label={<>
                  {active && index<9 && applicationBindings.label("decision.option"+(index+1))!==String(index+1) ? "["+applicationBindings.label("decision.option"+(index+1))+"] " : ""}{option.label}
                  {option.recommended ? t({en:" · recommended",zh:" · 建议"}) : ""}
                </>}>
                {manual ? null : unavailable ? (option.action==="deny" ? <Text>{option.immediate_effect}</Text> : null) : permission ? (
                  <>
                    <Text> {t({en:"Effect: ",zh:"行为："})}{option.immediate_effect}</Text>
                    {option.risks ? <Text> {t({en:"Risk: ",zh:"风险："})}{option.risks}</Text> : null}
                    {!expanded && option.action === "allow_once" && decision.permission_request?.expires_at &&
                      !decision.options.some(o => o.action === "allow_task") ? (
                        <Text dimColor> {option.reversibility}</Text>
                      ) : null}
                    {expanded || option.action==="allow_task" ? (
                      <>
                        <Text dimColor> {t({en:"Principle: ",zh:"依据："})}{option.principle}</Text>
                        <Text dimColor> {t({en:"Then: ",zh:"后续："})}{option.downstream_effect}</Text>
                        <Text dimColor>
                          {" "}
                          {t({en:"Reversibility: ",zh:"可逆性："})}{option.reversibility}
                        </Text>
                      </>
                    ) : null}
                  </>
                ) : decision.kind === "clarification" ? (
                  <>
                  {option.description || option.immediate_effect ? <Text dimColor> {option.description || option.immediate_effect}</Text> : null}
                  {answered && expanded ? <>
                    {option.description && option.immediate_effect && option.description!==option.immediate_effect
                      ? <Text> {t({en:"Effect: ",zh:"行为："})}{option.immediate_effect}</Text> : null}
                    {option.principle ? <Text dimColor> {t({en:"Principle: ",zh:"依据："})}{option.principle}</Text> : null}
                    {option.downstream_effect ? <Text dimColor> {t({en:"Then: ",zh:"后续："})}{option.downstream_effect}</Text> : null}
                    {option.risks ? <Text> {t({en:"Risk: ",zh:"风险："})}{option.risks}</Text> : null}
                    {option.reversibility ? <Text dimColor> {t({en:"Reversibility: ",zh:"可逆性："})}{option.reversibility}</Text> : null}
                  </> : null}
                  </>
                ) : (
                  <>
                    {option.description || option.immediate_effect ? <Text>{option.description || option.immediate_effect}</Text> : null}
                    {option.risks ? <Text> {t({en:"Risk: ",zh:"风险："})}{option.risks}</Text> : null}
                    {expanded ? <>
                      <Text dimColor> {t({en:"Principle: ",zh:"依据："})}{option.principle}</Text>
                      <Text dimColor> {t({en:"Downstream: ",zh:"后续影响："})}{option.downstream_effect}</Text>
                      <Text dimColor> {t({en:"Reversibility: ",zh:"可逆性："})}{option.reversibility}</Text>
                    </> : null}
                  </>
                )}
              </DecisionOption>
            );
          })}
          {active && decision.allow_free_form ? <Box ref={selectedIndex===decision.options.length ? selectedLabel : undefined} alignSelf="flex-start" maxWidth="100%"
            onClick={selectionClick(optionActions(decision.options.length))}>
            <SelectionText selected={selectedIndex===decision.options.length} variant="block">
              {t({en:"Other / direct reply",zh:"其他 / 直接输入"})}
            </SelectionText>
          </Box> : null}
        </Box>
       </DetailViewport>
      </AnimatedReveal>
      {active && submitting ? (
        <Text dimColor>{t({en:"Submitting the reply…",zh:"正在提交答复…"})}</Text>
      ) : null}
    </DecisionCardFrame>
  );
}
