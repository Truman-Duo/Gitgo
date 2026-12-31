import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BackendClient } from "../backend/client.js";
import {
  EXPERIENCE_PENDING_CHANGED, EXPERIENCE_PENDING_LIST, EXPERIENCE_PENDING_OPEN, EXPERIENCE_PENDING_RESOLVE,
  EXPERIENCE_PENDING_REVISE, EXPERIENCE_PENDING_SOURCE, EXPERIENCE_PENDING_BTW,
  listExperiencePending, openExperiencePending, resolveExperiencePending, reviseExperiencePending,
  readExperiencePendingSource, prepareExperienceBtw,
  type ExperiencePatch, type ExperiencePendingAction, type ExperiencePendingItem, type ExperienceWorkingDraft,
} from "../backend/experiencePending.js";

type Snapshot = { state: "loading" | "ready" | "error"; items: readonly ExperiencePendingItem[] };
type Scope = { client: BackendClient; project: string; projectId: string };
export type ExperiencePending = Snapshot & {
  projectId: string;
  refresh: () => void;
  review: {
    open: (item: ExperiencePendingItem) => ReturnType<typeof openExperiencePending>;
    resolve: (item: ExperiencePendingItem, action: ExperiencePendingAction) => ReturnType<typeof resolveExperiencePending>;
    revise?: (item: ExperiencePendingItem, patch: ExperiencePatch) => ReturnType<typeof reviseExperiencePending>;
    source?: (item: ExperiencePendingItem, seq: number, index: number, offset: number) =>
      ReturnType<typeof readExperiencePendingSource>;
    btw?: (item: ExperiencePendingItem, workingDraft: ExperienceWorkingDraft) => ReturnType<typeof prepareExperienceBtw>;
  } | null;
};
const loading: Snapshot = { state: "loading", items: [] };

/** One project-scoped read for the tab and footer. Events only invalidate that read. */
export function useExperiencePending(
  client: BackendClient, project: string | null, projectId?: string,
): ExperiencePending | null {
  const supported = Boolean(client.supportsOperation?.(EXPERIENCE_PENDING_LIST));
  const scope = useMemo(() => supported && project && projectId ? { client, project, projectId } : null,
    [client, project, projectId, supported]);
  const canReview = client.supportsOperation?.(EXPERIENCE_PENDING_OPEN) && client.supportsOperation?.(EXPERIENCE_PENDING_RESOLVE);
  const canRevise = client.supportsOperation?.(EXPERIENCE_PENDING_REVISE);
  const canRead = client.supportsOperation?.(EXPERIENCE_PENDING_SOURCE);
  const canBtw = canRevise && client.supportsOperation?.(EXPERIENCE_PENDING_BTW);
  const review = useMemo<ExperiencePending["review"]>(() => scope && canReview ? {
    open: item => openExperiencePending(scope.client, scope.project, scope.projectId, item),
    resolve: (item, action) => resolveExperiencePending(scope.client, scope.project, scope.projectId, item, action),
    revise: canRevise ? (item, patch) => reviseExperiencePending(scope.client, scope.project, scope.projectId, item, patch) : undefined,
    source: canRead ? (item, seq, index, offset) =>
      readExperiencePendingSource(scope.client, scope.project, scope.projectId, item, seq, index, offset) : undefined,
    btw: canBtw ? (item, workingDraft) =>
      prepareExperienceBtw(scope.client, scope.project, scope.projectId, item, workingDraft) : undefined,
  } : null, [scope, canReview, canRevise, canRead, canBtw]);
  const [observation, setObservation] = useState<{ scope: Scope; snapshot: Snapshot }>();
  const request = useRef<{ scope: Scope; read: () => void }>(undefined);
  const refresh = useCallback(() => {
    if (request.current?.scope === scope) request.current.read();
  }, [scope]);

  useEffect(() => {
    setObservation(undefined);
    if (!scope) return;
    const currentScope = scope;
    let active = true;
    let inFlight = false;
    let invalidated = false;
    const publish = (snapshot: Snapshot) => {
      if (active && !invalidated) setObservation({ scope: currentScope, snapshot });
    };
    async function readSnapshot() {
      if (inFlight) { invalidated = true; return; }
      inFlight = true;
      try {
        publish({ state: "ready", items: await listExperiencePending(currentScope.client, currentScope.project, currentScope.projectId) });
      } catch {
        publish({ state: "error", items: [] });
      } finally {
        inFlight = false;
        if (active && invalidated) {
          invalidated = false;
          void readSnapshot();
        }
      }
    }
    request.current = { scope: currentScope, read: () => { void readSnapshot(); } };
    const unsubscribe = currentScope.client.subscribeEvents?.(event => {
      if (event.event === EXPERIENCE_PENDING_CHANGED && event.project === currentScope.project &&
          event.project_id === currentScope.projectId) void readSnapshot();
    });
    void readSnapshot();
    return () => {
      active = false;
      request.current = undefined;
      unsubscribe?.();
    };
  }, [scope]);

  const current = observation?.scope === scope ? observation.snapshot : loading;
  return useMemo(() => scope ? { ...current, projectId: scope.projectId, refresh, review } : null,
    [scope, current, refresh, review]);
}
