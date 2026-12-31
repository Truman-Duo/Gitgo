import React,{useState} from 'react';
import {Box,Text} from '@anthropic/ink';
import {colors,geometry} from '../theme/tokens.js';
import {useCopy} from '../ui/PageFrame.js';
import {Disclosure} from './Disclosure.js';
import {DetailViewport} from './DetailViewport.js';
import {StreamingMarkdownText} from './MarkdownText.js';

/** Public prose and transient thinking have separate reading surfaces. */
export function StageReport({children,label,detail,verbose,width,identity,expanded:controlled,onExpandedChange}: {
 children?:React.ReactNode;label?:React.ReactNode;detail?:string;verbose:boolean;width:number;identity:string;
 expanded?:boolean;onExpandedChange?:(change:React.SetStateAction<boolean>)=>void;
}){
 const t=useCopy();
 const [choice,setChoice]=useState<{identity:string;expanded:boolean}>();
 const [previewOverflow,setPreviewOverflow]=useState(false);
 const expanded=controlled ?? (choice?.identity===identity && choice.expanded);
 const original=verbose ? detail : undefined;
 const change=(update:React.SetStateAction<boolean>)=>onExpandedChange?onExpandedChange(update):setChoice(previous=>({identity,
   expanded:typeof update==='function'?update(previous?.identity===identity && previous.expanded):update}));
 return <Box flexDirection='column' flexShrink={0} minWidth={0}>
  {children}
  {(original || label) ? <Disclosure label={label ?? t({en:"Thinking",zh:"思考详情"})} focusable clickHeader={false}
    expandable={Boolean(original)&&(expanded||previewOverflow)} preview={Boolean(original)} expanded={Boolean(original)&&expanded}
    contentInset={geometry.record.indent} onToggle={()=>change(previous=>!previous)}>
    {toggle=>original ? <>
     <Box flexDirection='column' minWidth={0} flexShrink={0} paddingLeft={1}
       borderStyle='single' borderLeft borderTop={false} borderRight={false} borderBottom={false} borderColor={colors.divider.color}>
       <DetailViewport key={identity} framed={false} maxRows={geometry.record.thoughtMaxRows}
         width={Math.max(1,width-geometry.record.indent*2)} mode={expanded ? "full" : "preview"}
         onToggleReading={toggle} onPreviewOverflowChange={setPreviewOverflow} onClose={expanded ? toggle : undefined}>
        {bodyWidth=><StreamingMarkdownText content={original} width={bodyWidth} dimColor/>}
       </DetailViewport>
     </Box>
     <Text color={colors.divider.color}>└─</Text>
    </> : null}
  </Disclosure> : null}
 </Box>;
}
