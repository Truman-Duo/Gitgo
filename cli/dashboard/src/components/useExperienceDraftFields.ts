import { useEffect, useState } from "react";
import type { BackendClient } from "../backend/client.js";
import { experienceUseOutcomes, formatExperienceIndexHint } from "../backend/experiencePending.js";
import type { ExperiencePatch, ExperiencePendingDetails, ExperienceRecipient, ExperienceShareAccess,
  ExperienceWorkingDraft } from "../backend/experiencePending.js";
import { listProjects } from "../backend/tools.js";
import { usePublishForm } from "../hooks/usePublishForm.js";
import { useCopy } from "../ui/PageFrame.js";
import { useOutcomeCaption, useOutcomeLabels } from "../ui/experienceUseCopy.js";
import type { Copy } from "../ui/pageContract.js";

type Values = Record<string, string>;
const labels: Record<string, Copy> = {
  outcome: useOutcomeCaption,
  reason: {en:"Reason to keep",zh:"保留理由"},
  first_seq: {en:"First event",zh:"起始事件"},
  last_seq: {en:"Last event",zh:"结束事件"},
  title: {en:"Title",zh:"标题"},
  excerpt: {en:"Shared excerpt",zh:"共享摘录"},
  keywords: {en:"Search terms",zh:"检索词"},
  originals: {en:"Originals (event/source)",zh:"原件（事件/序号）"},
  excerpt_sources: {en:"Excerpt evidence (event/source)",zh:"摘录依据（事件/序号）"},
  claim_ids: {en:"Claim IDs",zh:"主张编号"},
};
const accessCopy: Record<ExperienceShareAccess | "none", Copy> = {
  none: {en:"Excluded",zh:"不共享"},
  discover: {en:"Discover only",zh:"仅发现"},
  excerpt: {en:"Read excerpt",zh:"可读摘录"},
  original: {en:"Read selected originals",zh:"可读指定原件"},
};

/** The document and its structured fields form one unsaved, version-bound draft. */
export function useExperienceDraftFields(client: BackendClient, projectId: string, details: ExperiencePendingDetails) {
  const t = useCopy();
  const sharing = details.kind === "instance_to_abstract";
  const [choices, setChoices] = useState<{project: string; project_id: string}[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!sharing) return;
    let active = true;
    void listProjects(client).then((projects: unknown) => {
      if (!active) return;
      if (!Array.isArray(projects)) { setUnavailable(true); return; }
      setChoices(projects.flatMap(p => typeof p?.name === "string" && typeof p.project_id === "string" &&
        p.project_id !== projectId ? [{project:p.name, project_id:p.project_id}] : []));
    }).catch(() => { if (active) setUnavailable(true); });
    return () => { active = false; };
  }, [sharing, client, projectId]);

  const audience = sharing ? details.audience : [];
  const indexFields = new Map(sharing ? details.indexHints.map((hint, index) => ["index/" + index, hint] as const) : []);
  // A late project listing may append choices, never move the field under the user's cursor.
  const recipientFields = new Map([...audience, ...choices].filter(p => p.project_id)
    .map(p => [p.project_id, {project:p.project, project_id:p.project_id}]));
  const recipientKey = (id: string) => "recipient/" + id;
  const before: Values = sharing ? {
    title: details.title, keywords: details.keywords.join("\n"),
    originals: details.originals.map(([seq, index]) => seq + "/" + index).join(", "),
    claim_ids: details.claims.join(", "),
    ...Object.fromEntries([...indexFields.keys()].map(key => [key, "keep"])),
    ...Object.fromEntries([...recipientFields.keys()].map(id => [recipientKey(id),
      audience.find(p => p.project_id === id)?.access ?? "none"])),
    excerpt_sources: (details.evidence ?? []).map(pair => pair.join("/")).join(", "),
  } : details.kind === "run_to_instance"
    ? {first_seq:String(details.first), last_seq:String(details.last)} : {outcome:details.outcome};
  const document = sharing ? details.excerpt : details.kind === "run_to_instance" ? details.reason : details.note;
  const caption = sharing ? labels.excerpt! : details.kind === "run_to_instance" ? labels.reason!
    : {en:"What changed in this task",zh:"本次任务的变化"};
  const form = usePublishForm(undefined, "experience-review", before, projectId, () => Object.keys(before));
  const values = {...before, ...form.values};
  const optionLabels = Object.fromEntries<Record<string, string>>([
    ["outcome", Object.fromEntries(experienceUseOutcomes.map(key => [key, t(useOutcomeLabels[key])]))],
    ...[...recipientFields.keys()].map(id => [recipientKey(id),
      Object.fromEntries(Object.entries(accessCopy).map(([value, copy]) => [value, t(copy)]))] as const),
    ...[...indexFields.keys()].map(key => [key, {keep:t({en:"Share",zh:"共享"}), remove:t(accessCopy.none)}] as const),
  ]);
  const editChoices = Object.fromEntries(Object.entries(optionLabels).map(([key, choices]) => [key, Object.keys(choices)]));
  const label = (name: string) => {
    if (labels[name]) return t(labels[name]!);
    const hint = indexFields.get(name);
    return hint ? formatExperienceIndexHint(hint) : recipientFields.get(name.slice(10))?.project ?? name;
  };

  const events = (v: Values) => {
    const parse = (text: string) => {
      const number = Number(text);
      if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(number) || number < 1) {
        throw new Error(t({en:"Use a positive event number.",zh:"请输入有效的事件编号。"}));
      }
      return number;
    };
    return {first_seq:parse(v.first_seq!), last_seq:parse(v.last_seq!)};
  };
  const terms = (v: Values) => sharing && v.keywords === before.keywords ? details.keywords : parts(v.keywords!);
  const workingDraft = (text: string): ExperienceWorkingDraft => {
    if (sharing) {
      // The send preview can only attest originals from the saved candidate.
      if (values.originals !== before.originals) throw new Error(t({
        en:"Save the new original selection to Pending before asking BTW.",
        zh:"原件选区已变更，请先保存为待审草稿，再请 BTW 重拟。"}));
      return {title:values.title!, excerpt:text, keywords:terms(values)};
    }
    if (details.kind === "run_to_instance") return {reason:text, ...events(values)};
    return {note:text, outcome:values.outcome as typeof details.outcome};
  };
  const applySuggestion = (patch: ExperiencePatch) => {
    const next = {...values};
    if (sharing) {
      if (patch.title !== undefined) next.title = patch.title;
      if (patch.keywords) next.keywords = patch.keywords.join("\n");
    } else if (details.kind === "run_to_instance") {
      if (patch.first_seq !== undefined) next.first_seq = String(patch.first_seq);
      if (patch.last_seq !== undefined) next.last_seq = String(patch.last_seq);
    } else if (patch.outcome && experienceUseOutcomes.includes(patch.outcome)) next.outcome = patch.outcome;
    form.accept(next, projectId);
    return sharing ? patch.excerpt : details.kind === "run_to_instance" ? patch.reason : patch.note;
  };
  const changes = (text: string, submitted: Values): ExperiencePatch => {
    const v = {...before,...submitted};
    const changed = (key: string) => v[key] !== before[key];
    const patch: ExperiencePatch = {};
    if (details.kind === "abstract_to_instance") {
      if (text !== document) patch.note = text;
      if (changed("outcome")) patch.outcome = v.outcome as typeof details.outcome;
    } else if (details.kind === "run_to_instance") {
      if (text !== document) patch.reason = text;
      const range = events(v);
      if (range.first_seq !== details.first) patch.first_seq = range.first_seq;
      if (range.last_seq !== details.last) patch.last_seq = range.last_seq;
    } else {
      if (text !== document) patch.excerpt = text;
      if (changed("title")) patch.title = v.title;
      if (changed("keywords")) patch.keywords = terms(v);
      if (changed("claim_ids")) patch.claim_ids = parts(v.claim_ids!);
      if ([...indexFields.keys()].some(changed)) {
        patch.index_hints = [...indexFields].filter(([key]) => v[key] === "keep").map(([, hint]) => hint);
      }
      for (const key of ["originals","excerpt_sources"] as const) if (changed(key)) patch[key] = parts(v[key]!).map(value => {
        const match = /^(\d+)\/(\d+)$/.exec(value);
        if (!match) throw new Error(t({en:"Enter event/source pairs.",zh:"请填写「事件/序号」。"}));
        return {seq:Number(match[1]), source:Number(match[2])};
      });
      if ([...recipientFields.keys()].some(id => changed(recipientKey(id)))) {
        const updated: ExperienceRecipient[] = [];
        for (const [id, project] of recipientFields) {
          const access = v[recipientKey(id)];
          if (access && access !== "none") updated.push({...project, access:access as ExperienceShareAccess});
        }
        patch.audience = updated;
      }
    }
    return patch;
  };
  return {form:{...form,values}, label, editChoices, optionLabels, unavailable, document, caption,
    modified:form.fields.some(key => values[key] !== before[key]), workingDraft, changes, applySuggestion};
}

function parts(text: string): string[] {
  return text.split(/[,，\n]/).map(part => part.trim()).filter(Boolean);
}
