import {SelectionText,selectionClick} from "./Selection.js";
// src/components/ConfirmBox.tsx — shared Yes/No confirm sub-panel for destructive actions.
import React from "react";
import { Box, Text } from "@anthropic/ink";
import { colors} from "../theme/index.js";
import {matchChord} from "../input/bindings.js";
import {useManagedInput} from "../input/runtime.js";
import {useCopy} from "../ui/PageFrame.js";

type Props = {
  title: string;
  danger?: string;
  confirmSel: number;
  onSelect?: (index: number) => void;
  onActivate?: (index: number) => void;
};

export function ConfirmBox({ title, danger, confirmSel, onSelect, onActivate }: Props) {
  const t = useCopy();
  const click = (index: number) => selectionClick({onSelect: onSelect && (() => onSelect(index)), onActivate: () => onActivate?.(index)});


  return (
    <Box flexDirection="column" padding={1}>
      <Box marginBottom={1}>
        <Text bold>{title}</Text>
      </Box>
      {danger ? (
        <Box marginBottom={1}>
          <Text color={colors.danger}>{danger}</Text>
        </Box>
      ) : null}
      <Box flexDirection="row" marginBottom={1}>
        <Box onClick={click(0)}><SelectionText selected={confirmSel === 0} variant="block" accent="confirm-yes">{t({en:"Yes",zh:"确认"})}</SelectionText></Box>
        <Text>     </Text>
        <Box onClick={click(1)}><SelectionText selected={confirmSel === 1} variant="block" accent="confirm-no">{t({en:"No",zh:"取消"})}</SelectionText></Box>
      </Box>

    </Box>
  );
}

/** Explicit confirmation for a fixed target. No is the initial selection. */
export function ConfirmAction({title,danger,onDecide}: Pick<Props,"title"|"danger"> & {onDecide:(confirmed:boolean)=>void}) {
  const [choice,setChoice] = React.useState(1);
  useManagedInput((input,key) => {
    if (matchChord("escape",input,key)) onDecide(false);
    else if (matchChord("left",input,key)) setChoice(0);
    else if (matchChord("right",input,key)) setChoice(1);
    else if (matchChord("enter",input,key)) onDecide(choice === 0);
  },{clipboard:false,priority:1000});
  return <ConfirmBox title={title} danger={danger} confirmSel={choice} onSelect={setChoice} onActivate={index=>onDecide(index===0)}/>;
}
