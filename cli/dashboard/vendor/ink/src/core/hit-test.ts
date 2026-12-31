import type { DOMElement } from './dom.js'
import { ClickEvent } from './events/click-event.js'
import type { EventHandlerProps } from './events/event-handlers.js'
import { MouseActionEvent } from './events/mouse-action-event.js'
import { paintedLayout, placedLayout, type CachedLayout } from './node-cache.js'

/**
 * Find the deepest DOM element whose rendered rect contains (col, row).
 *
 * Projects cached layout against the painted scroll position, including
 * rows retained by blits. Later siblings paint on top and win. Nodes
 * without painted layout are skipped together with their subtrees.
 *
 * Returns the hit node even if it has no onClick — dispatchClick walks up
 * via parentNode to find handlers.
 */
export function hitTest(
  node: DOMElement,
  col: number,
  row: number,
): DOMElement | null {
  return hitTestAt(node, col, row, node.parentNode ? paintedLayout(node.parentNode) : undefined)
}

function hitTestAt(node: DOMElement, col: number, row: number, parent: CachedLayout | undefined): DOMElement | null {
  const rect = placedLayout(node, parent)
  if (!rect) return null
  if (
    col < rect.x ||
    col >= rect.x + rect.width ||
    row < rect.y ||
    row >= rect.y + rect.height
  ) {
    return null
  }
  // Later siblings paint on top; reversed traversal returns topmost hit.
  for (let i = node.childNodes.length - 1; i >= 0; i--) {
    const child = node.childNodes[i]!
    if (child.nodeName === '#text') continue
    const hit = hitTestAt(child, col, row, rect)
    if (hit) return hit
  }
  return node
}

/** The closest enabled action owns both pointer feedback and a click gesture. */
export function actionOwner(target: DOMElement | null, includeTextActions = false): DOMElement | null {
  while (target) {
    const mode = target.attributes.clickMode
    if ((mode === 'action' || includeTextActions && mode === 'text-action') && target._eventHandlers?.onClick) return target
    target = target.parentNode ?? null
  }
  return null
}

/** Ordinary text remains selectable around small targets such as inline math.
 * Identify both the mounted owner and the item within its painted rows. */
function actionAt(target: DOMElement | null, col: number, row: number) {
  while (target) {
    const handlers = target._eventHandlers
    if (handlers?.onClick) {
      if (handlers.onActionAt) {
        const rect = paintedLayout(target)
        const index = rect && handlers.onActionAt(col - rect.x, row - rect.y)
        if (index !== undefined) return {owner: target, index}
      } else if (target.attributes.clickMode === 'action') return {owner: target, index: undefined}
    }
    target = target.parentNode ?? null
  }
  return undefined
}

/** Bind a press to its real action owner. A release never activates a
 * replacement row that moved under the pointer during asynchronous layout. */
export function captureActionAt(root: DOMElement, col: number, row: number, isBlank: (col: number, row: number) => boolean) {
  const hit = actionAt(hitTest(root, col, row), col, row);
  if (!hit) return undefined;
  return {...hit, dispatch(x: number, y: number, count: 1 | 2): boolean {
    const release = actionAt(hitTest(root, x, y), x, y);
    if (release?.owner !== hit.owner || release.index !== hit.index) return false;
    return dispatchClick(root, x, y, isBlank(x, y), count);
  }};
}
export type CapturedAction = NonNullable<ReturnType<typeof captureActionAt>>

/** Bubble a click from the deepest painted node after applying click-to-focus. */
export function dispatchClick(
  root: DOMElement,
  col: number,
  row: number,
  cellIsBlank = false,
  clickCount: 1 | 2 = 1,
): boolean {
  let target: DOMElement | undefined = hitTest(root, col, row) ?? undefined
  if (!target) return false

  // Click-to-focus: find the closest focusable ancestor and focus it.
  // root is always ink-root, which owns the FocusManager.
  if (root.focusManager) {
    let focusTarget: DOMElement | undefined = target
    while (focusTarget) {
      if (typeof focusTarget.attributes['tabIndex'] === 'number') {
        root.focusManager.handleClickFocus(focusTarget)
        break
      }
      focusTarget = focusTarget.parentNode
    }
  }
  const event = new ClickEvent(col, row, cellIsBlank, clickCount, target.nodeName === 'ink-text')
  let handled = false
  while (target) {
    const handler = target._eventHandlers?.onClick as
      | ((event: ClickEvent) => void)
      | undefined
    if (handler) {
      handled = true
      const rect = paintedLayout(target)
      if (rect) {
        event.localCol = col - rect.x
        event.localRow = row - rect.y
      }
      handler(event)
      if (event.didStopImmediatePropagation()) return true
    }
    target = target.parentNode
  }
  return handled
}

/**
 * Fire onMouseEnter/onMouseLeave as the pointer moves. Like DOM
 * mouseenter/mouseleave: does NOT bubble — moving between children does
 * not re-fire on the parent. Walks up from the hit node collecting every
 * ancestor with a hover handler; diffs against the previous hovered set;
 * fires leave on the nodes exited, enter on the nodes entered.
 *
 * Mutates `hovered` in place so the caller (App instance) can hold it
 * across calls. Clears the set when the hit is null (cursor moved into a
 * non-rendered gap or off the root rect).
 */
export function dispatchHover(
  target: DOMElement | null,
  hovered: Set<DOMElement>,
): void {
  const next = new Set<DOMElement>()
  let node = target
  while (node) {
    const h = node._eventHandlers as EventHandlerProps | undefined
    if (h?.onMouseEnter || h?.onMouseLeave) next.add(node)
    node = node.parentNode ?? null
  }
  for (const old of hovered) {
    if (!next.has(old)) {
      hovered.delete(old)
      // Skip handlers on detached nodes (removed between mouse events)
      if (old.parentNode) {
        ;(old._eventHandlers as EventHandlerProps | undefined)?.onMouseLeave?.()
      }
    }
  }
  for (const n of next) {
    if (!hovered.has(n)) {
      hovered.add(n)
      ;(n._eventHandlers as EventHandlerProps | undefined)?.onMouseEnter?.()
    }
  }
}

export function dispatchMouseAction(
  root: DOMElement,
  col: number,
  row: number,
  button: number,
  type: 'mousedown' | 'mouseup' | 'mousedrag',
  targetOverride?: DOMElement,
): DOMElement | null {
  let target: DOMElement | undefined =
    targetOverride ?? hitTest(root, col, row) ?? undefined
  if (!target) return null

  const propName =
    type === 'mousedown'
      ? 'onMouseDown'
      : type === 'mouseup'
        ? 'onMouseUp'
        : 'onMouseDrag'

  const event = new MouseActionEvent(type, col, row, button)
  let handledBy: DOMElement | null = null

  while (target) {
    const handler = target._eventHandlers?.[propName] as
      | ((event: MouseActionEvent) => void)
      | undefined
    if (handler) {
      handledBy ??= target
      event.prepareForTarget(target)
      const rect = paintedLayout(target)
      if (rect) {
        event.localCol = col - rect.x
        event.localRow = row - rect.y
      }
      handler(event)
      if (event.didStopImmediatePropagation()) {
        return handledBy
      }
    }
    target = target.parentNode as DOMElement | undefined
  }

  return handledBy
}
