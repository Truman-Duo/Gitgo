import {expect, test} from "bun:test";
import {runtimeNoticeFromEvent} from "./runtimeNotices.js";
for (const status of ["failed", "cancelled", "timed_out", "awaiting_user", "degraded", "unknown"]) {
  test("execution ending is not success: " + status, () => {
    const notice = runtimeNoticeFromEvent({event: "agent_complete", actor_kind: "worker", outcome: {status}} as any);
    expect(notice?.severity).not.toBe("success");
    expect(notice?.label).not.toContain("Main process");
  });
}
test("an indexed event with an omitted outcome cannot establish that an agent ended",()=>{
 const notice=runtimeNoticeFromEvent({event:"agent_complete",actor_kind:"supervisor",outcome:null} as any);
 expect(notice?.label).toBe("Main process · status unavailable");
 expect(notice?.severity).toBe("info");
});
test("only recorded completion receives success", () => {
  const notice = runtimeNoticeFromEvent({event: "agent_complete", actor_kind: "supervisor", outcome: {status: "completed"}} as any);
  expect(notice?.severity).toBe("success");
  expect(notice?.label).toBe("Main process completed");
});

test("lifecycle notices name their subprocess once and retain distinct names",()=>{
  for(const event of ["agent_started","agent_terminal","agent_complete"]){
    const row={event,actor_kind:"worker",actor_label:"Subprocess",status:"completed"};
    const notice=runtimeNoticeFromEvent(row as any);
    expect(notice?.label_copy?.zh).toContain("子进程");
    expect(notice?.actor_label).toBeUndefined();
    expect(runtimeNoticeFromEvent({...row,actor_label:"Shelf reviewer"} as any)?.actor_label).toBe("Shelf reviewer");
  }
});
