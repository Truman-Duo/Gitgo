import React, { useEffect, useRef, useState } from "react";
import { Box, Text } from "@anthropic/ink";
import { colors, cacheHitColor } from "../theme/tokens.js";
import {displayWidth,truncate} from "../theme/index.js";
import { useAnimatedColor } from "../theme/useColorTransition.js";
import {useCopy} from "../ui/PageFrame.js";

/** Shared by A and B; one palette and one animation implementation. */
export function ContextStatus({ contextPct = "0%", cachePct, width }: {
  contextPct?: string; cachePct?: number | null; width?: number;
}) {
  const t = useCopy();
  const value = Number.parseFloat(contextPct);
  const contextColor = useAnimatedColor(Number.isFinite(value) && value > 85
    ? colors.contextUsage.high : colors.contextUsage.normal);
  const cacheColor = useAnimatedColor(cacheHitColor(cachePct));
  const [showCache, setShowCache] = useState(false);
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimers = () => {
    if (showTimer.current) clearTimeout(showTimer.current);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    showTimer.current = null;
    hideTimer.current = null;
  };
  useEffect(() => clearTimers, []);
  const onEnter = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
    if (showCache || showTimer.current) return;
    showTimer.current = setTimeout(() => {
      showTimer.current = null;
      setShowCache(true);
    }, 500);
  };
  const onLeave = () => {
    if (showTimer.current) clearTimeout(showTimer.current);
    showTimer.current = null;
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null;
      setShowCache(false);
    }, 1000);
  };
  const valueLabel = cachePct == null || !Number.isFinite(cachePct) ? null : `${Number(cachePct.toFixed(1))}%`;
  const exact = valueLabel == null
    ? t({en:"Cache hit rate unavailable",zh:"暂无缓存命中率"})
    : t({en:`Cache hit rate ${valueLabel}`,zh:`缓存命中率 ${valueLabel}`});
  const hint = width === undefined ? exact : truncate(exact, width);
  return <Box flexDirection="row" position="relative" flexShrink={0}>
    <Box width={displayWidth("●")} flexShrink={0} onMouseEnter={onEnter} onMouseLeave={onLeave}><Text color={cacheColor}>●</Text></Box>
    <Text color={contextColor}> {contextPct}</Text>
    {showCache && hint ? <Box position="absolute" bottom={1} left={0} width={displayWidth(hint)} height={1}
      backgroundColor={colors.chat.userBg}>
      <Text color={colors.chat.userFg} wrap="truncate-end">{hint}</Text>
    </Box> : null}
  </Box>;
}
