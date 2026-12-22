import React from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import {
  DialogFrameContent,
  DialogFrameOverlay,
  DialogFramePortal,
  DialogFrameRoot,
} from './DialogFrame.js'

export interface DialogProps extends RadixDialog.DialogProps {
  /** Force inline rendering (skip DOM portal); automatic under SSR. */
  inline?: boolean
  /** Override whether this dialog occupies a modal z-index slot in `overlayStack`. */
  overlayActive?: boolean
  /** Bind a mobile `CloseWatcher` while open. Disable for URL-hash-driven overlays. */
  closeWatcher?: boolean
}

export function Dialog({ inline = false, overlayActive, closeWatcher, children, open, defaultOpen, onOpenChange, ...restProps }: DialogProps) {
  return (
    <DialogFrameRoot
      Root={RadixDialog.Root}
      inline={inline}
      overlayActive={overlayActive}
      closeWatcher={closeWatcher}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      restProps={restProps}
    >
      {children}
    </DialogFrameRoot>
  )
}

export interface DialogPortalProps extends RadixDialog.DialogPortalProps {
  inline?: boolean
}

export function DialogPortal({ inline, children, ...restProps }: DialogPortalProps) {
  return (
    <DialogFramePortal Portal={RadixDialog.Portal} inline={inline} restProps={restProps}>
      {children}
    </DialogFramePortal>
  )
}

export interface DialogOverlayProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Overlay> {}

export const DialogOverlay = React.forwardRef<React.ComponentRef<typeof RadixDialog.Overlay>, DialogOverlayProps>(
  function DialogOverlay({ className, style, ...restProps }, ref) {
    return <DialogFrameOverlay ref={ref} Overlay={RadixDialog.Overlay} className={className} style={style} restProps={restProps} />
  },
)

export interface DialogContentProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Content> {}

export const DialogContent = React.forwardRef<React.ComponentRef<typeof RadixDialog.Content>, DialogContentProps>(
  function DialogContent(
    { className, style, tabIndex, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, ...restProps },
    ref,
  ) {
    return (
      <DialogFrameContent
        ref={ref}
        Content={RadixDialog.Content}
        focusContainerOnOpen
        exemptOutsideEvents
        className={className}
        style={style}
        tabIndex={tabIndex}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={onEscapeKeyDown}
        onPointerDownOutside={onPointerDownOutside}
        onInteractOutside={onInteractOutside}
        restProps={restProps}
      />
    )
  },
)

export interface DialogTitleProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Title> {}

export const DialogTitle = React.forwardRef<React.ComponentRef<typeof RadixDialog.Title>, DialogTitleProps>(
  function DialogTitle({ className, style, ...props }, ref) {
    return <RadixDialog.Title ref={ref} className={className ?? 'helmx-modal-title'} style={{ margin: 0, ...style }} {...props} />
  },
)

export interface DialogDescriptionProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Description> {}

export const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof RadixDialog.Description>,
  DialogDescriptionProps
>(function DialogDescription({ className, style, ...props }, ref) {
  return <RadixDialog.Description ref={ref} className={className} style={{ margin: 0, ...style }} {...props} />
})

export interface DialogCloseProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Close> {}

export const DialogClose = React.forwardRef<React.ComponentRef<typeof RadixDialog.Close>, DialogCloseProps>(
  function DialogClose(props, ref) {
    return <RadixDialog.Close ref={ref} {...props} />
  },
)

export interface DialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Trigger> {}

export const DialogTrigger = React.forwardRef<React.ComponentRef<typeof RadixDialog.Trigger>, DialogTriggerProps>(
  function DialogTrigger(props, ref) {
    return <RadixDialog.Trigger ref={ref} {...props} />
  },
)

Dialog.Root = RadixDialog.Root
Dialog.Portal = DialogPortal
Dialog.Overlay = DialogOverlay
Dialog.Content = DialogContent
Dialog.Title = DialogTitle
Dialog.Description = DialogDescription
Dialog.Close = DialogClose
Dialog.Trigger = DialogTrigger
