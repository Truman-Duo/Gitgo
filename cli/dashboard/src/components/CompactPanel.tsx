import {maintenanceIssue} from "../ui/conversationMaintenance.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import React, { useEffect, useRef, useState } from "react";
import { Box, Text } from "@anthropic/ink";
import { useManagedInput as useInput } from "../input/runtime.js";
import type { BackendClient } from "../backend/client.js";
import type { PendingDecision } from "../types.js";
import { manualCompact } from "../backend/tools.js";
import { DecisionPanel } from "./DecisionPanel.js";
import { colors } from "../theme/index.js";
import {useCopy} from "../ui/PageFrame.js";

/** Host maintenance choices use the existing decision UI, not another LLM turn. */
export function CompactPanel({ client, project, processId, result: initial, onDismiss }: {
  client: BackendClient; project: string; processId: string; result: any; onDismiss: () => void;
}) {
  const t=useCopy();
  const [result, setResult] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(0);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const inFlight = useRef(false);
  const started = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const run = async (decision?: { decision_id: string; choice: "force_compact" | "stop" }) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const next = await manualCompact(client, project, processId, decision);
      if (alive.current) setResult(next);
    } catch (err) {
      if (alive.current) setError(t(maintenanceIssue(err) ?? {
        en:"Compaction request not confirmed. Check the conversation before retrying.",
        zh:"未确认压缩请求结果，请先核对对话再重试。"}));
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (result?.status !== "starting" || started.current) return;
    started.current = true;
    void run();
  }, []);
  useEffect(() => {
    if (result?.status === "failed" && result.retry_compaction && Number(result.attempt) < 3) {
      void run();
    }
  }, [result]);
  useEffect(() => {
    if (!busy) { setElapsed(0); return; }
    const startedAt = Date.now();
    const timer = setInterval(() => setElapsed(Math.ceil((Date.now() - startedAt) / 1000)), 250);
    return () => clearInterval(timer);
  }, [busy]);

  const decision = result?.pending_decision as PendingDecision | undefined;
  const menuHelp=useLocalHelpCommand("compact",undefined,!busy);
  const choose = (index:number) => {
    if (!decision || !decision.options[index] || inFlight.current || menuHelp.active) return;
    setSelection(index);
    void run({decision_id:decision.decision_id, choice:index===0?"force_compact":"stop"});
  };
  useInput((_input, key) => {
    if(menuHelp.handle(_input,key))return;
    if (busy) return;
    if (key.escape) { onDismiss(); return; }
    if (!decision) return;
    if (key.leftArrow || key.upArrow || key.rightArrow || key.downArrow) {
      setSelection(index => (index + 1) % decision.options.length);
    }
    if (key.return) choose(selection);
  });

  return <Box flexDirection="column" paddingLeft={1} paddingRight={1}>
    <Text bold>{t({en:"Context compaction",zh:"上下文压缩"})}</Text>
    {busy ? <Text dimColor>{t({en:"Compacting…",zh:"正在压缩…"})} {decision ? t({en:"user-approved reset",zh:"用户已批准重置"}) : t({en:`attempt ${Number(result?.attempt || 0) + 1}/3`,zh:`第 ${Number(result?.attempt || 0) + 1}/3 次尝试`})} · {elapsed}s</Text> : null}
    {error ? <Text color={colors.danger}>{error}</Text> : null}
    {decision ? <DecisionPanel decision={decision} selectedIndex={selection} composing={false} submitting={busy}
      controls={!busy && !menuHelp.active ? {select:setSelection,activate:choose} : undefined} /> : null}
    {!busy && !error && !decision && result?.status!=="starting" ? <Text color={result?.status === "failed" ? colors.danger : undefined}>
      {result?.status === "queued"
        ? t({en:"Queued for the next safe turn boundary.",zh:"已排队，将在下一轮可安全切换时压缩。"})
        : result?.status === "completed"
        ? result?.changed === false && result?.reason === "not_enough_foldable_history"
          ? t({en:"Context is already compact; there is not enough foldable history yet.",zh:"上下文已经精简，暂无足够历史可继续压缩。"})
          : t({en:"Context compacted",zh:"上下文已压缩"})
        : result?.status === "cancelled"
        ? t({en:"Compaction cancelled; conversation preserved.",zh:"压缩已取消，对话已保留。"})
        : t(maintenanceIssue(result?.error_info?.message ?? result?.error) ?? maintenanceIssue(result?.error_info?.code)
          ?? (result?.status==="failed"
            ? {en:"Compaction failed. Check the model and context settings before retrying.",zh:"压缩失败，请核对模型和上下文设置后再重试。"}
            : {en:"Compaction not confirmed.",zh:"暂未确认压缩结果。"}))}
    </Text> : null}
  </Box>;
}
