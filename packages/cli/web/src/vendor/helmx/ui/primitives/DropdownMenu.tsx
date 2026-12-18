import * as React from 'react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { HelmxIcon } from '../icons.js'
import { useOverlayChildStyle } from './primitive-helpers.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'

export interface DropdownMenuPortalProps extends DropdownMenuPrimitive.DropdownMenuPortalProps {
  inline?: boolean
}

export function DropdownMenuPortal({ children, container, inline = false }: DropdownMenuPortalProps) {
  const target = useFloatingPortalContainer(container)
  return inline || typeof window === 'undefined' ? <>{children}</> : <DropdownMenuPrimitive.Portal container={target}>{children}</DropdownMenuPrimitive.Portal>
}

export function DropdownMenuRoot({ modal = false, ...props }: DropdownMenuPrimitive.DropdownMenuProps) {
  return <DropdownMenuPrimitive.Root modal={modal} {...props} />
}

export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger
export const DropdownMenuGroup = DropdownMenuPrimitive.Group

export interface DropdownMenuContentProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> {
  portalled?: boolean
  inline?: boolean
}

export const DropdownMenuContent = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Content>, DropdownMenuContentProps>(
  ({ className = '', sideOffset = 4, align = 'end', portalled = false, inline = false, children, style, ...props }, ref) => {
    const content = (
      <DropdownMenuPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        align={align}
        data-plugin-id={useUiScopeId()}
        className={joinClass('helmx-dropdown-content', className)}
        style={useOverlayChildStyle(style)}
        {...props}
      >
        {children}
      </DropdownMenuPrimitive.Content>
    )
    return portalled ? <DropdownMenuPortal inline={inline}>{content}</DropdownMenuPortal> : content
  },
)
DropdownMenuContent.displayName = 'DropdownMenuContent'

export interface DropdownMenuItemProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> {
  icon?: string | React.ReactNode
  description?: React.ReactNode
  shortcut?: React.ReactNode
  trailing?: React.ReactNode
  checked?: boolean
  danger?: boolean
}

export const DropdownMenuItem = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Item>, DropdownMenuItemProps>(
  ({ className = '', icon, description, shortcut, trailing, checked, danger = false, children, ...props }, ref) => {
    const hasStructured = icon !== undefined || description !== undefined || shortcut !== undefined || trailing !== undefined || checked !== undefined
    const hasDesc = hasRenderable(description)
    const hasShortcut = hasRenderable(shortcut)
    const hasTrailing = hasRenderable(trailing)
    const renderedIcon = typeof icon === 'string' ? (icon !== '' ? <HelmxIcon name={icon} size={14} /> : null) : hasRenderable(icon) ? icon : null

    return (
      <DropdownMenuPrimitive.Item
        ref={ref}
        className={joinClass(
          'helmx-dropdown-item',
          'popover-item',
          danger ? 'helmx-dropdown-item-danger popover-item-danger' : undefined,
          hasDesc ? 'helmx-dropdown-item-has-desc' : undefined,
          className,
        )}
        data-checked={checked !== undefined ? (checked ? 'true' : 'false') : undefined}
        {...props}
      >
        {hasStructured ? (
          <>
            {renderedIcon !== null ? <span className="helmx-dropdown-item-icon" aria-hidden="true">{renderedIcon}</span> : null}
            <span className="helmx-dropdown-item-body">
              <span className="helmx-dropdown-item-label">{children}</span>
              {hasDesc ? <span className="helmx-dropdown-item-desc">{description}</span> : null}
            </span>
            {hasTrailing || hasShortcut || checked === true ? (
              <span className="helmx-dropdown-item-trailing">
                {hasTrailing ? trailing : null}
                {hasShortcut ? <span className="helmx-dropdown-item-shortcut">{shortcut}</span> : null}
                {checked === true ? <HelmxIcon name="check" size={13} className="helmx-dropdown-item-check" /> : null}
              </span>
            ) : null}
          </>
        ) : children}
      </DropdownMenuPrimitive.Item>
    )
  },
)
DropdownMenuItem.displayName = 'DropdownMenuItem'

export interface DropdownMenuSeparatorProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator> {}
export const DropdownMenuSeparator = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Separator>, DropdownMenuSeparatorProps>(
  ({ className = '', ...props }, ref) => (
    <DropdownMenuPrimitive.Separator ref={ref} className={joinClass('helmx-dropdown-separator', 'popover-separator', className)} {...props} />
  ),
)
DropdownMenuSeparator.displayName = 'DropdownMenuSeparator'

export interface DropdownMenuLabelProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> {}
export const DropdownMenuLabel = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Label>, DropdownMenuLabelProps>(
  ({ className = '', ...props }, ref) => (
    <DropdownMenuPrimitive.Label ref={ref} className={joinClass('helmx-dropdown-label', className)} {...props} />
  ),
)
DropdownMenuLabel.displayName = 'DropdownMenuLabel'

export interface DropdownMenuArrowProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Arrow> {}
export const DropdownMenuArrow = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Arrow>, DropdownMenuArrowProps>(
  ({ className = '', width = 10, height = 5, ...props }, ref) => (
    <DropdownMenuPrimitive.Arrow ref={ref} width={width} height={height} className={joinClass('helmx-dropdown-arrow', className)} {...props} />
  ),
)
DropdownMenuArrow.displayName = 'DropdownMenuArrow'

export function DropdownMenu({ modal = false, ...props }: DropdownMenuPrimitive.DropdownMenuProps) {
  return <DropdownMenuPrimitive.Root modal={modal} {...props} />
}

DropdownMenu.Root = DropdownMenuRoot
DropdownMenu.Trigger = DropdownMenuTrigger
DropdownMenu.Portal = DropdownMenuPortal
DropdownMenu.Content = DropdownMenuContent
DropdownMenu.Item = DropdownMenuItem
DropdownMenu.Separator = DropdownMenuSeparator
DropdownMenu.Label = DropdownMenuLabel
DropdownMenu.Group = DropdownMenuGroup
DropdownMenu.Arrow = DropdownMenuArrow
