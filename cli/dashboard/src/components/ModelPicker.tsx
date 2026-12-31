import React, {useEffect, useRef, useState} from "react";
import {Box, Text, useTerminalSize} from "@anthropic/ink";
import {llmModelOptions, llmModelSelect, llmRouteOptions, llmRouteSelect, type ModelEffort} from "../backend/tools.js";
import type {BackendClient} from "../backend/client.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {matchChord} from "../input/bindings.js";
import {cycleChoiceIndex} from "../input/choice.js";
import {useManagedInput} from "../input/runtime.js";
import {displayWidth, truncate} from "../theme/index.js";
import {geometry} from "../theme/tokens.js";
import {footerDrawerHeight} from "../ui/overlayLayout.js";
import {useCopy} from "../ui/PageFrame.js";
import type {FooterConfig} from "./CommandBar.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {EnumValue} from "./FormFieldRow.js";
import {ModuleHelpBoundary} from "./ModuleHelpBoundary.js";
import {SuggestionRow, usePointerAnchor} from "./Selection.js";

type Provider = Omit<Awaited<ReturnType<typeof llmModelOptions>>, "models"> & {models: (Partial<ModelEffort> & {model_id: string})[]};
type Snapshot = {active_provider: string; providers: Provider[]};
type Field = "model" | "effort";
type Props = {
  client: BackendClient;
  kind?: "route" | "model";
  onFooter: (footer: FooterConfig | null) => void;
  onDismiss: () => void;
  onSelected?: (boundary: "next_task" | "next_model_request") => void;
};

export function ModelPicker(props: Props) {
  return <ModuleHelpBoundary inline onFooter={props.onFooter}>{onFooter =>
    <ModelPickerBody {...props} onFooter={onFooter}/>}</ModuleHelpBoundary>;
}

function ModelPickerBody({client, kind = "model", onFooter, onDismiss, onSelected}: Props) {
  const t = useCopy();
  const {columns, rows} = useTerminalSize();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [providerIdx, setProviderIdx] = useState(0);
  const [modelId, setModelId] = useState<string | null>(null);
  const [effortDrafts, setEffortDrafts] = useState<Record<string, string>>({});
  const [field, setField] = useState<Field>("model");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false), saving = useRef(false);
  const feedback = useFeedback({kind: "page", id: "model-picker"});
  const full = kind === "route";
  const provider = snapshot?.providers[providerIdx];
  const model = provider?.models.find(item => item.model_id === modelId);
  const levels = [...new Set([...(model?.levels ?? []), ...(model?.effort ? [model.effort] : [])])];
  const effort = [modelId === null ? undefined : effortDrafts[modelId], model?.effort, model?.default_effort, "medium", "high"]
    .find((item): item is string => !!item && levels.includes(item)) ?? levels[0];
  const showEffort = full && levels.length > 0;
  const focus = showEffort ? field : "model";
  const help = useLocalHelpCommand(full ? "routing" : "model", onFooter, !busy);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    const request = full ? llmRouteOptions(client) : llmModelOptions(client).then(current => ({
      active_provider: current.provider_id, providers: current.provider_id ? [current] : [],
    }));
    void request.then(data => {
      if (!active) return;
      if (!Array.isArray(data.providers)) throw new Error("MODEL_OPTIONS_UNAVAILABLE");
      setSnapshot(data);
      setProviderIdx(Math.max(0, data.providers.findIndex(item => item.provider_id === data.active_provider)));
      if (!full) setModelId(data.providers[0]?.model_id || data.providers[0]?.models[0]?.model_id || null);
    }).catch(error => {
      if (active) feedback.show(`${t({en: "Unable to read model settings", zh: "无法读取模型设置"})} · ${error.code || error.message}`, {tone: "error"});
    }).finally(() => {if (active) setLoading(false);});
    return () => {active = false; mounted.current = false;};
  }, [client, full]);

  const enterProvider = (index: number) => {
    const target = snapshot?.providers[index];
    if (!target?.models.length) return;
    setProviderIdx(index);
    setModelId(target.models.find(item => item.model_id === target.model_id)?.model_id ?? target.models[0]!.model_id);
    setEffortDrafts({});
    setField("model");
  };
  const stepModel = (delta: number) => {
    if (!provider?.models.length || busy) return;
    setModelId(current => provider.models[cycleChoiceIndex(provider.models.findIndex(item => item.model_id === current), delta, provider.models.length)]!.model_id);
  };
  const stepEffort = (delta: number) => {
    if (!modelId || !effort || busy) return;
    setEffortDrafts(current => ({
      ...current, [modelId]: levels[cycleChoiceIndex(levels.indexOf(current[modelId] ?? effort), delta, levels.length)]!,
    }));
  };
  const submit = async () => {
    if (!provider || !modelId || !snapshot || saving.current) return;
    if (!full && modelId === provider.model_id) {onDismiss(); return;}
    saving.current = true;
    setBusy(true);
    try {
      const result = full ? await llmRouteSelect(client, {
        provider_id: provider.provider_id, model_id: modelId, expected_revision: provider.revision,
        expected_active_provider: snapshot.active_provider, ...(showEffort ? {effort} : {}),
      }) : await llmModelSelect(client, provider.provider_id, modelId, provider.revision);
      if (!mounted.current) return;
      onSelected?.(full ? result.effective_from : "next_task");
      onDismiss();
    } catch (error) {
      const failure = error as {code?: string; message?: string};
      if (mounted.current) feedback.show(`${t({en: "Model settings could not be saved", zh: "模型设置保存失败"})} · ${failure.code || failure.message}`, {tone: "error"});
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  useManagedInput((input, key) => {
    if (saving.current || help.handle(input, key)) return true;
    if (matchChord("escape", input, key)) {
      if (full && modelId !== null) {setModelId(null); feedback.clear();}
      else onDismiss();
      return true;
    }
    if (modelId === null) {
      if (matchChord("upDown", input, key) && full && snapshot?.providers.length) {
        const delta = matchChord("up", input, key) ? -1 : 1;
        setProviderIdx(current => Math.max(0, Math.min(snapshot.providers.length - 1, current + delta)));
      } else if (matchChord("enter", input, key) && full) enterProvider(providerIdx);
    } else if (matchChord("tabAny", input, key) && showEffort) {
      setField(current => current === "model" ? "effort" : "model");
    } else if (matchChord("leftRight", input, key)) {
      (focus === "model" ? stepModel : stepEffort)(matchChord("left", input, key) ? -1 : 1);
    } else if (matchChord("enter", input, key)) {
      if (focus === "model" && showEffort) setField("effort");
      else void submit();
    }
    return true;
  }, {clipboard: false});

  const anchor=usePointerAnchor(providerIdx, `${rows}/${snapshot?.providers.length}/${modelId===null}`);
  if (loading) return <Text dimColor>{t({en: "Reading model settings…", zh: "正在读取模型设置…"})}</Text>;
  if (!snapshot) return <FeedbackMessage feedback={feedback.message}/>;
  if (!snapshot.providers.length || (!full && !provider?.models.length)) {
    return <Text dimColor>{t({en: "Configure an API and models in /config providers", zh: "请先在 /config providers 中配置 API 和模型"})}</Text>;
  }
  if (full && modelId === null) {
    const count = Math.max(1, footerDrawerHeight(rows) - 2);
    const start = Math.min(Math.max(0, anchor.center - Math.floor(count / 2)), Math.max(0, snapshot.providers.length - count));
    return <Box flexDirection="column">
      <Text bold>{t({en: "Select Provider", zh: "选择 Provider"})}</Text>
      {snapshot.providers.slice(start, start + count).map((item, index) =>
        <SuggestionRow key={item.provider_id} selected={index + start === providerIdx} tone="neutral"
          disabled={!item.models.length} label={item.provider_name} onSelect={!busy && !help.active ? () => {anchor.hold(index + start);setProviderIdx(index + start);} : undefined}
          onActivate={() => enterProvider(index + start)}/>)}
    </Box>;
  }

  const label = t({en: "Switch model", zh: "切换模型"});
  const width = Math.max(1, columns - geometry.choice.inset);
  const effortWidth = showEffort && provider ? Math.min(2 + Math.max(1,...provider.models.flatMap(candidate =>
    [...(candidate.levels ?? []),candidate.effort ?? ""].map(displayWidth))), Math.max(3,Math.floor(width / 3))) : 0;
  const modelWidth = width - (showEffort ? effortWidth + geometry.field.gap : displayWidth(label) + geometry.field.gap);
  const narrow = full && showEffort && modelWidth < 4;
  const modelColumn = narrow ? width : Math.max(3,Math.min(modelWidth,2+Math.max(1,...(provider?.models ?? []).map(candidate=>displayWidth(candidate.model_id)))));
  return <Box flexDirection="column" minWidth={0}>
    {full && provider ? <Text bold wrap="truncate-end">{provider.provider_name} · {t({en: "Model settings", zh: "模型与思考档位"})}</Text> : null}
    <Box gap={geometry.field.gap} overflow="hidden">
      {!full ? <Text wrap="truncate-end">{truncate(label, Math.max(1, width - 5))}</Text> : null}
      {(!narrow || focus === "model") && <Box width={modelColumn} flexShrink={0}>
        <EnumValue compact value={modelId ?? ""} editing={focus === "model" && !busy}
          maxWidth={modelColumn} onStep={busy ? undefined : stepModel} onFocus={busy ? undefined : () => setField("model")}/>
      </Box>}
      {showEffort && (!narrow || focus === "effort") && <EnumValue compact value={effort ?? ""} editing={focus === "effort" && !busy}
        maxWidth={narrow ? width : effortWidth} onStep={busy ? undefined : stepEffort} onFocus={busy ? undefined : () => setField("effort")}/>}
    </Box>
    {busy ? <Text dimColor>{t({en: "Saving…", zh: "正在保存…"})}</Text> : null}
    <FeedbackMessage feedback={feedback.message}/>
  </Box>;
}
