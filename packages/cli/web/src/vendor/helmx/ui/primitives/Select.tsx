import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import * as RadixSelect from '@radix-ui/react-select'
import { getNonce } from 'get-nonce'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { FieldContext, mergeAriaDescribedBy, useFieldContext } from './field-context.js'
import { Popover, PopoverContent, PopoverTrigger } from './Popover.js'
import { SearchBox } from './SearchBox.js'
import { findEdgeEnabledIndex, findSteppedEnabledIndex, scrollListItemIntoView, useListHoverGuard } from './roving-nav.js'
import {
  isImeComposingEvent,
  useOverlayChildStyle,
  type MultiSelectChangeEvent,
  type SelectChangeEvent,
  type SelectOption,
} from './primitive-helpers.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { joinClass } from '../join-class.js'

export type { MultiSelectChangeEvent, SelectChangeEvent, SelectOption }

export interface BaseSelectProps<T extends string = string> {
  options: ReadonlyArray<SelectOption<T>>
  disabled?: boolean
  prefixIcon?: string
  placeholder?: string
  className?: string
  style?: React.CSSProperties
  size?: 'sm' | 'md'
  invalid?: boolean
  required?: boolean
  'aria-label'?: string
  'aria-describedby'?: string
  id?: string
  name?: string
  direction?: 'down' | 'up' | 'auto'
  open?: boolean
  onOpenChange?: (open: boolean) => void
  inline?: boolean
  popoverClassName?: string
}

export interface SingleSelectProps<T extends string = string> extends BaseSelectProps<T> {
  multiple?: false
  value: T
  onChange: (event: SelectChangeEvent<T>) => void
}

export interface MultiSelectProps<T extends string = string> extends BaseSelectProps<T> {
  multiple: true
  value: readonly T[] | T[]
  onChange?: (event: MultiSelectChangeEvent<T>) => void
  onValuesChange?: (values: T[]) => void
  showActions?: boolean
  searchable?: boolean
  renderTriggerLabel?: (selectedValues: T[], options: ReadonlyArray<SelectOption<T>>) => React.ReactNode
}

export type SelectProps<T extends string = string> = SingleSelectProps<T> | MultiSelectProps<T>

export function SelectPortal({
  inline = false,
  children,
  container,
}: RadixSelect.SelectPortalProps & { inline?: boolean }) {
  const target = useFloatingPortalContainer(container)
  if (inline || typeof window === 'undefined') return <>{children}</>
  return (
    <RadixSelect.Portal container={target ?? (typeof document !== 'undefined' ? document.body : undefined)}>
      {children}
    </RadixSelect.Portal>
  )
}

function useSharedSelectState<T extends string>(props: BaseSelectProps<T>, onClose?: () => void) {
  const t = useUiTranslator()
  const generatedId = useId()
  const field = useFieldContext()
  const [internalOpen, setInternalOpen] = useState(false)
  const isControlled = props.open !== undefined
  const isOpen = isControlled ? props.open! : internalOpen
  const handleOpenChange = (nextOpen: boolean) => {
    if (!isControlled) setInternalOpen(nextOpen)
    if (!nextOpen) onClose?.()
    props.onOpenChange?.(nextOpen)
  }
  return {
    t,
    resolvedPlaceholder: props.placeholder ?? t(uiCopy.select),
    selectId: props.id ?? field?.controlId ?? generatedId,
    resolvedInvalid: props.invalid ?? field?.invalid ?? false,
    resolvedRequired: props.required ?? (field?.required === true ? true : undefined),
    resolvedDescribedBy: mergeAriaDescribedBy(props['aria-describedby'], field?.describedBy),
    isOpen,
    handleOpenChange,
    popperSide: (props.direction === 'up' ? 'top' : props.direction === 'down' ? 'bottom' : undefined) as 'top' | 'bottom' | undefined,
    layeredPopoverStyle: useOverlayChildStyle(),
    pluginScopeId: useUiScopeId(),
  }
}

function SingleSelectInner<T extends string = string>(props: SingleSelectProps<T>) {
  const {
    value,
    options,
    onChange,
    disabled = false,
    prefixIcon,
    className = '',
    style,
    size,
    'aria-label': ariaLabel,
    name,
    inline = false,
    popoverClassName,
  } = props
  const s = useSharedSelectState(props)
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])

  const selectedOption = options.find((opt) => opt.value === value)
  const displayedLabel = (
    <span className={joinClass('helmx-select-label', selectedOption ? undefined : 'helmx-select-placeholder')}>
      {selectedOption ? selectedOption.label : s.resolvedPlaceholder}
    </span>
  )

  return (
    <div className={joinClass('helmx-select', size ? `helmx-select-${size}` : undefined, className)} style={style}>
      <RadixSelect.Root
        value={value}
        onValueChange={(val: string) => { if (val !== value) onChange({ target: { value: val as T, name } }) }}
        disabled={disabled}
        required={s.resolvedRequired}
        name={name}
        open={s.isOpen}
        onOpenChange={s.handleOpenChange}
      >
        <RadixSelect.Trigger
          id={s.selectId}
          className="helmx-select-trigger"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-invalid={s.resolvedInvalid ? true : undefined}
          aria-required={s.resolvedRequired}
          aria-describedby={s.resolvedDescribedBy}
          aria-haspopup="listbox"
          title={selectedOption && typeof selectedOption.label === 'string' ? selectedOption.label : undefined}
        >
          {prefixIcon ? <HelmxIcon name={prefixIcon} size={12} className="helmx-select-prefix" /> : null}
          <RadixSelect.Value placeholder={displayedLabel}>{displayedLabel}</RadixSelect.Value>
          <RadixSelect.Icon asChild>
            <HelmxIcon name="chevron-down" size={12} className={joinClass('helmx-select-chevron', s.isOpen ? 'helmx-select-chevron-open' : undefined)} />
          </RadixSelect.Icon>
        </RadixSelect.Trigger>

        {s.isOpen || mounted ? (
          <SelectPortal inline={inline}>
            <RadixSelect.Content
              position="popper"
              side={s.popperSide}
              sideOffset={4}
              avoidCollisions
              data-plugin-id={s.pluginScopeId}
              className={joinClass('helmx-select-popover', popoverClassName)}
              style={s.layeredPopoverStyle}
            >
              <RadixSelect.Viewport className="helmx-select-viewport" nonce={getNonce()}>
                {options.map((opt) => (
                  <RadixSelect.Item
                    key={opt.value}
                    value={opt.value}
                    disabled={opt.disabled}
                    textValue={typeof opt.label === 'string' ? opt.label : String(opt.value)}
                    className={joinClass('helmx-select-option', opt.value === value ? 'selected' : undefined)}
                  >
                    {opt.icon ? <HelmxIcon name={opt.icon} size={12} className="helmx-select-option-icon" /> : null}
                    <RadixSelect.ItemText asChild>
                      <span className="helmx-select-option-label" title={typeof opt.label === 'string' ? opt.label : undefined}>
                        {opt.label}
                      </span>
                    </RadixSelect.ItemText>
                    {opt.meta ? <span className="helmx-select-option-meta">{opt.meta}</span> : null}
                    <RadixSelect.ItemIndicator asChild>
                      <HelmxIcon name="check" size={12} className="helmx-select-check" />
                    </RadixSelect.ItemIndicator>
                  </RadixSelect.Item>
                ))}
              </RadixSelect.Viewport>
            </RadixSelect.Content>
          </SelectPortal>
        ) : null}
      </RadixSelect.Root>
    </div>
  )
}

function MultiSelectInner<T extends string = string>(props: MultiSelectProps<T>) {
  const {
    value,
    options,
    onChange,
    onValuesChange,
    disabled = false,
    prefixIcon,
    className = '',
    style,
    size,
    'aria-label': ariaLabel,
    name,
    inline = false,
    showActions = true,
    searchable = true,
    renderTriggerLabel,
    popoverClassName,
  } = props
  const [searchTerm, setSearchTerm] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const optionRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const keyboardNavScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()
  const s = useSharedSelectState(props, () => {
    setSearchTerm('')
    setActiveIndex(-1)
  })
  const listboxId = `${s.selectId}-listbox`

  useEffect(() => {
    if (!s.isOpen) {
      keyboardNavScrollRef.current = false
      hoverGuard.unlock()
      setSearchTerm('')
      setActiveIndex(-1)
    }
  }, [s.isOpen, hoverGuard])

  useEffect(() => {
    if (!s.isOpen || !keyboardNavScrollRef.current) return
    keyboardNavScrollRef.current = false
    if (activeIndex >= 0) scrollListItemIntoView(optionRefs.current.get(activeIndex), viewportRef.current)
  }, [s.isOpen, activeIndex])

  const selectedValues = useMemo(() => Array.from(value ?? []), [value])
  const selectedSet = useMemo(() => new Set<T>(selectedValues), [selectedValues])

  const commitChange = (nextValues: T[]) => {
    onChange?.({ target: { value: nextValues, name } })
    onValuesChange?.(nextValues)
  }

  const toggleValue = (val: T) => {
    if (disabled) return
    commitChange(selectedSet.has(val) ? selectedValues.filter((v) => v !== val) : [...selectedValues, val])
  }

  const filteredOptions = useMemo(() => {
    const term = searchTerm.toLowerCase().trim()
    if (!term) return options
    return options.filter((opt) => {
      const labelStr = typeof opt.label === 'string' ? opt.label : String(opt.value)
      return (
        labelStr.toLowerCase().includes(term) ||
        String(opt.value).toLowerCase().includes(term) ||
        (typeof opt.description === 'string' && opt.description.toLowerCase().includes(term))
      )
    })
  }, [options, searchTerm])

  const triggerLabel = useMemo(() => {
    if (renderTriggerLabel) return renderTriggerLabel(selectedValues, options)
    if (selectedValues.length === 0) {
      return <span className="helmx-select-label helmx-select-placeholder">{s.resolvedPlaceholder}</span>
    }
    if (selectedValues.length === 1) {
      const match = options.find((opt) => opt.value === selectedValues[0])
      return <span className="helmx-select-label">{match ? match.label : selectedValues[0]}</span>
    }
    const allCount = options.filter((opt) => !opt.disabled).length
    const text =
      selectedValues.length === allCount && allCount > 0
        ? s.t({ en: `All selected (${selectedValues.length})`, 'zh-CN': `已全选 (${selectedValues.length})` })
        : s.t({ en: `${selectedValues.length} selected`, 'zh-CN': `已选择 ${selectedValues.length} 项` })
    return <span className="helmx-select-label">{text}</span>
  }, [renderTriggerLabel, selectedValues, options, s])

  const isDisabledAt = (i: number) => filteredOptions[i]?.disabled === true

  const handlePopoverKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const tag = (e.target as HTMLElement | null)?.tagName
    const inInput = tag === 'INPUT'
    const inButton = tag === 'BUTTON'
    const len = filteredOptions.length
    const lockHoverForKeyboard = () => {
      hoverGuard.lock((target) => {
        if (!(target instanceof Node)) return
        for (const [optIdx, el] of optionRefs.current.entries()) {
          if (el.isConnected && el.contains(target)) {
            if (!isDisabledAt(optIdx)) {
              keyboardNavScrollRef.current = false
              setActiveIndex(optIdx)
            }
            return
          }
        }
      })
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      keyboardNavScrollRef.current = true
      lockHoverForKeyboard()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((prev) => findSteppedEnabledIndex(len, prev, step, true, isDisabledAt))
    } else if (!inInput && (e.key === 'Home' || e.key === 'End')) {
      e.preventDefault()
      keyboardNavScrollRef.current = true
      lockHoverForKeyboard()
      setActiveIndex(findEdgeEnabledIndex(len, e.key === 'End', isDisabledAt))
    } else if ((e.key === 'Enter' && !inButton) || (e.key === ' ' && !inInput && !inButton)) {
      const activeOpt = activeIndex >= 0 ? filteredOptions[activeIndex] : undefined
      if (activeOpt && !activeOpt.disabled) {
        e.preventDefault()
        toggleValue(activeOpt.value)
      }
    }
  }

  const activeOpt = activeIndex >= 0 && activeIndex < filteredOptions.length ? filteredOptions[activeIndex] : undefined
  const activeOptionId = activeOpt && !activeOpt.disabled ? `${listboxId}-opt-${activeIndex}` : undefined

  const contentNode = (
    <div ref={viewportRef} className="helmx-select-viewport" style={{ maxHeight: 280, overflowY: 'auto' }} onKeyDown={handlePopoverKeyDown}>
      {searchable && options.length > 4 && (
        <div className="helmx-select-search" onClick={(e) => e.stopPropagation()}>
          <SearchBox
            size="sm"
            surface="subtle"
            clearOnEscape={searchTerm !== ''}
            inputRef={searchInputRef}
            inputRole="combobox"
            ariaExpanded={s.isOpen}
            ariaControls={listboxId}
            ariaAutocomplete="list"
            ariaActiveDescendant={activeOptionId}
            value={searchTerm}
            onChange={(nextValue) => {
              hoverGuard.unlock()
              setSearchTerm(nextValue)
              setActiveIndex(-1)
            }}
            placeholder={s.t(uiCopy.searchPlaceholder)}
            ariaLabel={s.t(uiCopy.searchOptions)}
          />
        </div>
      )}
      {showActions && (
        <div className="helmx-select-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="btn btn-ghost btn-xs helmx-select-action-btn"
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              commitChange(options.filter((opt) => !opt.disabled).map((opt) => opt.value))
            }}
            disabled={disabled}
          >
            {s.t(uiCopy.selectAll)}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-xs helmx-select-action-btn"
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              commitChange([])
            }}
            disabled={disabled || selectedValues.length === 0}
          >
            {s.t(uiCopy.clear)}
          </button>
        </div>
      )}
      <div id={listboxId} role="listbox" aria-multiselectable="true" aria-label={ariaLabel} aria-activedescendant={activeOptionId} tabIndex={0}>
        {filteredOptions.length === 0 ? (
          <div className="helmx-select-empty">{s.t(uiCopy.noMatchingOptions)}</div>
        ) : (
          filteredOptions.map((opt, idx) => {
            const isSelected = selectedSet.has(opt.value)
            return (
              <div
                key={opt.value}
                ref={(node) => {
                  if (node) optionRefs.current.set(idx, node)
                  else optionRefs.current.delete(idx)
                }}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                aria-disabled={opt.disabled}
                data-highlighted={idx === activeIndex && !opt.disabled ? '' : undefined}
                className={joinClass(
                  'helmx-select-option',
                  'helmx-select-multi-option',
                  isSelected ? 'selected' : undefined,
                  opt.disabled ? 'is-disabled' : undefined,
                )}
                onMouseEnter={(e) => {
                  if (!opt.disabled && hoverGuard.allowHover(e)) {
                    keyboardNavScrollRef.current = false
                    setActiveIndex(idx)
                  }
                }}
                onClick={(e) => {
                  e.preventDefault()
                  if (!opt.disabled) {
                    keyboardNavScrollRef.current = false
                    setActiveIndex(idx)
                    toggleValue(opt.value)
                  }
                }}
              >
                <span aria-hidden="true" className={joinClass('helmx-checkbox', 'helmx-select-multi-check', isSelected ? 'is-checked' : undefined, opt.disabled ? 'is-disabled' : undefined)}>
                  {isSelected ? <HelmxIcon name="check" size={10} className="helmx-checkbox-icon" /> : null}
                </span>
                {opt.icon ? <HelmxIcon name={opt.icon} size={12} className="helmx-select-option-icon" /> : null}
                <span className="helmx-select-option-label" title={typeof opt.label === 'string' ? opt.label : undefined}>{opt.label}</span>
                {opt.meta ? <span className="helmx-select-option-meta">{opt.meta}</span> : null}
              </div>
            )
          })
        )}
      </div>
    </div>
  )

  return (
    <div className={joinClass('helmx-select', 'helmx-select-multi', size ? `helmx-select-${size}` : undefined, className)} style={style}>
      <Popover open={s.isOpen} onOpenChange={s.handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            role="combobox"
            id={s.selectId}
            className="helmx-select-trigger"
            disabled={disabled}
            aria-label={ariaLabel}
            aria-invalid={s.resolvedInvalid ? true : undefined}
            aria-required={s.resolvedRequired}
            aria-describedby={s.resolvedDescribedBy}
            aria-haspopup="listbox"
            aria-expanded={s.isOpen}
            aria-controls={listboxId}
          >
            {prefixIcon ? <HelmxIcon name={prefixIcon} size={12} className="helmx-select-prefix" /> : null}
            {triggerLabel}
            <HelmxIcon name="chevron-down" size={12} className={joinClass('helmx-select-chevron', s.isOpen ? 'helmx-select-chevron-open' : undefined)} />
          </button>
        </PopoverTrigger>
        {inline ? (
          <div className={joinClass('helmx-select-popover', popoverClassName)} style={{ position: 'relative', marginTop: 4, ...s.layeredPopoverStyle }}>
            <FieldContext.Provider value={null}>{contentNode}</FieldContext.Provider>
          </div>
        ) : (
          <PopoverContent
            side={s.popperSide}
            sideOffset={4}
            avoidCollisions
            className={joinClass('helmx-select-popover', popoverClassName)}
            onEscapeKeyDown={(event) => {
              if (isImeComposingEvent(event)) {
                event.preventDefault()
                return
              }
              if (searchTerm !== '') {
                event.preventDefault()
                setSearchTerm('')
                setActiveIndex(-1)
                searchInputRef.current?.focus({ preventScroll: true })
              }
            }}
          >
            <FieldContext.Provider value={null}>{contentNode}</FieldContext.Provider>
          </PopoverContent>
        )}
      </Popover>
    </div>
  )
}

export function Select<T extends string = string>(props: SelectProps<T>) {
  return props.multiple === true ? <MultiSelectInner<T> {...props} /> : <SingleSelectInner {...props} />
}

export function MultiSelect<T extends string = string>(props: Omit<MultiSelectProps<T>, 'multiple'>) {
  return <Select<T> multiple {...props} />
}
