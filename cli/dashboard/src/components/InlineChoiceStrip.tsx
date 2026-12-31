import {SelectionRow, SelectionText, usePointerAnchor} from "./Selection.js";
import React from "react";
import {Box,Text} from "@anthropic/ink";
import {colors,truncate} from "../theme/index.js";
import {fitHeaderWindow,type HeaderStripItem} from "./HorizontalHeaderStrip.js";

type Props={items:HeaderStripItem[];selected:number;width:number;interactive?:boolean;focused?:boolean;onSelect?:(index:number)=>void;onActivate?:(index:number)=>void};
/** Compact choices inside a page; navigation headers keep their own spacing. */
export function InlineChoiceStrip({items,selected,width,interactive=true,focused=interactive,onSelect,onActivate}:Props){
 const budget=Math.max(1,width);
 const cap=Math.max(1,Math.min(24,budget-2));
 const labels=items.map(item=>({...item,label:truncate(item.label,cap)}));
 // Reserve one inter-choice cell as well as the selected label's padding.
 const anchor=usePointerAnchor(selected,`${width}:${items.map(item=>item.label).join("\n")}`);
 const window=fitHeaderWindow(labels.map(item=>({...item,label:item.label+" "})),anchor.center,budget);
 return <Box flexDirection="row" width={budget} height={1} minHeight={1} flexShrink={0} gap={1} overflow="hidden">
  {window.left?<Text dimColor>...</Text>:null}
  {labels.slice(window.start,window.end).map((item,offset)=>{
   const index=window.start+offset;
   return <SelectionRow key={item.id} selected={index===selected} focused={focused} variant="block" highlight={false} flexShrink={1}
    onSelect={interactive&&onSelect ? ()=>{anchor.hold(index);onSelect(index);} : undefined}
    onActivate={interactive&&onActivate ? ()=>onActivate(index) : undefined}>
    <SelectionText highlight color={colors.tab.detail.fg} dimColor={index!==selected}>
     {" "+truncate(item.label,Math.max(1,window.slotWidth-3))+" "}
    </SelectionText>
   </SelectionRow>;
  })}
  {window.right?<Text dimColor>...</Text>:null}
 </Box>;
}
