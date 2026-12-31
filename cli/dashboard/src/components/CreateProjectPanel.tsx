import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";
import {SelectionText} from "./Selection.js";
import React, {memo, useState, useEffect, useRef} from "react";
import {Box, Text} from "@anthropic/ink";
import {useManagedInput as useInput} from "../input/runtime.js";
import {NativeOperationError, type BackendClient} from "../backend/client.js";
import {usePanelSize} from "../theme/index.js";
import {createProject, type CreatedProject} from "../backend/tools.js";
import {resolveCreateProjectKey} from "../input/overlays/createProject.js";
import {applyTextOp, type UseTextInputReturn} from "../hooks/useTextInput.js";
import {useStagedForm} from "../hooks/useStagedForm.js";
import {EnumValue, FormFieldRow, fieldLabelWidth} from "./FormFieldRow.js";
import {cycleChoiceIndex} from "../input/choice.js";
import type {FooterConfig} from "./CommandBar.js";
import {useCopy} from "../ui/PageFrame.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {FeedbackMessage} from "./FeedbackMessage.js";

type Props = {client: BackendClient; defaultWorkspace?: string; onDismiss: () => void;
  onCreated?: (result: CreatedProject) => void; cmdInput: UseTextInputReturn; onFooter: (cfg: FooterConfig | null) => void};
const FIELDS = ["name", "mode", "workspace", "release"] as const;
const MODE_OPTIONS = ["attach_existing", "create_new"];

export const CreateProjectPanel = memo(function CreateProjectPanel({client, defaultWorkspace, onDismiss, onCreated, cmdInput, onFooter}: Props) {
  const t = useCopy();
  const {w} = usePanelSize({minWidth: 20, widthOffset: 4});
  const form = useStagedForm({name: "", mode: "attach_existing", workspace: defaultWorkspace || "", release: ""}, FIELDS, ["mode"], cmdInput);
  const feedback = useFeedback({kind: "page", id: "create-project"}, {tone: "error"});
  const status = feedback.text, setStatus = feedback.show;
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const menuHelp=useLocalHelpCommand("create",onFooter,!form.editing&&!saving);
  const modeLabel = (mode: string) => mode === "attach_existing"
    ? t({en: "Attach Existing", zh: "接入已有目录"}) : t({en: "Create New", zh: "创建新目录"});
  const stepMode = (delta: number) =>
    form.setChoice(MODE_OPTIONS[cycleChoiceIndex(MODE_OPTIONS.indexOf(form.current.mode), delta, MODE_OPTIONS.length)]!);
  useEffect(() => {
    if(menuHelp.active)return;
    onFooter(form.editing && !form.isChoice ? {kind: "normal", cmdInput, statusText: "",
      suggestions: [], suggestionIdx: 0, cmdResult: ""} : {hidden: true});
    return () => onFooter(null);
  }, [form.editing, form.isChoice, cmdInput.value, cmdInput.cursor, onFooter,menuHelp.active]);
  const submit = async () => {
    if (submitting.current) return;
    const final = form.current;
    const name = final.name.trim(), workspace = final.workspace.trim();
    if (!name || !workspace) {
      form.confirm(final);
      form.select(name ? 2 : 0);
      setStatus(name
        ? t({en: "Enter a workspace path", zh: "请填写工作目录"})
        : t({en: "Enter a project name", zh: "请填写项目名称"}));
      return;
    }
    submitting.current = true; setSaving(true);
    setStatus(final.mode === "attach_existing" ? t({en: "Validating existing folder…", zh: "正在检查已有目录…"}) : t({en: "Creating project…", zh: "正在创建项目…"}),
      {tone: "info", retention: {kind: "until-resolved", reason: "operation-pending"}});
    try {
      const result = await createProject(client, {name, workspace_path: workspace,
        workspace_mode: final.mode as "attach_existing" | "create_new", release_url: final.release.trim()});
      if (!result?.ok || typeof result.name !== "string" || typeof result.workspace !== "string") {
        throw new Error(t({en: "Project creation returned no valid receipt", zh: "项目创建未返回有效回执"}));
      }
      onCreated ? onCreated(result) : onDismiss();
    } catch (error) {
      form.confirm(final);
      if (error instanceof NativeOperationError) {
        const project = String(error.details.existing_project ?? "");
        const archived = error.details.archived === true;
        if (error.code === "DUPLICATE_NAME") {
          form.select(0);
          setStatus(archived
            ? t({en: `“${project}” is archived. Restore it in /bin or choose another name.`, zh: `“${project}”已归档。可在 /bin 恢复，或另选项目名称。`})
            : t({en: `“${project}” already uses this name. Choose another name.`, zh: `“${project}”已使用此名称。请另选项目名称。`}));
          return;
        }
        if (error.code === "WORKSPACE_ALREADY_REGISTERED") {
          form.select(2);
          setStatus(archived
            ? t({en: `The folder belongs to archived project “${project}”. Restore it in /bin or choose another folder.`, zh: `目录属于已归档的“${project}”。可在 /bin 恢复，或另选目录。`})
            : t({en: `The folder belongs to “${project}”. Open that project or choose another folder.`, zh: `目录属于“${project}”。请打开该项目或另选目录。`}));
          return;
        }
        if (error.code === "INVALID_WORKSPACE_MODE") form.select(1);
        if (error.code.includes("WORKSPACE_PATH") || error.code.startsWith("WORKSPACE_") && error.code !== "WORKSPACE_BUSY") form.select(2);
        if (error.code === "INVALID_WORKSPACE_PATH") {
          setStatus(t({en: "Enter a valid path. A copied path may have one pair of double quotes.", zh: "请输入有效路径。复制的路径可以带一对完整双引号。"}));
          return;
        }
        const workspaceFeedback = {
          WORKSPACE_NOT_FOUND: {en:"Choose an existing folder for this mode.",zh:"此模式需要选择已有目录。"},
          WORKSPACE_NOT_DIRECTORY: {en:"Choose a folder path.",zh:"请选择目录路径。"},
          WORKSPACE_NOT_EMPTY: {en:"Choose an empty or new folder, or switch to Attach Existing.",zh:"请选择空目录或新目录，也可以切换为接入已有目录。"},
          WORKSPACE_ACCESS_DENIED: {en:"Choose a folder you can read and write.",zh:"请选择可读写的目录。"},
          WORKSPACE_CREATE_FAILED: {en:"Unable to create the chosen folder.",zh:"无法创建所选目录。"},
          UNSAFE_WORKSPACE_PATH: {en:"Choose a workspace outside the installation and its parent directories.",zh:"请选择安装目录及其上级目录之外的工作区。"},
        };
        const copy = workspaceFeedback[error.code as keyof typeof workspaceFeedback];
        if (copy) {setStatus(t(copy)); return;}
      }
      setStatus(error instanceof Error ? error.message : String(error));
    }
    finally {submitting.current = false; setSaving(false);}
  };

  useInput((input, key) => {
    if(menuHelp.handle(input,key))return;
    if (saving) return;
    for (const action of resolveCreateProjectKey(form.field, input, key, form.editing)) {
      switch (action.type) {
        case "dismiss": onDismiss(); break;
        case "nextField": form.move(1); break;
        case "prevField": form.move(-1); break;
        case "beginEdit": form.begin(); break;
        case "confirmEdit": form.confirm(); break;
        case "cancelEdit": form.cancel(); break;
        case "submit": void submit(); break;
        case "modePrev": case "modeNext": stepMode(action.type === "modePrev" ? -1 : 1); break;
        case "text": applyTextOp(action.op, cmdInput); break;
      }
    }
  }, {bindingContext: "form",clipboard:form.editing&&!form.isChoice&&!saving,inputTarget:form.editing?form.field:""});
  const labels = {name: t({en: "Name *", zh: "项目名称 *"}), mode: t({en: "Workspace Mode *", zh: "工作目录模式 *"}),
    workspace: t({en: "Workspace Path *", zh: "工作目录路径 *"}), release: t({en: "Release URL", zh: "发布仓库 URL"})};
  const labelWidth = fieldLabelWidth(Object.values(labels), Math.max(1, w - 10));
  return <Box flexDirection="column" padding={1} flexGrow={1}>
    <Text bold>{t({en: "Create Project", zh: "创建项目"})}</Text>
    <Box flexDirection="column" marginY={1}>{FIELDS.map((field, index) => {
      const editing = form.editing && form.field === field;
      return <FormFieldRow key={field} label={labels[field]} labelWidth={labelWidth} selected={form.field === field} editing={editing} enumField={field === "mode"}
        onSelect={!form.editing && !saving && !menuHelp.active ? () => form.select(index) : undefined}
        onActivate={() => form.begin(index)}>
        {field === "mode" ? <EnumValue value={modeLabel(form.current.mode)} editing={editing}
          maxWidth={Math.max(3,w-labelWidth)} onStep={editing && !saving ? stepMode : undefined}/>
          : <SelectionText wrap="truncate-end">{form.current[field] || "—"}</SelectionText>}
      </FormFieldRow>;
    })}</Box>
    {feedback.message ? <Box marginTop={1}><FeedbackMessage feedback={feedback.message}/></Box> : null}
    <Box marginTop={1}></Box>
  </Box>;
});
