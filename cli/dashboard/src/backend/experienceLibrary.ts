import type {BackendClient} from "./client.js";
import type {ExperienceIndexHint, ExperienceShareAccess, ExperienceUseOutcome} from "./experiencePending.js";
import stripAnsi from "strip-ansi";

export type SavedCase = {
  case_id:string; version:string; reason:string; created_at:string; integrity:string;
  question?:string; outcome?:ExperienceUseOutcome; needs_review:boolean;
};
export type Grant = {provider_id:string; provider_revision:string};
export type Route = Grant & {endpoint:string; model:string};
export type Outgoing = {
  share_id:string; version:string; title:string; excerpt:string; index_hints:ExperienceIndexHint[];
  target_project_id:string; project:string; access:ExperienceShareAccess;
  provider_id:string|null; provider_revision:string|null;
};
export type Discovery = {enabled:boolean; version:string|null};
export type Page = {kind:"saved"; items:SavedCase[]; discovery:Discovery; next:number|null}
  | {kind:"outgoing"; items:Outgoing[]; route:Route|null; next:string[]|null};
export type Cursor = number|string[]|null;
type Scope = {project:string; expected_project_id:string};
export type Change = {kind:"suggest"; item:SavedCase; requestId:string}
  | {kind:"discovery"; state:Discovery}
  | {kind:"allow"; item:Outgoing; route:Route}
  | {kind:"deny"; item:Outgoing}
  | {kind:"revoke"; item:Outgoing};

export async function readLibrary(client:BackendClient, scope:Scope, kind:Page["kind"], cursor:Cursor):Promise<Page>{
  const page = kind === "saved"
    ? await client.callTool("experience.library", {...scope, before:cursor})
    : await client.callTool("experience.share.outgoing", {...scope, after:cursor});
  if (page?.project_id !== scope.expected_project_id || !Array.isArray(page.items) ||
      (kind === "saved" ? typeof page.discovery?.enabled !== "boolean" ||
        (page.next != null && (!Number.isSafeInteger(page.next) || page.next < 1 ||
          (typeof cursor === "number" && page.next >= cursor))) ||
        !page.items.every((c:SavedCase)=>c.case_id && c.version && typeof c.reason==="string" &&
          (c.question === undefined || typeof c.question === "string"))
        : !page.items.every((s:Outgoing)=>s.share_id && s.version && s.target_project_id && s.project &&
            typeof s.excerpt==="string" && Array.isArray(s.index_hints) && typeof s.title==="string" &&
            ["discover","excerpt","original"].includes(s.access)))) throw new Error("Invalid library response");
  return {...page,kind};
}

const searchable=(value:string)=>stripAnsi(value).normalize("NFC").toLowerCase().replace(/\s+/gu," ").trim();

/** Only the owner-visible library projection can be searched. Stop at the first
 * matching page or after five pages per gesture, retaining the Host cursor.
 * Never fetch an original, raw nomination, legacy store or shared document. */
export async function searchLibrary(client:BackendClient, scope:Scope, query:string,
  cursor:Cursor, current:()=>boolean):Promise<Page>{
  const term=searchable(query);
  if(!term)throw new Error("Empty library query");
  for(let scanned=1;;scanned++){
    const page=await readLibrary(client,scope,"saved",cursor);
    if(!current() || page.kind!=="saved")throw new Error("Library search interrupted");
    const items=page.items.filter(c=>[c.question,c.reason,c.question||c.reason?"":c.created_at]
      .some(value=>value && searchable(value).includes(term)));
    if(items.length || !page.next || scanned>=5)return {...page,items};
    cursor=page.next;
  }
}

export async function changeLibrary(client:BackendClient, scope:Scope, change:Change):Promise<string|undefined>{
  if (change.kind === "suggest") {
    const {case_id,version}=change.item;
    const r=await client.callTool("experience.share.suggest",{...scope,case_id,version,request_id:change.requestId});
    if(r?.project_id===scope.expected_project_id && r.status==="pending" && r.kind==="instance_to_abstract" &&
       r.pending_id && r.version) return r.pending_id;
  } else if (change.kind === "discovery") {
    const enabled=!change.state.enabled;
    const r=await client.callTool("experience.recall.configure",{...scope,enabled,expected_version:change.state.version});
    if(r?.project_id===scope.expected_project_id && r.enabled===enabled && r.version) return;
  } else {
    const {share_id,version,target_project_id}=change.item;
    const ref={...scope,share_id,version,target_project_id};
    const matches=(r:any)=>r?.share_id===share_id && r.version===version && r.target_project_id===target_project_id;
    if (change.kind === "revoke") {
      const r=await client.callTool("experience.share.revoke",ref);
      if(matches(r) && r.project_id===scope.expected_project_id && r.status==="revoked") return;
    } else {
      const allow=change.kind==="allow";
      const {provider_id,provider_revision}=change.kind==="allow" ? change.route : change.item;
      const r=await client.callTool("experience.share.egress",{...ref,provider_id,provider_revision,
        purpose:"model_read",allow,replace:false});
      if(matches(r) && r.provider_id===provider_id && r.provider_revision===provider_revision &&
          r.purpose==="model_read" && r.allowed===allow) return;
    }
  }
  throw new Error("Unconfirmed library change");
}
