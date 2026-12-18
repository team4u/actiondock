import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'

export type ButtonVariant = 'secondary' | 'primary' | 'ghost' | 'danger' | 'inline'
export type ButtonSize = 'xs' | 'sm' | 'md'

export interface ButtonProps extends React.ComponentPropsWithoutRef<'button'> {
  variant?: ButtonVariant
  size?: ButtonSize
  pill?: boolean
  icon?: string | React.ReactNode
  pending?: boolean
}

type IconButtonAccessibleName = { label: string; 'aria-label'?: string } | { label?: string; 'aria-label': string }

export type IconButtonProps = Omit<React.ComponentPropsWithoutRef<'button'>, 'children' | 'aria-label'> &
  IconButtonAccessibleName & {
    icon: string | React.ReactNode
    variant?: ButtonVariant
    size?: ButtonSize
    pill?: boolean
    active?: boolean
    pending?: boolean
  }

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  secondary: 'btn btn-secondary',
  primary: 'btn btn-primary',
  ghost: 'btn btn-ghost',
  danger: 'btn btn-danger',
  inline: 'btn btn-inline',
}
const SIZE_CLASS: Record<ButtonSize, string> = { md: '', sm: 'btn-sm', xs: 'btn-xs' }
const ICON_BTN_SIZE_CLASS: Record<ButtonSize, string> = { md: 'btn-icon', sm: 'btn-icon-sm', xs: 'btn-icon-xs' }
const ICON_PX: Record<ButtonSize, number> = { md: 14, sm: 13, xs: 12 }

function renderIconNode(icon: string | React.ReactNode | undefined, pending: boolean, px: number): React.ReactNode {
  if (pending) return <HelmxIcon name="loader" size={px} className="spin-slow" />
  if (icon === undefined || icon === null || icon === false) return null
  return typeof icon === 'string' ? <HelmxIcon name={icon} size={px} /> : icon
}

function renderButtonChildren(children: React.ReactNode): React.ReactNode {
  if (children === undefined || children === null || typeof children === 'boolean') return null
  const items = React.Children.toArray(children)
  if (items.length === 0) return null
  if (items.every((item) => typeof item === 'string' || typeof item === 'number')) {
    return items.some((item) => String(item) !== '') ? <span className="btn-label">{children}</span> : null
  }
  return children
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size, pill = false, icon, pending = false, disabled = false, type = 'button', 'aria-busy': ariaBusy, className, children, ...rest },
  ref,
) {
  const resolvedSize: ButtonSize = size ?? 'md'
  return (
    <button
      ref={ref}
      type={type}
      className={joinClass(VARIANT_CLASS[variant], SIZE_CLASS[resolvedSize] || undefined, pill ? 'btn-pill' : undefined, className)}
      {...rest}
      disabled={disabled || pending}
      aria-busy={pending ? true : ariaBusy}
    >
      {renderIconNode(icon, pending, variant === 'inline' && size === undefined ? 11 : ICON_PX[resolvedSize])}
      {renderButtonChildren(children)}
    </button>
  )
})

const nonBlank = (v: string | undefined): string | undefined => {
  const t = v?.trim()
  return t ? t : undefined
}

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    icon, variant = 'ghost', size = 'md', pill = false, active, pending = false, disabled = false, type = 'button',
    label, title, 'aria-label': ariaLabel, 'aria-busy': ariaBusy, 'aria-pressed': ariaPressed, className, ...rest
  },
  ref,
) {
  const resolvedLabel = nonBlank(label)
  const accessibleName = nonBlank(ariaLabel) ?? resolvedLabel
  if (accessibleName === undefined) throw new Error('IconButton requires a non-empty `label` or `aria-label` accessible name.')
  return (
    <button
      ref={ref}
      type={type}
      className={joinClass(VARIANT_CLASS[variant], ICON_BTN_SIZE_CLASS[size], pill ? 'btn-pill' : undefined, active === true ? 'is-active' : undefined, className)}
      {...rest}
      disabled={disabled || pending}
      aria-busy={pending ? true : ariaBusy}
      aria-pressed={ariaPressed ?? active}
      aria-label={accessibleName}
      title={title ?? resolvedLabel}
    >
      {renderIconNode(icon, pending, ICON_PX[size])}
    </button>
  )
})
