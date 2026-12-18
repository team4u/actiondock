import { useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { Dialog, DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogTitle } from './Dialog.js'
import { isElementVisiblyFocusable, isImeComposingEvent } from './primitive-helpers.js'

const FIRST_FIELD_SELECTOR =
  'input:not([type="hidden"]):not([disabled]):not([readonly]):not([hidden]), textarea:not([disabled]):not([readonly]):not([hidden]), select:not([disabled]):not([hidden]), [contenteditable="true"]:not([aria-disabled="true"]):not([hidden]), [role="combobox"]:not([disabled]):not([aria-disabled="true"]):not([hidden]), [role="switch"]:not([disabled]):not([aria-disabled="true"]):not([hidden]), [role="checkbox"]:not([disabled]):not([aria-disabled="true"]):not([hidden])'

export interface DetailDrawerProps {
  open: boolean
  onClose: () => void
  inline?: boolean
  title: ReactNode
  titleExtra?: ReactNode
  meta?: ReactNode
  belowTitle?: ReactNode
  titleClassName?: string
  metaClassName?: string
  'aria-label'?: string
  closeLabel?: string
  initialFocus?: 'container' | 'first-field'
  footer?: ReactNode
  className?: string
  overlayClassName?: string
  bodyClassName?: string
  closeButtonClassName?: string
  closeIcon?: ReactNode
  children: ReactNode
  aux?: ReactNode
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  onSubmit?: () => void
}

export function DetailDrawer({
  open, onClose, inline, title, titleExtra, meta, belowTitle, titleClassName, metaClassName,
  'aria-label': ariaLabel, closeLabel, initialFocus = 'container', footer, className, overlayClassName,
  bodyClassName, closeButtonClassName = 'btn btn-ghost btn-icon-sm', closeIcon = <HelmxIcon name="x" size={14} />,
  children, aux, onEscapeKeyDown, onSubmit,
}: DetailDrawerProps): ReactNode {
  const t = useUiTranslator()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const resolvedCloseLabel = closeLabel ?? t(uiCopy.close)

  return (
    <Dialog open={open} inline={inline} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <DialogPortal inline={inline}>
        <DialogOverlay className={joinClass('helmx-modal-backdrop', 'primary-drawer-backdrop', overlayClassName)} />
        <DialogContent
          ref={contentRef}
          tabIndex={-1}
          className={joinClass('primary-drawer-content', className)}
          aria-label={ariaLabel}
          aria-describedby={undefined}
          onKeyDown={(e: ReactKeyboardEvent<HTMLDivElement>) => {
            if (onSubmit && !e.defaultPrevented && !isImeComposingEvent(e) && e.key === 'Enter' && !e.altKey && !e.shiftKey && e.metaKey !== e.ctrlKey) {
              e.preventDefault()
              onSubmit()
            }
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const firstField =
              initialFocus === 'first-field' && bodyRef.current
                ? Array.from(bodyRef.current.querySelectorAll<HTMLElement>(FIRST_FIELD_SELECTOR)).find((el) => isElementVisiblyFocusable(el)) ?? null
                : null
            ;(firstField ?? contentRef.current)?.focus({ preventScroll: true })
          }}
          onEscapeKeyDown={(e) => {
            if (isImeComposingEvent(e)) { e.preventDefault(); return }
            onEscapeKeyDown?.(e)
          }}
        >
          <div className="primary-drawer-header">
            <div className="primary-drawer-header-left">
              <div className="primary-drawer-title-col">
                <div className="primary-drawer-title-row">
                  <DialogTitle className={joinClass('primary-drawer-title', titleClassName)}>{title}</DialogTitle>
                  {titleExtra}
                </div>
                {meta !== undefined && <div className={joinClass('primary-drawer-id', 'mono', metaClassName)}>{meta}</div>}
                {belowTitle}
              </div>
            </div>
            <DialogClose asChild>
              <button type="button" className={closeButtonClassName} aria-label={resolvedCloseLabel} title={resolvedCloseLabel}>
                {closeIcon}
              </button>
            </DialogClose>
          </div>
          <div ref={bodyRef} className={joinClass('primary-drawer-body', bodyClassName)}>{children}</div>
          {footer !== undefined && <div className="primary-drawer-footer">{footer}</div>}
        </DialogContent>
      </DialogPortal>
      {aux}
    </Dialog>
  )
}
