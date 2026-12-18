import React, { createContext, forwardRef, useCallback, useContext, useEffect, useRef, useState } from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'
import { joinClass } from '../join-class.js'
import { useHorizontalOverflow } from './use-horizontal-overflow.js'
import type { SegmentedControlItem, SegmentedControlProps, TabsContextValue, TabsSize, TabsVariant } from './primitive-helpers.js'

export type { TabsVariant, TabsSize, SegmentedControlItem, SegmentedControlProps, TabsContextValue }

const VARIANT_CLASSES: Record<TabsVariant, { root: string; list: string; trigger: string; active: string }> = {
  underline: { root: 'helmx-tabs-underline', list: 'tabs-bar', trigger: 'tab-btn', active: 'tab-btn-active' },
  segmented: { root: 'helmx-tabs-segmented', list: 'segmented-control', trigger: 'segmented-control-btn', active: 'is-active' },
  pills: { root: 'helmx-tabs-pills', list: 'tabs-pills', trigger: 'tabs-pill', active: 'is-active' },
}
const ROOT_SIZE_CLASS: Record<TabsSize, string> = { sm: 'helmx-tabs-sm', md: 'helmx-tabs-md' }
const hasToken = (cls: string, token: string): boolean => cls !== '' && cls.split(/\s+/).includes(token)

const TabsContext = createContext<TabsContextValue>({ variant: 'underline' })
const TabsListContext = createContext<{ variant: TabsVariant }>({ variant: 'underline' })

export interface TabsProps extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root> {
  variant?: TabsVariant
  size?: TabsSize
}

const TabsRoot = forwardRef<React.ComponentRef<typeof TabsPrimitive.Root>, TabsProps>(function Tabs(
  { variant = 'underline', size, value, defaultValue, onValueChange, className, ...props },
  ref,
) {
  const isControlled = value !== undefined
  const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue ?? '')
  const activeValue = isControlled ? value : uncontrolledValue
  const activeValueRef = useRef(activeValue)
  activeValueRef.current = activeValue
  const pendingEmissionRef = useRef<string | undefined>(undefined)

  const handleValueChange = (newVal: string): void => {
    if (newVal === activeValueRef.current || newVal === pendingEmissionRef.current) return
    pendingEmissionRef.current = newVal
    queueMicrotask(() => {
      if (pendingEmissionRef.current === newVal) pendingEmissionRef.current = undefined
    })
    if (!isControlled) setUncontrolledValue(newVal)
    onValueChange?.(newVal)
  }

  return (
    <TabsContext.Provider value={{ value: activeValue, onValueChange: handleValueChange, variant, size }}>
      <TabsPrimitive.Root
        ref={ref}
        value={activeValue}
        onValueChange={handleValueChange}
        className={joinClass('helmx-tabs', VARIANT_CLASSES[variant].root, size ? ROOT_SIZE_CLASS[size] : undefined, className)}
        {...props}
      />
    </TabsContext.Provider>
  )
})

export interface TabsListProps extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.List> {
  variant?: TabsVariant
  size?: TabsSize
  scrollable?: boolean
}

export const TabsList = forwardRef<React.ComponentRef<typeof TabsPrimitive.List>, TabsListProps>(function TabsList(
  { variant: variantProp, size: _size, scrollable = false, className = '', children, ...props },
  ref,
) {
  const context = useContext(TabsContext)
  const resolvedVariant = variantProp ?? context.variant
  const localRef = useRef<HTMLDivElement | null>(null)
  const setMergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref !== null) ref.current = node
    },
    [ref],
  )
  const overflow = useHorizontalOverflow(localRef, { enabled: scrollable, layoutKey: React.Children.count(children) })
  const baseClass = VARIANT_CLASSES[resolvedVariant].list

  return (
    <TabsListContext.Provider value={{ variant: resolvedVariant }}>
      <TabsPrimitive.List
        ref={setMergedRef}
        className={joinClass(
          hasToken(className, baseClass) ? undefined : baseClass,
          scrollable && !hasToken(className, 'helmx-tabs-scrollable') ? 'helmx-tabs-scrollable' : undefined,
          scrollable && !hasToken(className, 'helmx-scroll-fade-x') ? 'helmx-scroll-fade-x' : undefined,
          className,
        )}
        data-overflow-left={scrollable && overflow.left ? 'true' : undefined}
        data-overflow-right={scrollable && overflow.right ? 'true' : undefined}
        {...props}
      >
        {children}
      </TabsPrimitive.List>
    </TabsListContext.Provider>
  )
})

export interface TabsTriggerProps extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> {
  variant?: TabsVariant
}

export const TabsTrigger = forwardRef<React.ComponentRef<typeof TabsPrimitive.Trigger>, TabsTriggerProps>(
  function TabsTrigger(
    { variant: variantProp, className = '', value, disabled, onClick, onMouseDown, onKeyDown, onBlur, ...props },
    ref,
  ) {
    const rootCtx = useContext(TabsContext)
    const listCtx = useContext(TabsListContext)
    const { trigger: baseClass, active: activeToken } = VARIANT_CLASSES[variantProp ?? listCtx.variant ?? rootCtx.variant]
    const isActive = rootCtx.value !== undefined && rootCtx.value === value
    const suppressNextClickRef = useRef(false)

    useEffect(() => {
      if (!isActive) suppressNextClickRef.current = false
    }, [rootCtx.value, isActive])

    return (
      <TabsPrimitive.Trigger
        ref={ref}
        value={value}
        disabled={disabled}
        className={joinClass(
          hasToken(className, baseClass) ? undefined : baseClass,
          isActive && !hasToken(className, activeToken) ? activeToken : undefined,
          className,
        )}
        onMouseDown={(e) => { suppressNextClickRef.current = true; onMouseDown?.(e) }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === ' ' || e.key === 'Enter')) suppressNextClickRef.current = true
          onKeyDown?.(e)
        }}
        onBlur={(e) => { suppressNextClickRef.current = false; onBlur?.(e) }}
        onClick={(e) => {
          onClick?.(e)
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false
            return
          }
          if (!e.defaultPrevented && !e.ctrlKey && e.button === 0 && !disabled && rootCtx.onValueChange && rootCtx.value !== value) {
            rootCtx.onValueChange(value)
          }
        }}
        {...props}
      />
    )
  },
)

export interface TabsContentProps extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content> {}

export const TabsContent = forwardRef<React.ComponentRef<typeof TabsPrimitive.Content>, TabsContentProps>(
  function TabsContent({ className = '', ...props }, ref) {
    return <TabsPrimitive.Content ref={ref} className={joinClass('tabs-content', className)} {...props} />
  },
)

export interface TabCountProps extends React.ComponentPropsWithoutRef<'span'> {}

export const TabCount = forwardRef<HTMLSpanElement, TabCountProps>(function TabCount({ className = '', ...props }, ref) {
  return <span ref={ref} className={joinClass('helmx-tab-count', 'tabular-nums', className)} {...props} />
})

export type TabsCompoundComponent = typeof TabsRoot & {
  List: typeof TabsList
  Trigger: typeof TabsTrigger
  Content: typeof TabsContent
  Count: typeof TabCount
}

export const Tabs: TabsCompoundComponent = Object.assign(TabsRoot, {
  List: TabsList,
  Trigger: TabsTrigger,
  Content: TabsContent,
  Count: TabCount,
})

export function SegmentedControl<T extends string = string>({
  value,
  defaultValue,
  onValueChange,
  items,
  size,
  disabled = false,
  className = '',
  rootClassName = '',
  style,
  'aria-label': ariaLabel,
}: SegmentedControlProps<T>) {
  return (
    <Tabs value={value} defaultValue={defaultValue} onValueChange={onValueChange as (val: string) => void} variant="segmented" size={size} className={rootClassName} style={style}>
      <TabsList className={className} aria-label={ariaLabel}>
        {items.map((item) => (
          <TabsTrigger key={item.value} value={item.value} disabled={disabled || item.disabled} title={item.title} aria-label={item.ariaLabel} className={item.className} onClick={item.onClick}>
            {item.icon}
            {item.label}
            {item.badge}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}
