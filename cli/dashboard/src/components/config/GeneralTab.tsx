import {webSearchModeLabel} from "../../ui/permissionPresentation.js";
import {useLocalHelpCommand} from "../../hooks/useLocalHelpCommand.js";
import {SelectionText} from "../Selection.js";
import {useCopy} from "../../ui/PageFrame.js";
import {isBindingAction} from "../../input/router.js";
import React, { memo, useCallback, useEffect, useState } from "react";
import { Box, Text } from "@anthropic/ink";
import { useManagedInput as useInput } from "../../input/runtime.js";
import { configGet, configSet, detectTerminals, testWebSearchConfig } from "../../backend/tools.js";
import type { TerminalInventory, TerminalOption } from "../../backend/terminalLauncher.js";
import { matchChord } from "../../input/bindings.js";
import { colors, usePanelSize } from "../../theme/index.js";
import {EnumValue, FormFieldRow, fieldLabelWidth} from "../FormFieldRow.js";
import {cycleChoiceIndex} from "../../input/choice.js";
import type { ConfigTabProps } from "./types.js";
import { notifyGeneralConfigChanged } from "../../hooks/useGeneralConfig.js";
import {resolveDialogSelectKey} from "../../input/overlays/dialogSelect.js";
import { applyTextOp } from "../../hooks/useTextInput.js";
import {installedEditors} from "../../utils/externalPromptEditor.js";
import {FeedbackMessage} from "../FeedbackMessage.js";
import {useFeedback} from "../../hooks/useFeedback.js";

type SettingId = "verbose" | "language" | "auto_compact" | "agent_routing" | "external_editor" | "web_search_mode" | "web_search_engine" | "web_search_endpoint" | "terminal" | "prompt_profile" | "diff_layout";
type Settings = {
  verbose: boolean;
  diff_layout: "split" | "unified";
  language: "en" | "zh";
  auto_compact: boolean;
  agent_routing: "owner" | "fresh";
  external_editor: string;
  web_search_mode: "auto" | "provider" | "searxng" | "disabled";
  web_search_endpoint: string;
  web_search_engine: "google" | "bing" | "baidu" | "yandex" | "duckduckgo";
  terminal: string;
  prompt_profile: string;
};


const OPTIONS: Record<Exclude<SettingId, "external_editor" | "web_search_endpoint" | "terminal" | "prompt_profile">, readonly (string | number | boolean)[]> = {
  verbose: [false, true],
  diff_layout: ["split", "unified"],
  language: ["en", "zh"],
  auto_compact: [false, true],
  agent_routing: ["owner", "fresh"],
  web_search_mode: ["auto", "provider", "searxng", "disabled"],
  web_search_engine: ["google", "bing", "baidu", "yandex", "duckduckgo"],
};
// UI-only choice. Only the selected executable or "" may reach config.set.
const CUSTOM_EDITOR = "custom-path";

export const GeneralTab = memo(function GeneralTab({
  client, project, cmdInput, onFooter, onStatusUpdate, report, shell, contentFocused, initialSetting, onSettingSaved, section = "display",
}: ConfigTabProps) {
  const t=useCopy();
  const {w} = usePanelSize({widthOffset: 4});
  const labels: Record<SettingId,string> = {
    verbose: t({en:"Verbose",zh:"详细显示"}),
    language: t({en:"Language",zh:"语言"}),
    auto_compact: t({en:"Auto Compact",zh:"自动压缩"}),
    agent_routing: t({en:"Agent Routing",zh:"Agent 路由"}),
    external_editor: t({en:"Default editor",zh:"默认编辑器"}),
    web_search_mode: t({en:"Web Search",zh:"网页搜索"}),
    web_search_engine: t({en:"Search engine",zh:"搜索引擎"}),
    web_search_endpoint: t({en:"SearXNG endpoint",zh:"SearXNG 端点"}),
    terminal: t({en:"Default terminal",zh:"默认终端"}),
    prompt_profile: t({en:"Prompt Instance",zh:"提示词实例"}),
    diff_layout: t({en:"Diff Layout",zh:"差异布局"}),
  };
  const groups: Record<typeof section,SettingId[]> = {
    display:["verbose","language","diff_layout"],
    work:["auto_compact","agent_routing","prompt_profile","terminal","external_editor",
      "web_search_mode","web_search_engine","web_search_endpoint"],
  };
  const ROWS = groups[section].map(id => ({id, label:labels[id]}));
  const withTerminals = section === "work";

  const [settings, setSettings] = useState<Settings>({
    verbose: false, diff_layout: "split", language: "en", auto_compact: true, agent_routing: "owner",
    external_editor: "", web_search_mode: "auto", web_search_endpoint: "",
    web_search_engine: "duckduckgo", terminal: "auto", prompt_profile: "default",
  });
  const [profiles, setProfiles] = useState<{id: string; label: string}[]>([]);
  const [row, setRow] = useState(Math.max(0, ROWS.findIndex(item => item.id === initialSetting)));
  const [editing, setEditing] = useState<SettingId | null>(initialSetting === "terminal" ? "terminal" : null);
  const [draft, setDraft] = useState<string | number | boolean>("");
  const [saving, setSaving] = useState<SettingId | null>(null);
  const feedback = useFeedback({kind: "page", id: `config/${section}:${project}`});
  const message = feedback.text, setMessage = feedback.show;
  const [terminals, setTerminals] = useState<TerminalOption[]>([]);
  const [terminalWarning, setTerminalWarning] = useState("");
  const [detectingTerminals, setDetectingTerminals] = useState(true);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [editors,setEditors] = useState(() => withTerminals ? installedEditors() : []);
  const [customEditor,setCustomEditor] = useState(false);
  const textEditing = editing === "web_search_endpoint" || (editing === "external_editor" && customEditor);
  const editorPaths = editors.map(editor => editor.path);
  const customPath = editorPaths.includes(settings.external_editor) ? "" : settings.external_editor;
  const menuHelp=useLocalHelpCommand("preferences",onFooter,contentFocused&&!editing&&!saving);
  const refreshTerminals = useCallback(async () => {
    setDetectingTerminals(true);
    try {
      const inventory = await detectTerminals(client) as TerminalInventory;
      if (!Array.isArray(inventory?.options)) throw new Error("Terminal inventory unavailable");
      setTerminals(inventory.options);
      setTerminalWarning((inventory.warnings || []).join(" "));
      return inventory;
    } catch (error) {
      setTerminalWarning(t({en:`Terminal detection failed · R to retry · ${String(error)}`,zh:`终端检测失败 · 按 R 重试 · ${String(error)}`}));
      return undefined;
    } finally { setDetectingTerminals(false); }
  }, [client,t]);
  useEffect(() => { if (withTerminals) void refreshTerminals(); }, [refreshTerminals,withTerminals]);
  // The dot describes the complete runnable search profile, not merely a
  // syntactically valid engine name. Without an endpoint the tool is offline,
  // never an ambiguous gray "unknown" success.
  const [searchHealth, setSearchHealth] = useState<"idle" | "testing" | "online" | "offline">("idle");

  const testSearch = useCallback(async () => {
    setSearchHealth("testing");
    try {
      const result: any = await testWebSearchConfig(client);
      setSearchHealth(result?.reachable ? "online" : "offline");
      return Boolean(result?.reachable);
    } catch {
      setSearchHealth("offline");
      return false;
    }
  }, [client]);

  useEffect(() => {
    let active = true;
    configGet(client).then((result: any) => {
      if (!active) return;
      setProfiles(Array.isArray(result?.prompt_profiles) ? result.prompt_profiles : []);
      setSettings({
        prompt_profile: String(result?.prompt_profile || "default"),
        verbose: Boolean(result?.verbose),
        diff_layout: result?.diff_layout === "unified" ? "unified" : "split",
        language: result?.language === "zh" ? "zh" : "en",
        auto_compact: result?.auto_compact !== false,
        agent_routing: result?.agent_routing === "fresh" ? "fresh" : "owner",
        external_editor: String(result?.external_editor || ""),
        web_search_mode: (["auto", "provider", "searxng", "disabled"].includes(String(result?.web_search_mode))
          ? String(result.web_search_mode) : "auto") as Settings["web_search_mode"],
        web_search_endpoint: String(result?.web_search_endpoint || ""),
        web_search_engine: (["google", "bing", "baidu", "yandex", "duckduckgo"].includes(String(result?.web_search_engine))
          ? String(result.web_search_engine) : "duckduckgo") as Settings["web_search_engine"],
        terminal: String(result?.launcher?.terminal || "auto"),
      });
      if (initialSetting === "terminal") setDraft(String(result?.launcher?.terminal || "auto"));
      setSettingsLoaded(true);
      setSearchHealth("idle");
    }).catch((error) => { if (active) { setMessage(t({en:`Load failed. Reopen this tab to retry. ${error}`,zh:`读取失败，重新打开此页重试。${error}`})); setSettingsLoaded(false); } });
    return () => { active = false; };
  }, [client, initialSetting,section]);

  // Browsing Work (including first-launch terminal selection) must not contact a search service.
  useEffect(() => {
    if (editing === "web_search_engine" && contentFocused && settingsLoaded && settings.web_search_endpoint
        && searchHealth === "idle" && !saving) void testSearch();
  }, [editing, contentFocused, settingsLoaded, settings.web_search_endpoint, searchHealth, saving, testSearch]);

  useEffect(() => { report({ sub: editing !== null || menuHelp.active, fullscreen: false }); }, [editing, menuHelp.active, report]);
  useEffect(() => {
    if(menuHelp.active)return;
    if (contentFocused && textEditing) {
      onFooter({kind: "normal", cmdInput, statusText: "",
        suggestions: [], suggestionIdx: 0, cmdResult: ""});
    } else onFooter({ hidden: true });
    return () => onFooter(null);
  }, [onFooter, contentFocused, textEditing, cmdInput, menuHelp.active]);
  useEffect(() => { onStatusUpdate?.(message); }, [message, onStatusUpdate]);
  useEffect(() => () => onStatusUpdate?.(""), [onStatusUpdate]);

  const save = useCallback(async (id: SettingId, value: string | number | boolean) => {
    setSaving(id);
    setMessage(t({en:`Saving ${labels[id]}…`,zh:`正在保存${labels[id]}…`}), {retention: {kind: "until-resolved", reason: "operation-pending"}});
    try {
      const key = id === "terminal" ? "launcher.terminal" : id;
      const response = await configSet(client, key, value) as {value?:unknown} | undefined;
      if (id === "external_editor" && typeof response?.value === "string") value = response.value;
      notifyGeneralConfigChanged();
      setSettings((current) => ({ ...current, [id]: value } as Settings));
      const effectiveEndpoint = String(
        id === "web_search_endpoint" ? value : settings.web_search_endpoint || "",
      ).trim();
      if ((id === "web_search_endpoint" || id === "web_search_engine")
          && effectiveEndpoint) {
        const reachable = await testSearch();
        setMessage(t(reachable ? {en:"Saved · search endpoint reachable",zh:"已保存 · 搜索端点可用"} : {en:"Saved · search endpoint unavailable",zh:"已保存 · 搜索端点不可用"}));
      } else {
        if (id === "web_search_endpoint" || id === "web_search_engine") {
          setSearchHealth("idle");
          setMessage(t({en:"Saved · configure a SearXNG endpoint to enable search",zh:"已保存 · 配置端点后才能使用 SearXNG"}));
        } else setMessage(t(id === "terminal" ? {en:"Saved · applies on the next launch",zh:"已保存 · 下次启动生效"} :
          id === "prompt_profile" ? {en:"Saved · new runs use this instance. Active runs keep their snapshot",zh:"已保存 · 新任务生效，当前任务保持原设置"} : {en:"Saved",zh:"已保存"}));
      }
      const notice = await onSettingSaved?.(key);
      if (notice) setMessage(notice);
      setEditing(null);
      if (id === "web_search_endpoint" || id === "external_editor") cmdInput.setValue("");
      setCustomEditor(false);
    } catch (error) {
      const detail = String(error);
      setMessage(id === "external_editor" && /INVALID_EXTERNAL_EDITOR|editor executable/i.test(detail)
        ? t({en:"Choose an existing executable or enter its full path.",zh:"请选择已安装的编辑器，或填写可执行文件的完整路径。"})
        : t({en:`Save failed: ${error}`,zh:`保存失败：${error}`}), {tone:"error"});
    } finally {
      setSaving(null);
    }
  }, [client, testSearch, settings.web_search_endpoint, onSettingSaved,t,section]);
  const enumOptions = !editing || editing === "web_search_endpoint" || customEditor ? []
    : editing === "external_editor" ? ["", ...editorPaths, ...(customPath ? [customPath] : []), CUSTOM_EDITOR]
    : editing === "terminal" ? terminals.filter(item => item.available).map(item => item.id)
    : editing === "prompt_profile" ? profiles.map(item => item.id) : OPTIONS[editing];
  const enumReady = enumOptions.length > 0
    && (editing !== "terminal" || (settingsLoaded && !detectingTerminals))
    && (editing !== "prompt_profile" || settingsLoaded);
  const stepEnum = (direction: -1 | 1) => {
    if (!enumReady || saving) return;
    setDraft(current => enumOptions[cycleChoiceIndex(Math.max(0, enumOptions.indexOf(current)), direction, enumOptions.length)]!);
  };
  const beginEdit = (id: SettingId) => {
    if (!settingsLoaded || saving) return;
    setEditing(id);
    setDraft(settings[id]);
    feedback.clear();
    if (id === "web_search_endpoint") cmdInput.setValue(settings[id]);
  };
  const terminalFocus = (editing ?? ROWS[row]?.id) === "terminal";
  useInput((input, key) => {
    if(menuHelp.handle(input,key))return;
    if (!contentFocused) return false;
    if (saving) return;
    if (withTerminals && !textEditing && isBindingAction("terminal.rescan", input, key)) {
      setEditors(installedEditors());
      if (!detectingTerminals) void refreshTerminals();
      return;
    }
    if (editing) {
      if (matchChord("escape", input, key)) {
        feedback.clear();
        if (customEditor) setCustomEditor(false); else setEditing(null);
        cmdInput.setValue(""); return;
      }
      if (textEditing) {
        if (matchChord("enter", input, key)) {
          if (customEditor && !cmdInput.value.trim()) {
            setMessage(t({en:"Enter a path or choose System default.",zh:"请填写完整路径，或返回选择系统默认。"})); return;
          }
          void save(editing,cmdInput.materialize()); return;
        }
        if (key.ctrl && input === "u") cmdInput.setValue("");
        else for (const action of resolveDialogSelectKey(input,key)) {
          if (action.type === "text") applyTextOp(action.op,cmdInput);
        }
        return;
      }
      if (!enumReady) return;
      if (matchChord("left", input, key)) {
        stepEnum(-1); return;
      }
      if (matchChord("right", input, key)) {
        stepEnum(1); return;
      }
      if (matchChord("enter", input, key)) {
        if (editing === "external_editor" && draft === CUSTOM_EDITOR) {
          cmdInput.setValue(customPath); setCustomEditor(true);
        } else if (enumOptions.includes(draft)) void save(editing, draft);
        else setMessage(t({en:"This option is unavailable. Select a different one.",zh:"此项已不可用，请切换到其他选项。"}));
      }
      return;
    }
    if (matchChord("escape", input, key)) { shell.leaveContent(); return; }
    if (matchChord("up", input, key)) { setRow((value) => Math.max(0, value - 1)); return; }
    if (matchChord("down", input, key)) { setRow((value) => Math.min(ROWS.length - 1, value + 1)); return; }
    if (settingsLoaded && ROWS[row]?.id === "terminal" && (matchChord("left", input, key) || matchChord("right", input, key))) {
      const options = terminals.filter(t => t.available).map(t => t.id);
      if (detectingTerminals || !options.length) return;
      const index = Math.max(0, options.indexOf(settings.terminal));
      setDraft(options[cycleChoiceIndex(index, key.leftArrow ? -1 : 1, options.length)]!);
      setEditing("terminal"); return;
    }
    if (!matchChord("enter", input, key)) return;
    beginEdit(ROWS[row]!.id);
  }, {bindingContext: contentFocused && withTerminals && !textEditing ? "terminal" : "",isActive:contentFocused,clipboard:textEditing,inputTarget:textEditing ? editing! : ""});

  const valueLabel = (id: SettingId) => {
    if(!settingsLoaded) return t({en:"Loading…",zh:"正在读取…"});
    const value = editing === id ? draft : settings[id];
    if (saving === id) return t({en:"SAVING",zh:"正在保存"});
    if (id === "prompt_profile") return profiles.find(p => p.id === value)?.label || String(value);
    if (id === "terminal") {
      if (detectingTerminals) return t({en:"Detecting installed terminals…",zh:"正在检测已安装终端…"});
      const option = terminals.find(t => t.id === value);
      return option ? (option.id === "auto" ? t({en:"Automatic",zh:"自动选择"}) : option.id === "current" ? t({en:"Current terminal",zh:"当前终端"}) : option.label) + (option.available ? "" : t({en:" · unavailable",zh:" · 不可用"})) : String(value || t({en:"Not selected",zh:"未选择"}));
    }
    if (id === "verbose" || id === "auto_compact") return value ? t({en:"ON",zh:"开启"}) : t({en:"OFF",zh:"关闭"});
    if (id === "diff_layout") return value === "unified" ? t({en:"Unified",zh:"统一"}) : t({en:"Split",zh:"并排"});
    if (id === "language") return value === "zh" ? "中文" : "English";
    if (id === "agent_routing") return value === "fresh" ? t({en:"Fresh agent",zh:"新进程"}) : t({en:"Original owner",zh:"原负责进程"});
    if (id === "web_search_mode") return webSearchModeLabel(String(value),t);
    if (id === "web_search_engine") return value === "duckduckgo" ? "DuckDuckGo" : String(value).replace(/^./, char => char.toUpperCase());
    if (id === "external_editor") {
      if (customEditor) return cmdInput.value || t({en:"Full executable path",zh:"可执行文件的完整路径"});
      if (value === CUSTOM_EDITOR) return t({en:"Custom path…",zh:"自定义路径…"});
      if (!value) return t({en:"System default",zh:"系统默认"});
      return editors.find(editor => editor.path === value)?.label || String(value);
    }
    if (id === "web_search_endpoint")
      return editing === id ? cmdInput.value : settings.web_search_endpoint || t({en:"Not configured",zh:"未配置"});
    return String(value);
  };

  const labelWidth = fieldLabelWidth(ROWS.map(item => item.label), Math.max(1, w - 10), "");
  return (
    <Box flexDirection="column" flexGrow={1}>
      {ROWS.map((item, index) => {
        const selected = contentFocused && index === row;
        const isEditing = editing === item.id;
        const textField = item.id === "web_search_endpoint" || (item.id === "external_editor" && customEditor);
        return (
          <FormFieldRow key={item.id} label={item.label} labelWidth={labelWidth} suffix="" highlight={false} selected={selected} editing={isEditing} enumField={!textField}
            onSelect={(contentFocused || shell.focusContent) && !editing && !saving && !menuHelp.active
              ? () => {shell.focusContent?.(); setRow(index);} : undefined}
            onActivate={() => beginEdit(item.id)}>
            {item.id === "web_search_engine" ? <SelectionText color={searchHealth === "online" ? colors.success : searchHealth === "offline" ? colors.danger : colors.named.gray}>● </SelectionText> : null}
            {textField ? <SelectionText selected={selected} wrap="truncate-end">{valueLabel(item.id)}</SelectionText>
              : <EnumValue value={valueLabel(item.id)} maxWidth={Math.max(3,w-labelWidth)} editing={selected && isEditing}
                onStep={selected && isEditing && !saving && enumReady && enumOptions.length > 1 ? stepEnum : undefined}/>}
          </FormFieldRow>
        );
      })}

      <FeedbackMessage feedback={feedback.message}/>
      {terminalWarning && terminalFocus ? <Text color={colors.warning}>{terminalWarning}</Text> : null}
    </Box>
  );
});
