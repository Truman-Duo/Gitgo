import {expect, test} from "bun:test";
import {pendingDecisionFromOutcome} from "./sendChat.js";
import {projectRound, answerRound} from "../hooks/decisionRound.js";

test("live TaskOutcome retains question identity and produces a complete Host answer round", () => {
  const raw = {decision_id: "real-card", process_id: "p", task_id: "t", kind: "clarification",
    question: "Questions", options: [], allow_free_form: true, questions: [
      {node_id: "audience", question: "For whom?", options: [], allow_free_form: true},
      {node_id: "scope", question: "What problem?", options: [], allow_free_form: true},
    ]};
  const decision = pendingDecisionFromOutcome({metadata: {pending_decision: raw}})!;
  expect(projectRound(decision, {})?.question).toBe("For whom?");
  const first = answerRound(decision, {}, "my team");
  expect(first.instruction).toBeNull();
  expect(projectRound(decision, first.answers)?.question).toBe("What problem?");
  const second = answerRound(decision, first.answers, "track deadlines");
  expect(JSON.parse(second.instruction!)).toEqual({answers: {audience: "my team", scope: "track deadlines"}});
  expect(decision.decision_id).toBe("real-card");
});

test('live transport retains immediate answer mode, advice and compact option descriptions',()=>{
 const decision=pendingDecisionFromOutcome({metadata:{pending_decision:{decision_id:'q',process_id:'p',task_id:'t',
  question:'Which policy?',why_user_must_decide:'Business choice',recommendation:'Keep both for audit.',answer_mode:'incremental',
  options:[{label:'Keep both',description:'Preserves records',recommended:true}],allow_free_form:true,
  questions:[{node_id:'policy',question:'Which policy?',recommendation:'Keep both for audit.',state_topic:'policy',options:[]}]}}})!;
 expect(decision.answer_mode).toBe('incremental');expect(decision.recommendation).toBe('Keep both for audit.');
 expect(decision.options[0]!.description).toBe('Preserves records');
 expect(JSON.parse(answerRound(decision,{},'Keep both').instruction!)).toEqual({answers:{policy:'Keep both'}});
});

test("live manual approval identifies its work unit and keeps the task approval reason", () => {
  const manual_unit = {unit_id:"u", revision:4, scope_id:"s", tool_name:"configure_capability",
    arguments:{capability:"web_search", mode:"disabled"}};
  const raw = {decision_id:"d", process_id:"p", task_id:"t", kind:"manual_execution", manual_unit};
  const read = (pending_decision:unknown) => pendingDecisionFromOutcome({metadata:{pending_decision}})!;
  expect(read(raw).manual_unit).toEqual(manual_unit);
  expect(read({...raw, manual_unit:{tool_name:"partial"}}).manual_unit).toBeUndefined();
  const permission = read({...raw, kind:"permission", permission_request:{task_approval:"rule-2"}});
  expect(permission.manual_unit).toBeUndefined();
  expect(permission.permission_request?.task_approval).toBe("rule-2");
});

test("the live approval retains its exact Host deadline before the first poll", async () => {
  const {unavailableApproval} = await import("../ui/decisionCopy.js");
  const expires_at = "2026-12-29T13:34:24.380666+00:00";
  const decision = pendingDecisionFromOutcome({metadata:{pending_decision:{
    task_id:"task", process_id:"p", decision_id:"one", kind:"permission",
    permission_request:{tool_name:"read_file", approval_scope:"exact_invocation", expires_at},
  }}})!;
  expect(decision.permission_request?.expires_at).toBe(expires_at);
  expect(unavailableApproval(decision, Date.parse(expires_at)-1)).toBeUndefined();
  expect(unavailableApproval(decision, Date.parse(expires_at))).toBe("expired");
});
