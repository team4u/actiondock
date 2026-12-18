import { isValidElement, useId, type ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { normalizeStatusLightTone, statusLightDotClass, type StatusLightTone } from './status-light-model.js'

export type StatusLightSize = 'sm' | 'md'

interface StatusLightBaseProps {
  className?: string
  size?: StatusLightSize
  title?: string
  role?: 'img' | 'status'
}

export type StatusLightProps = StatusLightBaseProps &
  (
    | { status: string; tone?: never; decorative?: false; label?: ReactNode; 'aria-label'?: string }
    | { tone: StatusLightTone; status?: never; decorative?: false; label: string; 'aria-label'?: string }
    | { tone: StatusLightTone; status?: never; decorative?: false; label?: ReactNode; 'aria-label': string }
    | { tone: StatusLightTone; status?: never; decorative: true; label?: never; 'aria-label'?: never }
  )

const nonBlank = (v: string | undefined): string | undefined => {
  const t = v?.trim()
  return t ? t : undefined
}

function hasNonBlankNodeText(node: ReactNode): boolean {
  if (typeof node === 'string') return node.trim().length > 0
  if (typeof node === 'number') return true
  if (Array.isArray(node)) return node.some(hasNonBlankNodeText)
  if (isValidElement<{ children?: ReactNode }>(node)) return hasNonBlankNodeText(node.props.children)
  return false
}

export function StatusLight(props: StatusLightProps): ReactNode {
  const srLabelId = useId()
  const tone: StatusLightTone = props.tone !== undefined ? props.tone : normalizeStatusLightTone(props.status)
  const className = joinClass('helmx-status-light', props.size === 'sm' ? 'helmx-status-light-sm' : undefined, `helmx-status-light-${tone}`, props.className)
  if (props.decorative === true) {
    return (
      <span className={className} data-tone={tone} title={props.title} aria-hidden="true">
        <span className={statusLightDotClass(tone)} />
      </span>
    )
  }
  const textLabel = typeof props.label === 'string' ? nonBlank(props.label) : typeof props.label === 'number' ? String(props.label) : undefined
  const hasRichLabel = textLabel === undefined && typeof props.label !== 'string' && typeof props.label !== 'number' && hasNonBlankNodeText(props.label)
  const ariaLabel = nonBlank(props['aria-label']) ?? textLabel ?? (hasRichLabel ? undefined : nonBlank(props.status) ?? tone)
  const ariaLabelledBy = ariaLabel === undefined && hasRichLabel ? srLabelId : undefined
  return (
    <span
      className={className}
      data-tone={tone}
      role={props.role ?? 'img'}
      title={props.title}
      {...(ariaLabel !== undefined ? { 'aria-label': ariaLabel } : {})}
      {...(ariaLabelledBy !== undefined ? { 'aria-labelledby': ariaLabelledBy } : {})}
    >
      <span className={statusLightDotClass(tone)} aria-hidden="true" />
      {textLabel !== undefined || hasRichLabel ? <span id={ariaLabelledBy} className="helmx-sr-only">{props.label}</span> : null}
    </span>
  )
}
