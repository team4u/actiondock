import * as React from 'react'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'

export type PaneToolbarSurface = 'subtle' | 'elevated' | 'transparent'
export type PaneToolbarBorder = 'bottom' | 'all' | 'none'
export type PaneToolbarDensity = 'default' | 'compact'

export interface PaneToolbarProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'children'> {
  start?: React.ReactNode
  meta?: React.ReactNode
  actions?: React.ReactNode
  surface?: PaneToolbarSurface
  border?: PaneToolbarBorder
  density?: PaneToolbarDensity
  label?: string
}

const SURFACE_CLASS: Record<PaneToolbarSurface, string> = {
  subtle: 'helmx-pane-toolbar--surface-subtle',
  elevated: 'helmx-pane-toolbar--surface-elevated',
  transparent: 'helmx-pane-toolbar--surface-transparent',
}
const BORDER_CLASS: Record<PaneToolbarBorder, string> = {
  bottom: 'helmx-pane-toolbar--border-bottom',
  all: 'helmx-pane-toolbar--border-all',
  none: 'helmx-pane-toolbar--border-none',
}
const DENSITY_CLASS: Record<PaneToolbarDensity, string> = {
  default: 'helmx-pane-toolbar--density-default',
  compact: 'helmx-pane-toolbar--density-compact',
}

export const PaneToolbar = React.forwardRef<HTMLDivElement, PaneToolbarProps>(function PaneToolbar(
  { start, meta, actions, surface = 'subtle', border = 'bottom', density = 'default', label, role = 'toolbar', 'aria-label': ariaLabel, className, ...rest },
  ref,
) {
  const hasStart = hasRenderable(start)
  const hasMeta = hasRenderable(meta)
  const hasActions = hasRenderable(actions)
  return (
    <div
      ref={ref}
      role={role}
      aria-label={ariaLabel ?? label}
      data-surface={surface}
      data-border={border}
      data-density={density}
      data-has-start={hasStart ? 'true' : undefined}
      data-has-meta={hasMeta ? 'true' : undefined}
      data-has-actions={hasActions ? 'true' : undefined}
      className={joinClass('helmx-pane-toolbar', SURFACE_CLASS[surface], BORDER_CLASS[border], DENSITY_CLASS[density], className)}
      {...rest}
    >
      <div className="helmx-pane-toolbar-inner">
        {hasStart ? <div className="helmx-pane-toolbar-start">{start}</div> : null}
        {hasMeta ? <div className="helmx-pane-toolbar-meta">{meta}</div> : null}
        {hasActions ? <div className="helmx-pane-toolbar-actions">{actions}</div> : null}
      </div>
    </div>
  )
})
