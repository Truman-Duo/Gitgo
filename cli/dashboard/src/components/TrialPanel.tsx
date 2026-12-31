import React from "react";
import {LegacyChangesPanel,type LegacyProps} from "./LegacyChangesPanel.js";

export function TrialPanel(props:LegacyProps) {
  return <LegacyChangesPanel key={props.project} kind="trial" {...props}/>;
}
