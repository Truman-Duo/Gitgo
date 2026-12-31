import type {PendingDecision} from "../types.js";
import type {Copy} from "./pageContract.js";

type Translate=(value:Copy)=>string;
type Request=NonNullable<PendingDecision["permission_request"]>;

const searchModes:Record<string,Copy>={
  auto:{en:"Provider → SearXNG",zh:"服务商 → SearXNG"},
  provider:{en:"Provider",zh:"服务商"},
  searxng:{en:"SearXNG",zh:"SearXNG"},
  disabled:{en:"Disabled",zh:"已禁用"},
};

export function webSearchModeLabel(value:string,t:Translate){
  return Object.hasOwn(searchModes,value)?t(searchModes[value]!):value;
}

// Compact only an exact, fully represented invocation. A custom purpose,
// endpoint, engine, future argument or clipped preview stays on screen.
export function searchChange(tool:string|undefined, args:unknown, t:Translate){
  if(tool!=="configure_capability" || !args || typeof args!=="object")return;
  const {capability,mode}=args as {capability?:unknown;mode?:unknown};
  if(capability!=="web_search" || typeof mode!=="string" || !Object.hasOwn(searchModes,mode)
    || Object.keys(args).length!==2)return;
  const label=webSearchModeLabel(mode,t);
  return t({en:`Set Gitgo web search to “${label}”`,zh:`将 Gitgo 网页搜索设为「${label}」`});
}

const effects:Record<string,Copy>={
  process:{en:"Process",zh:"进程操作"},read:{en:"Read",zh:"读取"},write:{en:"Write",zh:"写入"},
  delete:{en:"Delete",zh:"删除"},network:{en:"Network access",zh:"网络访问"},
};
function workbenchInvocation(request:Request, args:unknown, t:Translate) {
  if (request.tool_name!=="workbench_compute" || request.resource!=="capability://workbench_compute" ||
      request.approval_scope!=="exact_invocation" || request.effect!=="process" ||
      request.purpose!=="use workbench_compute to continue the current task" ||
      !args || typeof args!=="object" || Array.isArray(args)) return;
  const data=args as Record<string,unknown>;
  const {operation,path,step,local_names:locals,line,expected_sha256:digest,include_untracked:untracked,exclude}=data;
  // The technical view must stay open for partial, custom or ambiguous calls.
  const safePath=(value:unknown):value is string=>typeof value==="string" && value.length>0 &&
    value===value.trim() && /^[\p{L}\p{M}\p{N}._/\\ -]+$/u.test(value);
  if (!safePath(path)) return;
  const only=(...keys:string[])=>Object.keys(data).every(k=>k==="operation" || k==="path" || keys.includes(k));
  if (operation==="debug_python" && only("step","local_names","line","expected_sha256") &&
      typeof line==="number" && Number.isSafeInteger(line) && line>0 &&
      typeof digest==="string" && /^[a-f0-9]{64}$/.test(digest) &&
      (step===undefined || typeof step==="boolean") && Array.isArray(locals) && locals.length &&
      locals.every(name=>typeof name==="string" && /^[\p{L}_][\p{L}\p{M}\p{N}_]*$/u.test(name))) {
    const names=locals.join(", ");
    return {
      question:t({en:`Allow Gitgo to run “${path}” and pause at line ${line}?`,zh:`是否允许 Gitgo 运行「${path}」并在第 ${line} 行设置断点？`}),
      scope:t({en:`Python debugging in isolation. Inspect ${names} if the breakpoint is hit.`,
        zh:`在隔离环境中调试 Python 脚本，命中时读取局部变量 ${names}。`}),
      effect:step ? {en:"Run once. Step over one line, inspect again and continue.",zh:"运行一次。命中后单步越过一行，再次观察，然后继续运行。"}
        : {en:"Run once. Continue after the first observation.",zh:"运行一次。观察后继续运行。"},
      risk:{en:"The script will run. Displaying values can also execute code.",zh:"脚本将实际执行，显示变量值也可能触发代码。"},
    };
  }
  if (operation==="code_size" && only("include_untracked","exclude") &&
      (untracked===undefined || typeof untracked==="boolean") &&
      (exclude===undefined || (Array.isArray(exclude) && exclude.every(safePath)))) {
    const excluded=exclude?.length ? t({en:" Exclude ",zh:" 排除 "})+exclude.join(", ") : "";
    return {
      question:t({en:`Allow Gitgo to count lines of code in “${path}”?`,zh:`是否允许 Gitgo 统计「${path}」中的代码行数？`}),
      scope:(untracked ? t({en:"In Git, include tracked and non-ignored untracked files.",zh:"在 Git 仓库中包含已跟踪文件和未被忽略的未跟踪文件。"})
        : t({en:"In Git, scan tracked files only.",zh:"在 Git 仓库中只扫描已跟踪文件。"}))+excluded,
      effect:{en:"Scan once. Outside Git, scan the selected directory.",zh:"扫描一次。非 Git 项目按所选目录扫描。"},
      risk:{en:"File names and counts appear in the result.",zh:"结果包含文件名和统计数据。"},
    };
  }
}

export function permissionPresentation(request:Request,t:Translate){
  const {tool_name:tool="",purpose="",effect="",resource=""}=request;
  const automatic=!!tool && purpose===`use ${tool} to continue the current task`;
  let args:unknown;
  try{if(request.arguments_preview)args=JSON.parse(request.arguments_preview);}catch{/* A partial preview is still evidence. */}
  const mode=args && typeof args==="object" && "mode" in args && typeof args.mode==="string" ? args.mode : "";
  const savedSetting=resource==="capability://config/provider-capabilities" &&
    (automatic || purpose==="set web search to "+mode+" for all projects using this Gitgo configuration");
  const setting=effect==="process" && (savedSetting || (automatic && /(?:^|[\\/])config:provider-capabilities$/.test(resource)))
    ? searchChange(tool,args,t) : undefined;
  const query=tool==="web_search" && args && typeof args==="object" && "query" in args && typeof args.query==="string"
    ? args.query.trim() : "";
  const web=query && purpose===`search the public web for “${[...query].slice(0,160).join("")}” to continue the current task`;
  const publication=tool==="promote_agent_changes"&&purpose==="publish the selected child changes into your project";
  const workbench=workbenchInvocation(request,args,t);
  const question=workbench ? workbench.question : setting ? t({en:`Allow this change? ${setting}`,zh:`是否允许${setting}？`})
    : web ? t({en:"Allow Gitgo to search the public web?",zh:"是否允许 Gitgo 搜索公开网页？"})
    : publication ? t({en:"Allow Gitgo to apply the selected subprocess changes to this project?",zh:"是否允许 Gitgo 将所选子进程的改动应用到此项目？"})
    : automatic || !purpose ? t({en:`Allow Gitgo to use ${tool}?`,zh:`是否允许 Gitgo 调用 ${tool}？`})
    : t({en:`Allow Gitgo to ${purpose}?`,zh:`是否允许 Gitgo 执行此操作？${purpose}`});
  return {question,setting,workbench,effect:Object.hasOwn(effects,effect)?t(effects[effect]!):effect};
}
