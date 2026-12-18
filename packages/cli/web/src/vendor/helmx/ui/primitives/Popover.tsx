import * as React from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { HelmxIcon } from '../icons.js'
import { useOverlayChildStyle } from './primitive-helpers.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'

export interface PopoverPortalProps extends PopoverPrimitive.PopoverPortalProps {}

export function PopoverPortal({ children, container, forceMount }: PopoverPortalProps) {
  const target = useFloatingPortalContainer(container)
  return typeof window === 'undefined'
    ? <>{children}</>
    : <PopoverPrimitive.Portal container={target} forceMount={forceMount}>{children}</PopoverPrimitive.Portal>
}

export function PopoverRoot(props: PopoverPrimitive.PopoverProps) {
  return <PopoverPrimitive.Root {...props} />
}

export const PopoverTrigger = PopoverPrimitive.Trigger
export const PopoverAnchor = PopoverPrimitive.Anchor
export const PopoverClose = PopoverPrimitive.Close

export interface PopoverContentProps extends React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> {
  portalled?: boolean
}

export const PopoverContent = React.forwardRef<React.ComponentRef<typeof PopoverPrimitive.Content>, PopoverContentProps>(
  ({ className = '', align = 'center', sideOffset = 6, portalled = false, children, style, ...props }, ref) => {
    const content = (
      <PopoverPrimitive.Content
        ref={ref}
        align={align}
        sideOffset={sideOffset}
        data-plugin-id={useUiScopeId()}
        className={joinClass('helmx-popover-content', className)}
        style={useOverlayChildStyle(style)}
        {...props}
      >
        {children}
      </PopoverPrimitive.Content>
    )
    return portalled ? <PopoverPortal>{content}</PopoverPortal> : content
  },
)
PopoverContent.displayName = 'PopoverContent'

export interface PopoverArrowProps extends React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Arrow> {}
export const PopoverArrow = React.forwardRef<React.ComponentRef<typeof PopoverPrimitive.Arrow>, PopoverArrowProps>(
  ({ className = '', width = 10, height = 5, ...props }, ref) => (
    <PopoverPrimitive.Arrow ref={ref} width={width} height={height} className={joinClass('helmx-popover-arrow', className)} {...props} />
  ),
)
PopoverArrow.displayName = 'PopoverArrow'

export interface PopoverHeaderProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: React.ReactNode
  subtitle?: React.ReactNode
  trailing?: React.ReactNode
  divider?: boolean
}

export const PopoverHeader = React.forwardRef<HTMLDivElement, PopoverHeaderProps>(function PopoverHeader(
  { className, title, subtitle, trailing, divider = false, children, ...rest },
  ref,
) {
  const showMain = hasRenderable(title) || hasRenderable(subtitle)
  return (
    <div ref={ref} className={joinClass('popover-header', divider ? 'popover-header-divider' : undefined, className)} {...rest}>
      {showMain ? (
        <>
          <div className="popover-header-main">
            {hasRenderable(title) && <span className="popover-header-title">{title}</span>}
            {hasRenderable(subtitle) && <span className="popover-header-subtitle">{subtitle}</span>}
          </div>
          {children}
        </>
      ) : children}
      {hasRenderable(trailing) && <div className="popover-header-trailing">{trailing}</div>}
    </div>
  )
})
PopoverHeader.displayName = 'PopoverHeader'

export interface PopoverItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean
  selected?: boolean
  danger?: boolean
  icon?: string | React.ReactNode
  badge?: React.ReactNode
  meta?: React.ReactNode
  trailing?: React.ReactNode
}

export const PopoverItem = React.forwardRef<HTMLButtonElement, PopoverItemProps>(function PopoverItem(
  { className, type = 'button', active = false, selected = false, danger = false, icon, badge, meta, trailing, children, ...rest },
  ref,
) {
  const hasStructured = hasRenderable(icon) || hasRenderable(badge) || hasRenderable(meta) || hasRenderable(trailing)
  return (
    <button
      ref={ref}
      type={type}
      className={joinClass('popover-item', active ? 'popover-item-active' : undefined, danger ? 'popover-item-danger' : undefined, className)}
      data-active={active ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      {...rest}
    >
      {hasStructured ? (
        <>
          {hasRenderable(icon) && (
            <span className="popover-item-icon" aria-hidden="true">
              {typeof icon === 'string' ? <HelmxIcon name={icon} size={13} /> : icon}
            </span>
          )}
          <span className="popover-item-body">
            {hasRenderable(badge) ? (
              <span className="popover-item-leading">
                {children}
                <span className="popover-item-badge">{badge}</span>
              </span>
            ) : children}
            {hasRenderable(meta) && <span className="popover-item-meta">{meta}</span>}
          </span>
          {hasRenderable(trailing) && <span className="popover-item-trailing">{trailing}</span>}
        </>
      ) : children}
    </button>
  )
})
PopoverItem.displayName = 'PopoverItem'

export function Popover(props: PopoverPrimitive.PopoverProps) {
  return <PopoverPrimitive.Root {...props} />
}

Popover.Root = PopoverRoot
Popover.Trigger = PopoverTrigger
Popover.Anchor = PopoverAnchor
Popover.Portal = PopoverPortal
Popover.Content = PopoverContent
Popover.Arrow = PopoverArrow
Popover.Close = PopoverClose
Popover.Header = PopoverHeader
Popover.Item = PopoverItem
