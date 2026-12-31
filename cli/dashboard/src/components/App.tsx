import {usePublishInbox} from "./PublishInbox.js";
import {label,processDisplayStatus} from "../ui/runtimeLabels.js";
import {isFooterDrawer} from "../ui/overlayLayout.js";
import {FooterDrawer} from "./FooterDrawer.js";
import {projectRuntimeDecision} from "../ui/decisionCopy.js";
import {copy,type Copy} from "../ui/pageContract.js";
import {LanguageContext} from "../ui/PageFrame.js";
import type {PublishStateStore} from "../state/publishLocalState.js";
import {DiffLayoutContext} from "../theme/diffLayoutContext.js";
// src/components/App.tsx — Three-scene routing with createStore
import React, { useCallback, useMemo, useState, useRef, useEffect, useLayoutEffect } from "react";
import { Box, Text, useApp, useTerminalSize, type ScrollBoxHandle } from "@anthropic/ink";
import { useManagedInput as useInput,useScrollInput } from "../input/runtime.js";
import {NativeHostClient, type BackendClient} from "../backend/client.js";
import {llmRouteOptions, type CreatedProject, type RouteOptions} from "../backend/tools.js";
import { colors, contextPct } from "../theme/index.js";
import { useGitgoData } from "../hooks/useGitgoData.js";
import { useLoopData, type ProcessInfo } from "../hooks/useLoopData.js";
import { useExperiencePending } from "../hooks/useExperiencePending.js";
import {useAdvancement} from "../hooks/useAdvancement.js";
import {FormulaFeedback} from "./MarkdownReader.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {isBindingAction} from "../input/router.js";
import {matchChord} from "../input/bindings.js";
import { useLLMConfig } from "../hooks/useLLMConfig.js";
import { createReducerStore, reducer, useStore, initialAppState, type AppState, type AppAction, type OverlayType, type Scene } from "../state/store.js";
import { getCommands, type CommandContext } from "../commands.js";
import { ChatDecisionControls } from "./DecisionPanel.js";
import { acceptCommandSuggestion, activateDecisionOption, resolveSceneKey, type InputContext, type InputAction, type TextBuffer, type TextOp } from "../input/keymap.js";
import type { ChatScrollHandle, PendingDecision } from "../types.js";
import type { ChatExecution, SubmitDelegation } from "../chat/sendChat.js";
import {decisionInputOptions, decisionKey, unavailableApproval} from "../ui/decisionCopy.js";
import {projectRound, answerRound, previousRound, moveRoundQuestion} from "../hooks/decisionRound.js";
import { enterProjectEffect, isDelegationCommand, runCommandEffect, stopProcessEffect, type RunCommandDeps, type StopProcessDeps } from "../effects/run.js";
import { noticeToActions } from "../notices.js";
import { useTextInput, type UseTextInputReturn, applyTextOp as applyTextOpToBuf } from "../hooks/useTextInput.js";
import { Overview } from "./Overview.js";
import { LoadingStatus } from "./LoadingStatus.js";
import { ProjectWorkspace } from "./ProjectWorkspace.js";
import { ProcessList, visibleBProcesses, useProcessSelection } from "./ProcessList.js";
import { AgentDetail, AgentDetailScene } from "./AgentDetail.js";
import { CommandBar, type FooterConfig } from "./CommandBar.js";
import { RunningBStrip } from "./RunningBStrip.js";
import type { NotificationGroup } from "./NotificationDrawer.js";
import { renderOverlay } from "./overlays.js";
import { interruptible } from "./InterruptPanel.js";
import { InputLayer, ScrollableInputLayer } from "../input/runtime.js";
import { notifyGeneralConfigChanged, useGeneralConfig } from "../hooks/useGeneralConfig.js";
import {useBindingSettings} from "../input/runtime.js";
import { runningWorkers } from "../daemon/agentLabels.js";
import { editPromptExternally } from "../utils/externalPromptEditor.js";

export type StartupSmokeTask = {
  project: string;
  message: string;
  manualDelegation?: boolean;
  autoAllowOnce?: boolean;
};

function processRuntimeStatus(process: ProcessInfo | undefined, t:(value:Copy)=>string): string {
  if (!process) return "";
  const parts: string[] = [];
  parts.push(label(processDisplayStatus(process),t));
  return parts.filter(Boolean).join(" · ");
}

type Props = {
  publishState?: PublishStateStore;
  client: BackendClient;
  refreshSec?: number;
  startupSmokeTask?: StartupSmokeTask;
  startupTerminalSetup?: boolean;
  startupNotice?: string;
  onTerminalSetupComplete?: () => Promise<{completed: boolean; message: string}>;
  onUpdateExit?: () => Promise<void>;
};

// A new workspace has no storage ID until its first task starts. Keep the
// live conversation when that ID arrives. A known ID changing or disappearing
// still retires the controller, as does any change of project or workspace.
function useConversationKey(project: string | null, workspace?: string, projectId?: string) {
  const id = projectId || "";
  const [owner, setOwner] = useState({project, workspace, id, key: 0});
  const sameLocation = owner.project === project && owner.workspace === workspace;
  if (sameLocation && owner.id === id) return owner.key;
  const firstId = sameLocation && !!project && !!workspace && !owner.id && !!id;
  const key = firstId ? owner.key : owner.key + 1;
  setOwner({project, workspace, id, key});
  return key;
}

export function App({ client, refreshSec = 5, startupSmokeTask, startupTerminalSetup = false,
  startupNotice = "", onTerminalSetupComplete, onUpdateExit, publishState }: Props) {
  const [appStore] = useState(() => createReducerStore<AppState, AppAction>(reducer, initialAppState()));
  const { exit } = useApp();
  const { columns: termCols, rows: termRows } = useTerminalSize();
  const { projects, loading, error, refresh } = useGitgoData(client, refreshSec);
  const { providers: globalProviders, fetchStatus: fetchGlobalLLM } = useLLMConfig(client);
  const generalConfig = useGeneralConfig(client);
  const inputSettings = generalConfig.keyboardBindings;
  useBindingSettings(inputSettings);
  const t=useCallback((value:Copy)=>copy(value,generalConfig.language),[generalConfig.language]);

  const scene = useStore(appStore, (s) => s.scene);
  const activeProject = useStore(appStore, (s) => s.activeProject);
  const activeProjectRecord = projects.find(project => project.name === activeProject);
  const experiencePending = useExperiencePending(client, scene === "projects" ? null : activeProject,
    activeProjectRecord?.project_id);
  const experiencePendingCount = experiencePending?.items.length ?? 0;
  const conversationKey = useConversationKey(activeProject, activeProjectRecord?.workspace, activeProjectRecord?.project_id);
  const projectBinding=JSON.stringify([activeProject,activeProjectRecord?.project_id,activeProjectRecord?.workspace]);
  const loopData = useLoopData(client, scene === "projects" ? null : activeProject, 2,projectBinding);
  const { providers, processes } = loopData;
  const activeAgentId = useStore(appStore, (s) => s.activeAgentId);
  const advancement = useAdvancement(client, scene === "workspace" || scene === "agent_detail" ? activeProject : null,
    scene === "agent_detail" ? activeAgentId || "" : "", processes, projectBinding, loopData.daemonOnline);
  const processListSelIdx = useStore(appStore, (s) => s.processListSelIdx);
  const statusBarSelection = useStore(appStore, (s) => s.statusBarSelection);
  const sel = useStore(appStore, (s) => s.sel);
  const mode = useStore(appStore, (s) => s.mode);
  const cmdResult = useStore(appStore, (s) => s.cmdResult);
  const overlayStack = useStore(appStore, (s) => s.overlayStack);
  const suggestionIdx = useStore(appStore, (s) => s.suggestionIdx);
  const refreshKey = useStore(appStore, (s) => s.refreshKey);
  const chatInputFocused = useStore(appStore, (s) => s.chatInputFocused);
  const statusBarFocused = useStore(appStore, (s) => s.statusBarFocused);
  const decisionSelection = useStore(appStore, (s) => s.decisionSelection);
  const decisionComposing = useStore(appStore, (s) => s.decisionComposing);
  const decisionSubmitting = useStore(appStore, (s) => s.decisionSubmitting);

  const dispatch = appStore.dispatch;
  const [createdProject, setCreatedProject] = useState<CreatedProject | null>(null);
  const previousProjects = useRef(projects);
  useLayoutEffect(() => {
    const prior = previousProjects.current;
    previousProjects.current = projects;
    if (prior === projects || scene !== "projects") return;
    const selected = prior[sel];
    const index = selected ? projects.findIndex(p => p.name === selected.name && p.workspace === selected.workspace) : -1;
    const next = index >= 0 ? index : Math.max(0, Math.min(sel, projects.length - 1));
    if (sel !== next) dispatch({type:"select_project", index:next});
  }, [projects, sel, scene, dispatch]);
  useEffect(() => {
    if (!createdProject) return;
    if (scene !== "projects") {setCreatedProject(null); return;}
    const index = projects.findIndex(p => p.name === createdProject.name && p.workspace === createdProject.workspace);
    if (index >= 0) {
      dispatch({type:"select_project", index});
      setCreatedProject(null);
    }
  }, [createdProject, projects, scene, dispatch]);
  const [routeOptions, setRouteOptions] = useState<RouteOptions | null>(null);
  const showRouteStatus = scene === "workspace";
  useEffect(() => {
    if (!showRouteStatus || client.supportsOperation?.("provider.route.options") === false) return;
    let epoch = 0;
    let active = true;
    const read = () => {
      const sequence = ++epoch;
      void llmRouteOptions(client).then(value => {
        if (active && sequence === epoch && Array.isArray(value?.providers)) setRouteOptions(value);
      }).catch(() => {});
    };
    const unsubscribe = client.subscribeEvents?.(event => {
      if (["provider_configuration_changed","provider_request_preferences_changed","provider_switched"].includes(String(event.event))) read();
    });
    read();
    return () => {active = false; unsubscribe?.();};
  }, [client, refreshKey, showRouteStatus]);
  const routeProvider = routeOptions?.providers.find(provider => provider.provider_id === routeOptions.active_provider);
  const routeModel = routeProvider?.models.find(model => model.model_id === routeProvider.model_id);
  const effortShortcut = routeProvider && routeModel && (routeModel.levels.length > 0 || routeModel.effort)
    ? {...routeModel, provider_id: routeProvider.provider_id, revision: routeProvider.revision} : undefined;
  const commandFeedback = useFeedback({kind: "page", id: JSON.stringify([scene, activeProject, activeAgentId])});
  const readerFeedback = useFeedback({kind: "page", id: JSON.stringify([scene, activeProject, activeAgentId, overlayStack.length])});
  const showCommandFeedback = commandFeedback.show;
  const clearCommandFeedback = commandFeedback.clear;
  const inputRevision = useRef(0);

  // ── Text input hooks ─────────────────────────────────────
  const draftScope = scene==="agent_detail"
    ? (activeProject||"")+":B:"+(processes[activeAgentId||""]?.session_id||activeAgentId||"")
    : scene==="workspace" ? (activeProject||"")+":A" : "navigation";
  // Answering a live question must not consume the next message's draft.
  const [rawDecision, setPendingDecision] = useState<PendingDecision | null>(null);
  const draftInput = useTextInput("",draftScope);
  const answerInput = useTextInput("");
  const textInput = rawDecision ? answerInput : draftInput;
  const cmdInput = useTextInput("");
  const llmCmdInput = useTextInput("");

  // Auto-defocus: when text becomes empty, return focus to list
  useEffect(() => {
    if (textInput.value === "" && chatInputFocused) {
      dispatch({ type: "set_chat_input_focused", focused: false });
    }
  }, [textInput.value, chatInputFocused, dispatch]);

  // Command feedback auto-dismiss: transient result text fades after 4s.
  useEffect(() => {
    if (!cmdResult) return;
    const t = setTimeout(() => dispatch({ type: "set_cmd_result", text: "" }), 4000);
    return () => clearTimeout(t);
  }, [cmdResult, dispatch]);

  // ── Overlay stack helpers ────────────────────────────────
  const pushOverlay = useCallback((type: OverlayType, props?: Record<string, any>) => {
    cmdInput.setValue("");
    dispatch({ type: "push_overlay", overlay: type, props });
  }, [dispatch, cmdInput]);
  const [notificationSelection, setNotificationSelection] = useState("");
  const popOverlay = useCallback(() => {
    if (appStore.getState().overlayStack.at(-1)?.type === "notificationDrawer") setNotificationSelection("");
    llmCmdInput.setValue("");
    setFooterOverride(null);
    dispatch({ type: "pop_overlay" });
  }, [appStore, dispatch, llmCmdInput]);

  const [terminalSetupNeeded, setTerminalSetupNeeded] = useState(startupTerminalSetup);
  const terminalSetupShown = useRef(false);
  const terminalSetupObserved = useRef(false);
  useEffect(() => {
    if (terminalSetupNeeded && !terminalSetupShown.current) {
      terminalSetupShown.current = true;
      pushOverlay("configPanel", {initialTab: "work", initialSetting: "terminal"});
    }
  }, [terminalSetupNeeded, pushOverlay]);
  const initialTerminalPanelOpen = overlayStack.some(overlay =>
    overlay.type === "configPanel" && overlay.props?.initialSetting === "terminal");
  useEffect(() => {
    if (initialTerminalPanelOpen) terminalSetupObserved.current = true;
    else if (terminalSetupObserved.current) setTerminalSetupNeeded(false);
  }, [initialTerminalPanelOpen]);
  const onSettingSaved = useCallback(async (key: string) => {
    if (key !== "launcher.terminal" || !terminalSetupNeeded || !initialTerminalPanelOpen) return;
    const result = await onTerminalSetupComplete?.();
    if (result?.completed) setTerminalSetupNeeded(false);
    return result?.message;
  }, [terminalSetupNeeded, initialTerminalPanelOpen, onTerminalSetupComplete]);

  // First-launch: if no projects AND no global LLM provider, force LLM config.
  // Global provider fetch is async, so gate the decision on its completion.
  const [firstLaunchChecked, setFirstLaunchChecked] = useState(false);
  const [globalLLMFetched, setGlobalLLMFetched] = useState(false);
  useEffect(() => {
    let alive = true;
    fetchGlobalLLM().then(() => { if (alive) setGlobalLLMFetched(true); });
    return () => { alive = false; };
  }, [fetchGlobalLLM]);

  useEffect(() => {
    if (!terminalSetupNeeded && overlayStack.length === 0 && !loading && !error && globalLLMFetched && !firstLaunchChecked &&
        projects.length === 0 && !activeProject && globalProviders.length === 0) {
      setFirstLaunchChecked(true);
      pushOverlay("configPanel", {initialTab: "providers"});
    }
  }, [terminalSetupNeeded, overlayStack.length, loading, error, globalLLMFetched, firstLaunchChecked, projects.length, activeProject, globalProviders.length, pushOverlay]);

  // ── Status text derivation ──────────────────────────────
  const [screenStatusText, setScreenStatusText] = useState(startupNotice);
  const [footerOverride, setFooterOverride] = useState<FooterConfig | null>(null);
  const [roundDraft, setRoundDraft] = useState<{id: string; answers: Record<string, string>; nodeId?:string}>({id: "", answers: {}});
  const roundAnswers = roundDraft.id === decisionKey(rawDecision) ? roundDraft.answers : {};
  const roundNodeId = roundDraft.id === decisionKey(rawDecision) ? roundDraft.nodeId : undefined;
  const pendingDecision = projectRound(rawDecision, roundAnswers, roundNodeId);
  const notificationGroups: NotificationGroup[] = [];
  const inbox=usePublishInbox(client,activeProject||"",scene==="workspace"&&
    (!overlayStack.length||overlayStack.at(-1)?.type==="notificationDrawer")&&!pendingDecision&&mode==="NORMAL",
    termRows||24,generalConfig.language==="zh",watchId=>pushOverlay("publishPanel",{project:activeProject,watchId}),
    statusBarFocused||!!overlayStack.length,()=>dispatch({type:"set_status_bar_focused",focused:false}));
  if (inbox.count) notificationGroups.push({id:"publish",label:{en:"Collaboration pending",zh:"协作待办"},count:inbox.count,
    onOpen:()=>{dispatch({type:"pop_overlay"});inbox.activate();}});
  if (activeProject && experiencePendingCount > 0) {
    notificationGroups.push({
      id: "experience", label: { en: "Experience pending", zh: "经验待办" },
      count: experiencePendingCount,
      onOpen: () => pushOverlay("runtimeMenu", { project: activeProject, openExperiencePending: true }),
    });
  }
  const notificationCount = notificationGroups.reduce((total, group) => total + group.count, 0);

  // Only the conditions shortcut may bind an editable, translated prefix to
  // a choice. Typing or pasting the same words in a free reply grants nothing.
  const replyChoice = useRef<{question:string; index:number; original:string; prefix:string; wire:string} | null>(null);
  const questionKey = JSON.stringify([draftScope, pendingDecision?.decision_id, pendingDecision?.active_question_id, pendingDecision?.round_position]);
  const choiceStillMatches = (answer:string) => {
    const bound = replyChoice.current;
    return bound && decisionComposing && pendingDecision && decisionInputOptions(pendingDecision).decisionAllowFreeForm && bound.question === questionKey
      && bound.original === pendingDecision.options[bound.index]?.label && answer.startsWith(bound.prefix) ? bound : null;
  };
  useLayoutEffect(() => {
    if (!choiceStillMatches(answerInput.value)) replyChoice.current = null;
  });
  const materializeReply = (text: string) => {
    const answer = textInput.materialize(text);
    const bound = choiceStillMatches(answer);
    return bound ? (bound.wire + answer.slice(bound.prefix.length)).trimEnd() : answer;
  };
  const submitInput = (text: string) => {
    if (rawDecision?.questions?.length) {
      const result = answerRound(rawDecision, roundAnswers, text, roundNodeId);
      if (!result.instruction) {
        setRoundDraft({id: decisionKey(rawDecision), answers: result.answers});
        dispatch({type: "set_decision_submitting", submitting: false});
        textInput.setValue("");
        return;
      }
      // Keep the final question editable if Host rejects the submitted round.
      sendChatRef.current(result.instruction);
    } else sendChatRef.current(text);
  };
  const [chatBusy, setChatBusy] = useState(false);
  const [activeExecution, setActiveExecution] = useState<ChatExecution | null>(null);
  const activeChatProcessId = activeExecution?.processId;
  const activeChatRequestId = activeExecution?.requestId;
  const sendChatRef = useRef<(text: string) => void>(() => {});
  const sendChatReadyRef = useRef(false);
  const manualCreateRef = useRef<SubmitDelegation>(() => "rejected");
  const delegationPending = useRef(false);
  const projectsScroll=useRef<ScrollBoxHandle>(null);
  useScrollInput(projectsScroll,overlayStack.length===0 && !cmdInput.value.startsWith("/"));
  const chatScrollRef = useRef<ChatScrollHandle | null>(null);
  const processesRef = useRef(processes);
  const [cacheSamples, setCacheSamples] = useState<Record<string, number | null>>({});

  useEffect(() => { processesRef.current = processes; }, [processes]);
  useEffect(() => {
    if (!(client instanceof NativeHostClient)) return;
    return client.subscribeEvents(event => {
      if (event.event === "config_changed") {
        notifyGeneralConfigChanged();
        return;
      }
      if (event.event === "config_error") {
        dispatch({type: "set_cmd_result", text: String(event.message || t({en:"Configuration was not applied",zh:"配置未应用"}))});
        return;
      }
      if (event.event === "worktree_unavailable" && event.project === activeProject) {
        showCommandFeedback(String(event.reason || t({en:"Worktree unavailable",zh:"工作树不可用"})), {tone:"warning"});
        return;
      }
      if (event.event !== "deletion_status") return;
      dispatch({type:"set_cmd_result", text:String(event.message || t({en:"Deletion "+event.state,zh:"删除状态："+event.state}))});
    });
  }, [activeProject, client, dispatch, showCommandFeedback, t]);
  useEffect(() => {
    const sample = () => {
      const next: Record<string, number | null> = {};
      for (const process of Object.values(processesRef.current)) {
        const summary = process.cache_summary;
        const eligible = Number(summary?.eligible_input_tokens || 0);
        const input = Number(summary?.input_tokens || 0);
        next[process.process_id] = eligible > 0
          ? Number(summary?.eligible_hit_ratio || 0) * 100
          : input > 0
            ? Number(summary?.raw_hit_ratio || 0) * 100
            : null;
      }
      setCacheSamples(next);
    };
    sample();
    const timer = setInterval(sample, 60_000);
    return () => clearInterval(timer);
  }, [activeProject]);
  // Give a newly opened or recovered process its first persisted cache sample
  // immediately. Existing entries still refresh only on the minute timer.
  useEffect(() => {
    setCacheSamples(current => {
      let changed = false;
      const next = {...current};
      for (const process of Object.values(processes)) {
        if (Object.prototype.hasOwnProperty.call(next, process.process_id)) continue;
        const summary = process.cache_summary;
        const eligible = Number(summary?.eligible_input_tokens || 0);
        const input = Number(summary?.input_tokens || 0);
        next[process.process_id] = eligible > 0
          ? Number(summary?.eligible_hit_ratio || 0) * 100
          : input > 0
            ? Number(summary?.raw_hit_ratio || 0) * 100
            : null;
        changed = true;
      }
      return changed ? next : current;
    });
  }, [processes]);

  // Running/pending B agents derived directly from the live process map (single
  // source of truth) — avoids the stale-callback indirection that left the footer
  // strip empty until a re-entry.
  const runningB = useMemo(() => runningWorkers(processes), [processes]);
  const runningBIds = useMemo(() => runningB.map(process => process.process_id), [runningB]);
  const notificationFocused = statusBarFocused && notificationCount > 0 && statusBarSelection === "notifications";
  useEffect(() => {
    if (!statusBarFocused || scene !== "workspace") return;
    const available = statusBarSelection === "notifications" ? notificationCount > 0
      : statusBarSelection === "model" ? !!routeModel
      : statusBarSelection === "effort" ? !!effortShortcut : statusBarSelection < runningB.length;
    if (available) return;
    if (runningB.length) dispatch({type:"select_status_bar",selection:0});
    else if (routeModel) dispatch({type:"select_status_bar",selection:"model"});
    else if (notificationCount) dispatch({type:"select_status_bar",selection:"notifications"});
    else dispatch({type:"set_status_bar_focused",focused:false});
  }, [dispatch, scene, statusBarSelection, statusBarFocused, notificationCount, runningB.length, routeModel, Boolean(effortShortcut)]);

  // Context utilization — leftmost in the bottom status bar, non-selectable.
  const mainAgentRuntimeStatus = useMemo(() => {
    const root = Object.values(processes)
      .filter((p) => p.parent_id === null)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    const parts = [processRuntimeStatus(root,t)];
    if (loopData.storage && loopData.storage.level !== "ok") {
      parts.push(t({en:"Storage: ",zh:"存储："})+label(loopData.storage.level,t));
    }
    return parts.filter(Boolean).join(" · ");
  }, [processes, loopData.storage, t]);

  const mainAgentContextPct = useMemo(() => {
    const root = Object.values(processes)
      .filter((p) => p.parent_id === null)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    return contextPct(root?.estimated_tokens || 0, root?.context?.limit);
  }, [processes]);

  const mainCacheProcess = useMemo(() =>
    Object.values(processes)
      .filter((p) => p.parent_id === null)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.process_id, [processes]);
  const mainAgentCachePct = mainCacheProcess ? cacheSamples[mainCacheProcess] ?? null : null;

  const activeAgentRuntimeStatus = useMemo(() => {
    const p = activeAgentId ? processes[activeAgentId] : null;
    return processRuntimeStatus(p || undefined,t);
  }, [activeAgentId, processes, t]);

  const activeAgentContextPct = useMemo(() => {
    const p = activeAgentId ? processes[activeAgentId] : null;
    return contextPct(p?.estimated_tokens || 0, p?.context?.limit);
  }, [activeAgentId, processes, t]);
  const activeAgentCachePct = activeAgentId ? cacheSamples[activeAgentId] ?? null : null;

  const derivedStatus = useMemo(() => {
    const online = projects.filter((p) => p.daemonOnline).length;
    const total = projects.length;
    const provCount = providers.length;
    switch (scene) {
      case "projects": {
        if (projects.some(project => project.summaryPending)) {
          return t({en:`${total} project${total === 1 ? "" : "s"} · Reading runtime status`,zh:`${total} 个项目 · 正在读取运行状态`});
        }
        return generalConfig.language === "zh"
          ? `${total} 个项目 · ${online} 个运行时在线`
          : `${total} project${total === 1 ? "" : "s"} · ${online} active runtime${online === 1 ? "" : "s"}`;
      }
      case "workspace": {
        // Status text is rendered by RunningBStrip (single horizontal line).
        return mainAgentRuntimeStatus;
      }
      case "agent_detail": {
        const waitingQuestions = loopData.pendingQuestions.length;
        return [activeAgentRuntimeStatus, waitingQuestions ? t({en:`${waitingQuestions} question${waitingQuestions === 1 ? "" : "s"} pending`,zh:`${waitingQuestions} 个问题待答复`}) : ""]
          .filter(Boolean)
          .join(" · ");
      }
      case "process_list":
        return screenStatusText ||
          (provCount > 0
            ? t({en:`● ${online}/${total} daemons  |  ${provCount} providers`,zh:`● ${online}/${total} 个运行时在线  |  ${provCount} 个服务商`})
            : t({en:`● ${online}/${total} daemons online  |  ${total} projects`,zh:`● ${online}/${total} 个运行时在线  |  ${total} 个项目`}));
      default:
        return t({en:`● ${online}/${total} daemons online  |  ${total} projects`,zh:`● ${online}/${total} 个运行时在线  |  ${total} 个项目`});
    }
  }, [scene, projects, providers, screenStatusText, activeAgentRuntimeStatus, mainAgentRuntimeStatus, generalConfig.language, loopData.pendingQuestions.length, t]);

  const previousDecisionId = useRef("");
  useEffect(() => {
    const nextId = `${decisionKey(pendingDecision)}:${pendingDecision?.active_question_id || pendingDecision?.round_position || ""}`;
    if (nextId === previousDecisionId.current) return;
    previousDecisionId.current = nextId;
    const recommended = pendingDecision?.options.findIndex((option) => option.recommended) ?? -1;
    dispatch({ type: "set_decision_selection", index: recommended >= 0 ? recommended : 0 });
    dispatch({ type: "set_decision_composing", composing: false });
    dispatch({ type: "set_decision_submitting", submitting: false });
    answerInput.setValue("");
  }, [pendingDecision, dispatch, answerInput]);

  const handleDecisionChange = useCallback((decision: PendingDecision | null) => {
    setPendingDecision(decision);
  }, []);

  const handleSendSettled = useCallback(() => {
    dispatch({ type: "set_decision_submitting", submitting: false });
  }, [dispatch]);

  // ── Suggestions ─────────────────────────────────────────
  const suggestions = useMemo(() => {
    if (mode !== "COMMAND") return [];
    return getCommands(scene, cmdInput.value, generalConfig.language);
  }, [mode, cmdInput.value, scene, generalConfig.language]);

  // The project list keeps command mode mounted between commands. An index
  // from a previous query must not pick a different row in a fresh result set.
  useLayoutEffect(() => {
    if (appStore.getState().suggestionIdx !== 0) dispatch({type:"set_suggestion_idx", index:0});
  }, [appStore, dispatch, scene, cmdInput.value]);

  // ── Command context (inject deps) ───────────────────────
  const visibleProcesses = useMemo(() => visibleBProcesses(processes), [processes]);
  const processListIds = useMemo(() => visibleProcesses.map(row => row.process_id), [visibleProcesses]);
  const editingProcessCommand = scene === "process_list" && cmdInput.value.startsWith("/");
  const selectedProcessIndex = useProcessSelection(activeProject, processListIds, processListSelIdx, editingProcessCommand);
  useLayoutEffect(() => {
    if (selectedProcessIndex >= 0 && selectedProcessIndex !== processListSelIdx) dispatch({type: "select_process", index: selectedProcessIndex});
  }, [selectedProcessIndex, processListSelIdx, dispatch]);
  const cmdCtx: CommandContext = useMemo(() => ({
    language: generalConfig.language,
    client,
    projects,
    sel,
    activeProject,
    refresh,
    scene,
    selectedProcessId: scene === "process_list"
      ? visibleProcesses[selectedProcessIndex]?.process_id
      : undefined,
    refreshProcesses: loopData.refresh,
    createB: (text: string) => manualCreateRef.current(text),
    activeProcessId: scene === "agent_detail"
      ? (activeAgentId || undefined)
      : Object.values(processes)
          .filter((p) => p.parent_id === null)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.process_id,
  }), [client, projects, sel, activeProject, refresh, scene, activeAgentId, processes, visibleProcesses, selectedProcessIndex, loopData.refresh, generalConfig.language]);

  // ── Unified scene navigation ──────────────────────────
  const navigate = useCallback(
    (scene: Scene, patch: Partial<Pick<AppState, "activeProject" | "activeAgentId" | "processListSelIdx">> = {}) => {
      cmdInput.setValue("");
      dispatch({ type: "navigate", scene, patch });
    },
    [dispatch, textInput, cmdInput],
  );

  useEffect(() => {
    if (loading || error || !activeProject || scene === "projects") return;
    if (!projects.some(project => project.name === activeProject)) {
      navigate("projects", {activeProject: null, activeAgentId: null});
      dispatch({type: "set_cmd_result", text: t({en:`Project '${activeProject}' left the active list. Open /bin to restore it.`,zh:`项目“${activeProject}”已移出活动列表，可在 /bin 恢复。`})});
    }
  }, [projects, loading, error, activeProject, scene, navigate, dispatch]);

  // Explicit terminal smoke mode enters the real workspace scene and submits
  // one task through the same sendChatRef used by keyboard input.  It is inert
  // in normal launches and intentionally does not bypass App/ChatPanel render.
  const startupSmokeSent = useRef(false);
  const startupSmokeDecisionsAnswered = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!startupSmokeTask || terminalSetupNeeded || overlayStack.length || startupSmokeSent.current || loading || loopData.loading) return;
    if (!projects.some((item) => item.name === startupSmokeTask.project)) return;
    if (scene !== "workspace" || activeProject !== startupSmokeTask.project) {
      navigate("workspace", { activeProject: startupSmokeTask.project });
      return;
    }
    // A machine-generated option answer has authority only when the exact
    // durable decision identity has reached useChat.  Submitting earlier can
    // silently turn it into a fresh chat, while marking the one-shot smoke as
    // consumed before recovery finishes.
    if (
      startupSmokeTask.message.startsWith("Choose option ")
      && !pendingDecision
    ) return;
    let attempts = 0;
    const timer = setInterval(() => {
      if (startupSmokeSent.current) {
        clearInterval(timer);
        return;
      }
      attempts += 1;
      if (sendChatReadyRef.current) {
        if (startupSmokeTask.manualDelegation) {
          const submitted = manualCreateRef.current(startupSmokeTask.message);
          if (typeof submitted !== "string") {
            startupSmokeSent.current = true;
            clearInterval(timer);
          }
        } else {
          startupSmokeSent.current = true;
          clearInterval(timer);
          sendChatRef.current(startupSmokeTask.message);
        }
      } else if (attempts >= 100) {
        clearInterval(timer);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [
    startupSmokeTask, terminalSetupNeeded, overlayStack.length, loading, loopData.loading, projects, scene,
    activeProject, navigate, pendingDecision,
  ]);

  // Formal terminal smoke runs may automate only the user's selection; they
  // still exercise the normal durable decision UI and sendChat path.  Wait for
  // the permission card to exist first so execution can never precede consent.
  useEffect(() => {
    if (!startupSmokeTask?.autoAllowOnce || !startupSmokeSent.current
      || !pendingDecision
      || pendingDecision.kind !== "permission" || unavailableApproval(pendingDecision, Date.now()) || !sendChatReadyRef.current) return;
    const decisionId = pendingDecision.decision_id;
    if (!decisionId || startupSmokeDecisionsAnswered.current.has(decisionId)) return;
    const optionIndex = pendingDecision.options.findIndex(option => option.action === "allow_once");
    if (optionIndex < 0) return;
    startupSmokeDecisionsAnswered.current.add(decisionId);
    const timer = setTimeout(() => {
      if (unavailableApproval(pendingDecision, Date.now())) return;
      sendChatRef.current(`Choose option ${optionIndex + 1}: ${pendingDecision.options[optionIndex]!.label}`);
    }, 150);
    return () => clearTimeout(timer);
  }, [startupSmokeTask, pendingDecision]);

  // ── Effect deps ──────────────────────────────────────────
  const capturePanelTarget = useCallback(() => {
    // A late read must not take focus from a draft or another command.
    const started = appStore.getState();
    const revision = inputRevision.current;
    return () => {
      const current = appStore.getState();
      return inputRevision.current === revision && current.scene === started.scene
        && current.activeProject === started.activeProject && current.overlayStack === started.overlayStack;
    };
  }, [appStore]);
  const runCommandDeps: RunCommandDeps = useMemo(() => ({
    dispatch,
    setCommandValue: value => cmdInput.setValue(value),
    cmdCtx,
    projectNames: projects.map((p: any) => p.name),
    sel,
    activeProject,
    capturePanelTarget,
    showCommandFeedback,
  }), [dispatch, cmdCtx, projects, sel, activeProject, cmdInput, capturePanelTarget, showCommandFeedback]);

  const stopProcessDeps: StopProcessDeps = useMemo(() => ({
    dispatch,
    client,
    activeProject, language: generalConfig.language,
  }), [dispatch, client, activeProject, generalConfig.language]);

  // ── Interrupt target resolution (feeds keymap context) ──
  const resolveInterruptTarget = useCallback((): { pid?: string; requestId?: string; running: boolean } => {
    if (scene === "agent_detail") {
      const pid = activeAgentId ?? undefined;
      return { pid, running: pid ? interruptible(processes[pid]?.status) : false };
    }
    if (scene === "workspace") {
      if (activeChatProcessId) {
        return { pid: activeChatProcessId, requestId: activeChatRequestId || undefined,
          running: chatBusy || interruptible(processes[activeChatProcessId]?.status) };
      }
      if (chatBusy && activeChatRequestId) {
        return { requestId: activeChatRequestId, running: true };
      }
      const root = Object.values(processes)
        .filter((p) => p.parent_id === null && interruptible(p.status))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      return { pid: root?.process_id, running: interruptible(root?.status) };
    }
    return { pid: undefined, running: false };
  }, [scene, activeAgentId, processes, activeChatProcessId, activeChatRequestId, chatBusy]);

  // ── Input action appliers ────────────────────────────────
  const applyTextOp = useCallback((buffer: TextBuffer, op: TextOp) => {
    const buf = buffer === "cmd" ? cmdInput : buffer === "llm" ? llmCmdInput : textInput;
    if (buffer === "text" && op.op === "set_value") {
      replyChoice.current = null;
      if (op.reply && pendingDecision && decisionInputOptions(pendingDecision).decisionAllowFreeForm) {
        const {index, kind} = op.reply;
        const option = pendingDecision.options[index];
        if (!option) return;
        const name = projectRuntimeDecision(pendingDecision, t).options[index]?.label ?? option.label;
        const prefix = t({en:op.text,zh:kind === "conditions"
          ? `选择第 ${index + 1} 项「${name}」，条件是` : `讨论第 ${index + 1} 项「${name}」，我的顾虑是`});
        if (kind === "conditions" && prefix !== op.text) replyChoice.current = {question:questionKey,index,original:option.label,prefix,wire:op.text};
        buf.setValue(prefix);
        return;
      }
    }
    applyTextOpToBuf(op, buf);
  }, [cmdInput, llmCmdInput, textInput, pendingDecision, t, questionKey]);

  const projectEntryGeneration = useRef(0);
  const applyInputActions = useCallback((acts: InputAction[]) => {
    const delegation = acts.some(a =>
      a.kind === "effect" && a.effect.type === "run_command" && isDelegationCommand(scene, a.effect.cmd));
    if (delegation && delegationPending.current) return;
    if (acts.length) inputRevision.current++;
    const prepared = acts.map(a => a.kind === "effect" && a.effect.type === "send_chat"
      ? {...a, effect: {...a.effect, text: materializeReply(a.effect.text)}} as InputAction
      : a);
    for (const a of prepared) {
      if (a.kind === "state") {
        if (a.action.type === "navigate" && a.action.scene === "workspace" && scene === "projects") {
          const name = a.action.patch?.activeProject;
          if (name) {
            const generation = ++projectEntryGeneration.current;
            void enterProjectEffect(client, name, dispatch,
              () => projectEntryGeneration.current === generation && appStore.getState().scene === "projects",generalConfig.language);
          }
        } else {
          projectEntryGeneration.current++;
          dispatch(a.action);
        }
      } else if (a.kind === "text") {
        if (scene === "process_list" && a.buffer === "cmd") {
          clearCommandFeedback();
          if (appStore.getState().cmdResult) dispatch({type:"set_cmd_result", text:""});
        }
        applyTextOp(a.buffer, a.op);
      } else {
        const e = a.effect;
        if (e.type === "run_command") {
          clearCommandFeedback();
          if (delegation) delegationPending.current = true;
          void runCommandEffect(e.cmd, runCommandDeps).finally(() => {
            if (delegation) delegationPending.current = false;
          });
        }
        else if (e.type === "stop_process") void stopProcessEffect(e.pid, stopProcessDeps);
        else if (e.type === "send_chat") {
          if (e.decisionSubmission) chatScrollRef.current?.scrollToBottom();
          submitInput(e.text);
        }
        else if ((e.type === "previous_decision_question" || e.type === "next_decision_question") && rawDecision) {
          if(rawDecision.answer_mode==="incremental"){
            setRoundDraft(current=>({id:decisionKey(rawDecision),answers:{},nodeId:moveRoundQuestion(rawDecision,
              current.id===decisionKey(rawDecision)?current.nodeId:undefined,e.type==="previous_decision_question"?-1:1)}));
            dispatch({type:"set_decision_selection",index:0});
          }else setRoundDraft({id: decisionKey(rawDecision), answers: previousRound(rawDecision, roundAnswers)});
        }
        else if (e.type === "focus_decision") {
          const view = chatScrollRef.current;
          const focus = view?.decision?.();
          if (!focus || focus.key !== decisionKey(rawDecision)) view?.scrollToBottom();
          else if (e.details !== undefined) focus.showDetails(e.details);
          else focus.reveal();
        }
        else if (e.type === "scroll_chat") chatScrollRef.current?.scrollBy(e.delta);
        else if (e.type === "scroll_chat_bottom") chatScrollRef.current?.scrollToBottom();
        else if (e.type === "edit_prompt_external") {
          void editPromptExternally(textInput.materialize(), generalConfig.externalEditor).then(value => {
            textInput.setExternalValue(value);
            dispatch({type: "set_chat_input_focused", focused: true});
            setScreenStatusText(t({en:"Draft imported from external editor",zh:"已导入外部编辑器中的草稿"}));
          }).catch(error => setScreenStatusText(t({en:`Editor failed: ${String(error)}`,zh:`编辑器失败：${String(error)}`})));
        }
        else if (e.type === "report_notice") for (const a of noticeToActions(e.code, e.params, generalConfig.language)) dispatch(a);
      }
    }
  }, [dispatch, applyTextOp, runCommandDeps, stopProcessDeps, textInput, generalConfig.externalEditor, generalConfig.language, rawDecision, roundAnswers, submitInput, materializeReply, client, scene, t, clearCommandFeedback]);

  const decisionKeysActive = Boolean(pendingDecision?.options.length && !decisionComposing
    && !chatInputFocused && !statusBarFocused && mode !== "COMMAND");
  const decisionControls = pendingDecision && overlayStack.length===0 && mode !== "COMMAND" && !decisionComposing && !decisionSubmitting ? {
    id: pendingDecision.decision_id, key:decisionKey(pendingDecision),
    select: (index:number) => {
      dispatch({type:"set_status_bar_focused",focused:false});
      dispatch({type:"set_decision_selection",index});
    },
    activate: (index:number) => applyInputActions(activateDecisionOption({
      ...decisionInputOptions(pendingDecision),
      decisionSubmitting: appStore.getState().decisionSubmitting,
    },index)),
    selectQuestion: (nodeId:string) => {
      if (rawDecision?.answer_mode==="incremental" && rawDecision.questions?.some(q=>q.node_id===nodeId))
        setRoundDraft({id:decisionKey(rawDecision),answers:{},nodeId});
    },
  } : undefined;
  const commandTriggerActive = scene === "projects" || scene === "process_list"
    ? cmdInput.value === "" : textInput.value === "" && mode !== "COMMAND";

  // ── Keyboard dispatch (global) ───────────────────────────
  useInput((input, key) => {
    if (!isBindingAction("advancement.toggle", input, key)) return false;
    void advancement.toggle();
    return true;
  }, {isActive: overlayStack.length === 0 && (scene === "workspace" || scene === "agent_detail"),
    priority: 10, bindingContext: "task", clipboard: false});
  useInput((input: string, key: any) => {
    if (scene === "projects" && error && !projects.length && !cmdInput.value && matchChord("enter",input,key)) {
      void refresh();
      return true;
    }
    const focus = chatScrollRef.current?.decision?.();
    const current = focus && focus.key === decisionKey(pendingDecision) && focus.index === decisionSelection;
    const ctx: InputContext = {
      scene,
      agentReturnScene: appStore.getState().agentReturnScene,
      mode,
      chatInputFocused,
      cmdValue: cmdInput.value,
      cmdCursor: cmdInput.cursor,
      textValue: textInput.value,
      textCursor: textInput.cursor,
      textVisualWidth: Math.max(1, (termCols || 80) - 4),
      projectsLength: projects.length,
      projectNames: projects.map((p: any) => p.name),
      sel,
      activeProject,
      processListIds,
      processListSelIdx: selectedProcessIndex,
      runningBIds,
      statusBarSelection,
      statusBarFocused,
      notificationsAvailable: notificationCount > 0,
      modelShortcutAvailable: !!routeModel,
      effortShortcut,
      ...decisionInputOptions(pendingDecision),
      decisionOffscreen: Boolean(pendingDecision && (!current || !focus.visible())),
      decisionHasDetails: pendingDecision?.kind === "permission" || (pendingDecision?.kind === "manual_execution"
        && pendingDecision.manual_unit?.tool_name === "configure_capability"),
      decisionDetailsOpen: Boolean(current && focus.detailsOpen),
      decisionRoundCanGoBack: Boolean(rawDecision?.questions?.length && Object.keys(roundAnswers).length),
      decisionRoundCanSelectQuestion:rawDecision?.answer_mode==="incremental" && (rawDecision.questions?.length || 0)>1,
      decisionSelection,
      decisionComposing,
      decisionSubmitting,
      chatBusy: scene === "workspace" ? chatBusy : false,
      suggestions,
      suggestionIdx,
      cmdHistory: appStore.getState().cmdHistory,
      cmdHistoryIdx: appStore.getState().cmdHistoryIdx,
      interruptTarget: resolveInterruptTarget(),
    };
    const actions = resolveSceneKey(ctx, input, key);
    if (!actions.length) return false;
    applyInputActions(actions);
    return true;
  }, { isActive: overlayStack.length === 0, bindingContext: decisionKeysActive ? "decision" : commandTriggerActive ? "scene" : "",inputTarget:`${scene}:${activeProject||""}:${draftScope}:${mode}:${rawDecision?.decision_id||""}:${pendingDecision?.active_question_id||pendingDecision?.round_position||""}:${decisionComposing}` });

  // ── Render ───────────────────────────────────────────────
  const w = Math.max(1, termCols || 80);
  const h = termRows || 24;

  // Effective footer: overlay override → auto-hide for non-footer overlays → default
  const effectiveFooterOverride = useMemo(() => {
    if (footerOverride) return footerOverride;
    const inline = isFooterDrawer(
      overlayStack[overlayStack.length - 1]?.type || "",
    );
    if (overlayStack.length > 0 && !inline) {
      return { hidden: true } as const;
    }
    return null;
  }, [footerOverride, overlayStack]);

  const [parentBrowseRevision,setParentBrowseRevision]=useState(0);
  const selectParentReader=()=>setParentBrowseRevision(value=>value+1);
  const overlayCtx = {
    parentBrowseRevision,
    publishState,
    client,
    scene,
    activeProject,
    experiencePending,
    notificationGroups,
    notificationSelection,
    setNotificationSelection,
    w,
    h,
    llmCmdInput,
    cmdInput,
    dispatch,
    popOverlay,
    refresh,
    onProjectCreated: setCreatedProject,
    navigate,
    setFooterOverride,
    setScreenStatusText,
    exit,
    projects,
    toolEvents: loopData.toolEvents,
    processes: loopData.processes,
    activeExecution,
    sendChat: (text: string) => submitInput(text),
    verbose: generalConfig.verbose,
    language: generalConfig.language,
    onBrowseParent: (delta:number) => chatScrollRef.current?.scrollBy(delta)??delta,
    onSettingSaved,
    onUpdateExit,
  };
  const topOverlay = overlayStack[overlayStack.length - 1];
  // A read warning belongs to its original page, never to the next command.
  // Keep the last confirmed state independently of the warning's lifetime.
  const statusFeedback = useFeedback({kind:"page", id:JSON.stringify([scene,projectBinding,activeAgentId,!!topOverlay])});
  const issue = advancement.issue ?? (loopData.error ? (loopData.statusTimedOut ? "timeout" : "unavailable") : null);
  const seenIssue = useRef<typeof issue>(null);
  useEffect(() => {
    if (seenIssue.current === issue) return;
    seenIssue.current = issue;
    if (!issue || topOverlay) {statusFeedback.clear(); return;}
    let message: Copy;
    if (typeof issue === "string") {
      message = issue === "timeout"
        ? {en:"Reading task status timed out. Gitgo will refresh it automatically.",zh:"读取运行状态超时，稍后将自动刷新。"}
        : {en:"Task status is unavailable. Gitgo will refresh it automatically.",zh:"暂时无法读取运行状态，稍后将自动刷新。"};
    } else if (issue.operation === "switch") {
      message = issue.timedOut
        ? {en:"The mode change timed out. Reopen the conversation to check which mode is active.",zh:"切换推进方式超时，请重新进入对话核对是否生效。"}
        : {en:"The mode change is unconfirmed. Reopen the conversation to check.",zh:"推进方式切换未确认，请重新进入对话核对。"};
    } else if (issue.refreshOnStart) {
      message = {en:"Reading the advancement mode timed out. Gitgo will check again when the project service is ready.",
        zh:"读取推进方式超时。项目服务就绪后会自动再查一次。"};
    } else {
      message = issue.timedOut
        ? {en:"Reading the advancement mode timed out. Reopen the conversation to check.",zh:"读取推进方式超时，请重新进入对话核对。"}
        : {en:"Advancement mode is unavailable. Reopen the conversation to check.",zh:"暂时无法读取推进方式，请重新进入对话核对。"};
    }
    statusFeedback.show(t(message), {tone:"warning"});
  }, [issue, t, topOverlay, statusFeedback.show, statusFeedback.clear]);
  const openNotifications = activeProject && !topOverlay && mode === "NORMAL"
    ? () => pushOverlay("notificationDrawer")
    : undefined;
  const canUseStatusActions = !topOverlay && mode === "NORMAL";
  const workerStrip = scene === "workspace" && runningB.length ? <RunningBStrip
    runningB={runningB} processes={processes} width={Math.max(1, w - (pendingDecision ? 6 : 2))}
    selIdx={typeof statusBarSelection === "number" ? statusBarSelection : 0}
    focused={canUseStatusActions && statusBarFocused && typeof statusBarSelection === "number"}
    onBrowse={canUseStatusActions ? index => dispatch({type:"select_status_bar",selection:index}) : undefined}
    onOpen={canUseStatusActions ? processId => {
      dispatch({type:"select_status_bar",selection:runningBIds.indexOf(processId)});
      navigate("agent_detail", {activeAgentId:processId});
    } : undefined}/> : null;
  const overlayBindingContext = ["createForm", "exportPanel"].includes(topOverlay?.type || "") ? "form" : "";
  const inlineOverlay = isFooterDrawer(topOverlay?.type);
  const runtimeMenuActive = topOverlay?.type === "runtimeMenu";
  const runtimeOwnsViewport = ["processDetail", "context", "help", "configPanel", "binPanel", "runtimeMenu", "runtimeContext", "governancePanel", "lessonsPanel", "memoryPanel", "runtimeToolsPanel", "statsPanel", "statsOverview", "updatePanel", "publishPanel"].includes(topOverlay?.type || "");
  const footerDrawer = inlineOverlay
    ? <FooterDrawer terminalRows={h} viewport={topOverlay?.type==="btwPanel"?"self":"shared"}>{renderOverlay(topOverlay, overlayCtx)}</FooterDrawer>
    : null;

  return (
    <LanguageContext.Provider value={generalConfig.language}><DiffLayoutContext.Provider value={generalConfig.diffLayout}>
    <Box flexDirection="column" width={w} height={h} flexShrink={0}>
      {error ? (
        <Box paddingLeft={1}><Text color={colors.danger}>{t({en:"Error: ",zh:"错误："})}{error}</Text></Box>
      ) : null}

      <FormulaFeedback.Provider value={readerFeedback.show}>
      <ChatDecisionControls.Provider value={decisionControls}>
      <Box clickMode="text" onClick={topOverlay?.type==='btwPanel'?selectParentReader:undefined} flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" display={scene === "workspace" && (!topOverlay || inlineOverlay) ? "none" : "flex"}>
      {overlayStack.length > 0 && !inlineOverlay ? (
        runtimeOwnsViewport
          ? <InputLayer priority={100} bindingContext={overlayBindingContext}>{renderOverlay(topOverlay, overlayCtx)}</InputLayer>
          : <ScrollableInputLayer bindingContext={overlayBindingContext}>{renderOverlay(topOverlay, overlayCtx)}</ScrollableInputLayer>
      ) : loading ? (
        <LoadingStatus label={t({en:"Loading projects…",zh:"正在读取项目…"})}/>
      ) : scene === "process_list" && activeProject ? (
        <ProcessList
          project={activeProject}
          loopData={loopData}
          cols={w}
          selIdx={selectedProcessIndex}
          onActivateProcess={!topOverlay && !editingProcessCommand ? id =>
            dispatch({type: "navigate", scene: "agent_detail", patch: {activeAgentId: id}}) : undefined}
          onSelectProcess={!topOverlay && !editingProcessCommand ? index => dispatch({type: "select_process", index}) : undefined}
          onStatusUpdate={setScreenStatusText}
        />
      ) : scene === "agent_detail" ? (
        <AgentDetailScene
          client={client}
          loopData={loopData}
          activeProject={activeProject}
          activeAgentId={activeAgentId}
          cols={w}
          rows={h}
          sendChatRef={sendChatRef}
          scrollChatRef={chatScrollRef}
          verbose={generalConfig.verbose}
          decisionSelection={decisionSelection}
          decisionComposing={decisionComposing}
          decisionSubmitting={decisionSubmitting}
          decisionView={pendingDecision}
          onDecisionChange={handleDecisionChange}
          onSendSettled={handleSendSettled}
          onContinueAgent={(processId) => navigate("agent_detail", {activeAgentId: processId})}
        />
      ) : scene === "workspace" && activeProject ? null : (
        <Overview viewport={projectsScroll} projects={projects} sel={sel} mode={mode} cols={w} listActive={!cmdInput.value.startsWith("/")}
          onSelectProject={index => dispatch({type: "select_project", index})}
          onOpenProject={name => applyInputActions([{kind: "state",
            action: {type: "navigate", scene: "workspace", patch: {activeProject: name, activeAgentId: null}}}])}
          onRetry={error && !projects.length ? () => void refresh() : undefined} language={generalConfig.language} />
      )}
      </Box>

      {/* Keep the project conversation controller alive while inspecting B or a
          modal. Presentation changes must not discard an in-flight A stream. */}
      {activeProject ? <Box clickMode="text" onClick={topOverlay?.type==='btwPanel'?selectParentReader:undefined} flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" display={scene === "workspace" && (!topOverlay || inlineOverlay) ? "flex" : "none"}>
        <ProjectWorkspace
          key={conversationKey}
          manualCreateRef={manualCreateRef}
          visible={scene === "workspace" && (!topOverlay || inlineOverlay)}
          project={activeProject}
          projectId={activeProjectRecord?.project_id}
          workspace={activeProjectRecord?.workspace}
          client={client}
          loopData={loopData}
          cols={w}
          rows={h}
          onBack={() => navigate("projects")}
          onEnterAgent={(processId: string) => navigate("agent_detail", { activeAgentId: processId })}
          refreshKey={refreshKey}
          sendChatRef={sendChatRef}
          sendChatReadyRef={sendChatReadyRef}
          scrollChatRef={chatScrollRef}
          verbose={generalConfig.verbose}
          decisionSelection={decisionSelection}
          decisionComposing={decisionComposing}
          decisionSubmitting={decisionSubmitting}
          decisionView={pendingDecision}
          decisionLead={pendingDecision ? workerStrip : undefined}
          onDecisionChange={handleDecisionChange}
          onSendSettled={handleSendSettled}
          onBusyChange={setChatBusy}
          onExecutionChange={setActiveExecution}
        />
      </Box> : null}

      </ChatDecisionControls.Provider>
      </FormulaFeedback.Provider>
      {!topOverlay?inbox.card:null}
      <CommandBar
        width={w}
        mode={mode}
        advancement={advancement.value?.phase === "effective" ? advancement.value.mode : null}
        advancementPending={advancement.pending}
        advancementUnavailable={advancement.issue?.operation === "read" || advancement.issue?.timedOut}
        textInput={textInput}
        cmdInput={cmdInput}
        cmdResult={cmdResult || (!topOverlay && advancement.value?.continuation_error
          ? t(advancement.value.continuation_error === "CHILD_CONTINUATION_UNAVAILABLE"
            ? {en:"The assistant could not resume. Check its status in /processlist.",zh:"助手暂时无法继续，请在 /processlist 查看状态。"}
            : {en:"Task resumption paused. Check task status before continuing.",zh:"任务恢复已暂停，请先核对任务状态。"})
          : "")}
        statusText={derivedStatus}
        readerFeedback={!topOverlay ? readerFeedback.message : undefined}
        sceneFeedback={commandFeedback.message ?? (!cmdResult && !topOverlay && !advancement.value?.continuation_error ? statusFeedback.message : undefined)}
        suggestions={suggestions}
        suggestionIdx={suggestionIdx}
        onSuggestionSelect={!topOverlay ? index => dispatch({type: "set_suggestion_idx", index}) : undefined}
        onSuggestionActivate={!topOverlay ? index => {
          const choice = suggestions[index];
          if (choice) applyInputActions([acceptCommandSuggestion(scene, cmdInput.value, choice)]);
        } : undefined}
        scene={scene}
        footerOverride={effectiveFooterOverride}
        workerStrip={pendingDecision ? undefined : workerStrip}
        statusModel={scene === "workspace" && routeModel ? {
          label: routeModel.model_id, focused: canUseStatusActions && statusBarFocused && statusBarSelection === "model",
          onOpen: canUseStatusActions ? () => pushOverlay("modelPicker") : undefined,
        } : undefined}
        statusEffort={scene === "workspace" && effortShortcut ? {
          label: effortShortcut.effective_effort || t({en:"Default",zh:"默认"}),
          focused: canUseStatusActions && statusBarFocused && statusBarSelection === "effort",
          onOpen: canUseStatusActions ? () => pushOverlay("effortPicker", {options:effortShortcut}) : undefined,
        } : undefined}
        statusNotice={scene === "workspace" && !runtimeMenuActive && notificationCount > 0 ? {
          count: notificationCount,
          focused: notificationFocused && !topOverlay,
          onOpen: openNotifications,
        } : undefined}
        contextPct={scene === "workspace" ? mainAgentContextPct : scene === "agent_detail" ? activeAgentContextPct : ""}
        cachePct={scene === "workspace" ? mainAgentCachePct : scene === "agent_detail" ? activeAgentCachePct : null}
        cacheScope={JSON.stringify([scene, activeProject, scene === "agent_detail" ? activeAgentId : mainCacheProcess])}
        footerDrawer={footerDrawer??inbox.drawer}
        editorHidden={topOverlay?.type==="btwPanel" || footerOverride?.hidden === true ||
          (!topOverlay && Boolean(pendingDecision?.options.length) && !decisionComposing && mode !== "COMMAND") ||
          (runtimeMenuActive && !footerOverride)}
        editorFocused={!inbox.active&&!(!topOverlay && scene === "workspace" && statusBarFocused) &&
          !["modelPicker","effortPicker","interruptConfirm","undoPanel","notificationDrawer"].includes(topOverlay?.type || "")}
        language={generalConfig.language}
      />
    </Box>
    </DiffLayoutContext.Provider></LanguageContext.Provider>
  );
}
