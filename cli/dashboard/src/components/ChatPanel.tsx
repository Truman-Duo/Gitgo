import {useCopy} from "../ui/PageFrame.js";
import {scrollViewport} from "../input/scrollViewport.js";
// src/components/ChatPanel.tsx — Scene 2 left pane: message list + tool cards
import React, { memo, useEffect, useRef } from "react";
import { Box, Text } from "@anthropic/ink";
import type { ScrollBoxHandle } from "@anthropic/ink";
import type { ChatMessage, PendingDecision, StreamingRow, ChatScrollHandle } from "../types.js";
import { usePanelSize } from "../theme/index.js";
import { useScrollInput } from "../input/runtime.js";
import type { BackendClient } from "../backend/client.js";
import { DecisionScrollHint, VirtualConversation } from "./VirtualConversation.js";

type Props = {
  messages: ChatMessage[];
  streaming: StreamingRow | null;
  cols: number;
  project?: string;
  client?: BackendClient;
  pendingDecision?: PendingDecision | null;
  decisionSelection?: number;
  decisionComposing?: boolean;
  decisionSubmitting?: boolean;
  scrollChatRef: React.MutableRefObject<ChatScrollHandle | null>;
  verbose?: boolean;
  inputActive?: boolean;
  loading?:boolean;
};

export function visibleConversationMessages(messages: ChatMessage[]): ChatMessage[] {
  // Provider/system steering is never public conversation.  A knowledge
  // notice is different: the Host has already reduced the maintenance event
  // to an explicit, privacy-safe user notification, so hiding it would make a
  // successful background harvest indistinguishable from silence.
  return messages.filter((message) =>
    message.role !== "system" || message.kind === "knowledge_notice"
  );
}

export const ChatPanel = memo(function ChatPanel({
  messages,
  streaming,
  cols,
  project,
  client,
  pendingDecision,
  decisionSelection = 0,
  decisionComposing = false,
  decisionSubmitting = false,
  scrollChatRef,
  verbose = false,
  inputActive = true,
  loading=false,
}: Props) {
  const t=useCopy();
  const { w: terminalWidth } = usePanelSize({ minWidth: 30 });
  const width = Math.max(1, Math.min(terminalWidth, cols));
  const contentWidth = Math.max(1, width - 4);
  const scrollRef = useRef<ScrollBoxHandle>(null);
  useScrollInput(scrollRef, inputActive);

  useEffect(() => {
    if (!inputActive) return;
    const handle = scrollRef.current;
    scrollChatRef.current = handle
      ? { scrollBy: (dy: number) => scrollViewport(handle,dy), scrollToBottom: () => handle.scrollToBottom() }
      : null;
    return () => { scrollChatRef.current = null; };
  }, [scrollChatRef, inputActive]);

  const allMessages = visibleConversationMessages(messages);

  return (
    <Box flexDirection="column" width={width} paddingLeft={1} flexGrow={1}>
      <Box flexShrink={0} justifyContent="space-between">
        <Text bold wrap={inputActive && pendingDecision ? "truncate-end" : undefined}>{t({en:"Chat — ",zh:"对话 — "})}{project || t({en:"Main process",zh:"主进程"})}</Text>
        {inputActive && pendingDecision ? <DecisionScrollHint scrollRef={scrollRef}/> : null}
      </Box>
      {loading?<Box flexShrink={0}><Text dimColor>{t({en:"Loading conversation data…",zh:"正在读取会话数据…"})}</Text></Box>:null}

      <VirtualConversation
        scrollRef={scrollRef}
        messages={allMessages}
        streaming={streaming}
        contentWidth={contentWidth}
        client={client}
        project={project}
        pendingDecision={pendingDecision}
        decisionSelection={decisionSelection}
        decisionComposing={decisionComposing}
        decisionSubmitting={decisionSubmitting}
        verbose={verbose}
        includeDescendants
        empty={(
          <Box paddingTop={1} flexDirection="column">


          </Box>
        )}
      />
    </Box>
  );
});
