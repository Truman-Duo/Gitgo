// src/components/overlays.tsx — overlay → panel 渲染映射。
// 每个 overlay 一个 case。加一个新 overlay panel = 在 store 的 OverlayType 加
// 一个枚举值 + 在此 switch 加一个 case，其余不变。
import React from "react";
import {ModuleHelpBoundary} from "./ModuleHelpBoundary.js";
import {isFooterDrawer} from "../ui/overlayLayout.js";
import type { BackendClient } from "../backend/client.js";
import type { ChatExecution } from "../chat/sendChat.js";
import type { UseTextInputReturn } from "../hooks/useTextInput.js";
import type { ProjectRow } from "../hooks/useGitgoData.js";
import type { ProcessInfo, ToolEvent } from "../hooks/useLoopData.js";
import type { Scene, AppState, AppAction } from "../state/store.js";
import type { FooterConfig } from "./CommandBar.js";
import type { DialogItem } from "./DialogSelect.js";
import {ProcessDetailPanel} from "./ProcessDetailPanel.js";
import { HelpPanel } from "./HelpPanel.js";
import {ModelPicker} from "./ModelPicker.js";
import {EffortPicker} from "./EffortPicker.js";
import { QuitPanel } from "./QuitPanel.js";
import { ConfigPanel } from "./ConfigPanel.js";
import { BinPanel } from "./BinPanel.js";
import { PublishWorkspacePanel } from "./PublishWorkspacePanel.js";
import { CreateProjectPanel } from "./CreateProjectPanel.js";
import { StatsPanel } from "./StatsPanel.js";
import { StatsOverview } from "./StatsOverview.js";
import { UpdatePanel } from "./UpdatePanel.js";
import { BtwPanel } from "./BtwPanel.js";
import { CompactPanel } from "./CompactPanel.js";
import { InterruptPanel } from "./InterruptPanel.js";
import { UndoPanel } from "./UndoPanel.js";
import { ExportPanel } from "./ExportPanel.js";
import { TrialPanel } from "./TrialPanel.js";
import { FormalPanel } from "./FormalPanel.js";
import { RuntimeMenu, type RuntimeEntry } from "./RuntimeMenu.js";
import { DialogSelect } from "./DialogSelect.js";
import { getCommands } from "../commands.js";
import { getKeybindings } from "../keybindings.js";
import type {PublishStateStore} from "../state/publishLocalState.js";
import type {ExperiencePending} from "../hooks/useExperiencePending.js";
import type {CreatedProject} from "../backend/tools.js";
import { NotificationDrawer, type NotificationGroup } from "./NotificationDrawer.js";

export interface OverlayCtx {
  publishState?: PublishStateStore;
  client: BackendClient;
  scene: Scene;
  activeProject: string | null;
  experiencePending?: ExperiencePending | null;
  notificationGroups?: readonly NotificationGroup[];
  notificationSelection?: string;
  setNotificationSelection?: (id: string) => void;
  w: number;
  h: number;
  llmCmdInput: UseTextInputReturn;
  cmdInput: UseTextInputReturn;
  dispatch: (action: AppAction) => void;
  popOverlay: () => void;
  refresh: () => void;
  onProjectCreated?: (project: CreatedProject) => void;
  navigate: (
    scene: Scene,
    patch?: Partial<Pick<AppState, "activeProject" | "activeAgentId" | "processListSelIdx">>,
  ) => void;
  setFooterOverride: (cfg: FooterConfig | null) => void;
  setScreenStatusText: (text: string) => void;
  exit: () => void;
  projects: ProjectRow[];
  toolEvents: ToolEvent[];
  processes: Record<string, ProcessInfo>;
  activeExecution?: ChatExecution | null;
  sendChat: (text: string) => void;
  verbose: boolean;
  onBrowseParent?: (delta:number)=>number;
  parentBrowseRevision?:number;
  language?: "en" | "zh";
  onSettingSaved?: (key: string) => Promise<string | void>;
  onUpdateExit?: () => Promise<void>;
}

function enterCommandMode(
  cmdInput: UseTextInputReturn,
  dispatch: (action: AppAction) => void,
) {
  cmdInput.setValue("");
  dispatch({ type: "enter_command" });
}

export function renderOverlay(
  overlay: { type: string; props?: Record<string, any> },
  ctx: OverlayCtx,
) {
  const scopedHelp=["configPanel","createForm","exportPanel","statsOverview","statsPanel","updatePanel","runtimeMenu","runtimeContext","governancePanel","memoryPanel","trialPanel","formalPanel","lessonsPanel","runtimeToolsPanel","context","binPanel","quitConfirm","undoPanel","compactPanel","btwPanel"].includes(overlay.type);
  return scopedHelp?<ModuleHelpBoundary inline={isFooterDrawer(overlay.type)} onFooter={ctx.setFooterOverride}>{onFooter=>renderOverlayContent(overlay,{...ctx,setFooterOverride:onFooter})}</ModuleHelpBoundary>:renderOverlayContent(overlay,ctx);
}
function renderOverlayContent(
  overlay: { type: string; props?: Record<string, any> },
  ctx: OverlayCtx,
) {
  const experiencePendingFor = (project: string | null) =>
    project && project === ctx.activeProject ? ctx.experiencePending : null;
  const runtime = (project: string, entry?: RuntimeEntry) =>
    <RuntimeMenu
      key={`${overlay.type}:${ctx.projects.find(item => item.name === project)?.project_id || project}`}
      cols={ctx.w}
      rows={ctx.h}
      client={ctx.client}
      project={project}
      experiencePending={experiencePendingFor(project)}
      openExperiencePending={overlay.props?.openExperiencePending === true}
      entry={entry}
      processes={ctx.processes}
      toolEvents={project===ctx.activeProject ? ctx.toolEvents : undefined}
      cmdInput={ctx.llmCmdInput}
      onFooter={ctx.setFooterOverride}
      onDismiss={ctx.popOverlay}
    />;
  switch (overlay.type) {
    case "notificationDrawer":
      return ctx.setNotificationSelection ? <NotificationDrawer groups={ctx.notificationGroups ?? []}
        selection={ctx.notificationSelection ?? ""} onSelect={ctx.setNotificationSelection} onDismiss={ctx.popOverlay}/> : null;
    case "modelPicker":
      return <ModelPicker client={ctx.client} kind={overlay.props?.kind} onFooter={ctx.setFooterOverride} onDismiss={ctx.popOverlay} onSelected={boundary=>{
        ctx.dispatch({type:"bump_refresh_key"});
        ctx.dispatch({type:"set_cmd_result",text:boundary==="next_model_request"
          ? (ctx.language==="zh"?"已保存，将从下一次模型请求生效。":"Saved; applies from the next model request.")
          : (ctx.language==="zh"?"已保存，将从下一个任务生效。":"Saved; applies from the next task.")});
      }}/>;
    case "effortPicker":
      return <EffortPicker client={ctx.client} options={overlay.props?.options} onFooter={ctx.setFooterOverride} onDismiss={ctx.popOverlay} onSelected={()=>{ctx.dispatch({type:"bump_refresh_key"});ctx.refresh();ctx.dispatch({type:"set_cmd_result",text:ctx.language==="zh"?"思考强度已保存，将从下一次模型请求生效。":"Effort saved; applies from the next model request."});}}/>;
    case "undoPanel":
      return <UndoPanel client={ctx.client}
        project={overlay.props?.project || ctx.activeProject || ""}
        processId={overlay.props?.processId || ""} preview={overlay.props?.preview || {}}
        onDismiss={ctx.popOverlay}
        onCommitted={() => {
          ctx.dispatch({type:"bump_refresh_key"});
          ctx.dispatch({type:"set_cmd_result",text:ctx.language==="zh"
            ? "已从当前上下文撤回最近一轮，历史记录仍可查看。"
            : "The last turn was removed from active context. It remains in history."});
          ctx.refresh();
        }} />;
    case "interruptConfirm":
      return <ModuleHelpBoundary key={JSON.stringify([overlay.props?.project,overlay.props?.requestId,overlay.props?.processId])}
        inline onFooter={ctx.setFooterOverride}>{onFooter=><InterruptPanel onFooter={onFooter} client={ctx.client} project={overlay.props?.project || ctx.activeProject || ""}
        processId={overlay.props?.processId || ""} requestId={overlay.props?.requestId || ""}
        activeProject={ctx.activeProject} processes={ctx.processes} activeExecution={ctx.activeExecution ?? null}
        subtree={!!overlay.props?.subtree} onDismiss={ctx.popOverlay} />}</ModuleHelpBoundary>;
    case "compactPanel":
      return <CompactPanel client={ctx.client}
        project={overlay.props?.project || ctx.activeProject || ""}
        processId={overlay.props?.processId || ""} result={overlay.props?.result}
        onDismiss={ctx.popOverlay} />;
    case "processDetail":
      return <ProcessDetailPanel project={overlay.props?.project||ctx.activeProject||""}
        processId={overlay.props?.processId||""}
        processes={overlay.props?.project===ctx.activeProject?ctx.processes:{}}
        onDismiss={ctx.popOverlay}/>;
    case "help":
      return <HelpPanel scene={ctx.scene} onDismiss={ctx.popOverlay} />;
    case "quitConfirm":
      return (
        <QuitPanel
          onQuit={() => {
            ctx.popOverlay();
            ctx.exit();
          }}
          onCancel={ctx.popOverlay}
        />
      );
    case "context": {
      const ctxProject = overlay.props?.project || ctx.activeProject;
      if (!ctxProject) return null;
      // Compatibility for callers with a saved index in the former three-tab view.
      if (overlay.props?.initialTab === 1) return runtime(ctxProject, {tab:"lesson", legacy:true});
      if (overlay.props?.initialTab === 2) return runtime(ctxProject, {tab:"governance", subTab:4});
      return runtime(ctxProject, {tab:"contract"});
    }
    case "configPanel": {
      const llmProject = overlay.props?.project || ctx.activeProject || "";
      return (
        <ConfigPanel client={ctx.client} project={llmProject}
          initialTab={overlay.props?.initialTab}
          initialSetting={overlay.props?.initialSetting}
          onSettingSaved={ctx.onSettingSaved}
          cmdInput={ctx.llmCmdInput}
          onFooter={ctx.setFooterOverride}
          onBack={ctx.popOverlay}
          onStatusUpdate={ctx.setScreenStatusText}
          onRefresh={ctx.refresh} />
      );
    }
    case "runtimeContext": {
      const project = overlay.props?.project || ctx.activeProject;
      return project ? runtime(project, {tab: "context"}) : null;
    }
    case "binPanel":
      return (
        <BinPanel initialTab={overlay.props?.initialTab} client={ctx.client} cmdInput={ctx.llmCmdInput}
          onFooter={ctx.setFooterOverride} onDismiss={ctx.popOverlay}
          onRefresh={ctx.refresh} />
      );
    case "publishPanel": {
      const publishProject=overlay.props?.project||ctx.activeProject;
      return publishProject?<PublishWorkspacePanel initialWatch={overlay.props?.watchId} initialRow={overlay.props?.initialRow} client={ctx.client} project={publishProject}
        localState={ctx.publishState?.scope(publishProject, ctx.projects.find(row => row.name === publishProject)?.workspace)}
        cmdInput={ctx.llmCmdInput} onFooter={ctx.setFooterOverride} onDismiss={ctx.popOverlay}
        onOpenTrial={()=>ctx.dispatch({type:"push_overlay",overlay:"trialPanel",props:{project:publishProject}})}
        onOpenFormal={()=>ctx.dispatch({type:"push_overlay",overlay:"formalPanel",props:{project:publishProject}})}/>:null;
    }
    case "whichkey": {
      const bindings = getKeybindings(ctx.scene, ctx.language || "en");
      const items: DialogItem[] = bindings.map((c) => ({
        id: c.name,
        title: c.slashName,
        category: c.category,
        hint: c.keys.length > 0 ? c.keys.join(" ") : undefined,
      }));
      return (
        <DialogSelect
          items={items}
          onSelect={(id) => {
            ctx.popOverlay();
            const def = bindings.find((c) => c.name === id);
            if (def) {
              enterCommandMode(ctx.cmdInput, ctx.dispatch);
              ctx.cmdInput.setValue("/" + def.slashName);
            }
          }}
          onDismiss={ctx.popOverlay}
          title={ctx.language==="zh"?"命令索引":"Command index"}
          placeholder={ctx.language==="zh"?"筛选命令…":"Filter commands…"}
          height={ctx.h}
        />
      );
    }
    case "dialogSelect": {
      const cmds = getCommands(ctx.scene, undefined, ctx.language || "en");
      const items: DialogItem[] = cmds.map((c) => ({
        id: c.label,
        title: c.label,
        category: ctx.language==="zh"?"命令":"Commands",
        hint: c.description,
      }));
      return (
        <DialogSelect
          items={items}
          onSelect={(id) => {
            ctx.popOverlay();
            enterCommandMode(ctx.cmdInput, ctx.dispatch);
            ctx.cmdInput.setValue(id);
          }}
          onDismiss={ctx.popOverlay}
          title={ctx.language==="zh"?"命令选择":"Command palette"}
          placeholder={ctx.language==="zh"?"输入命令…":"Type a command…"}
          height={ctx.h}
        />
      );
    }
    case "createForm":
      return (
        <CreateProjectPanel
          client={ctx.client}
          defaultWorkspace=""
          onDismiss={ctx.popOverlay}
          onCreated={project => {ctx.onProjectCreated?.(project); ctx.refresh(); ctx.popOverlay();}}
          cmdInput={ctx.llmCmdInput}
          onFooter={ctx.setFooterOverride}
        />
      );
    case "statsPanel": {
      const project = overlay.props?.project || ctx.activeProject;
      return project ? <StatsPanel client={ctx.client} project={project}
        cols={ctx.w} onDismiss={ctx.popOverlay} /> : null;
    }
    case "statsOverview":
      return <StatsOverview client={ctx.client} cols={ctx.w} onDismiss={ctx.popOverlay} />;
    case "updatePanel":
      return ctx.scene === "projects"
        ? <UpdatePanel language={ctx.language} client={ctx.client} cols={ctx.w} onDismiss={ctx.popOverlay} onUpdateExit={ctx.onUpdateExit} /> : null;
    case "btwPanel":
      return <BtwPanel parentBrowseRevision={ctx.parentBrowseRevision} client={ctx.client} cols={ctx.w} maxBodyRows={Math.max(2,Math.floor(ctx.h/2)-6)} onBrowseParent={ctx.onBrowseParent}
        project={String(overlay.props?.project || ctx.activeProject || "")}
        processId={String(overlay.props?.processId || "")}
        question={String(overlay.props?.question || "")}
        answer={String(overlay.props?.answer || "")}
        reasoning={String(overlay.props?.reasoning || "")}
        sidecarId={String(overlay.props?.sidecarId || "")}
        processes={ctx.processes}
        verbose={ctx.verbose}
        onDismiss={ctx.popOverlay} onApply={ctx.sendChat} />;
    case "exportPanel": {
      const exportProject = overlay.props?.project || ctx.activeProject;
      return exportProject ? (
        <ExportPanel
          client={ctx.client}
          project={exportProject}
          cols={ctx.w}
          cmdInput={ctx.llmCmdInput}
          onFooter={ctx.setFooterOverride}
          onDismiss={ctx.popOverlay}
        />
      ) : null;
    }
    case "governancePanel": {
      const project = overlay.props?.project || ctx.activeProject;
      return project ? runtime(project, {tab: "governance", subTab: overlay.props?.initialTab}) : null;
    }
    case "memoryPanel": {
      const project = overlay.props?.project || ctx.activeProject;
      return project ? runtime(project, {tab: "memory"}) : null;
    }
    case "trialPanel": {
      const trialProject = overlay.props?.project || ctx.activeProject;
      return trialProject ? (
        <TrialPanel client={ctx.client} project={trialProject} cols={ctx.w} onDismiss={ctx.popOverlay} />
      ) : null;
    }
    case "formalPanel": {
      const formalProject = overlay.props?.project || ctx.activeProject;
      return formalProject ? (
        <FormalPanel client={ctx.client} project={formalProject} cols={ctx.w} onDismiss={ctx.popOverlay} />
      ) : null;
    }
    case "lessonsPanel": {
      const project = overlay.props?.project || ctx.activeProject;
      return project ? runtime(project, {tab: "lesson", query: overlay.props?.initialQuery}) : null;
    }
    case "runtimeToolsPanel": {
      const project = overlay.props?.project || ctx.activeProject;
      return project ? runtime(project, {tab: "tools"}) : null;
    }
    case "runtimeMenu":
      return runtime(String(overlay.props?.project || ctx.activeProject || ""));
    default:
      return null;
  }
}
