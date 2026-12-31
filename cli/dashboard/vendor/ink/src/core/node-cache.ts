import type { DOMElement } from './dom.js'
import type { Rectangle } from './layout/geometry.js'

/**
 * Cached layout bounds for each rendered node (used for blit + clearing).
 * `top` is the parent-relative row. For a ScrollBox's content wrapper it
 * includes the painted scroll offset. Clean children use it for culling
 * without reading Yoga again.
 */
export type CachedLayout = {
  x: number
  y: number
  width: number
  height: number
  top?: number
}

export const nodeCache = new WeakMap<DOMElement, CachedLayout>()

/** A scroll blit can move pixels without repainting the corresponding nodes.
 * Project their cached local rows from the current painted parent without
 * modifying the previous positions used by the renderer's damage tracking. */
export function placedLayout(node: DOMElement, parent: CachedLayout | undefined): CachedLayout | undefined {
  const cached = nodeCache.get(node)
  if (!parent || cached?.top === undefined) return cached
  const top = parent.y + cached.top
  const y = node.style.position === 'absolute' ? Math.max(0, top) : top
  return y === cached.y ? cached : {...cached, y}
}

export function paintedLayout(node: DOMElement): CachedLayout | undefined {
  return placedLayout(node, node.parentNode ? paintedLayout(node.parentNode) : undefined)
}

/** Rects of removed children that need clearing on next render */
export const pendingClears = new WeakMap<DOMElement, Rectangle[]>()

/**
 * Set when a pendingClear is added for an absolute-positioned node.
 * Signals renderer to disable blit for the next frame: the removed node
 * may have painted over non-siblings (e.g. an overlay over a ScrollBox
 * earlier in tree order), so their blits from prevScreen would restore
 * the overlay's pixels. Normal-flow removals are already handled by
 * hasRemovedChild at the parent level; only absolute positioning paints
 * cross-subtree. Reset at the start of each render.
 */
let absoluteNodeRemoved = false

export function addPendingClear(
  parent: DOMElement,
  rect: Rectangle,
  isAbsolute: boolean,
): void {
  const existing = pendingClears.get(parent)
  if (existing) {
    existing.push(rect)
  } else {
    pendingClears.set(parent, [rect])
  }
  if (isAbsolute) {
    absoluteNodeRemoved = true
  }
}

export function consumeAbsoluteRemovedFlag(): boolean {
  const had = absoluteNodeRemoved
  absoluteNodeRemoved = false
  return had
}
