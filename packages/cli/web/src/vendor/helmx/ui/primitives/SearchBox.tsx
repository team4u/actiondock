import { useCallback, useContext, useRef, type AriaAttributes, type AriaRole, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { assignRef } from '../has-renderable.js'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { isImeComposingEvent, ScreenToolbarContext } from './primitive-helpers.js'

export type SearchBoxVariant = 'default' | 'toolbar'
export type SearchBoxSize = 'sm' | 'md'
export type SearchBoxSurface = 'default' | 'subtle' | 'frameless'

const VARIANT_CLASS: Record<SearchBoxVariant, string> = { default: 'search-box', toolbar: 'search-box search-box-toolbar' }
const SURFACE_CLASS: Record<SearchBoxSurface, string | undefined> = { default: undefined, subtle: 'search-box-subtle', frameless: 'search-box-frameless' }

function mergeUniqueClasses(...parts: Array<string | undefined>): string {
  const seen = new Set<string>()
  for (const part of parts) {
    if (!part) continue
    for (const token of part.split(/\s+/)) if (token) seen.add(token)
  }
  return [...seen].join(' ')
}

export interface SearchBoxProps {
  value: string
  onChange: (nextValue: string) => void
  variant?: SearchBoxVariant
  size?: SearchBoxSize
  surface?: SearchBoxSurface
  placeholder?: string
  ariaLabel?: string
  clearLabel?: string
  className?: string
  inputClassName?: string
  clearButtonClassName?: string
  icon?: ReactNode
  clearIcon?: ReactNode
  inputRef?: Ref<HTMLInputElement>
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
  disabled?: boolean
  style?: CSSProperties
  clearable?: boolean
  onCleared?: () => void
  clearOnEscape?: boolean
  inputRole?: AriaRole
  ariaAutocomplete?: AriaAttributes['aria-autocomplete']
  ariaControls?: string
  ariaExpanded?: boolean
  ariaActiveDescendant?: string
}

export function SearchBox({
  value, onChange, variant = 'default', size = 'md', surface = 'default', placeholder, ariaLabel, clearLabel,
  className, inputClassName, clearButtonClassName = 'btn btn-ghost btn-sm search-box-clear', icon,
  clearIcon = <HelmxIcon name="x" size={12} />, inputRef, onKeyDown, disabled = false, style,
  clearable = true, onCleared, clearOnEscape, inputRole, ariaAutocomplete, ariaControls, ariaExpanded, ariaActiveDescendant,
}: SearchBoxProps): ReactNode {
  const t = useUiTranslator()
  const inScreenToolbar = useContext(ScreenToolbarContext)
  const internalInputRef = useRef<HTMLInputElement | null>(null)
  const assignInputRef = useCallback((node: HTMLInputElement | null) => {
    internalInputRef.current = node
    assignRef(inputRef, node)
  }, [inputRef])
  const escapeClearEnabled = clearOnEscape ?? (variant === 'toolbar' || inScreenToolbar)
  const resolvedClearLabel = clearLabel ?? t(uiCopy.clear)
  const containerClass = mergeUniqueClasses(VARIANT_CLASS[variant], SURFACE_CLASS[surface], className, size === 'sm' ? 'search-box-sm' : undefined)

  return (
    <div className={containerClass} style={style}>
      {icon !== undefined ? icon : <HelmxIcon name="search" size={size === 'sm' ? 13 : 14} />}
      <input
        ref={assignInputRef}
        type="text"
        className={inputClassName}
        value={value}
        placeholder={placeholder}
        role={inputRole}
        aria-label={ariaLabel}
        aria-autocomplete={ariaAutocomplete}
        aria-controls={ariaControls}
        aria-expanded={ariaExpanded}
        aria-activedescendant={ariaActiveDescendant}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          onKeyDown?.(e)
          if (!escapeClearEnabled || disabled || e.defaultPrevented || isImeComposingEvent(e)) return
          if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            e.preventDefault()
            e.stopPropagation()
            if (value !== '') {
              onChange('')
              onCleared?.()
            } else {
              e.currentTarget.blur()
            }
          }
        }}
      />
      {clearable && value !== '' && (
        <button
          type="button"
          className={clearButtonClassName}
          title={resolvedClearLabel}
          aria-label={resolvedClearLabel}
          disabled={disabled}
          onClick={() => {
            onChange('')
            internalInputRef.current?.focus({ preventScroll: true })
            onCleared?.()
          }}
        >
          {clearIcon}
        </button>
      )}
    </div>
  )
}
