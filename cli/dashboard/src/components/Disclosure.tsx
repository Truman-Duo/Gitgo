import React,{useRef,useState} from "react";
import {Box, Text} from "@anthropic/ink";
import {useDisclosureAction} from '../hooks/useDisclosureAction.js';
import {useSharedClock} from '../hooks/useSharedClock.js';
import {colors} from "../theme/index.js";
import {SelectionText} from "./Selection.js";
import {AnimatedReveal} from "./AnimatedReveal.js";
import {useHasInputRouter,useManagedInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";

/** A controlled record. The owning scene handles keyboard selection/navigation. */
export function Disclosure({label, expanded, onToggle, selected = false, focused = true, headerInset = 0, contentInset = 0,
  expandable = true, running = false, focusable = false, preview = false, clickHeader = true, children}: {
  label: React.ReactNode; expanded: boolean; onToggle: () => void;
  selected?: boolean; focused?: boolean; headerInset?: number; contentInset?: number;
  children: React.ReactNode | ((toggle: () => void) => React.ReactNode);
  expandable?: boolean; running?: boolean; preview?: boolean; focusable?: boolean; clickHeader?: boolean;
}) {
  const {header,toggle}=useDisclosureAction(expanded,onToggle,preview);
  const keyboard = useHasInputRouter() && focusable && expandable;
  const [headerFocused,setHeaderFocused] = useState(false);
  // The next keystroke can arrive before the visual focus change commits.
  const ownsInput = useRef(false);
  const focusHeader = (value: boolean) => {
    if (ownsInput.current === value) return;
    ownsInput.current = value;
    setHeaderFocused(value);
  };
  const activate = () => {
    if (keyboard) focusHeader(true);
    toggle();
  };
  return <Box flexDirection="column" flexShrink={0}>
    {keyboard && headerFocused ? <DisclosureKeys ownsInput={ownsInput} toggle={toggle}
      close={preview && expanded ? toggle : undefined} release={()=>focusHeader(false)}/> : null}
    <Box ref={header} onClick={expandable && clickHeader ? activate : undefined} clickMode="action" paddingLeft={headerInset} minHeight={1} flexShrink={0}
      tabIndex={keyboard?0:undefined} onFocus={keyboard?()=>focusHeader(true):undefined} onBlur={keyboard?()=>focusHeader(false):undefined}>
      <SelectionText selected={selected||keyboard&&headerFocused} focused={focused}
        highlight={selected} dimColor={!selected} wrap="truncate-end">
        {running ? <RunningMarker/> : " "}{" "}{label}
      </SelectionText>
    </Box>
    <AnimatedReveal expanded={expanded || preview}>
      <Box flexDirection="column" paddingLeft={contentInset}>{typeof children === "function" ? children(toggle) : children}</Box>
    </AnimatedReveal>
  </Box>;
}

function DisclosureKeys({ownsInput,toggle,close,release}:{
  ownsInput: React.RefObject<boolean>;toggle:()=>void;close?:()=>void;release:()=>void;
}) {
  useManagedInput((input,key)=>{
    if(!ownsInput.current)return false;
    if(matchChord("enterNoShift",input,key)){toggle();return true;}
    if(close && matchChord("escape",input,key)){close();return true;}
    if(close && (key.upArrow || key.downArrow || key.pageUp || key.pageDown || key.home || key.end))return false;
    if(!key.wheelUp&&!key.wheelDown)release();
    return false;
  },{priority:35,clipboard:false});
  return null;
}

function RunningMarker() {
  const period = colors.spinner.activityPulseMs;
  const now = useSharedClock(period);
  const color = Math.floor(now / period) % 2 === 0 ? colors.warning : colors.spinner.activityPulseLow;
  return <Text color={color}>•</Text>;
}
