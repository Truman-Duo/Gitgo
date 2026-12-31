import React, {useEffect, useState} from "react";
import {Box, Text} from "@anthropic/ink";
import {Spinner} from "./Spinner.js";

/** Keep short transitions still and use the standard activity glyph for slower reads. */
export function LoadingStatus({label}: {label:string}) {
  const [animated, setAnimated] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setAnimated(true), 250);
    return () => clearTimeout(timer);
  }, []);
  return <Box paddingLeft={1} paddingTop={1} gap={1} flexShrink={0}>
    <Box width={1}>{animated ? <Spinner/> : null}</Box>
    <Text dimColor wrap="truncate-end">{label}</Text>
  </Box>;
}
