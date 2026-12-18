import React from 'react'
import * as RadixAlertDialog from '@radix-ui/react-alert-dialog'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { Button } from './Button.js'
import {
  DialogFrameContent,
  DialogFrameOverlay,
  DialogFramePortal,
  DialogFrameRoot,
  ModalShell,
} from './DialogFrame.js'

export interface AlertDialogProps extends RadixAlertDialog.AlertDialogProps {
  /** Force inline rendering (skip DOM portal); automatic under SSR. */
  inline?: boolean
}

export function AlertDialog({ inline = false, children, open, defaultOpen, onOpenChange, ...restProps }: AlertDialogProps) {
  return (
    <DialogFrameRoot
      Root={RadixAlertDialog.Root}
      inline={inline}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      restProps={restProps}
    >
      {children}
    </DialogFrameRoot>
  )
}

export interface AlertDialogPortalProps extends RadixAlertDialog.AlertDialogPortalProps {
  inline?: boolean
}

export function AlertDialogPortal({ inline, children, ...restProps }: AlertDialogPortalProps) {
  return (
    <DialogFramePortal Portal={RadixAlertDialog.Portal} inline={inline} restProps={restProps}>
      {children}
    </DialogFramePortal>
  )
}

export interface AlertDialogOverlayProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Overlay> {}

export const AlertDialogOverlay = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Overlay>,
  AlertDialogOverlayProps
>(function AlertDialogOverlay({ className, style, ...restProps }, ref) {
  return <DialogFrameOverlay ref={ref} Overlay={RadixAlertDialog.Overlay} className={className} style={style} restProps={restProps} />
})

export interface AlertDialogContentProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Content> {}

export const AlertDialogContent = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Content>,
  AlertDialogContentProps
>(function AlertDialogContent({ className, style, tabIndex, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, ...restProps }, ref) {
  return (
    <DialogFrameContent
      ref={ref}
      Content={RadixAlertDialog.Content}
      focusContainerOnOpen={false}
      exemptOutsideEvents={false}
      className={className}
      style={style}
      tabIndex={tabIndex}
      onOpenAutoFocus={onOpenAutoFocus}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={onEscapeKeyDown}
      restProps={restProps}
    />
  )
})

export interface AlertDialogTitleProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Title> {}

export const AlertDialogTitle = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Title>,
  AlertDialogTitleProps
>(function AlertDialogTitle({ className, style, ...props }, ref) {
  return <RadixAlertDialog.Title ref={ref} className={className ?? 'helmx-modal-title'} style={{ margin: 0, ...style }} {...props} />
})

export interface AlertDialogDescriptionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Description> {}

export const AlertDialogDescription = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Description>,
  AlertDialogDescriptionProps
>(function AlertDialogDescription({ className, style, ...props }, ref) {
  return <RadixAlertDialog.Description ref={ref} className={className} style={{ margin: 0, ...style }} {...props} />
})

export interface AlertDialogActionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Action> {}

export const AlertDialogAction = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Action>,
  AlertDialogActionProps
>(function AlertDialogAction(props, ref) {
  return <RadixAlertDialog.Action ref={ref} {...props} />
})

export interface AlertDialogCancelProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Cancel> {}

export const AlertDialogCancel = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Cancel>,
  AlertDialogCancelProps
>(function AlertDialogCancel(props, ref) {
  return <RadixAlertDialog.Cancel ref={ref} {...props} />
})

export interface AlertDialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Trigger> {}

export const AlertDialogTrigger = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Trigger>,
  AlertDialogTriggerProps
>(function AlertDialogTrigger(props, ref) {
  return <RadixAlertDialog.Trigger ref={ref} {...props} />
})

AlertDialog.Root = RadixAlertDialog.Root
AlertDialog.Portal = AlertDialogPortal
AlertDialog.Overlay = AlertDialogOverlay
AlertDialog.Content = AlertDialogContent
AlertDialog.Title = AlertDialogTitle
AlertDialog.Description = AlertDialogDescription
AlertDialog.Action = AlertDialogAction
AlertDialog.Cancel = AlertDialogCancel
AlertDialog.Trigger = AlertDialogTrigger

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
  pending?: boolean
  onConfirm: () => void
  onCancel?: () => void
  inline?: boolean
  contentClassName?: string
  children?: React.ReactNode
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText,
  danger = false,
  pending = false,
  onConfirm,
  onCancel,
  inline,
  contentClassName,
  children,
}: ConfirmDialogProps) {
  const t = useUiTranslator()
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (pending && !nextOpen) return
      onOpenChange(nextOpen)
    },
    [pending, onOpenChange],
  )
  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange} inline={inline}>
      <AlertDialogPortal inline={inline}>
        <AlertDialogOverlay>
          <AlertDialogContent
            className={joinClass('helmx-modal', 'helmx-modal-sm', contentClassName)}
            onEscapeKeyDown={(event) => {
              if (pending) {
                event.preventDefault()
                return
              }
              onCancel?.()
            }}
          >
            <ModalShell
              title={<AlertDialogTitle>{title}</AlertDialogTitle>}
              bodyClassName="helmx-modal-body-confirm"
              footer={
                <>
                  <AlertDialogCancel asChild>
                    <Button variant="ghost" size="sm" disabled={pending} onClick={() => { if (!pending) onCancel?.() }}>
                      {cancelText ?? t(uiCopy.cancel)}
                    </Button>
                  </AlertDialogCancel>
                  <AlertDialogAction asChild>
                    <Button
                      variant={danger ? 'danger' : 'primary'}
                      size="sm"
                      pending={pending}
                      onClick={() => { if (!pending) onConfirm() }}
                    >
                      {confirmText ?? t(uiCopy.confirm)}
                    </Button>
                  </AlertDialogAction>
                </>
              }
            >
              {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
              {children}
            </ModalShell>
          </AlertDialogContent>
        </AlertDialogOverlay>
      </AlertDialogPortal>
    </AlertDialog>
  )
}
