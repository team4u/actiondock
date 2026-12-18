import { Children, Fragment, isValidElement, useEffect, useId, useRef, useState, type AriaRole, type HTMLAttributes, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useUiTranslator } from './ui-locale-context.js'
import { HelmxIcon, type HelmxIconName } from './icons.js'
import { useScreenHost, useScreenTopbarNavigation, useScreenTopbarTrailing, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate } from './screen-host.js'
import type { StatusLightTone } from './primitives/status-light-model.js'
import { uiCopy } from './ui-copy.js'
import { EmptyState, LoadingState } from './primitives/FeedbackPrimitives.js'
import { Popover, PopoverContent, PopoverTrigger } from './primitives/Popover.js'
import { useIsomorphicLayoutEffect } from './use-isomorphic-layout-effect.js'
import { useUiScopeId } from './ui-scope-context.js'
import { usePersistedState } from './ui-state-context.js'
import type { UiStateTier } from './ui-state-model.js'
import { ScreenToolbarContext } from './primitives/primitive-helpers.js'
import { joinClass } from './join-class.js'
import { hasRenderable } from './has-renderable.js'

const parseBooleanState = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined)

const isSameScreenTabMeta = (a: ScreenTabMetaUpdate, b: ScreenTabMetaUpdate): boolean =>
  a.title === b.title &&
  a.icon === b.icon &&
  a.tooltip === b.tooltip &&
  a.dirty === b.dirty &&
  a.statusTone === b.statusTone &&
  a.statusLabel === b.statusLabel

export interface ScreenFrameProps {
  className?: string
  dataView?: string
  icon?: string | ReactNode
  title?: ReactNode
  titleSlot?: ReactNode
  titleHidden?: boolean
  subtitle?: ReactNode
  actions?: ReactNode
  topbarEnd?: ReactNode
  topbarTrailing?: ReactNode
  topbar?: ReactNode
  toolbar?: ReactNode
  bodyId?: string
  bodyRole?: AriaRole
  overlays?: ReactNode
  children?: ReactNode
}

export function ScreenFrame({
  className, dataView, icon, title, titleSlot, titleHidden, subtitle, actions,
  topbarEnd, topbarTrailing, topbar, toolbar, bodyId, bodyRole, overlays, children,
}: ScreenFrameProps): ReactNode {
  const pluginScopeId = useUiScopeId()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const hostNavigation = useScreenTopbarNavigation()
  const resolvedTopbarTrailing = topbarTrailing === null
    ? (hostNavigation.trailing !== undefined ? hostNavigation.trailing : null)
    : topbarTrailing !== undefined
      ? topbarTrailing
      : (hostNavigation.trailing !== undefined ? hostNavigation.trailing : hostTopbarTrailing)
  const hasTopbarLeading = hasRenderable(hostNavigation.leading)
  const hasActions = hasRenderable(actions)
  const hasTopbarEnd = hasRenderable(topbarEnd)
  const hasTopbarTrailing = hasRenderable(resolvedTopbarTrailing)

  return (
    <div className={joinClass('helmx-pane', 'screen-pane', className)} data-view={dataView} data-plugin-id={pluginScopeId}>
      {hasRenderable(topbar) ? topbar : (
        <div className="pane-topbar">
          <div className="pane-title-group">
            {hasTopbarLeading && <span className="pane-topbar-nav-leading shrink-0">{hostNavigation.leading}</span>}
            {hasRenderable(icon) && (typeof icon === 'string' ? <HelmxIcon name={icon} size={14} /> : icon)}
            {!titleHidden && hasRenderable(title) && <span className="pane-title">{title}</span>}
            {titleSlot}
            {hasRenderable(subtitle) && <span className="screen-subtitle">{subtitle}</span>}
          </div>
          {(hasActions || hasTopbarEnd || hasTopbarTrailing) && (
            <div className="pane-actions">
              {actions}
              {topbarEnd}
              {hasTopbarTrailing && resolvedTopbarTrailing}
            </div>
          )}
        </div>
      )}
      {hasRenderable(toolbar) ? toolbar : null}
      <div id={bodyId} role={bodyRole} className="screen-host-body" data-screen-host="true">{children}</div>
      {hasRenderable(overlays) ? overlays : null}
    </div>
  )
}

export type ScreenLayout = 'contained' | 'full-bleed'

export interface ScreenProps {
  className?: string
  contentClassName?: string
  layout?: ScreenLayout
  topbar?: boolean | ReactNode
  icon?: string | ReactNode
  header?: ReactNode
  title?: ReactNode
  titlePopover?: ReactNode
  titlePopoverOpen?: boolean
  onTitlePopoverOpenChange?: (open: boolean) => void
  /**
   * Leading content that replaces the host topbar's frame title and icon (hosted mode only), e.g.
   * the screen's own navigation controls. The tab label keeps following `tabTitle`. Screens that
   * also render under merged host navigation should omit it there and surface the same entries
   * from their own menu instead.
   */
  headerLeading?: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  topbarEnd?: ReactNode
  toolbar?: ReactNode
  banner?: ReactNode
  sidebar?: ReactNode
  sidebarTitle?: string
  tabTitle?: string
  tabIcon?: HelmxIconName
  tabTooltip?: string
  tabDirty?: boolean
  tabStatusTone?: StatusLightTone | null
  tabStatusLabel?: string
  onBeforeTabClose?: ScreenBeforeTabCloseHandler
  overlays?: ReactNode
  dataView?: string
  bodyId?: string
  bodyRole?: AriaRole
  children?: ReactNode
}

function ScreenTitlePopoverTrigger({
  label, content, open, onOpenChange,
}: { label: ReactNode; content: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void }): ReactNode {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="pane-title pane-title-btn"
          title={typeof label === 'string' && label.trim() !== '' ? label : undefined}
          data-testid="screen-title-popover-trigger"
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        portalled
        className="pane-title-popover"
        onCloseAutoFocus={(event) => {
          const active = document.activeElement
          if (active !== null && active !== document.body && active !== document.documentElement) event.preventDefault()
        }}
      >
        {content}
      </PopoverContent>
    </Popover>
  )
}

export function Screen(props: ScreenProps): ReactNode {
  const {
    className, contentClassName, layout = 'contained', topbar, icon, header, title, headerLeading,
    titlePopover, titlePopoverOpen, onTitlePopoverOpenChange, subtitle, actions, topbarEnd,
    toolbar, banner, sidebar, sidebarTitle, tabTitle, tabIcon, tabTooltip, tabDirty,
    tabStatusTone, tabStatusLabel, onBeforeTabClose, overlays, dataView, bodyId, bodyRole, children,
  } = props
  const pluginScopeId = useUiScopeId()
  const {
    hosted, active, headerTitleSlot, headerTitle, onHeaderTitleClaimChange,
    headerActionsSlot, toolbarSlot, sidebarSlot, sidebarPluginId,
    onSidebarClaimChange, onTabMetaChange, setBeforeTabClose,
  } = useScreenHost()

  const hostNavigation = useScreenTopbarNavigation()
  const hasToolbar = hasRenderable(toolbar)
  const hasBanner = hasRenderable(banner)
  const hasSidebar = hasRenderable(sidebar)
  const hasOverlays = hasRenderable(overlays)
  const hasTitlePopover = hasRenderable(titlePopover)
  const topbarMode = topbar !== undefined && topbar !== false
  const isHostActive = active !== false
  const titlePopoverInHostSlot = !topbarMode && hosted && isHostActive && headerTitleSlot != null && hasTitlePopover
  const headerLeadingInHostSlot = !topbarMode && hosted && isHostActive && headerTitleSlot != null && hasRenderable(headerLeading)
  const titleSlotClaimed = titlePopoverInHostSlot || headerLeadingInHostSlot
  const sidebarInHostSlot = !topbarMode && hosted && isHostActive && sidebarSlot != null && hasSidebar
  const resolvedSidebarLabel = sidebarTitle ?? (typeof title === 'string' ? title : undefined)

  useIsomorphicLayoutEffect(() => {
    if (topbarMode || !hosted || onHeaderTitleClaimChange === undefined) return
    if (titleSlotClaimed) onHeaderTitleClaimChange(true, headerLeadingInHostSlot ? { hideIcon: true } : undefined)
    return () => { onHeaderTitleClaimChange(false) }
  }, [topbarMode, hosted, onHeaderTitleClaimChange, titleSlotClaimed, headerLeadingInHostSlot])

  useEffect(() => {
    if (topbarMode || !hosted || onSidebarClaimChange === undefined) return
    if (!isHostActive) {
      onSidebarClaimChange(false)
      return
    }
    onSidebarClaimChange(hasSidebar, hasSidebar ? resolvedSidebarLabel : undefined)
    return () => { onSidebarClaimChange(false) }
  }, [topbarMode, hosted, isHostActive, onSidebarClaimChange, hasSidebar, resolvedSidebarLabel])

  const tabMetaRef = useRef({
    pushed: false,
    last: null as ScreenTabMetaUpdate | null,
    lastSink: undefined as ((meta: ScreenTabMetaUpdate) => void) | undefined,
    sink: onTabMetaChange,
    pending: null as ScreenTabMetaUpdate | null,
    scheduled: false,
  })
  tabMetaRef.current.sink = onTabMetaChange

  const hasAnyTabMeta =
    tabTitle !== undefined || tabIcon !== undefined || tabTooltip !== undefined ||
    tabDirty !== undefined || tabStatusTone !== undefined || tabStatusLabel !== undefined
  const nextTabMeta: ScreenTabMetaUpdate = {
    title: tabTitle,
    icon: tabIcon,
    tooltip: tabTooltip,
    dirty: tabDirty,
    ...(tabStatusTone !== undefined ? { statusTone: tabStatusTone } : {}),
    ...(tabStatusLabel !== undefined ? { statusLabel: tabStatusLabel } : {}),
  }

  // Coalesce hidden-tab `<Activity mode="hidden">` metadata diffs via post-render microtask.
  if (
    !topbarMode && hosted && !isHostActive && onTabMetaChange !== undefined &&
    typeof document !== 'undefined' && typeof queueMicrotask === 'function' &&
    (hasAnyTabMeta || tabMetaRef.current.pushed) &&
    (tabMetaRef.current.last === null || !isSameScreenTabMeta(tabMetaRef.current.last, nextTabMeta))
  ) {
    tabMetaRef.current.pending = nextTabMeta
    if (!tabMetaRef.current.scheduled) {
      tabMetaRef.current.scheduled = true
      queueMicrotask(() => {
        const st = tabMetaRef.current
        st.scheduled = false
        const pending = st.pending
        st.pending = null
        if (pending === null || st.sink === undefined) return
        if (st.last !== null && isSameScreenTabMeta(st.last, pending)) return
        st.pushed = true
        st.last = pending
        st.lastSink = st.sink
        st.sink(pending)
      })
    }
  }

  useEffect(() => {
    if (topbarMode || !hosted || onTabMetaChange === undefined) return
    const st = tabMetaRef.current
    st.pending = null
    if (!hasAnyTabMeta && !st.pushed) return
    if (st.last !== null && st.lastSink === onTabMetaChange && isSameScreenTabMeta(st.last, nextTabMeta)) return
    st.pushed = true
    st.last = nextTabMeta
    st.lastSink = onTabMetaChange
    onTabMetaChange(nextTabMeta)
  }, [topbarMode, hosted, onTabMetaChange, tabTitle, tabIcon, tabTooltip, tabDirty, tabStatusTone, tabStatusLabel])

  const beforeTabCloseRef = useRef<ScreenBeforeTabCloseHandler | undefined>(onBeforeTabClose)
  beforeTabCloseRef.current = onBeforeTabClose
  const registeredBeforeCloseRef = useRef(false)
  const hasBeforeTabClose = onBeforeTabClose !== undefined

  useEffect(() => {
    if (topbarMode || !hosted || setBeforeTabClose === undefined) return
    if (hasBeforeTabClose) {
      registeredBeforeCloseRef.current = true
      setBeforeTabClose(() => beforeTabCloseRef.current?.() ?? true)
    } else if (registeredBeforeCloseRef.current) {
      registeredBeforeCloseRef.current = false
      setBeforeTabClose(null)
    }
  }, [topbarMode, hosted, setBeforeTabClose, hasBeforeTabClose])

  const toolbarInHostSlot = hosted && toolbarSlot != null && hasToolbar
  const toolbarBar = hasToolbar ? (
    <div
      className={joinClass('screen-toolbar-bar', !topbarMode && !toolbarInHostSlot ? 'screen-toolbar-bar-inline' : undefined)}
      data-screen-layout={layout}
      data-plugin-id={pluginScopeId}
    >
      {toolbar}
    </div>
  ) : null

  if (topbarMode) {
    const useTopbarTitlePopover = topbar === true && hasTitlePopover && hasRenderable(title)
    return (
      <ScreenFrame
        className={className}
        dataView={dataView}
        topbar={topbar !== true ? topbar : undefined}
        icon={icon}
        title={title}
        titleHidden={useTopbarTitlePopover}
        titleSlot={
          useTopbarTitlePopover ? (
            <ScreenTitlePopoverTrigger label={title} content={titlePopover} open={titlePopoverOpen} onOpenChange={onTitlePopoverOpenChange} />
          ) : undefined
        }
        subtitle={subtitle}
        actions={actions}
        topbarEnd={topbarEnd}
        toolbar={toolbarBar}
        bodyId={bodyId}
        bodyRole={bodyRole}
        overlays={overlays}
      >
        <div className={joinClass('screen-container', contentClassName)} data-screen-layout={layout} data-plugin-id={pluginScopeId}>
          {hasBanner && <div className="screen-banner">{banner}</div>}
          {children}
        </div>
      </ScreenFrame>
    )
  }

  const hasCustomHeader = hasRenderable(header)
  const showTitle = !hosted && hasRenderable(title)
  const showSubtitle = hasRenderable(subtitle)
  const showActions = !hasCustomHeader && hasRenderable(actions)
  const actionsInHostTopbar = hosted && headerActionsSlot != null && showActions
  const hasHeader = hasCustomHeader || showTitle || showSubtitle || (showActions && !actionsInHostTopbar)
  const actionsCluster = showActions ? <div className="stack-row" data-plugin-id={pluginScopeId}>{actions}</div> : null
  const hostedTitleLabel = headerTitle ?? (typeof tabTitle === 'string' && tabTitle.trim() !== '' ? tabTitle : title)

  return (
    <div className={joinClass('screen-container', className)} data-screen-layout={layout} data-view={dataView} data-plugin-id={pluginScopeId}>
      {hasHeader && (hasCustomHeader ? header : (
        <div className="screen-header">
          {hostNavigation.leading !== undefined && <span className="pane-topbar-nav-leading shrink-0">{hostNavigation.leading}</span>}
          <div className="screen-heading">
            {showTitle && (hasTitlePopover ? (
              <ScreenTitlePopoverTrigger label={title} content={titlePopover} open={titlePopoverOpen} onOpenChange={onTitlePopoverOpenChange} />
            ) : <div className="screen-title">{title}</div>)}
            {showSubtitle && <span className="screen-subtitle">{subtitle}</span>}
          </div>
          {!actionsInHostTopbar && hostNavigation.trailing !== undefined ? (
            <div className="stack-row" data-plugin-id={pluginScopeId}>
              {actionsCluster}
              {hostNavigation.trailing}
            </div>
          ) : (!actionsInHostTopbar ? actionsCluster : null)}
        </div>
      ))}
      {titlePopoverInHostSlot && headerTitleSlot
        ? createPortal(
            <ScreenTitlePopoverTrigger label={hostedTitleLabel} content={titlePopover} open={titlePopoverOpen} onOpenChange={onTitlePopoverOpenChange} />,
            headerTitleSlot,
          )
        : null}
      {headerLeadingInHostSlot && headerTitleSlot
        ? createPortal(<span className="pane-header-leading" data-plugin-id={pluginScopeId}>{headerLeading}</span>, headerTitleSlot)
        : null}
      {actionsInHostTopbar && headerActionsSlot ? createPortal(actionsCluster, headerActionsSlot) : null}
      {toolbarInHostSlot && toolbarSlot ? createPortal(toolbarBar, toolbarSlot) : toolbarBar}
      {sidebarInHostSlot && sidebarSlot
        ? createPortal(<div className="helmx-screen-sidebar-portal" data-plugin-id={sidebarPluginId ?? pluginScopeId}>{sidebar}</div>, sidebarSlot)
        : null}
      {hasBanner && <div className="screen-banner">{banner}</div>}
      {children}
      {hasOverlays ? overlays : null}
    </div>
  )
}

export interface ScreenSectionProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title?: ReactNode
  titleExtra?: ReactNode
  leading?: ReactNode
  count?: ReactNode
  collapsible?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  persistKey?: string
  persistTier?: UiStateTier
  rule?: boolean
  headingId?: string
  titleClassName?: string
  toggleClassName?: string
  children?: ReactNode
}

export function ScreenSection({
  title, titleExtra, leading, count, collapsible = false, open, defaultOpen = true, onOpenChange,
  persistKey, persistTier, rule = false, headingId, className, titleClassName, toggleClassName, children, ...rest
}: ScreenSectionProps): ReactNode {
  const generatedId = useId()
  const resolvedHeadingId = headingId ?? generatedId
  const isControlled = open !== undefined
  const shouldPersist = collapsible && !isControlled && persistKey !== undefined && persistKey.length > 0
  const [localOpen, setLocalOpen] = useState(defaultOpen)
  const [persistedOpen, setPersistedOpen] = usePersistedState<boolean>(
    shouldPersist ? persistKey : '',
    defaultOpen,
    { tier: persistTier ?? 'local', enabled: shouldPersist, parse: parseBooleanState },
  )
  const isOpen = isControlled ? open : shouldPersist ? persistedOpen : localOpen

  const titleAndCount = (
    <>
      {leading}
      {hasRenderable(title) && <span className={joinClass('screen-section-title-text', titleClassName)}>{title}</span>}
      {hasRenderable(count) && <span className="screen-section-count tabular-nums">{count}</span>}
    </>
  )
  const trailing = (
    <>
      {hasRenderable(titleExtra) && <span className="screen-subtitle">{titleExtra}</span>}
      {rule && <span className="screen-section-rule" aria-hidden="true" />}
    </>
  )

  if (collapsible) {
    return (
      <section
        className={joinClass('screen-section', className)}
        aria-labelledby={resolvedHeadingId}
        data-collapsible="true"
        data-open={isOpen ? 'true' : 'false'}
        {...rest}
      >
        <div className="screen-section-head">
          <button
            type="button"
            id={resolvedHeadingId}
            className={joinClass('screen-section-toggle', toggleClassName)}
            aria-expanded={isOpen}
            onClick={() => {
              const next = !isOpen
              if (!isControlled) (shouldPersist ? setPersistedOpen : setLocalOpen)(next)
              onOpenChange?.(next)
            }}
          >
            <HelmxIcon name={isOpen ? 'chevron-down' : 'chevron-right'} size={13} className="screen-section-chevron" />
            {titleAndCount}
          </button>
          {trailing}
        </div>
        {isOpen && children}
      </section>
    )
  }

  const showStaticHeader = hasRenderable(leading) || hasRenderable(title) || hasRenderable(count) || hasRenderable(titleExtra) || rule
  return (
    <section
      className={joinClass('screen-section', className)}
      aria-labelledby={showStaticHeader && headingId !== undefined ? headingId : undefined}
      {...rest}
    >
      {showStaticHeader && <div className="screen-section-title" id={headingId}>{titleAndCount}{trailing}</div>}
      {children}
    </section>
  )
}

export interface ScreenToolbarProps {
  children?: ReactNode
  actions?: ReactNode
  label?: string
  className?: string
}

export function ScreenToolbar({ children, actions, label, className }: ScreenToolbarProps): ReactNode {
  return (
    <div role="toolbar" className={joinClass('screen-toolbar', className)} aria-label={label}>
      <ScreenToolbarContext.Provider value={true}>
        {children}
        {actions !== undefined && <div className="screen-toolbar-actions">{actions}</div>}
      </ScreenToolbarContext.Provider>
    </div>
  )
}

export interface DataTableProps {
  columns?: number
  loading?: boolean
  loadingLabel?: string
  empty?: boolean
  emptyLabel?: string
  label?: string
  className?: string
  children: ReactNode
}

function flattenElements(node: ReactNode): ReactElement[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return []
    return child.type === Fragment ? flattenElements((child.props as { children?: ReactNode }).children) : [child]
  })
}

function inferColSpan(columns: number | undefined, children: ReactNode): number {
  if (columns !== undefined && Number.isInteger(columns) && columns > 0) return columns
  const thead = flattenElements(children).find((c) => c.type === 'thead')
  const row = thead && flattenElements((thead.props as { children?: ReactNode }).children).find((c) => c.type === 'tr')
  if (!row) return 1
  const span = flattenElements((row.props as { children?: ReactNode }).children).reduce((total, cell) => {
    const cs = (cell.props as { colSpan?: unknown }).colSpan
    return total + (typeof cs === 'number' && Number.isInteger(cs) && cs > 0 ? cs : 1)
  }, 0)
  return span || 1
}

export function DataTable({ columns, loading = false, loadingLabel, empty = false, emptyLabel, label, className, children }: DataTableProps): ReactNode {
  const t = useUiTranslator()
  const colSpan = inferColSpan(columns, children)
  return (
    <div className="helmx-table-wrap" role="region" tabIndex={0} aria-label={label}>
      <table className={joinClass('helmx-table', className)} aria-label={label}>
        {loading ? (
          <tbody><tr><td colSpan={colSpan}><LoadingState label={loadingLabel ?? t(uiCopy.loading)} /></td></tr></tbody>
        ) : empty ? (
          <tbody><tr><td colSpan={colSpan} className="table-empty"><EmptyState compact title={emptyLabel ?? t(uiCopy.noData)} /></td></tr></tbody>
        ) : children}
      </table>
    </div>
  )
}

export interface KvGridProps {
  items: ReadonlyArray<{ key: ReactNode; value: ReactNode }>
  className?: string
}

export function KvGrid({ items, className }: KvGridProps): ReactNode {
  return (
    <div className={joinClass('kv-grid', className)}>
      {items.map((item, index) => (
        <Fragment key={index}>
          <div className="kv-key">{item.key}</div>
          <div className="kv-val">{item.value}</div>
        </Fragment>
      ))}
    </div>
  )
}
