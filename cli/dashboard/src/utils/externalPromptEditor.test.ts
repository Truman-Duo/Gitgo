import {expect, test} from "bun:test";
import {addWaitArgument, installedEditors} from "./externalPromptEditor.js";

test("editor discovery checks concrete installed paths and never chooses the project's PATH or a shell command", () => {
  const code="C:\\Users\\Tester\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe";
  const probes:string[]=[];
  const found=installedEditors("win32", {LOCALAPPDATA:"C:\\Users\\Tester\\AppData\\Local",ProgramFiles:".",
    SystemRoot:"C:\\Windows",PATH:".;project",EDITOR:"fake --args"}, path=>{probes.push(path);return path===code;});
  expect(found).toEqual([{label:"VS Code",path:code}]);
  expect(probes.every(path=>path.startsWith("C:\\"))).toBe(true);
  expect(installedEditors("linux", {}, path=>path==="/usr/bin/gedit")).toEqual([{label:"gedit",path:"/usr/bin/gedit"}]);
  expect(installedEditors("darwin", {}, path=>path.startsWith("/Applications/Cursor.app/"))).toEqual([
    {label:"Cursor",path:"/Applications/Cursor.app/Contents/Resources/app/bin/cursor"}]);
  expect(installedEditors("win32",{},()=>true)).toEqual([]);
});

test("an editor selection is one executable and wait flags are added only once", () => {
  expect(addWaitArgument(["Code.exe"])).toEqual(["Code.exe","--wait"]);
  expect(addWaitArgument(["code","--wait"])).toEqual(["code","--wait"]);
  expect(addWaitArgument(["subl"])).toEqual(["subl","-w"]);
  expect(addWaitArgument(["notepad++.exe"])).toEqual(["notepad++.exe","-multiInst"]);
  expect(addWaitArgument(["Example Editor.exe"])).toEqual(["Example Editor.exe"]);
});
