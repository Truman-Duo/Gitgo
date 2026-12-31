import React from "react";
import {LegacyChangesPanel,type LegacyProps} from "./LegacyChangesPanel.js";

export function FormalPanel(props:LegacyProps) {
  return <LegacyChangesPanel key={props.project} kind="formal" {...props}/>;
}
