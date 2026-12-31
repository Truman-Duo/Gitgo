// src/components/ProjectWorkspace.tsx — Scene 2: full-width chat (v4 blueprint aligned)
import React, { memo, useEffect } from "react";
import { Box, Text } from "@anthropic/ink";
import type { BackendClient } from "../backend/client.js";
import type { ChatScrollHandle, PendingDecision } from "../types.js";
import { conversationReadFailed, type LoopData } from "../hooks/useLoopData.js";
import { useChat } from "../hooks/useChat.js";
import type { ChatExecution, SubmitDelegation } from "../chat/sendChat.js";
import { ChatPanel } from "./ChatPanel.js";
import {useCopy} from "../ui/PageFrame.js";

type Props = {
  project: string;
  projectId?: string;
  workspace?: string;
  client: BackendClient;
  loopData: LoopData;
  cols: number;
  rows: number;
  onBack: () => void;
  onEnterAgent: (processId: string) => void;
  refreshKey: number;
  sendChatRef?: React.MutableRefObject<(text: string) => void>;
  sendChatReadyRef?: React.MutableRefObject<boolean>;
  manualCreateRef?: React.MutableRefObject<SubmitDelegation>;
  scrollChatRef: React.MutableRefObject<ChatScrollHandle | null>;
  decisionSelection: number;
  decisionComposing: boolean;
  decisionSubmitting: boolean;
  decisionView?: PendingDecision | null;
  decisionLead?: React.ReactNode;
  onDecisionChange: (decision: PendingDecision | null) => void;
  onSendSettled: () => void;
  onBusyChange: (busy: boolean) => void;
  onExecutionChange: (execution: ChatExecution | null) => void;
  verbose?: boolean;
  visible?: boolean;
};

export const ProjectWorkspace = memo(function ProjectWorkspace({
  project, projectId, workspace, client, loopData, cols, sendChatRef, sendChatReadyRef, manualCreateRef, scrollChatRef,
  decisionSelection, decisionComposing, decisionSubmitting,
  decisionView, decisionLead,
  onDecisionChange, onSendSettled, onBusyChange, onExecutionChange,
  verbose = false,
  visible = true,
}: Props) {
  const t=useCopy();
  const { loading, mainConversation, processes } = loopData;
  const rootProcess = Object.values(processes)
    .filter((process) => process.parent_id === null && process.actor_kind === "supervisor")
    .sort((left, right) => {
      const leftActive = ["running", "waiting", "awaiting_user"].includes(left.status) ? 1 : 0;
      const rightActive = ["running", "waiting", "awaiting_user"].includes(right.status) ? 1 : 0;
      return rightActive - leftActive || right.created_at.localeCompare(left.created_at);
    })[0];
  const routedDecision = rootProcess?.pending_decision || loopData.pendingQuestions.find(question =>
    !rootProcess?.process_id || question.owner_process_id === rootProcess.process_id
  ) || null;
  const { messages, streaming, pendingDecision, activeExecution, send, submitManual } = useChat(
    client,
    project,
    {projectId, workspace},
    mainConversation,
    routedDecision,
  );

  const supervisorStatus = rootProcess?.status;
  useEffect(() => {
    if (!manualCreateRef) return;
    manualCreateRef.current = text => {
      if (pendingDecision || routedDecision || supervisorStatus === "awaiting_user") return "waiting";
      if (supervisorStatus === "running" || supervisorStatus === "waiting") return "busy";
      return submitManual(text);
    };
    return () => { manualCreateRef.current = () => "rejected"; };
  }, [manualCreateRef, submitManual, supervisorStatus, pendingDecision, routedDecision]);

  useEffect(() => {
    if (sendChatRef && visible) {
      sendChatRef.current = (text: string) => { void send(text).finally(onSendSettled); };
      if (sendChatReadyRef) sendChatReadyRef.current = true;
    }
    return () => {
      if (sendChatReadyRef) sendChatReadyRef.current = false;
    };
  }, [send, sendChatRef, sendChatReadyRef, onSendSettled, visible]);

  useEffect(() => {
    if (!visible) return;
    onDecisionChange(pendingDecision);
  }, [pendingDecision, onDecisionChange, visible]);

  useEffect(() => {
    if (!visible) onDecisionChange(null);
    return () => onDecisionChange(null);
  }, [visible, onDecisionChange]);

  useEffect(() => {
    onBusyChange(Boolean(streaming));
    return () => onBusyChange(false);
  }, [streaming, onBusyChange]);

  useEffect(() => {
    onExecutionChange(activeExecution);
    return () => onExecutionChange(null);
  }, [activeExecution, onExecutionChange]);

  return (
    <Box flexDirection="column" width={cols} paddingTop={1} flexGrow={1}>
      <ChatPanel
        loading={loading}
        historyUnavailable={conversationReadFailed(loopData.storage,"main")}
        client={client}
        messages={messages}
        streaming={streaming}
        pendingDecision={decisionView?.decision_id === pendingDecision?.decision_id ? decisionView : pendingDecision}
        decisionSelection={decisionSelection}
        decisionComposing={decisionComposing}
        decisionSubmitting={decisionSubmitting}
        decisionLead={decisionLead}
        cols={cols}
        project={project}
        scrollChatRef={scrollChatRef}
        verbose={verbose}
        inputActive={visible}
      />
    </Box>
  );
});
