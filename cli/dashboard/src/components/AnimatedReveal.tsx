import React, { useLayoutEffect, useRef, useState } from "react";
import { Box, measureElement, type DOMElement } from "@anthropic/ink";
import { colors } from "../theme/index.js";
import { animateNumber } from "../theme/motion.js";
import {useContentViewport} from '../ui/ContentViewport.js';

type RevealProps = {expanded: boolean} & (
  | {preview?: undefined; children: React.ReactNode}
  | {preview: {rows: number; viewportRows: number}; children: (showFull: boolean) => React.ReactNode}
);

/** Animate explicit toggles. Open lazy/virtual content grows naturally. */
export function AnimatedReveal(props: RevealProps) {
  const viewport = useContentViewport();
  // Virtual readers restore semantic anchors when geometry changes. Height
  // motion inside these readers is limited to the viewport-sized preview.
  if (viewport && !props.preview) {
    return <Box flexDirection="column" flexShrink={0}>{props.expanded ? props.children : null}</Box>;
  }
  return <MotionReveal {...props}/>;
}
function MotionReveal(props: RevealProps) {
  const {expanded, preview} = props;
  const inner = useRef<DOMElement>(null);
  const measured = useRef(0);
  const previous = useRef(expanded);
  const current = useRef<number | undefined>(undefined);
  const [height, setHeight] = useState<number>();
  const [retainFull, setRetainFull] = useState(expanded);
  const update = (value: number | undefined) => {
    current.current = value;
    setHeight(value);
  };
  useLayoutEffect(() => {
    if (inner.current) {
      const next = Math.max(0, Math.ceil(measureElement(inner.current).height));
      measured.current = next;
    }
  });
  useLayoutEffect(() => {
    if (previous.current === expanded) return;
    previous.current = expanded;
    const fullHeight = Math.min(measured.current, preview?.viewportRows ?? Infinity);
    const previewHeight = Math.min(fullHeight, preview?.rows ?? 0);
    const target = expanded ? fullHeight : previewHeight;
    const from = current.current ?? (expanded ? previewHeight : fullHeight);
    if (expanded) setRetainFull(true);
    update(from);
    return animateNumber(
      from,
      target,
      (value) => {
        const done = Math.abs(value - target) < 0.01;
        update(done ? undefined : Math.max(0, Math.ceil(value)));
        if (done && !expanded) setRetainFull(false);
      },
      {
        durationMs:
          process.env.GITGO_REDUCED_MOTION === "1"
            ? 0
            : colors.animation.collapse.durationMs,
        intervalMs: colors.animation.collapse.intervalMs,
      },
    );
  }, [expanded]);
  const showFull = expanded || retainFull;
  const clip = height ?? (expanded && !retainFull ? preview?.rows ?? 0 : undefined);
  return (
    <Box
      flexDirection="column"
      {...(preview ? {maxHeight: clip ?? Infinity} : {height: clip})}
      overflow="hidden"
      flexShrink={0}
    >
      {showFull || preview ? (
        <Box ref={inner} flexDirection="column" flexShrink={0}>
          {props.preview ? props.children(showFull) : props.children}
        </Box>
      ) : null}
    </Box>
  );
}
