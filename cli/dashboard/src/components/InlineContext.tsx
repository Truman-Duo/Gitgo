import React, {memo, useEffect, useRef, useState} from "react";
import {Box, ScrollBox, Text, type ScrollBoxHandle} from "@anthropic/ink";
import {useManagedInput, useScrollInput} from "../input/runtime.js";
import {matchChord} from "../input/bindings.js";
import type {BackendClient} from "../backend/client.js";
import {contractShow} from "../backend/tools.js";
import {ContractTab} from "./ContractTab.js";
import {usePanelSize} from "../theme/index.js";
import {useCopy} from "../ui/PageFrame.js";
import {useLocalHelpCommand} from "../hooks/useLocalHelpCommand.js";

type Props = {project:string; client:BackendClient; interactive:boolean; onDismiss:()=>void};

/** The same project document is read in preview, menu and direct command. */
export const InlineContext = memo(function InlineContext({project,client,interactive,onDismiss}:Props) {
  const t=useCopy();
  const {w}=usePanelSize({minWidth:20,widthOffset:4});
  const [page,setPage]=useState<{data?:any;code?:string}>();
  const scroll=useRef<ScrollBoxHandle>(null);
  useEffect(()=>{
    let live=true;
    scroll.current?.scrollTo(0);
    setPage(undefined);
    void contractShow(client,project).then((data:any)=>{
      if(live)setPage(data?.error ? {code:data.error} : {data});
    }).catch(reason=>{if(live)setPage({code:reason?.code});});
    return ()=>{live=false;};
  },[client,project]);

  const help=useLocalHelpCommand("contract",undefined,interactive);
  useScrollInput(scroll,interactive&&!help.active);
  useManagedInput((input,key)=>{
    if(help.handle(input,key))return;
    if(matchChord("escape",input,key))onDismiss();
    else if(matchChord("up",input,key))scroll.current?.scrollBy(-1);
    else if(matchChord("down",input,key))scroll.current?.scrollBy(1);
    else return false;
  },{isActive:interactive});

  return <Box flexDirection="column" paddingX={1} flexGrow={1} flexBasis={0} minHeight={0}>
    <Box flexShrink={0}><Text dimColor wrap="truncate-end">{project}</Text></Box>
    <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
      {!page ? <Text dimColor>{t({en:"Reading…",zh:"正在读取…"})}</Text>
        :!page.data ? <Text dimColor>{page.code==="CONTRACT_STATE_UNAVAILABLE"
          ? t({en:"Unable to read the project contract. Check access and the format of contract.yaml.",zh:"无法读取项目契约，请检查 contract.yaml 的访问权限和格式。"})
          : t({en:"Unable to read the project contract. Reopen Contract to retry.",zh:"无法读取项目契约，请重新进入契约页重试。"})}</Text>
        :<ContractTab contract={page.data} width={w}/>}
    </ScrollBox>
  </Box>;
});
