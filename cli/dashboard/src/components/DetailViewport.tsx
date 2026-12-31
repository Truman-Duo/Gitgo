import React,{useLayoutEffect,useRef,useState} from "react";
import {Box,ScrollBox,measureElement,getElementRect,useTerminalSize,type DOMElement,type ScrollBoxHandle} from "@anthropic/ink";
import {ContentViewport,useContentViewport} from "../ui/ContentViewport.js";
import {useHasInputRouter,useManagedInput} from "../input/runtime.js";
import {scrollViewport} from "../input/scrollViewport.js";
import {matchChord} from "../input/bindings.js";
import type {InputKey} from "../input/router.js";
import {colors,geometry} from "../theme/tokens.js";
import {AnimatedReveal} from "./AnimatedReveal.js";

type DetailContent=React.ReactNode|((width:number,visible:boolean)=>React.ReactNode);
type DetailProps={
 children:DetailContent;keyboardActive?:boolean;onClose?:()=>void;enabled?:boolean;framed?:boolean;
 onToggleReading?:()=>void;onPreviewOverflowChange?:(overflow:boolean)=>void;deferRead?:boolean;
 surface?:"tool";width?:number;maxRows?:number;mode?:"preview"|"full";
};

function detailOverflows(view:ScrollBoxHandle|null) {
 if(!view)return false;
 const rows=view.getViewportHeight();
 return rows>0 && view.getScrollHeight()>rows;
}

/** Bounded details own their scrolling. An inline full detail uses the parent viewport. */
export function DetailViewport({enabled=true,...props}:DetailProps) {
 const parent=useContentViewport();
 const {rows:terminalRows}=useTerminalSize();
 const box=useRef<DOMElement>(null);
 const [measuredWidth,setMeasuredWidth]=useState<number>();
 const paddingX=props.surface==="tool"?geometry.record.toolDetailPaddingX:0;
 useLayoutEffect(()=>{
  if(box.current){const next=Math.floor(measureElement(box.current).width);
   if(next>0)setMeasuredWidth(previous=>previous===next?previous:next);}
 });
 if (enabled && (parent || props.mode)) {
  const frame=props.framed===false?0:geometry.record.detailFrameInset*2;
  const maxRows=props.maxRows??geometry.record.detailMaxRows;
  const parentRows=parent?.current?.getViewportHeight()||0;
  const limit=Math.max(1,Math.min(maxRows,terminalRows-5,(parentRows||maxRows+2+frame)-2-frame));
  const width=props.width;
  const bodyWidth=Math.max(1,Math.min(width||Infinity,measuredWidth||width||80)-frame-2*paddingX);
  const body=(full:boolean)=><DetailBody {...props} parent={parent} box={box} bodyWidth={bodyWidth} limit={limit} full={full}/>;
  if(!props.mode)return body(false);
  const previewRows=limit+frame;
  return <AnimatedReveal expanded={props.mode==="full"}
    preview={{rows:previewRows,viewportRows:Math.max(previewRows,parentRows||terminalRows-5)}}>
   {body}
  </AnimatedReveal>;
 }
 // Static/non-scrolling consumers retain ordinary readable flow.
 const {children,surface,width}=props;
 const content=typeof children==="function"?children(Math.max(1,(width||80)-2*paddingX),true):children;
 return surface==="tool" ? <Box flexDirection="column" paddingX={paddingX} backgroundColor={colors.chat.toolBodyBg}>{content}</Box>
   : <>{content}</>;
}
function DetailBody({parent,box,bodyWidth,children,keyboardActive,onClose,onToggleReading,onPreviewOverflowChange,deferRead=false,framed=true,surface,mode,limit,full}:
 DetailProps & {parent:React.RefObject<ScrollBoxHandle|null>|null;box:React.RefObject<DOMElement|null>;
 bodyWidth:number;limit:number;full:boolean}) {
 const ref=useRef<ScrollBoxHandle>(null),hover=useRef(false);
 const focused=useRef(false);
 const keyboard=useHasInputRouter();
 const paddingX=surface==="tool"?geometry.record.toolDetailPaddingX:0;
 const [painted,setPainted]=useState(false);
 const [overflow,setOverflow]=useState(false);
 const parentView=parent?.current;
 const trackOverflow=!full && mode==="preview" && Boolean(onToggleReading);
 const canToggle=Boolean(onToggleReading) && (full || overflow);
 useLayoutEffect(()=>{
  const view=ref.current;
  if(full && view && (view.getScrollTop() || view.getPendingDelta() || view.isSticky()))view.scrollTo(0);
 },[full]);
 useLayoutEffect(()=>{
  if(!deferRead || painted || !parent)return;
  const check=()=>{if(box.current && getElementRect(box.current))setPainted(true);};
  check();
  // A newly mounted row can fit inside the current viewport. Its first
  // paint then changes its own metrics but leaves the parent's unchanged.
  const stopBody=ref.current?.subscribeMetrics(check);
  const stopParent=(parentView??parent.current)?.subscribeMetrics(check);
  return ()=>{stopBody?.();stopParent?.();};
 },[deferRead,painted,parent,parentView,bodyWidth,box]);
 useLayoutEffect(()=>{
  const view=ref.current;
  if(!trackOverflow || !view)return;
  let last:boolean|undefined;
  const update=()=>{
   const next=detailOverflows(view);
   if(next===last)return;
   last=next;
   setOverflow(next);
   onPreviewOverflowChange?.(next);
  };
  update();
  // A saved page or soft-wrapped line can change the painted height without
  // a parent render. Publish only transitions, never each scroll frame.
  return view.subscribeMetrics(update);
 },[trackOverflow,onPreviewOverflowChange]);
 const handle=(input:string,key:InputKey)=>{
  if(full){
   if(!onClose || !matchChord("escape",input,key) || !(focused.current || hover.current))return false;
   onClose();
   return true;
  }
  const wheel=key.wheelUp||key.wheelDown;
  const view=ref.current;
  // A scrollable detail owns paging at both endpoints. A short one has no
  // page to turn, so leave the conversation's navigation available.
  if((wheel || key.pageUp || key.pageDown) && !detailOverflows(view))return false;
  const position=key.wheelPosition;
  const rect=box.current && getElementRect(box.current);
  const inside=position ? Boolean(rect && position.col>=rect.x && position.col<rect.x+rect.width
    && position.row>=rect.y && position.row<rect.y+rect.height) : hover.current;
  if(wheel ? !inside : !(keyboardActive ?? hover.current))return false;
  if(onClose&&matchChord("escape",input,key)){onClose();return true;}
  if(key.home){view?.scrollTo(0);return true;}
  if(key.end){view?.scrollToBottom();return true;}
  const delta=(key.upArrow||key.pageUp||key.wheelUp?-1:key.downArrow||key.pageDown||key.wheelDown?1:0);
  if(!delta){hover.current=false;return false;}
  const pageStep = Math.max(1, (view?.getViewportHeight() || limit) - 1);
  // Keep a wheel burst in ScrollBox's pending delta until it is painted.
  // Its renderer resumes following at the bottom. A premature scrollToBottom()
  // would drop the pending rows before the next tick in this same input batch.
  scrollViewport(view,delta*(key.pageUp||key.pageDown?pageStep:wheel?3:1));
  return true;
 };
 const content=typeof children==='function'?children(bodyWidth,full||!deferRead||!parent||painted):children;
 return <Box ref={box} flexDirection="column" flexShrink={0} minWidth={0}
  paddingX={paddingX} backgroundColor={surface==="tool"?colors.chat.toolBodyBg:undefined}
  {...(framed?{borderStyle:'single' as const,borderColor:colors.divider.color}:{})}
  onMouseEnter={()=>{hover.current=true;}} onMouseLeave={()=>{hover.current=false;}}
  tabIndex={full && keyboard ? -1 : undefined}
  onFocus={full && keyboard ? ()=>{focused.current=true;} : undefined}
  onBlur={keyboard ? ()=>{focused.current=false;} : undefined}
  clickMode={canToggle ? full ? "text-action" : "action" : "text"} onClick={event=>{
   if(canToggle && event.targetIsText && !event.cellIsBlank && (full || detailOverflows(ref.current))){
    onToggleReading?.();return;
   }
   hover.current=true;
   if(!full&&!onToggleReading&&box.current)parent?.current?.scrollIntoView(box.current);
  }}>
  {keyboard ? <DetailInput handle={handle}/> : null}
  <ContentViewport scrollRef={full?parent:ref}><ScrollBox ref={ref} scrollable={!full}
   minHeight={full?0:1} maxHeight={full?Infinity:limit}
   flexDirection="column" flexShrink={0} flexGrow={0}>
   <Box flexDirection="column" flexShrink={0} minWidth={0}>
    {content}
   </Box>
  </ScrollBox></ContentViewport>
 </Box>;
}
function DetailInput({handle}:{handle:(input:string,key:InputKey)=>boolean}){
 useManagedInput(handle,{priority:100,clipboard:false});
 return null;
}
