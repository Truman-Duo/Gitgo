import {expect,test} from "bun:test";
import type {BackendClient} from "./client.js";
import {searchLibrary} from "./experienceLibrary.js";

const scope={project:"demo",expected_project_id:"project-alpha"};
const page=(next:number|null,reason:string)=>({
  project_id:scope.expected_project_id,discovery:{enabled:false,version:null},next,
  items:[{case_id:"case",version:"v1",reason,needs_review:false}],
});

test("saved search stops on the first visible match and preserves the approved page cursor",async()=>{
  const calls:unknown[]=[];
  const client:BackendClient={ready:true,close(){},async callTool(name:string,args:unknown){
    calls.push({name,args});
    return page(10,"Café   入口\n签收依据");
  }};
  const result=await searchLibrary(client,scope,"CAFE\u0301 入口",null,()=>true);
  expect(calls).toEqual([{name:"experience.library",args:{...scope,before:null}}]);
  expect(result.items).toHaveLength(1);
  expect(result.next).toBe(10);
});

test("a lost project scope or repeated cursor cannot start another library read",async()=>{
  let calls=0;
  const client:BackendClient={ready:true,close(){},async callTool(){calls++;return page(10,"Not selected");}};
  await expect(searchLibrary(client,scope,"other",null,()=>false)).rejects.toThrow("interrupted");
  expect(calls).toBe(1);
  await expect(searchLibrary(client,scope,"other",10,()=>true)).rejects.toThrow("Invalid library");
  expect(calls).toBe(2);
});
