import React, {useContext, useLayoutEffect, useRef, useState} from "react";
import {getElementRect, clipboardTransfer, type DOMElement} from "@anthropic/ink";
import type {useFeedback} from "../hooks/useFeedback.js";
import {MULTI_CLICK_TIMEOUT_MS} from "../../vendor/ink/src/core/events/click-event.js";
import {nodeCache} from "../../vendor/ink/src/core/node-cache.js";
import {TerminalWriteContext} from "../../vendor/ink/src/hooks/useTerminalNotification.js";
import {useInputOwner, useManagedInput} from "../input/runtime.js";
import {isBindingAction} from "../input/router.js";
import {useCopy} from "../ui/PageFrame.js";
import {useDisclosureAction} from "../hooks/useDisclosureAction.js";

// Feedback belongs to the active input surface, not to a scrolling formula.
export const FormulaFeedback = React.createContext<ReturnType<typeof useFeedback>["show"] | undefined>(undefined);

type HitRows = readonly {index: number; row: number}[];
type Target = {
  node: React.RefObject<DOMElement | null>;
  hits?: HitRows;
  activate: (index: number) => void;
  focus: (index: number) => void;
  copy: (index: number) => void;
  shift?: (direction: number) => boolean;
};
type Gesture = {index: number; source: string; cancel: () => void};
type Group = {members: Set<Target>; current?: Target; index: number; gesture?: Gesture};
const groups = new WeakMap<object, Group>();

function focus(group: Group, target?: Target, index = -1) {
  if (group.current && group.current !== target) group.current.focus(-1);
  group.current = target;
  group.index = index;
  target?.focus(index);
}

function bounds(target: Target) {
  return target.node.current && getElementRect(target.node.current);
}

// The outer box of a table may be visible while its first formula has
// already scrolled out. Intersect the painted row with the clipped bounds.
function visibleIndices(target: Target) {
  const rect = bounds(target);
  if (!rect) return [];
  if (!target.hits) return [0];
  const painted = target.node.current && nodeCache.get(target.node.current);
  if (!painted) return [];
  const top = rect.y - painted.y;
  return [...new Set(target.hits.filter(h => h.row >= top && h.row < top + rect.height).map(h => h.index))];
}

function ReaderKeys({target, group, hits}: {target: Target; group: Group; hits?: HitRows}) {
  useLayoutEffect(() => {
    target.hits = hits;
  }, [target, hits]);
  useLayoutEffect(() => {
    group.members.add(target);
    return () => {
      group.members.delete(target);
      if (group.current === target) group.current = undefined;
    };
  }, [group, target]);
  useManagedInput(
    (input, key) => {
      if (!key.mouse && !key.wheelUp && !key.wheelDown) group.gesture?.cancel();
      if (isBindingAction("markdown.next", input, key)) {
        const visible = Array.from(group.members)
          .filter(t => bounds(t))
          .sort((a, b) => bounds(a)!.y - bounds(b)!.y || bounds(a)!.x - bounds(b)!.x)
          .flatMap(member => visibleIndices(member).map(index => ({member, index})));
        if (!visible.length) return false;
        const slot = visible.findIndex(v => v.member === group.current && v.index === group.index);
        const next = visible[(slot + 1) % visible.length]!;
        focus(group, next.member, next.index);
        return true;
      }
      if (target !== group.current) return false;
      if (!visibleIndices(target).includes(group.index)) {
        focus(group);
        return false;
      }
      if (isBindingAction("markdown.copy", input, key)) {
        target.copy(group.index);
        return true;
      }
      if (key.return && !key.paste && !key.ctrl && !key.meta && !key.shift) {
        target.activate(group.index);
        return true;
      }
      if ((key.leftArrow || key.rightArrow) && target.shift?.(key.leftArrow ? -1 : 1)) return true;
      if (key.escape) {
        focus(group);
        return true;
      }
      if (!key.wheelUp && !key.wheelDown && !key.mouse) focus(group);
      return false;
    },
    {priority: 75, bindingContext: "markdown", clipboard: false},
  );
  return null;
}

/** A single read target per input layer. Clipboard data is captured by the
 * initiating action, never reconstructed from wrapped or highlighted rows. */
export function useMarkdownReader(sources: string[], code = false, shift?: Target["shift"]) {
  const owner = useInputOwner();
  const t = useCopy();
  const write = useContext(TerminalWriteContext);
  const feedback = useContext(FormulaFeedback);
  const gesture = useRef<Gesture | undefined>(undefined);
  const [selected, setSelected] = useState(-1);
  const [raw, setRaw] = useState(new Map<number, string>());
  const [status, setStatus] = useState<{en: string; zh: string; error: boolean}>();
  const version = useRef(0);
  // Keep a source switch or streaming edit from retargeting clipboard feedback.
  const pendingCopy = useRef<{index: number; text: string} | undefined>(undefined);
  useLayoutEffect(() => {
    const single = gesture.current;
    if (single && single.source !== sources[single.index]) single.cancel();
    const pending = pendingCopy.current;
    if (pending && pending.text !== sources[pending.index]) {
      version.current++;
      pendingCopy.current = undefined;
      setStatus(undefined);
    }
  });
  let group = owner ? groups.get(owner) : undefined;
  if (owner && !group) {
    group = {members: new Set(), index: -1};
    groups.set(owner, group);
  }
  const pending = useRef(0);
  const {header, toggle} = useDisclosureAction(raw.get(pending.current) === sources[pending.current], () => {
    const index = pending.current;
    setRaw(previous => {
      const next = new Map(previous);
      if (next.get(index) === sources[index]) next.delete(index);
      else next.set(index, sources[index]!);
      return next;
    });
  });
  const target = useRef<Target>({node: header, activate: () => {}, focus: setSelected, copy: () => {}}).current;
  const selectedSource = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (selected >= 0 && group?.current === target && selectedSource.current !== sources[selected]) {
      // Reused list slots or a stream reset cannot retarget an old Enter.
      focus(group);
    }
  });
  const close = () => {
    if (group?.current === target) focus(group);
    else setSelected(-1);
  };
  const copy = async (index: number) => {
    const current = ++version.current;
    try {
      if (!write || sources[index] === undefined) throw new Error("No terminal writer");
      const text = sources[index]!;
      pendingCopy.current = {index, text};
      const transfer = clipboardTransfer(text);
      const payload = await transfer.sequence;
      if (current !== version.current) return;
      if (code) {
        write(payload);
        setStatus({en: "Copy requested", zh: "已请求复制", error: false});
        return;
      }
      // The native clipboard utility confirms its own write. OSC 52 alone
      // only confirms that the request was sent to the terminal.
      const copied = await transfer.native;
      if (current !== version.current) return;
      // A second clipboard write may race a user's next copy. Retain OSC 52
      // for remote sessions and terminals without a working native helper.
      if (!copied) write(payload);
      feedback?.(t(copied ? {en:"Formula copied", zh:"公式已复制"} : {en:"Formula copy requested", zh:"已请求复制公式"}),
        {tone: copied ? "success" : "info"});
    } catch {
      if (current !== version.current) return;
      if (code) setStatus({en: "Copy failed", zh: "复制失败", error: true});
      else feedback?.(t({en:"Failed to copy formula", zh:"公式复制失败"}), {tone:"error"});
    }
  };
  const select = (index: number) => {
    if (group) focus(group, target, index);
    else setSelected(index);
  };
  const activate = (index: number) => {
    select(index);
    if (code) {
      void copy(index);
      return;
    }
    pending.current = index;
    toggle();
  };
  // Switching representation can move the second click outside of the
  // original hit area. Wait out Ink's own double-click window before toggling.
  const formulaClick = (index: number, count: 1 | 2) => {
    const source = sources[index];
    if (source === undefined) return;
    const first = gesture.current;
    group?.gesture?.cancel();
    first?.cancel();
    if (count === 2) {
      if (first?.index === index && first.source === source) {
        if (group) focus(group);
        else close();
        void copy(index);
      }
      return;
    }
    const timer = setTimeout(() => {
      action.cancel();
      if (visibleIndices(target).includes(index)) target.activate(index);
    }, MULTI_CLICK_TIMEOUT_MS);
    const action: Gesture = {
      index, source,
      cancel() {
        clearTimeout(timer);
        if (gesture.current === action) gesture.current = undefined;
        if (group?.gesture === action) group.gesture = undefined;
      },
    };
    gesture.current = action;
    if (group) group.gesture = action;
  };
  useLayoutEffect(() => {
    Object.assign(target, {
      activate,
      copy,
      shift,
      focus: (index: number) => {
        selectedSource.current = sources[index];
        setSelected(index);
      },
    });
  });
  useLayoutEffect(
    () => () => {
      gesture.current?.cancel();
      version.current++;
    },
    [],
  );
  useLayoutEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(undefined), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  return {
    header,
    selected,
    formulaClick,
    activate,
    select,
    close,
    status,
    copy,
    owner,
    expanded: (i: number) => sources[i] !== undefined && raw.get(i) === sources[i],
    keys: (hits?: HitRows) =>
      group && sources.length ? <ReaderKeys target={target} group={group} hits={hits} /> : null,
  };
}
