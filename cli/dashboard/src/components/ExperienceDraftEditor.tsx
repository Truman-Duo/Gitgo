import React, {useRef, useState} from "react";
import {Box, ScrollBox, Text, useTerminalSize, type ScrollBoxHandle} from "@anthropic/ink";
import type {BackendClient} from "../backend/client.js";
import type {ExperienceBtwScope, ExperiencePatch, ExperiencePendingDetails, ExperienceWorkingDraft} from "../backend/experiencePending.js";
import {useTextInput} from "../hooks/useTextInput.js";
import {usePublishFormEditor} from "../hooks/usePublishFormEditor.js";
import {useFeedback} from "../hooks/useFeedback.js";
import {InputSuspension, InputViewport, useManagedInput, useScrollInput} from "../input/runtime.js";
import {standardKey} from "../ui/pageContract.js";
import {PageActions} from "../ui/PageActions.js";
import {useCopy} from "../ui/PageFrame.js";
import {footerDrawerHeight} from "../ui/overlayLayout.js";
import {BtwPanel} from "./BtwPanel.js";
import type {FooterConfig} from "./CommandBar.js";
import {DocumentEditor} from "./DocumentEditorScene.js";
import {FeedbackMessage} from "./FeedbackMessage.js";
import {FooterDrawer} from "./FooterDrawer.js";
import {useExperienceDraftFields} from "./useExperienceDraftFields.js";

type Props = {
  client: BackendClient;
  project: string;
  projectId: string;
  cols: number;
  initial: ExperiencePendingDetails;
  interactive: boolean;
  busy: boolean;
  blocked?: "unavailable" | "stale";
  onRetry: () => void;
  prepareBtw?: (draft: ExperienceWorkingDraft) => Promise<ExperienceBtwScope>;
  onFooter: (footer: FooterConfig | null) => void;
  onDismiss: () => void;
  onSave: (patch: ExperiencePatch) => Promise<void>;
};
type Review = { id: string; draft: ExperienceWorkingDraft; scope?: ExperienceBtwScope; error?: string };
const btwAction = [{id:"btw", enabled:true, label:{en:"Ask BTW to redraft", zh:"请 BTW 重拟"}}];

export function ExperienceDraftEditor({client, project, projectId, cols, initial, interactive, busy, blocked, onRetry,
  prepareBtw, onFooter, onDismiss, onSave}: Props) {
  const t = useCopy();
  const {rows} = useTerminalSize();
  const fields = useExperienceDraftFields(client, projectId, initial);
  const input = useTextInput(fields.document);
  const [focus, setFocus] = useState<"document" | "fields">("document");
  const [review, setReview] = useState<Review>();
  const reviewRef = useRef<string>(undefined);
  const scroll = useRef<ScrollBoxHandle>(null);
  const {message, show, clear} = useFeedback({kind:"page",id:"experience-draft"});
  const editable = interactive && !busy && !review && !blocked;
  useManagedInput((text, key) => {
    const action = standardKey(text, key);
    if (action === "back") onDismiss();
    else if (action === "activate" && blocked === "unavailable") onRetry();
  }, {isActive: interactive && !!blocked, clipboard:false});
  const inFields = editable && focus === "fields";
  const focusDocument = () => setFocus("document");
  useScrollInput(scroll, inFields);

  const save = async (text: string, values = fields.form.values) => {
    clear();
    try {
      const patch = fields.changes(text, values);
      if (Object.keys(patch).length) await onSave(patch);
      else onDismiss();
    } catch (error) {
      show(error instanceof Error ? error.message : String(error), {tone:"error"});
    }
  };
  const editor = usePublishFormEditor(fields.form, {
    busy, onFooter, isActive:inFields, helpTopic:"experience-draft",
    choices:fields.editChoices, optionLabels:fields.optionLabels,
    embedded:{onFocus:editable ? () => setFocus("fields") : undefined, onTab:focusDocument},
    onDismiss:focusDocument, onSave:values => save(input.materialize(), values),
  });

  const openBtw = () => {
    if (!editable || !prepareBtw || reviewRef.current || editor.locked) return;
    clear();
    let draft: ExperienceWorkingDraft;
    try {
      draft = fields.workingDraft(input.materialize());
    } catch (error) {
      show(error instanceof Error ? error.message : String(error), {tone:"error"});
      return;
    }
    const id = crypto.randomUUID();
    reviewRef.current = id;
    setReview({id, draft});
    focusDocument();
    void prepareBtw(draft).then(scope => {
      if (reviewRef.current === id) setReview({id, draft, scope});
    }).catch(error => {
      if (reviewRef.current === id) setReview({id, draft, error:error instanceof Error ? error.message : String(error)});
    });
  };
  const closeBtw = () => {
    reviewRef.current = undefined;
    setReview(undefined);
  };
  const useSuggestion = (patch: ExperiencePatch) => {
    const text = fields.applySuggestion(patch);
    if (text !== undefined) input.setExternalValue(text);
    closeBtw();
  };
  const modified = input.materialize() !== fields.document || fields.modified;
  const description = t({en:"Pending draft",zh:"待审草稿"}) + (modified
    ? " · " + t({en:"Unsaved changes",zh:"有未保存的修改"}) : "");
  const fieldRows = Math.min(fields.form.fields.length, Math.max(1, Math.floor((rows - 12) / 2)));
  return <Box flexDirection="column" flexGrow={1} minHeight={0}>
    <DocumentEditor input={input} title={t({en:"Edit draft",zh:"修改草稿"})} description={description}
      interactive={editable && !inFields} onFocus={editable && !editor.locked ? focusDocument : undefined}
      onTab={backward => backward || !prepareBtw ? setFocus("fields") : openBtw()}
    onSave={save} onCancel={onDismiss} onFooter={onFooter}
      header={<Box flexDirection="column" flexShrink={0}>
        {(!review || blocked) && <InputViewport.Provider value={scroll}>
          <ScrollBox ref={scroll} flexDirection="column" height={fieldRows} flexShrink={0}>
            {editor.rows(fields.label)}
          </ScrollBox>
        </InputViewport.Provider>}
        {fields.unavailable && !review && <Text dimColor>{t({en:"Only existing recipients are available.",zh:"暂时只能查看现有共享对象。"})}</Text>}
        <Text dimColor>{t(fields.caption)}</Text>
      </Box>}
      footer={blocked ? <Box flexDirection="column" flexShrink={0}>
        <Text>{blocked === "unavailable"
          ? t({en:"Cannot verify this draft. Edits kept until you cancel.",zh:"暂时无法核对草稿。已保留未提交的修改。"})
          : t({en:"Candidate changed or expired. This draft is read-only. Esc discards local edits.",zh:"候选已变更或失效。旧稿只读，按 Esc 放弃本地修改。"})}</Text>
        {blocked === "unavailable" && <PageActions items={[{id:"retry",enabled:true,label:{en:"Retry",zh:"重试"}}]}
          selected="retry" focused={interactive} onSelect={interactive ? () => {} : undefined}
          onActivate={interactive ? onRetry : undefined}/>}
      </Box> : !review ? <Box flexDirection="column" flexShrink={0}>
        {prepareBtw && <PageActions items={btwAction} selected={undefined} focused={false}
          onSelect={editable && !editor.locked ? openBtw : undefined}/>}
        <FeedbackMessage feedback={message}/>
      </Box> : undefined}/>
    {review && <Box display={blocked ? "none" : "flex"} flexDirection="column" flexShrink={0}>
      <InputSuspension suspended={!!blocked}><FooterDrawer terminalRows={rows} viewport="self">
      <BtwPanel key={review.id} client={client} project={project} processId="" processes={{}} cols={cols}
        maxBodyRows={Math.max(2,footerDrawerHeight(rows)-6)} question="" answer="" sidecarId={review.id}
        experienceReview={{scope:review.scope, workingDraft:review.draft, error:review.error, onDraft:useSuggestion}}
        onDismiss={closeBtw} onApply={() => {}}/>
    </FooterDrawer></InputSuspension></Box>}
  </Box>;
}
