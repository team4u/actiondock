import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent,
} from 'react'
import { IconButton } from './Button.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { FieldContext } from './field-context.js'
import { ModalShell } from './DialogFrame.js'
import { findFallbackFocusTarget, isElementVisiblyFocusable, isImeComposingEvent, OverlayLayerContext } from './primitive-helpers.js'
import {
  extractModalWindowTitleText,
  formatModalDockWidthCss,
  useModalWindowRegistry,
  useModalWindowSnapshot,
  type ModalWindowMode,
  type ModalWindowRestoreMode,
} from './modal-window-model.js'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  type DialogContentProps,
} from './Dialog.js'

export type ModalDialogSize = 'sm' | 'md' | 'lg' | 'fullscreen'

export interface ModalDialogProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  windowId?: string
  windowTitle?: string
  icon?: string | ReactNode
  titleExtra?: ReactNode
  meta?: ReactNode
  description?: ReactNode
  headerDetails?: ReactNode
  size?: ModalDialogSize
  /** Fill the viewport at widths up to 680px. */
  fullscreenOnMobile?: boolean
  dockable?: boolean
  /** Allow a dockable window to be parked beside the main stage. Defaults to true. */
  allowDock?: boolean
  allowMinimize?: boolean
  defaultWindowMode?: ModalWindowRestoreMode
  onWindowModeChange?: (mode: ModalWindowMode) => void
  flushBody?: boolean
  headerActions?: ReactNode
  toolbar?: ReactNode
  footer?: ReactNode
  closeDisabled?: boolean
  closeLabel?: string
  inline?: boolean
  closeWatcher?: boolean
  className?: string
  overlayClassName?: string
  bodyClassName?: string
  'aria-label'?: string
  initialFocus?: 'container' | 'first-field'
  onSubmit?: () => void
  onOpenAutoFocus?: DialogContentProps['onOpenAutoFocus']
  onCloseAutoFocus?: DialogContentProps['onCloseAutoFocus']
  onEscapeKeyDown?: DialogContentProps['onEscapeKeyDown']
  children: ReactNode
}

const SIZE_CLASS: Record<ModalDialogSize, string> = {
  sm: 'helmx-modal-sm',
  md: 'helmx-modal-md',
  lg: 'helmx-modal-lg',
  fullscreen: 'helmx-modal-fullscreen',
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  'summary',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

const FIRST_FIELD_SELECTOR = [
  'input:not([type="hidden"]):not([readonly])',
  'textarea:not([readonly])',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="checkbox"]',
].join(', ')

function listDialogFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false
    if (el.getAttribute('tabindex') === '-1' || el.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      for (let cur: HTMLElement | null = el; cur !== null && cur !== container; cur = cur.parentElement) {
        const s = window.getComputedStyle(cur)
        if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
      }
    }
    return true
  })
}

function findMinimizedRestoreButton(windowId: string): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]')).find(
      (btn) => btn.getAttribute('data-modal-restore-id') === windowId && btn.isConnected,
    ) ?? null
  )
}

function ModalDialogShell({
  props,
  closeLabel,
  windowControls,
  closeNode,
}: {
  props: ModalDialogProps
  closeLabel: string
  windowControls?: ReactNode
  closeNode?: ReactNode
}): ReactNode {
  const hasDescription = hasRenderable(props.description)
  return (
    <ModalShell
      title={<DialogTitle className="helmx-modal-title">{props.title}</DialogTitle>}
      icon={props.icon}
      titleExtra={props.titleExtra}
      meta={props.meta}
      description={hasDescription ? <DialogDescription className="helmx-modal-desc">{props.description}</DialogDescription> : undefined}
      headerDetails={props.headerDetails}
      headerActions={props.headerActions}
      windowControls={windowControls}
      toolbar={props.toolbar}
      close={
        closeNode ?? (
          <DialogClose asChild>
            <IconButton icon="x" size="sm" label={closeLabel} disabled={props.closeDisabled} />
          </DialogClose>
        )
      }
      flushBody={props.flushBody ?? false}
      bodyClassName={props.bodyClassName}
      footer={props.footer}
    >
      {props.children}
    </ModalShell>
  )
}

function modalContentProps(
  props: ModalDialogProps,
  sizeClass: string,
  contentRef: { current: HTMLDivElement | null },
  modalSurface = true,
): DialogContentProps {
  const { onSubmit } = props
  return {
    className: joinClass('helmx-modal', sizeClass, props.className),
    'aria-label': props['aria-label'],
    ...(hasRenderable(props.description) ? {} : { 'aria-describedby': undefined }),
    onOpenAutoFocus(event) {
      if (props.onOpenAutoFocus !== undefined) {
        props.onOpenAutoFocus(event)
        return
      }
      event.preventDefault()
      const content = contentRef.current
      if (!modalSurface || content === null) return
      const fields = props.initialFocus === 'first-field'
        ? content.querySelector(':scope > .helmx-modal-body')?.querySelectorAll<HTMLElement>(FIRST_FIELD_SELECTOR)
        : undefined
      const field = fields && Array.from(fields).find((element) => !element.matches(':disabled') && isElementVisiblyFocusable(element))
      ;(field ?? content).focus({ preventScroll: true })
    },
    onKeyDown: !modalSurface || onSubmit === undefined ? undefined : (event) => {
      if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey === event.metaKey || isImeComposingEvent(event)) return
      // Leave the shortcut to the innermost dialog, including portalled children.
      if (!(event.target instanceof Element) || event.target.closest('[role="dialog"], [role="alertdialog"]') !== event.currentTarget) return
      event.preventDefault()
      onSubmit()
    },
    onCloseAutoFocus: props.onCloseAutoFocus,
    onEscapeKeyDown(event) {
      if (!modalSurface || props.closeDisabled) event.preventDefault()
      else props.onEscapeKeyDown?.(event)
    },
  }
}

function modalBackdropClass(fullscreen: boolean, fullscreenOnMobile?: boolean, className?: string): string {
  return joinClass(
    'helmx-modal-backdrop',
    fullscreen ? 'helmx-modal-backdrop-fullscreen' : undefined,
    fullscreenOnMobile ? 'helmx-modal-backdrop-mobile-fullscreen' : undefined,
    className,
  )
}

function DockableFrameWrapper({
  mode,
  isEffectiveFullscreen,
  fullscreenOnMobile,
  dockWidthCss,
  overlayClassName,
  children,
}: {
  mode: ModalWindowMode
  isEffectiveFullscreen: boolean
  fullscreenOnMobile?: boolean
  dockWidthCss: string
  overlayClassName?: string
  children: ReactNode
}): ReactNode {
  const layer = useContext(OverlayLayerContext)
  const pluginScopeId = useUiScopeId()
  const isModalSurface = mode === 'modal' || mode === 'fullscreen'
  const isDocked = mode === 'docked'
  const isMinimized = mode === 'minimized'
  const wrapperClass = isMinimized
    ? 'helmx-modal-minimized-frame'
    : isDocked
      ? 'helmx-modal-dock-frame'
      : modalBackdropClass(isEffectiveFullscreen, fullscreenOnMobile, overlayClassName)
  const wrapperStyle: CSSProperties | undefined =
    isModalSurface && layer !== null
      ? ({ zIndex: layer.overlayZIndex, '--dialog-layer-z': layer.overlayZIndex } as CSSProperties)
      : isDocked
        ? ({ '--helmx-modal-dock-width': dockWidthCss } as CSSProperties)
        : undefined
  return (
    <div
      data-plugin-id={pluginScopeId}
      data-window-mode={mode}
      className={wrapperClass}
      style={wrapperStyle}
      hidden={isMinimized || undefined}
      aria-hidden={isMinimized ? 'true' : undefined}
      inert={isMinimized || undefined}
    >
      {children}
    </div>
  )
}

function DockableModalDialog(props: ModalDialogProps): ReactNode {
  const t = useUiTranslator()
  const generatedWindowId = useId()
  const windowId = props.windowId ?? generatedWindowId
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const scrollMapRef = useRef<Map<HTMLElement, { top: number; left: number }>>(new Map())
  const persistedRef = useRef<{ mode: ModalWindowMode; restoreMode: ModalWindowRestoreMode } | null>(null)
  const prevWindowIdRef = useRef(windowId)
  if (prevWindowIdRef.current !== windowId) {
    prevWindowIdRef.current = windowId
    persistedRef.current = null
  }
  const openRef = useRef(props.open)
  openRef.current = props.open
  const [insideRightStage, setInsideRightStage] = useState(false)

  const {
    open,
    onClose,
    title,
    windowTitle,
    icon,
    size = 'md',
    allowDock = true,
    allowMinimize = true,
    defaultWindowMode = 'modal',
    onWindowModeChange,
    closeDisabled = false,
    closeLabel = t(uiCopy.close),
    inline,
    closeWatcher,
    overlayClassName,
  } = props

  const [fallbackMode, setFallbackMode] = useState<ModalWindowMode>(defaultWindowMode)
  const resolvedTitleText = (windowTitle?.trim() || extractModalWindowTitleText(title)).trim()
  if (!open) persistedRef.current = null

  useIsomorphicLayoutEffect(() => {
    const inRightPane = Boolean(anchorRef.current?.closest('[data-helmx-panel="split"], .helmx-right-pane'))
    setInsideRightStage(inRightPane)
    if (!open) {
      scrollMapRef.current.clear()
      persistedRef.current = null
      registry?.unregister(windowId)
      return
    }
    if (registry === null) return
    const nonDock: ModalWindowRestoreMode = size === 'fullscreen' ? 'fullscreen' : 'modal'
    const saved = persistedRef.current
    const candMode: ModalWindowMode = saved?.mode ?? defaultWindowMode
    const candRestore: ModalWindowRestoreMode = saved?.restoreMode ?? (candMode === 'minimized' ? defaultWindowMode : candMode)
    registry.register(
      windowId,
      { title, titleText: resolvedTitleText, icon, closeDisabled, onClose, allowDock },
      inRightPane && candMode === 'docked' ? nonDock : candMode,
      inRightPane && candRestore === 'docked' ? nonDock : candRestore,
    )
    return () => {
      if (openRef.current) {
        const latest = registry.getEntry(windowId)
        if (latest !== undefined) persistedRef.current = { mode: latest.mode, restoreMode: latest.restoreMode }
      }
      registry.unregister(windowId)
    }
  }, [open, registry, windowId, defaultWindowMode, size])

  useIsomorphicLayoutEffect(() => {
    if (open && registry !== null) {
      registry.updateMeta(windowId, { title, titleText: resolvedTitleText, icon, closeDisabled, onClose, allowDock })
    }
  }, [open, registry, windowId, title, resolvedTitleText, icon, closeDisabled, onClose, allowDock])

  const registeredEntry = registry !== null ? snap.entries.find((e) => e.id === windowId) : undefined
  if (open && registeredEntry !== undefined) {
    persistedRef.current = { mode: registeredEntry.mode, restoreMode: registeredEntry.restoreMode }
  }
  const rawMode: ModalWindowMode =
    registry !== null ? (registeredEntry?.mode ?? persistedRef.current?.mode ?? defaultWindowMode) : fallbackMode
  const canDock = allowDock && registry !== null && snap.canDock && !insideRightStage
  const canMinimize = allowMinimize && registry !== null
  const effectiveMode: ModalWindowMode =
    rawMode === 'docked' && !canDock ? (size === 'fullscreen' ? 'fullscreen' : 'modal') : rawMode
  const isModalSurface = effectiveMode === 'modal' || effectiveMode === 'fullscreen'
  const isDocked = effectiveMode === 'docked'
  const isMinimized = effectiveMode === 'minimized'
  const isEffectiveFullscreen = !isDocked && !isMinimized && (effectiveMode === 'fullscreen' || size === 'fullscreen')

  const onWindowModeChangeRef = useRef(onWindowModeChange)
  onWindowModeChangeRef.current = onWindowModeChange
  const lastReportedModeRef = useRef<ModalWindowMode>(effectiveMode)
  useIsomorphicLayoutEffect(() => {
    if (open && lastReportedModeRef.current !== effectiveMode) {
      lastReportedModeRef.current = effectiveMode
      onWindowModeChangeRef.current?.(effectiveMode)
    }
  }, [open, effectiveMode])

  useIsomorphicLayoutEffect(() => {
    if (!open || isMinimized || !contentRef.current) return
    const container = contentRef.current
    for (const [el, pos] of scrollMapRef.current) {
      if (!container.contains(el)) {
        scrollMapRef.current.delete(el)
        continue
      }
      if (el.scrollTop !== pos.top) el.scrollTop = pos.top
      if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left
    }
  }, [open, effectiveMode, isMinimized])

  const prevMinimizedRef = useRef(isMinimized)
  const hadFocusInsideRef = useRef(false)
  useEffect(() => {
    const wasMinimized = prevMinimizedRef.current
    prevMinimizedRef.current = isMinimized
    if (!open) {
      hadFocusInsideRef.current = false
      return
    }
    if (!wasMinimized && isMinimized) {
      const active = typeof document !== 'undefined' ? document.activeElement : null
      const lostOrInside =
        hadFocusInsideRef.current ||
        active === null ||
        active === document.body ||
        active === document.documentElement ||
        (active instanceof Node && contentRef.current?.contains(active) === true)
      hadFocusInsideRef.current = false
      if (lostOrInside) {
        ;(findMinimizedRestoreButton(windowId) ?? findFallbackFocusTarget({ excludeRoot: contentRef.current }))?.focus({
          preventScroll: true,
        })
      }
    } else if (wasMinimized && !isMinimized) {
      contentRef.current?.focus({ preventScroll: true })
    }
  }, [open, isMinimized, windowId])

  const requestMode = (nextMode: ModalWindowMode): void => {
    if (nextMode === 'minimized' && typeof document !== 'undefined') {
      const active = document.activeElement
      hadFocusInsideRef.current = active instanceof Node && contentRef.current?.contains(active) === true
    }
    if (registry !== null) registry.setMode(windowId, nextMode)
    else setFallbackMode(nextMode)
  }

  const handleScrollCapture = (event: UIEvent<HTMLDivElement>): void => {
    if (!isMinimized && event.target instanceof HTMLElement) {
      scrollMapRef.current.set(event.target, { top: event.target.scrollTop, left: event.target.scrollLeft })
    }
  }

  const handleModalTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const container = contentRef.current
    if (!isModalSurface || event.key !== 'Tab' || !container) return
    const focusables = listDialogFocusables(container)
    if (focusables.length === 0) {
      event.preventDefault()
      container.focus()
      return
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const inside = active instanceof HTMLElement && container.contains(active)
    const edge = event.shiftKey ? focusables[0]! : focusables[focusables.length - 1]!
    const target = event.shiftKey ? focusables[focusables.length - 1]! : focusables[0]!
    if (!inside || active === edge || active === container) {
      event.preventDefault()
      target.focus()
    }
  }

  const blockOutside = (event: { detail: { originalEvent: Event }; preventDefault: () => void }) => {
    if (!isModalSurface || closeDisabled || (registry !== null && registry.isShelfPointerDown(event.detail.originalEvent))) {
      event.preventDefault()
    }
  }

  const showFullscreenToggle = size !== 'fullscreen'
  const windowControls =
    canMinimize || canDock || showFullscreenToggle ? (
      <span className="helmx-modal-window-controls">
        {canMinimize && (
          <IconButton icon="minus" size="sm" variant="ghost" label={t(uiCopy.minimizeWindow)} disabled={closeDisabled} onClick={() => requestMode('minimized')} />
        )}
        {canDock && (
          <IconButton
            icon="panel-right"
            size="sm"
            variant={isDocked ? 'secondary' : 'ghost'}
            aria-pressed={isDocked}
            label={isDocked ? t(uiCopy.undockToModal) : t(uiCopy.dockToSide)}
            disabled={closeDisabled}
            onClick={() => requestMode(isDocked ? 'modal' : 'docked')}
          />
        )}
        {showFullscreenToggle && (
          <IconButton
            icon={effectiveMode === 'fullscreen' ? 'minimize-2' : 'maximize-2'}
            size="sm"
            variant={effectiveMode === 'fullscreen' ? 'secondary' : 'ghost'}
            aria-pressed={effectiveMode === 'fullscreen'}
            label={effectiveMode === 'fullscreen' ? t(uiCopy.exitFullscreen) : t(uiCopy.enterFullscreen)}
            disabled={closeDisabled}
            onClick={() => requestMode(effectiveMode === 'fullscreen' ? 'modal' : 'fullscreen')}
          />
        )}
      </span>
    ) : undefined

  const contentSizeClass = isDocked ? 'helmx-modal-docked' : isEffectiveFullscreen ? 'helmx-modal-fullscreen' : SIZE_CLASS[size]
  const contentProps = modalContentProps(props, contentSizeClass, contentRef, isModalSurface)

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      <Dialog
        open={open}
        modal={false}
        overlayActive={open && isModalSurface}
        inline={inline}
        closeWatcher={closeWatcher}
        onOpenChange={(isOpen) => {
          if (!isOpen && isModalSurface && !closeDisabled) onClose()
        }}
      >
        <DialogPortal inline={inline}>
          <DockableFrameWrapper
            mode={effectiveMode}
            isEffectiveFullscreen={isEffectiveFullscreen}
            fullscreenOnMobile={props.fullscreenOnMobile}
            dockWidthCss={formatModalDockWidthCss(snap.dockRatio)}
            overlayClassName={overlayClassName}
          >
            <DialogContent
              ref={contentRef}
              tabIndex={-1}
              role={isModalSurface ? 'dialog' : 'complementary'}
              aria-modal={isModalSurface ? true : undefined}
              data-window-mode={effectiveMode}
              {...contentProps}
              onScrollCapture={handleScrollCapture}
              onFocusCapture={() => { if (!isMinimized) hadFocusInsideRef.current = true }}
              onKeyDown={(event) => {
                contentProps.onKeyDown?.(event)
                if (!event.defaultPrevented) handleModalTabKeyDown(event)
              }}
              onFocusOutside={(event) => event.preventDefault()}
              onPointerDownOutside={blockOutside}
              onInteractOutside={blockOutside}
            >
              <ModalDialogShell
                props={props}
                closeLabel={closeLabel}
                windowControls={windowControls}
                closeNode={
                  <IconButton
                    icon="x"
                    size="sm"
                    label={closeLabel}
                    disabled={closeDisabled}
                    onClick={() => { if (!closeDisabled) onClose() }}
                  />
                }
              />
            </DialogContent>
          </DockableFrameWrapper>
        </DialogPortal>
      </Dialog>
    </>
  )
}

function StandardModalDialog(props: ModalDialogProps): ReactNode {
  const t = useUiTranslator()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const {
    open,
    onClose,
    size = 'md',
    closeDisabled = false,
    closeLabel = t(uiCopy.close),
    inline,
    closeWatcher,
    overlayClassName,
  } = props

  return (
    <Dialog open={open} inline={inline} closeWatcher={closeWatcher} onOpenChange={(isOpen) => { if (!isOpen && !closeDisabled) onClose() }}>
      <DialogPortal inline={inline}>
        <DialogOverlay className={modalBackdropClass(size === 'fullscreen', props.fullscreenOnMobile, overlayClassName)}>
          <DialogContent
            ref={contentRef}
            tabIndex={-1}
            {...modalContentProps(props, SIZE_CLASS[size], contentRef)}
            onPointerDownOutside={(event) => { if (closeDisabled) event.preventDefault() }}
            onInteractOutside={(event) => { if (closeDisabled) event.preventDefault() }}
          >
            <ModalDialogShell props={props} closeLabel={closeLabel} />
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
}

export function ModalDialog(props: ModalDialogProps): ReactNode {
  return (
    <FieldContext.Provider value={null}>
      {props.dockable === true ? <DockableModalDialog {...props} /> : <StandardModalDialog {...props} />}
    </FieldContext.Provider>
  )
}
