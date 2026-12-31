import {useCallback, useEffect, useRef, useState} from "react";
import {NativeRequestTimeout, type BackendClient} from "../backend/client.js";

type ModeIssue = {operation: "read" | "switch"; timedOut: boolean; refreshOnStart?: boolean};

export type Advancement = {mode: "auto" | "manual"; revision: number; phase: string;
  scope_id?: string; process_id?: string; error?: string; continuation_error?: string};

/** Backend-confirmed effective revisions only; late replies cannot change scenes. */
export function useAdvancement(client: BackendClient, project: string | null, processId = "",
  processes: Record<string, {advancement?: Advancement; parent_id?: string | null; actor_kind?: string; created_at?: string}> = {},
  projectIdentity?: string, daemonOnline?: boolean) {
  const identity = JSON.stringify([project, projectIdentity, processId]);
  const generation = useRef(0);
  const busy = useRef(false);
  const current = useRef<Advancement | null>(null);
  const awaitingRevision = useRef<Advancement | null>(null);
  const online = useRef(daemonOnline);
  const afterStartup = useRef<(() => void) | null>(null);
  const [state, setState] = useState<{identity: string; value: Advancement | null; pending: boolean; issue: ModeIssue | null}>(
    {identity, value: null, pending: false, issue: null});
  const publish = useCallback((value: Advancement, token: number) => {
    if (token !== generation.current) return;
    const previous = awaitingRevision.current;
    // A cached or unrelated snapshot cannot resolve a lost acknowledgement.
    if (previous && (value.phase !== "effective" || !["auto","manual"].includes(value.mode)
        || !Number.isSafeInteger(value.revision) || value.revision <= previous.revision
        || (previous.process_id && previous.process_id !== value.process_id)
        || (previous.scope_id && previous.scope_id !== value.scope_id))) return;
    if (!current.current || value.scope_id !== current.current.scope_id || value.revision >= current.current.revision) {
      current.current = value;
      awaitingRevision.current = null;
      setState(s => ({...s, identity, value,
        issue: (previous || s.issue?.operation === "read") && value.phase === "effective" ? null : s.issue}));
    }
  }, [identity]);
  useEffect(() => {online.current = daemonOnline;}, [daemonOnline]);
  useEffect(() => {
    const token = ++generation.current;
    afterStartup.current = null;
    current.current = null; awaitingRevision.current = null; busy.current = false;
    setState({identity, value: null, pending: false, issue: null});
    if (!project) return;
    const read = async (initial: boolean) => {
      try {
        const value = await client.callTool("runtime.advancement", {project, process_id: processId}, 35);
        publish(value, token);
      } catch (error) {
        // The process snapshot can have already supplied the effective mode.
        if (token === generation.current && current.current?.phase !== "effective") {
          const timedOut = error instanceof NativeRequestTimeout;
          // A new project can have no process snapshot at all. Recover only
          // the initial read, once the existing status poll observes readiness.
          const refreshOnStart = initial && timedOut && online.current === false && !current.current;
          if (refreshOnStart) afterStartup.current = () => {void read(false);};
          setState(s => ({...s, issue: {operation:"read", timedOut, refreshOnStart}}));
        }
      }
    };
    void read(true);
    return () => {if (generation.current === token) generation.current++;};
  }, [client, project, processId, identity, publish]);
  useEffect(() => {
    if (!project || busy.current) return;
    const id = current.current?.process_id;
    const observed = processes[processId || id || ""]?.advancement
      || (!processId && !id ? Object.values(processes)
        .filter(p => !p.parent_id && p.actor_kind === "supervisor")
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))[0]?.advancement : undefined);
    if (observed) publish({...observed, process_id: processId || id}, generation.current);
  }, [project, processId, processes, publish]);
  useEffect(() => {
    if (!daemonOnline || !afterStartup.current) return;
    const refresh = afterStartup.current;
    afterStartup.current = null;
    if (!current.current && !busy.current && !awaitingRevision.current) refresh();
  }, [daemonOnline]);
  const toggle = useCallback(async () => {
    if (!project || busy.current || awaitingRevision.current || !current.current || current.current.phase !== "effective") return;
    const previous = current.current, token = generation.current;
    busy.current = true;
    setState(s => ({...s, pending: true, issue: null}));
    try {
      const value = await client.callTool("runtime.advancement", {project, process_id: processId,
        mode: previous.mode === "auto" ? "manual" : "auto", expected_revision: previous.revision}, 35);
      publish(value, token);
    } catch (error) {
      if (token !== generation.current) return;
      const timedOut = error instanceof NativeRequestTimeout;
      if (timedOut) {
        // A lost reply may follow a committed change. Read once without mode
        // or expected_revision. Never submit another change to find out.
        awaitingRevision.current = previous;
        try {
          const confirmed = await client.callTool("runtime.advancement",
            {project, process_id: processId || previous.process_id || ""}, 35);
          publish(confirmed, token);
        } catch { /* Keep the mode unconfirmed until a fresh matching snapshot. */ }
        if (token !== generation.current || !awaitingRevision.current) return;
      }
      setState(s => ({...s, issue: {operation:"switch", timedOut}}));
    } finally {
      if (token === generation.current) {busy.current = false; setState(s => ({...s, pending: false}));}
    }
  }, [client, project, processId, publish]);
  return {value: state.identity === identity ? state.value : null,
    pending: state.identity === identity && state.pending, issue: state.identity === identity ? state.issue : null, toggle};
}
