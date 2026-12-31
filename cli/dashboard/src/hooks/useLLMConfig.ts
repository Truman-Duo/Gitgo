// src/hooks/useLLMConfig.ts
// Fetch and manage LLM provider configuration through native application services.

import { useState, useCallback,useRef } from "react";
import type { BackendClient } from "../backend/client.js";
import { useAsyncPoll } from "./useAsyncPoll.js";
import { llmStatus, llmSave, llmSwitch, llmDelete, llmFailoverConfigure, loopStatus } from "../backend/tools.js";
import { sortByName } from "../theme/index.js";

export type LLMProvider = {
  id: string;
  name: string;
  base_url: string;
  api_key: string;
  api_key_present: boolean;
  api_key_display: string;
  model_id: string;
  protocol?: "openai_chat" | "openai_responses" | "anthropic_messages" | "auto";
  capabilities?: Record<string, any>;
  context_window: number;
  max_output_tokens: number;
  limits_source?: "default" | "configured";
  created_at: string;
  kind?: "remote" | "local";
  auth_mode?: "api_key" | "none";
  revision?: string;
  configuration?: Record<string, any>;
};

export type LLMConfigState = {
  providers: LLMProvider[];
  active_provider: string;
  failover_enabled: boolean;
  failover_order: string[];
  loading: boolean;
  error: string | null;
};

export function useLLMConfig(client: BackendClient | null, project = "") {
  const [providers, setProviders] = useState<LLMProvider[]>([]);
  const [activeProvider, setActiveProvider] = useState("");
  const [failoverEnabled, setFailoverEnabled] = useState(false);
  const [failoverOrder, setFailoverOrder] = useState<string[]>([]);
  const [failoverRoutes,setFailoverRoutes]=useState<Record<string,string[]>>({});
  const [failoverRevision,setFailoverRevision]=useState("");
  const [routesUnverified, setRoutesUnverified] = useState(false);
  const [health, setHealth] = useState<Record<string, {breaker_state: string; failures: number | null}>>({});
  const { loading, error, run, setError } = useAsyncPoll(true);
  const switching=useRef(false);

  const fetchStatus = useCallback(async ({background=false}={}) => {
    if (!client) return;
    return run(async () => {
      const result: any = await llmStatus(client);
      if (result?.error) throw new Error(String(result.error));
      setProviders(sortByName((result?.providers || []) as LLMProvider[]));
      setActiveProvider(result?.active_provider || "");
      const routes: Record<string, string[]> = result?.failover_routes
        || (result?.active_provider ? {[result.active_provider]: result?.failover_order || []} : {});
      setFailoverEnabled(Boolean(result?.failover_enabled));
      setFailoverOrder(result?.failover_order || []);
      setFailoverRoutes(routes);
      setFailoverRevision(result?.failover_revision || "");
      setRoutesUnverified(false);
      setError(result?.credential_cleanup?.pending
        ? "Configuration saved; old credential cleanup pending. Retry the operation or uninstall cleanup." : null);
      // A background configuration refresh must not reread an entire project
      // transcript just to finish the API switch. Existing runtime health
      // remains an observation until the next normal project status read.
      if (project && !background) {
        const status: any = await loopStatus(client, project);
        setHealth(Object.fromEntries((status?.providers || []).map((p: any) => [p.id, p])));
      }
      return {routes, enabled: result?.failover_enabled, revision: result?.failover_revision,
        ids: (result?.providers || []).map((provider: LLMProvider) => provider.id) as string[]};
    },{loading:!background});
  }, [client, project, run, setError]);

  const saveProvider = useCallback(async (p: LLMProvider) => {
    if (!client) return null;
    try {
      const result: any = await llmSave(client, {
        id: p.id || "",
        name: p.name,
        base_url: p.base_url,
        api_key: p.api_key,
        model_id: p.model_id,
        protocol: p.protocol || "openai_chat",
        context_window: p.context_window || 128000,
        max_output_tokens: p.max_output_tokens || 4096,
        retain_api_key: Boolean(p.id && !p.api_key),
        kind: p.kind || "remote", auth_mode: p.auth_mode || "api_key",
      });
      if (result?.error) { setError(result.error); return null; }
      await fetchStatus(); // refresh list
      return result;
    } catch (e: any) {
      setError(e.message);
      return null;
    }
  }, [client, fetchStatus, setError]);

  const switchProvider = useCallback(async (providerId: string) => {
    if (!client) return false;
    if(providerId===activeProvider)return true;
    if(switching.current)return false;
    switching.current=true;
    try {
      const result: any = await llmSwitch(client, providerId);
      if (result?.error) { setError(result.error); return false; }
      setActiveProvider(result.active_provider||providerId);
      await fetchStatus({background:true});
      return true;
    } catch (e: any) {
      setError(e.message);
      return false;
    }finally{switching.current=false;}
  }, [client,activeProvider, fetchStatus, setError]);

  const deleteProvider = useCallback(async (providerId: string) => {
    if (!client) return false;
    try {
      const result: any = await llmDelete(client, providerId);
      if (result?.error) { setError(result.error); return false; }
      await fetchStatus();
      return true;
    } catch (e: any) {
      setError(e.message);
      return false;
    }
  }, [client, fetchStatus, setError]);

  const readFailover = useCallback(async () => {
    const current = await fetchStatus({background:true});
    if (current && typeof current.enabled === "boolean") return current;
    // Do not let a stale snapshot stand in for a failed post-write read.
    setRoutesUnverified(true);
    setError(null);
    return null;
  }, [fetchStatus, setError]);

  const configureFailover = useCallback(async (enabled: boolean, order?: string[],providerId?:string,revision?:string) => {
    if (!client) return {state:"failed"} as const;
    try {
      const saved: any = await llmFailoverConfigure(client, enabled, order,providerId,revision);
      if (saved?.error) throw new Error(String(saved.error));
      // Read back the same owner's queue. A write acknowledgement alone
      // cannot position the cursor after another settings window intervenes.
      const current = await readFailover();
      if (!current) return {state:"unconfirmed"} as const;
      const queue = providerId ? current.routes[providerId] || [] : [];
      if (current.enabled !== enabled || (saved?.failover_revision && current.revision !== saved.failover_revision)
          || (providerId && (!current.ids.includes(providerId) || !Array.isArray(queue)
            || queue.length !== order?.length || queue.some((id, i) => id !== order[i] || !current.ids.includes(id))))) {
        return {state:"changed"} as const;
      }
      return {state:"saved", queue} as const;
    } catch (e: any) {
      if (e?.code === "FAILOVER_CONFIG_CHANGED" || String(e?.message || e).includes("FAILOVER_CONFIG_CHANGED")) {
        const current = await readFailover();
        return current ? {state:"changed"} as const : {state:"unconfirmed"} as const;
      }
      // A lost response does not tell us whether the operation committed.
      setRoutesUnverified(true);
      return {state:"unconfirmed"} as const;
    }
  }, [client, readFailover]);

  return {
    providers,
    activeProvider,
    failoverEnabled, failoverOrder, failoverRoutes,failoverRevision,configureFailover, routesUnverified, readFailover, health,
    loading,
    error,
    fetchStatus,
    saveProvider,
    switchProvider,
    deleteProvider,
  };
}
