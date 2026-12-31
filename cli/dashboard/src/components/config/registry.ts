import type {ConfigTabModule, ConfigTabId} from "./types.js";
import {GeneralTab} from "./GeneralTab.js";
import {ProvidersTab} from "./ProvidersTab.js";
import {KeybindingsTab} from "./KeybindingsTab.js";

export const CONFIG_TABS: ConfigTabModule[] = [
  {id:"providers", label:{en:"Providers",zh:"模型服务商"}, Component:ProvidersTab, ownsViewport:true},
];
export const PREFERENCE_TABS: ConfigTabModule[] = [
  {id:"display", label:{en:"Display",zh:"界面显示"}, Component:GeneralTab},
  {id:"work", label:{en:"Work preferences",zh:"工作偏好"}, Component:GeneralTab},
  {id:"keybindings", label:{en:"Keybindings",zh:"按键绑定"}, Component:KeybindingsTab, ownsViewport:true},
];

export function settingsTabs(tab: ConfigTabId) {
  return PREFERENCE_TABS.some(item => item.id === tab) ? PREFERENCE_TABS : CONFIG_TABS;
}
