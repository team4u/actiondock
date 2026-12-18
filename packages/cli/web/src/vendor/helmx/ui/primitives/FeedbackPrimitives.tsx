import { Component, type CSSProperties, type ReactNode } from 'react'
import type { LocaleTranslator } from '@helmx/protocol/browser'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'

export interface EmptyStateProps {
  title?: ReactNode
  hint?: ReactNode
  hintSubtle?: boolean
  icon?: string | ReactNode
  iconSize?: number
  action?: ReactNode
  compact?: boolean
  prominent?: boolean
  className?: string
  children?: ReactNode
}

export function EmptyState({
  title, hint, hintSubtle = false, icon, iconSize, action, compact = false, prominent = false, className, children,
}: EmptyStateProps): ReactNode {
  const px = iconSize ?? (prominent ? 28 : compact ? 16 : 20)
  const renderedIcon = typeof icon === 'string' ? (icon !== '' ? <HelmxIcon name={icon} size={px} /> : null) : hasRenderable(icon) ? icon : null
  return (
    <div className={joinClass('empty-state', compact ? 'empty-state-compact' : prominent ? 'empty-state-prominent' : undefined, className)}>
      {renderedIcon !== null && <div className="empty-state-icon">{renderedIcon}</div>}
      {hasRenderable(title) && <p className="empty-state-title">{title}</p>}
      {hasRenderable(hint) && <p className={joinClass('empty-state-hint', hintSubtle ? 'text-subtle' : undefined)}>{hint}</p>}
      {hasRenderable(action) && <div className="empty-state-action">{action}</div>}
      {children}
    </div>
  )
}

export interface LoadingStateProps {
  label?: ReactNode
  iconSize?: number
  className?: string
  style?: CSSProperties
}

export function LoadingState({ label, iconSize = 12, className, style }: LoadingStateProps): ReactNode {
  const t = useUiTranslator()
  return (
    <div className={joinClass('loading-state', className)} role="status" style={style}>
      <HelmxIcon name="loader" size={iconSize} className="spin-slow" />
      <span>{label ?? t(uiCopy.loading)}</span>
    </div>
  )
}

export interface ViewBoundaryProps {
  children: ReactNode
  label?: string
}

class RenderBoundary extends Component<ViewBoundaryProps & { translate: LocaleTranslator }, { hasError: boolean; message: string }> {
  state = { hasError: false, message: '' }
  static getDerivedStateFromError(error: unknown) {
    return { hasError: true, message: error instanceof Error ? error.message : String(error) }
  }
  render() {
    if (!this.state.hasError) return this.props.children
    const t = this.props.translate
    const label = this.props.label ?? t(uiCopy.view)
    return (
      <div className="callout callout-error" role="alert">
        <HelmxIcon name="alert-triangle" />
        <div>
          <strong>{t({ en: `${label} failed to render`, 'zh-CN': `${label}渲染失败` })}</strong>
          <p className="selectable">{this.state.message.trim() || t(uiCopy.unknownRenderError)}</p>
          <button className="btn btn-sm" onClick={() => this.setState({ hasError: false, message: '' })}>{t(uiCopy.renderAgain)}</button>
        </div>
      </div>
    )
  }
}

export function ViewBoundary(props: ViewBoundaryProps): ReactNode {
  return <RenderBoundary {...props} translate={useUiTranslator()} />
}
