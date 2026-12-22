import { autoUpdate } from '@floating-ui/dom'
import { createContext, useContext, useState, type RefCallback } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'

export interface WindowControlsArea {
  left: number
  top: number
  right: number
  bottom: number
}

export const WindowControlsAreaContext = createContext<WindowControlsArea | null>(null)

export function useWindowControlsBottom(): number {
  return useContext(WindowControlsAreaContext)?.bottom ?? 0
}

type CollisionPadding = number | Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>

export function useWindowCollisionPadding(padding?: CollisionPadding): CollisionPadding | undefined {
  const top = useWindowControlsBottom()
  if (top === 0) return padding
  if (typeof padding === 'number') return { top: top + padding, right: padding, bottom: padding, left: padding }
  return { ...padding, top: top + (padding?.top ?? 0) }
}

const MIN_HEADER_CONTENT_WIDTH = 144

/** Register a titlebar-sized region. Vertical rails keep their controls below the system buttons. */
export function useWindowHeader<T extends HTMLElement = HTMLDivElement>(vertical = false): RefCallback<T> {
  const area = useContext(WindowControlsAreaContext)
  const [header, setHeader] = useState<T | null>(null)

  useIsomorphicLayoutEffect(() => {
    if (area === null || header === null) return
    const win = header.ownerDocument.defaultView
    if (win === null) return
    const sync = () => {
      const rect = header.getBoundingClientRect()
      if (rect.width === 0 || rect.top >= area.bottom || rect.bottom <= area.top) {
        header.removeAttribute('data-window-header')
        return
      }
      const left = Math.ceil(Math.max(0, area.left - rect.left))
      const right = Math.ceil(Math.max(0, rect.right - area.right))
      if (left + right === 0) {
        if (vertical) header.removeAttribute('data-window-header')
        else header.dataset['windowHeader'] = 'drag'
        return
      }
      const band = Math.ceil(area.bottom - rect.top)
      const below = vertical || rect.width - left - right < Math.min(rect.width, MIN_HEADER_CONTENT_WIDTH)
      header.style.setProperty('--helmx-window-header-left', `${left}px`)
      header.style.setProperty('--helmx-window-header-right', `${right}px`)
      header.style.setProperty('--helmx-window-header-band', `${band}px`)
      header.dataset['windowHeader'] = below ? 'below' : 'inline'
    }
    const stop = autoUpdate(header, null, sync)
    return () => {
      stop()
      header.removeAttribute('data-window-header')
      header.style.removeProperty('--helmx-window-header-left')
      header.style.removeProperty('--helmx-window-header-right')
      header.style.removeProperty('--helmx-window-header-band')
    }
  }, [area, header, vertical])

  return setHeader
}
