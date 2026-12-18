import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { HelmxIconName } from './icons.js'
import type { StatusLightTone } from './primitives/status-light-model.js'

export interface ScreenTabMetaUpdate {
  readonly title?: string
  readonly icon?: HelmxIconName
  readonly tooltip?: string
  readonly dirty?: boolean
  readonly statusTone?: StatusLightTone | null
  readonly statusLabel?: string
}

export type ScreenBeforeTabCloseHandler = () => boolean | Promise<boolean>

export interface ScreenHostState {
  readonly hosted: boolean
  readonly headerTitleSlot?: HTMLElement | null
  readonly headerTitle?: string
  /** `hideIcon` asks the host to drop the frame icon while the screen owns the title area. */
  readonly onHeaderTitleClaimChange?: (claimed: boolean, options?: { hideIcon?: boolean }) => void
  readonly headerActionsSlot?: HTMLElement | null
  readonly toolbarSlot?: HTMLElement | null
  readonly sidebarSlot?: HTMLDivElement | null
  readonly sidebarPluginId?: string
  readonly onSidebarClaimChange?: (claimed: boolean, label?: string) => void
  readonly closeMobileSidebar?: () => void
  readonly multiDocHosted?: boolean
  readonly active?: boolean
  readonly onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
  readonly setBeforeTabClose?: (handler: ScreenBeforeTabCloseHandler | null) => void
  readonly onPinTab?: () => void
  readonly onCloseTab?: (options?: { force?: boolean }) => void
}

export interface ScreenSidebarHostedState {
  readonly hosted: boolean
  readonly closeMobileSidebar?: () => void
}

export interface ScreenTabHostState {
  readonly hosted: boolean
  /** Host navigation shares the screen topbar. Keep the title and move secondary actions to the menu. */
  readonly mergedNavigation: boolean
  readonly multiDocHosted: boolean
  readonly active: boolean
  readonly pinTab?: () => void
  readonly closeTab?: (options?: { force?: boolean }) => void
}

export const ScreenHostContext = createContext<ScreenHostState>(Object.freeze({ hosted: false }))
export const useScreenHost = (): ScreenHostState => useContext(ScreenHostContext)

export const ScreenTopbarTrailingContext = createContext<ReactNode>(null)
export const useScreenTopbarTrailing = (): ReactNode => useContext(ScreenTopbarTrailingContext)

export interface ScreenTopbarNavigationState {
  /** Explicit: the host merged its stage navigation into this frame's topbar (compact overlay). */
  readonly merged?: boolean
  readonly leading?: ReactNode
  readonly trailing?: ReactNode
}

/** Host-injected navigation controls merged into the frame's own topbar (narrow right stage). */
export const ScreenTopbarNavigationContext = createContext<ScreenTopbarNavigationState>(Object.freeze({}))
export const useScreenTopbarNavigation = (): ScreenTopbarNavigationState => useContext(ScreenTopbarNavigationContext)

export function useScreenSidebarHosted(): ScreenSidebarHostedState {
  const { hosted, active, sidebarSlot, closeMobileSidebar } = useScreenHost()
  const sidebarHosted = hosted && active !== false && sidebarSlot != null
  return useMemo<ScreenSidebarHostedState>(
    () => (closeMobileSidebar !== undefined ? { hosted: sidebarHosted, closeMobileSidebar } : { hosted: sidebarHosted }),
    [sidebarHosted, closeMobileSidebar],
  )
}

export function useScreenTabHost(): ScreenTabHostState {
  const { hosted, multiDocHosted, active, onPinTab, onCloseTab } = useScreenHost()
  const mergedNavigation = useScreenTopbarNavigation().merged === true
  const isMultiDoc = hosted && multiDocHosted === true
  const isActive = active !== false
  return useMemo<ScreenTabHostState>(
    () => ({
      hosted, mergedNavigation, multiDocHosted: isMultiDoc,
      active: isActive,
      ...(onPinTab !== undefined ? { pinTab: onPinTab } : {}),
      ...(onCloseTab !== undefined ? { closeTab: onCloseTab } : {}),
    }),
    [hosted, mergedNavigation, isMultiDoc, isActive, onPinTab, onCloseTab],
  )
}
