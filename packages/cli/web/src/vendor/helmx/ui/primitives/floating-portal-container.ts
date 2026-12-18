import { createContext, useContext } from 'react'

export const FloatingPortalContainerContext = createContext<HTMLElement | null>(null)

export function useFloatingPortalContainer(container?: Element | DocumentFragment | null): Element | DocumentFragment | undefined {
  const scopedContainer = useContext(FloatingPortalContainerContext)
  return container ?? scopedContainer ?? undefined
}
