import * as React from 'react'
import type { ReactNode } from 'react'
import { formatModelShortName } from '@helmx/protocol/browser'
import { CopyButton } from '../copy-button.js'
import { hasRenderable } from '../has-renderable.js'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err'

export interface BadgeProps extends React.ComponentPropsWithoutRef<'span'> {
  tone?: BadgeTone
  icon?: string | React.ReactNode
  mono?: boolean
}

const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: 'badge badge-neutral',
  accent: 'badge badge-accent',
  ok: 'badge badge-ok',
  warn: 'badge badge-warn',
  err: 'badge badge-err',
}

export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(function Badge(
  { tone = 'neutral', icon, mono = false, className, children, ...rest },
  ref,
) {
  return (
    <span ref={ref} className={joinClass(TONE_CLASS[tone], mono ? 'mono' : undefined, className)} {...rest}>
      {typeof icon === 'string' ? <HelmxIcon name={icon} size={11} /> : hasRenderable(icon) ? icon : null}
      {children !== undefined && children !== null && children !== false ? <span>{children}</span> : null}
    </span>
  )
})

export interface MonoIdProps extends React.ComponentPropsWithoutRef<'span'> {
  value: string
  display?: React.ReactNode
  copyable?: boolean
  copyLabel?: string
}

export const MonoId = React.forwardRef<HTMLSpanElement, MonoIdProps>(function MonoId(
  { value, display, copyable = true, copyLabel, className, ...rest },
  ref,
) {
  return (
    <span ref={ref} className={joinClass('helmx-mono-id', className)} {...rest}>
      <code className="helmx-mono-id-code" title={value}>{display ?? value}</code>
      {copyable ? (
        <CopyButton
          text={value}
          label={copyLabel}
          className={copyLabel !== undefined ? 'btn btn-ghost btn-xs helmx-mono-id-copy' : 'btn btn-ghost btn-icon-xs helmx-mono-id-copy'}
        />
      ) : null}
    </span>
  )
})

export interface ModelBadgeProps {
  model?: string
  thinkingLevel?: string
  className?: string
}

export function ModelBadge({ model, thinkingLevel, className }: ModelBadgeProps): ReactNode {
  const shortName = formatModelShortName(model)
  if (shortName === '') return null
  const rawModel = model?.trim() ?? shortName
  const rawLevel = thinkingLevel?.trim() ?? ''
  const showLevel = rawLevel !== '' && rawLevel !== 'off'
  return (
    <Badge tone="neutral" mono className={joinClass('helmx-model-badge', className)} title={showLevel ? `${rawModel} · thinking: ${rawLevel}` : rawModel}>
      <span className="helmx-model-badge-name">{shortName}</span>
      {showLevel ? (
        <>
          <span className="helmx-model-badge-sep" aria-hidden="true">·</span>
          <span className="helmx-model-badge-level">{rawLevel}</span>
        </>
      ) : null}
    </Badge>
  )
}

export type KbdSize = 'sm' | 'md'
export interface KbdProps extends React.ComponentPropsWithoutRef<'kbd'> {
  size?: KbdSize
  desktopOnly?: boolean
}

export const Kbd = React.forwardRef<HTMLElement, KbdProps>(function Kbd(
  { size = 'md', desktopOnly = false, className, ...rest },
  ref,
) {
  return (
    <kbd
      ref={ref}
      className={joinClass('helmx-kbd', size === 'sm' ? 'helmx-kbd-sm' : undefined, desktopOnly ? 'helmx-kbd-desktop-only' : undefined, className)}
      {...rest}
    />
  )
})
