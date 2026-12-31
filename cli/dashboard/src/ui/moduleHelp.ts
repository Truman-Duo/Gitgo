import type {Copy} from "./pageContract.js";
import {chordLabel as key} from "../input/bindings.js";
import {menuHelpGuide,type MenuHelpTopic} from "./menuHelp.js";
export type HelpTopic="providers"|"model"|"routing"|"effort"|"interrupt"|"request-inputs"|"experience-library"|"experience-pending"|"experience-draft"|MenuHelpTopic|`publish${string}`;
type Translate=(value:Copy)=>string;
export function moduleHelpGuide(topic:HelpTopic,t:Translate){
 const menu=menuHelpGuide(topic,t);if(menu)return menu;
 if(topic==="experience-library")return {title:t({en:"Saved experience",zh:"已存经验"}),
  purpose:t({en:"Review pending items, find saved cases or manage sharing. Legacy lessons have their own search.",zh:"处理待办、查找已存经验或管理共享。旧经验在独立入口中搜索。"}),steps:[
   t({en:`${key("upDown")} or one click selects. ${key("enter")} or a double-click opens the selected case. ${key("escape")} returns one level.`,zh:`${key("upDown")} 或单击选中，${key("enter")} 或双击进入，${key("escape")} 逐级返回。`}),
   t({en:`Use Edit draft and ${key("shiftTab")} to choose recipients. Save with ${key("formSave")} and confirm separately.`,zh:`进入「修改草稿」，用 ${key("shiftTab")} 选择接收项目与权限。按 ${key("formSave")} 保存后另行确认。`}),
   t({en:"Open an outgoing share to approve the current model or revoke access. Discovery is controlled in the receiving project.",zh:"从「已对外共享」进入可许可当前模型或撤回授权。在接收项目单独设置检索范围。"}),
  ]};
 if(topic==="experience-pending")return {title:t({en:"Pending experience",zh:"经验待办"}),
  purpose:t({en:"Review a candidate before saving it to the project or sharing it.",zh:"先审阅候选，再决定是否存入项目或共享。"}),steps:[
   t({en:`${key("upDown")} selects a candidate and ${key("enter")} opens it. Check the selection, use and evidence, or sharing scope.`,zh:`${key("upDown")} 选择候选，${key("enter")} 打开。核对保留选区、用法与证据，或共享范围。`}),
   t({en:`${key("upDown")} or a click selects an action. ${key("enter")} or a double-click runs it. ${key("escape")} keeps the item pending.`,zh:`${key("upDown")} 或单击选中操作，${key("enter")} 或双击执行。按 ${key("escape")} 返回并保留待办。`}),
   t({en:`Edit draft opens the text editor. ${key("shiftTab")} selects fields. ${key("tab")} opens BTW with the current edits. ${key("formSave")} saves a draft for separate confirmation.`,zh:`「修改草稿」直接打开正文编辑器。${key("shiftTab")} 选择字段，${key("tab")} 带着当前修改打开 BTW。${key("formSave")} 保存待审版本，再单独确认。`}),
   t({en:"The BTW reply keeps the standard follow-up input and horizontal actions. Use suggestion fills the open draft.",zh:"BTW 回稿沿用继续提问和底部横排操作。「采用建议」会回填当前草稿。"}),
  ]};
 if(topic==="experience-draft")return {title:t({en:"Experience draft",zh:"经验草稿"}),
  purpose:t({en:"Update a candidate for a separate save or sharing decision.",zh:"修改候选草稿，再决定是否存入项目或共享。"}),steps:[
   t({en:`${key("upDown")} selects a field, ${key("enter")} edits it, and ${key("leftRight")} cycles an option.`,zh:`${key("upDown")} 选择字段，${key("enter")} 编辑，${key("leftRight")} 切换枚举选项。`}),
   t({en:`${key("tab")} returns from fields to the text. Press it again to open BTW. ${key("formSave")} saves the revision to Pending.`,zh:`从字段按 ${key("tab")} 回到正文，再按一次打开 BTW。${key("formSave")} 保存待确认版本。`}),
  ]};
 if(topic==="request-inputs")return {title:t({en:"Recorded model inputs",zh:"已记录的模型输入"}),purpose:t({en:"Read the exact request snapshot without changing model context.",zh:"读取确切请求快照，不改变模型上下文。"}),steps:[
  t({en:`${key("upDown")} selects a request or source, ${key("enter")} opens it and ${key("escape")} returns one level. In opened content, ${key("upDown")} scrolls and ${key("leftRight")} reads adjacent text chunks.`,zh:`${key("upDown")} 选择请求或来源，${key("enter")} 打开，${key("escape")} 逐级返回。内容展开后，${key("upDown")} 滚动，${key("leftRight")} 读取相邻文本片段。`}),
  t({en:"Model, protocol, effort and output limit are the recorded request values. Context budget is a client limit, not a provider acknowledgement. Dispatch preparation, response completion and server confirmation are different facts.",zh:"模型、协议、强度和输出上限来自当次记录；上下文预算属于客户端限制，不代表服务端确认。发送准备、响应完成和服务端确认分别属于不同事实。"}),
  t({en:"Rules, memory and Lesson show only source metadata actually saved with that request. Missing provenance or versions stay unknown. Source text and tool declarations are read lazily from the existing trace detail; large text is rendered in bounded chunks.",zh:"规则、记忆和 Lesson 仅显示随当次请求保存的来源资料；缺失的来源与版本保持未知。来源正文与工具声明从既有执行详情按需读取，大文本按有界片段显示。"}),
 ]};
 if(topic==="interrupt")return {title:t({en:"Interruption",zh:"中断确认"}),purpose:t({en:"Choose whether to stop the displayed process or keep it working.",zh:"决定停止当前显示的进程，或让它继续工作。"}),steps:[
  t({en:`${key("leftRight")} selects an action, ${key("enter")} confirms and ${key("escape")} closes without interrupting. The initial selection keeps the process working.`,zh:`${key("leftRight")} 选择动作，${key("enter")} 确认，${key("escape")} 关闭且不中断；初始选择为继续工作。`}),
  t({en:"Confirming interruption asks the existing runtime to stop the displayed target and its indicated descendants. Opening or closing this view does not stop a request. Conversation and completed file changes are preserved; no automatic rollback occurs.",zh:"确认中断后，沿现有运行时停止显示的目标及其标明的子进程。仅打开或关闭此处不会停止请求；保留对话与已完成文件更改，不自动回滚。"}),
  t({en:"Acceptance only means the stop was requested. The drawer closes when its target ends. The conversation shows the actual outcome. Expand a cancelled turn for the original receipt.",zh:"接收请求时仍在等待停止。目标结束后抽屉自动关闭，对话中显示实际结果。展开已取消的轮次可查看原始回执。"}),
 ]};
 if(topic==="routing")return {title:t({en:"Model settings",zh:"模型设置"}),
  purpose:t({en:"Choose the Provider, model and reasoning effort in one save.",zh:"一次保存 Provider、模型和思考档位。"}),steps:[
  t({en:`Select the Provider with ${key("upDown")} and ${key("enter")}. Use ${key("leftRight")} on the model field, then ${key("enter")} to move to effort or save when no effort is available.`,zh:`用 ${key("upDown")} 和 ${key("enter")} 选择 Provider；用 ${key("leftRight")} 切模型，${key("enter")} 移到档位，无档位时直接保存。`}),
  t({en:`On effort, ${key("enter")} saves. ${key("escape")} returns first to the Provider list, then closes the drawer.`,zh:`在档位上按 ${key("enter")} 保存。按 ${key("escape")} 先返回 Provider，再退出抽屉。`}),
 ]};
 const model=topic==="model",effort=topic==="effort";
 if(model||effort)return {title:t(model?{en:"Model selection",zh:"切换模型"}:{en:"Reasoning effort",zh:"思考强度"}),purpose:t(model?{en:"Choose a configured model of the current API.",zh:"切换当前 API 已配置的模型。"}:{en:"Adjust the current model's reasoning effort.",zh:"调整当前模型的思考强度。"}),steps:model?[
  t({en:`Use ${key("leftRight")} or click a bracket to choose a model, then ${key("enter")} to save.`,zh:`用 ${key("leftRight")} 或点击尖括号选择模型，${key("enter")} 保存。`}),
  t({en:"Only models saved under the active API appear here. Add or edit them in /config providers. Connection protocols are edited in the API configuration.",zh:"这里只显示当前 API 保存的模型；在 /config providers 中添加或编辑。连接协议在 API 配置里管理。"}),
  t({en:"Changing the model requires an idle task boundary. A busy refusal retains the previous selection and does not interrupt the running request.",zh:"切换模型需要任务处于空闲边界；忙碌时保留原选择，不中断运行中的请求。"}),
  t({en:`${key("escape")} cancels. /help opens this guide and preserves your selection.`,zh:`${key("escape")} 取消。/help 打开说明并保留当前候选。`}),
 ]:[
  t({en:`${key("leftRight")} adjusts the highlighted level; ${key("enter")} saves it and ${key("escape")} cancels.`,zh:`${key("leftRight")} 调整档位，${key("enter")} 保存，${key("escape")} 取消。`}),
  t({en:"The saved value takes precedence, followed by a declared service default. Otherwise Gitgo initially selects medium, high, or the first available level, in that order. Only a confirmed selection is saved.",zh:"已有设置优先，其次服务默认值；均缺失时依次初选 medium、high 或首个可用档位。只有确认后才保存。"}),
  t({en:"Only service-declared levels or endpoint-scoped, sourced reference levels are offered. Reference data is not a deployment verification. An unavailable scale is not proof that arbitrary effort parameters are accepted.",zh:"仅提供服务声明或与端点匹配、有来源参考支持的档位；参考资料不等于部署验证。未提供刻度时，不能据此认定服务接受任意强度参数。"}),
  t({en:"The setting persists after restart. An in-flight request keeps its parameters; the saved effort applies from the next model request without stopping the daemon.",zh:"设置在重启后保留；已发出的请求继续使用原参数，下一次模型请求读取保存值，不停止 daemon。"}),
 ]};
 const section=topic.slice("publish.".length);
 const sections:Record<string,{title:Copy;purpose:Copy;steps:Copy[]}>= {
  release:{title:{en:"Version releases",zh:"版本发布"},purpose:{en:"Inspect a fixed package, its release plan and recorded phases.",zh:"查看固定产物、发布计划与已记录阶段。"},steps:[
   {en:`Existing versions opens the selected package's details. ${key("upDown")} selects a phase or asset and ${key("enter")} expands it. ${key("escape")} returns one level.`,zh:`已有版本打开所选产物的详情；${key("upDown")} 选择阶段或产物，${key("enter")} 展开，${key("escape")} 逐级返回。`},
   {en:`Release plans use the existing field form: ${key("enter")} edits or stages a field and ${key("formSave")} saves. The source and artifact hashes come from the selected package; saving does not write to the remote.`,zh:`发布计划使用现有字段表单：${key("enter")} 编辑或暂存，${key("formSave")} 保存。来源与产物摘要取自所选产物，保存计划不写入远端。`},
   {en:"Expand a phase to request preparation, remote draft upload or publication. Confirmation defaults to Back. GitLab has no native release-draft phase. Preparation may read the account and repository; only explicit draft/publication requests change the remote.",zh:"展开阶段后可请求准备、上传远端草稿或正式发布；确认默认选中返回。GitLab 没有原生发布草稿阶段。准备可能读取账户与仓库，明确请求草稿或发布后才修改远端。"},
   {en:"Leaving the page keeps the background task running. Re-entering reads saved state and never restarts it. Stop preserves completed effects and may wait for an active network call. Reconciliation observes saved effects without repeating writes; the live task retains its lease.",zh:"退出页面后后台任务继续；重新进入只读保存状态，不自动重跑。停止保留已完成效果，可能需等待当前网络调用结束。对账只观察已保存效果，不重做写入；活动任务仍持有执行租约。"},
   {en:`Open Select CI artifacts to read runs for the fixed source using the selected project account. ${key("enter")} toggles an artifact and ${key("formSave")} saves the selection; ${key("escape")} returns without saving. Preparation validates the exact run/attempt, downloads and checks the artifact bytes. An unchanged valid acquisition is reused. This adapter reads existing GitHub.com CI; it does not dispatch builds.`,zh:`选择 CI 产物时，使用已选项目账号读取固定提交的运行记录；${key("enter")} 勾选或取消，${key("formSave")} 保存，${key("escape")} 不保存返回。准备阶段核对确切 run/attempt、下载并校验产物字节；有效输入未变化时复用。此适配器读取 GitHub.com 已有 CI，不代发新的构建。`},
   {en:"Gitgo native update is offered only for a matching committed Gitgo product. Configure its project signing key explicitly (Ed25519 PEM or a base64 32-byte seed); the private key is masked, encrypted and excluded from drafts/command receipts. Select CI artifacts, then choose this recipe and key ID in the plan. Four target archives and the previous signed channel feed are required; the sequence follows that baseline. Local checks/builds keep the existing controlled package/runtime path.",zh:"仅对匹配的已提交 Gitgo 产品提供原生更新配方。先明确配置项目签名密钥（Ed25519 PEM 或 base64 的 32 字节种子）；私钥遮蔽显示、加密保存，不进入草稿和操作回执。选择 CI 产物后，在计划中选择此配方和密钥 ID。它要求四目标归档及前版已签名的频道更新源，序列承接该基线。本机检查和构建继续走既有受控产物／运行时链。"},
   {en:"Queued, draft-ready, published, feed-advanced and anonymous-delivery-verified remain separate facts. GitHub feed signature/manifest replacement is not atomic; clients refuse a mismatched pair. Reconciliation observes admitted bytes, identities and remote effects even when CI, the local branch or signature freshness later changes. Its phases are marked observed, without certifying current execution conditions. A new explicit phase request checks current inputs again before resuming missing owned effects. GitLab retains its existing release capability; additional CI/feed/anonymous verification capabilities are shown per adapter. An unconfirmed command receipt is re-read with the same request identity.",zh:"排队、草稿完成、已发布、更新源已推进与匿名交付通过分别呈现。GitHub feed 的签名／清单不能原子替换，客户端在不匹配时安全拒绝。CI、本地分支或签名时效后来变化时，仍可只读核对固定字节、身份与既有远端效果；阶段标为观察，不证明当前运行条件通过。新一次明确阶段请求会重新检查当前输入，再续行缺失的自有操作。GitLab 保留原发布能力，额外 CI／feed／匿名核对能力按适配器显示。操作回执未确认时，以同一请求身份重读。"},
  ]},
  pr:{title:{en:"PR details",zh:"PR 详情"},purpose:{en:"Inspect one recorded PR before commenting, reviewing or handling it.",zh:"查看指定 PR 的已记录内容，再评论、审查或处理。"},steps:[
   {en:`${key("upDown")} selects View changes, Discussion and records, or Handle this PR; ${key("enter")} opens the selected action and ${key("escape")} returns one level.`,zh:`${key("upDown")} 选择查看变更、讨论与记录或处理这个 PR，${key("enter")} 打开，${key("escape")} 逐级返回。`},
   {en:"View changes opens the platform's saved file patches. In a diff, C prepares a review for that file. Missing or truncated patches remain explicitly unverified. A list observation must be refreshed to a full PR observation before drafting a review.",zh:"查看变更打开平台保存的文件差异；在差异中按 C 准备该文件的审查。缺失或截断的差异仍属未验证；列表观察需刷新为完整 PR 观察后才能起草审查。"},
   {en:"Discussion opens comments, replies and recorded reviews. Handle this PR opens checks, merge/takeover, requested changes, deferral or a close draft. Preparing a comment or close draft does not send it; sending requires the explicit existing action.",zh:"讨论包含评论、回复及已保存的审查。处理包括核对检查、合入或接手、要求修改、暂缓及关闭草稿。准备评论或关闭草稿不会发送，仍需显式执行既有发送操作。"},
   {en:"Browsing never creates a candidate. Integration or takeover needs a candidate bound to the exact PR source; unrelated local Git is not substituted for its platform patch.",zh:"浏览不创建候选；合入或接手需要绑定到该 PR 确切来源的候选，不用无关本地 Git 冒充平台差异。"},
  ]},
  history:{title:{en:"Git history",zh:"Git 历史"},purpose:{en:"Inspect commits, parent relationships and their fixed differences.",zh:"查看提交、父子关系与固定差异。"},steps:[
   {en:`${key("leftRight")} selects commits, ${key("enter")} opens their diff and ${key("escape")} returns. Newer commits are on the left; graph edges are actual Git parents.`,zh:`${key("leftRight")} 选择提交，${key("enter")} 查看差异，${key("escape")} 返回；左新右旧，图中连线为真实 Git 父关系。`},
   {en:"Filled markers select a commit; the highlighted ring identifies HEAD. The text compatibility view uses O for selection, * for commits and > for continuation. /more reads the next history page, /parent N selects a merge parent and /refresh reloads observation.",zh:"实心表示选中，光圈表示 HEAD；文字兼容视图使用 O 表示选中、* 表示提交、> 表示延续。/more 读取下一页历史，/parent N 选择合并父提交，/refresh 刷新观察。"},
  ]},
  flow:{title:{en:"Role flow",zh:"三角色流转"},purpose:{en:"Inspect the saved plan and its actual processing steps.",zh:"查看已保存计划及实际处理步骤。"},steps:[
   {en:`${key("upDown")} selects steps or actions and ${key("enter")} opens them. Workspace, Trial and Formal are repository roles; formal commits may remain in a local Workspace branch.`,zh:`${key("upDown")} 选择步骤或动作，${key("enter")} 打开。Workspace、Trial、Formal 表示仓库角色，正式提交也可以保存在本地 Workspace 分支。`},
   {en:"Flow edges describe the saved plan, not completed transfers. Inspect source refs, target refs, object IDs and step receipts. Only currently permitted actions can execute.",zh:"流转连线描述已保存计划，不表示传输已完成；核对来源、目标、对象 ID 与步骤回执，只能执行当前允许的动作。"},
  ]},
  task:{title:{en:"Linked task",zh:"关联任务"},purpose:{en:"Read the conversation of the exact linked task.",zh:"读取确切关联任务的对话。"},steps:[
   {en:`${key("upDown")} scrolls, D opens details, P switches to a recorded parent task and ${key("escape")} returns to Publish.`,zh:`${key("upDown")} 滚动，D 打开详情，P 切换到已记录的父任务，${key("escape")} 返回 Publish。`},
   {en:"Task and process identities are checked before displaying a conversation. A replaced or unavailable task is not substituted with another conversation.",zh:"显示对话前核对任务与进程身份；任务被替换或不可用时，不显示其他任务冒充。"},
  ]},
  preview:{title:{en:"Prepared changes",zh:"已准备的变更"},purpose:{en:"Inspect the prepared content tree and its diff.",zh:"查看已准备的内容树与差异。"},steps:[
   {en:`${key("upDown")} or the wheel browses the diff; ${key("escape")} returns. Source and result object IDs identify the exact content being reviewed.`,zh:`${key("upDown")} 或滚轮浏览差异，${key("escape")} 返回；来源和结果对象 ID 标明本次审阅的确切内容。`},
   {en:"Reading a preview does not execute it. A truncation warning means some changes are omitted from this view; those changes are not implicitly approved.",zh:"查看预览不会执行操作；出现截断提示时，表示此处省略了部分变更，不能视作已批准。"},
  ]},
 };
 if(sections[section]){const own=sections[section]!;return {title:t(own.title),purpose:t(own.purpose),steps:[...own.steps.map(t),t({en:"/help preserves this view. Closing help restores its selection and scroll position without executing an action.",zh:"/help 保留当前页面；关闭后恢复选择与滚动位置，不会执行操作。"})]};}
 return {title:t({en:"Publish",zh:"Publish 使用说明"}),purpose:t({en:"Organize local work, collaborate, release versions and configure publishing.",zh:"整理本地工作、参与协作、发布版本及配置发布行为。"}),steps:[
  t({en:`${key("leftRight")} changes headers or the focused graph node; ${key("upDown")} selects a row; ${key("enter")} opens it; ${key("escape")} returns one level. Space marks source commits.`,zh:`${key("leftRight")} 切换页头或当前图节点，${key("upDown")} 选择行，${key("enter")} 打开，${key("escape")} 逐级返回；Space 多选来源提交。`}),
  t({en:"Workspace shows process Git above formal Git. Select a source range, review its semantic intent and prepare a formal commit. Provenance links show which rounds contributed; they are not Git parent edges.",zh:"工作区上方是过程 Git，下方是正式 Git。选择来源范围，核对语义后准备正式提交；来源对应线表示哪些回合组成提交，与 Git 父子连线不同。"}),
  t({en:"Collaboration includes your outgoing contributions and incoming PRs. Select a graph node or record to inspect changes, discussion and review, then choose merge or takeover.",zh:"协作包含自己的提交及收到的 PR；选择图节点或记录查看变更、讨论和审查，再选择合入或接手。"}),
  t({en:"Each /publish entry starts at Workspace. Repository PR browsing reuses the account target saved in Configuration; missing setup returns to that same account section. Git remote URLs and platform API accounts serve different transports.",zh:"每次进入 /publish 从工作区开始。仓库 PR 浏览直接复用配置页已保存的账户目标；未配置时返回同一个账户页。Git 远端地址用于 Git 传输，平台账户用于 API 读取与操作。"}),
  t({en:"Release preparation, artifacts, tags and platform releases have separate recorded states. A prepared plan or graph connection does not mean publication completed; inspect actual receipts.",zh:"发布准备、产物、标签和平台发布分别记录状态。已准备计划或图中的连线不表示发布完成，以实际回执为准。"}),
  t({en:`Repository, account, commit conventions, privacy/authorship and verification settings use the same form interaction: ${key("enter")} edits or stages one field, ${key("formSave")} saves the form, ${key("escape")} cancels one level.`,zh:`仓库、账户、提交规范、隐私署名和验证设置统一使用表单交互：${key("enter")} 编辑或暂存当前字段，${key("formSave")} 保存整张表单，${key("escape")} 逐级取消。`}),
  t({en:"Check entries use file.py | seeds | seconds, separated by semicolons. Every configured check is required. Privacy and authorship save together; changing a target or policy invalidates stale prepared evidence.",zh:"检查项使用 file.py | 随机种子 | 秒数，以分号分隔；配置的检查都必须通过。隐私与署名一起保存；更换目标或策略后，过期的预备证据需重新核对。"}),
  t({en:"Use / to discover the actions currently available. /prepare, /formal and /combine prepare candidates; /verify runs checks; /execute performs the reviewed action; /run verify execute requests consecutive steps. Actions still follow actual permissions and saved revisions.",zh:"输入 / 查看当前可用操作。/prepare、/formal、/combine 准备候选，/verify 运行检查，/execute 执行已审阅操作，/run verify execute 请求连续步骤；仍按实际权限和保存版本执行。"}),
  t({en:"/remote reads platform objects. /comment, /review, /reply, /pull and /issue prepare drafts; /send sends an explicit draft. /history and /preview inspect changes; /flow shows role transfers and /task opens linked work.",zh:"/remote 读取平台对象；/comment、/review、/reply、/pull、/issue 准备草稿，/send 发送指定草稿。/history、/preview 查看变更，/flow 查看角色流转，/task 打开关联任务。"}),
  t({en:"An uncertain external result must be reconciled before repeating the write. /reconcile, /platform-reconcile, /distribution-reconcile and /branch-reconcile read the corresponding saved effect. /pause stops further steps.",zh:"外部结果不确定时，先核对再决定是否重做。/reconcile、/platform-reconcile、/distribution-reconcile、/branch-reconcile 分别核对已保存效果；/pause 停止后续步骤。"}),
  t({en:"/help is available outside text editing. It preserves drafts, graph selections and scroll positions. While editing text or JSON, /help is literal content; leave field editing before invoking help.",zh:"退出文本编辑后输入 /help，保留草稿、图节点选择和滚动位置；文本或 JSON 编辑中的 /help 是字面内容，先退出字段编辑再查看帮助。"}),
 ]};
}
export function moduleHelpKeys(topic:HelpTopic,t:Translate){return [
 {keys:key(topic==="model"||topic==="effort"||topic==="publish.history"?"leftRight":"upDown"),meaning:t({en:"Select / adjust",zh:"选择／调整"})},
 {keys:key("enter"),meaning:t({en:"Open, stage or confirm the focused action",zh:"打开、暂存或确认当前操作"})},
 ...(topic.startsWith("publish")||topic==="providers"||topic==="create"||topic==="export"?[{keys:key("formSave"),meaning:t({en:"Save the complete form",zh:"保存整张表单"})},{keys:key("leftRight"),meaning:t({en:"Change a header, graph node or enum value",zh:"切换页头、图节点或枚举值"})}]:[]),
 ...(topic==="experience-pending"?[{keys:key("leftRight"),meaning:t({en:"Select the review action",zh:"选择审阅操作"})}]:[]),
 ...(topic==="providers"?[{keys:key("providerModelsRefresh"),meaning:t({en:"Refresh models and connection checks on a model row",zh:"在模型行刷新模型及连接检查"})},{keys:key("delete"),meaning:t({en:"Remove the focused model from the draft",zh:"从草稿移除当前模型"})}]:[]),
 {keys:key("escape"),meaning:t({en:"Cancel the current edit or return one level",zh:"取消当前修改或逐级返回"})},
 ];}
