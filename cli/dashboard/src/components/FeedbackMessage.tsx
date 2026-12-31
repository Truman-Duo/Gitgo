import React from "react";
import {Box, Text} from "@anthropic/ink";
import type {Feedback} from "../hooks/useFeedback.js";
import {colors} from "../theme/index.js";

export function FeedbackMessage({feedback, formula}: {feedback?: Feedback; formula?: boolean}) {
  if (!feedback) return null;
  const text = feedback.text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  if (formula && feedback.tone === "success") {
    return <Box width="100%" justifyContent="center" flexShrink={0}>
      <Box paddingX={2} backgroundColor={colors.chat.userBg}>
        <Text color={colors.feedback.copiedFg} wrap="truncate-end">{text}</Text>
      </Box>
    </Box>;
  }
  const color = feedback.tone === "error" ? colors.danger : feedback.tone === "warning" ? colors.warning
    : feedback.tone === "success" ? colors.success : undefined;
  return <Text color={color} wrap="wrap">{text}</Text>;
}
