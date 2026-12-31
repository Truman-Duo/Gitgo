import React from "react";
import {Box,Text} from "@anthropic/ink";
import {colors} from "../theme/index.js";
import {useCopy} from "../ui/PageFrame.js";

/** A read error is not a new transcript status, and never goes to the model. */
export function ConversationReadWarning({hasHistory}:{hasHistory:boolean}) {
  const t=useCopy();
  return <Box flexShrink={0}>
    <Text color={colors.warning}>{hasHistory
      ? t({en:"History could not be refreshed. Showing the last available conversation.",zh:"历史记录刷新失败，保留上次读到的对话。"})
      : t({en:"Conversation history is temporarily unavailable.",zh:"暂时无法读取对话历史。"})}</Text>
  </Box>;
}
