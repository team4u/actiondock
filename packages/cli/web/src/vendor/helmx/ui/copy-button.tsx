import { useEffect, useRef, useState } from 'react'
import { copyToClipboard } from './clipboard.js'
import { HelmxIcon, type HelmxIconName } from './icons.js'
import { joinClass } from './join-class.js'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuRoot, DropdownMenuTrigger } from './primitives/DropdownMenu.js'
import { useUiTranslator } from './ui-locale-context.js'
import { uiCopy } from './ui-copy.js'

export interface CopyOption {
  id: string
  label: string
  text: string
  description?: string
  icon?: HelmxIconName
}

export interface CopyButtonProps {
  text?: string
  options?: ReadonlyArray<CopyOption>
  label?: string
  /** 图标态（无 `label`）的无障碍名；已复制 / 失败态仍播报状态。 */
  ariaLabel?: string
  responsiveLabel?: boolean
  title?: string
  className?: string
  menuAlign?: 'start' | 'center' | 'end'
  menuSide?: 'top' | 'bottom' | 'left' | 'right'
  menuInline?: boolean
}

export function CopyButton({
  text, options, label, ariaLabel: ariaLabelProp, responsiveLabel = false, title, className = 'btn btn-ghost btn-sm',
  menuAlign = 'end', menuSide = 'bottom', menuInline = false,
}: CopyButtonProps) {
  const t = useUiTranslator()
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const menuOptions = options && options.length > 0 ? options : undefined
  const isMenuMode = menuOptions !== undefined && menuOptions.length >= 2
  const directText = !isMenuMode ? (menuOptions?.length === 1 ? menuOptions[0]!.text : text) : undefined
  const sourceKey = isMenuMode ? `menu:${menuOptions.map((o) => `${o.id}\0${o.text}`).join('\0')}` : `direct:${directText ?? ''}`
  const [prevSourceKey, setPrevSourceKey] = useState(sourceKey)
  if (prevSourceKey !== sourceKey) {
    setPrevSourceKey(sourceKey)
    if (status !== 'idle') setStatus('idle')
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  const performCopy = async (value: string): Promise<void> => {
    const ok = await copyToClipboard(value)
    if (!mountedRef.current) return
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    setStatus(ok ? 'copied' : 'failed')
    timerRef.current = setTimeout(() => { if (mountedRef.current) setStatus('idle') }, ok ? 1500 : 2000)
  }

  if (!isMenuMode && directText === undefined) return null

  const copied = status === 'copied'
  const failed = status === 'failed'
  const stateIconName: HelmxIconName = copied ? 'check' : failed ? 'alert-circle' : 'copy'
  const visibleLabel = label !== undefined ? (copied ? t(uiCopy.copied) : failed ? t(uiCopy.copyFailed) : label) : null
  const accessibleName = copied ? t(uiCopy.copied) : failed ? t(uiCopy.copyFailed) : (label ?? ariaLabelProp ?? t(uiCopy.copy))
  const resolvedTitle = copied ? t(uiCopy.copied) : failed ? t(uiCopy.copyFailureHint) : (title ?? t(isMenuMode ? uiCopy.copyOptions : uiCopy.copy))
  const labelNode = visibleLabel !== null ? <span className={responsiveLabel ? 'pane-action-label' : undefined}>{visibleLabel}</span> : null

  if (!isMenuMode) {
    return (
      <button
        type="button"
        className={className}
        data-copied={copied ? 'true' : undefined}
        data-copy-failed={failed ? 'true' : undefined}
        onClick={(e) => { e.stopPropagation(); void performCopy(directText!) }}
        title={resolvedTitle}
        aria-label={accessibleName}
      >
        <HelmxIcon name={stateIconName} size={12} />
        {labelNode}
      </button>
    )
  }

  return (
    <DropdownMenuRoot>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={joinClass(className, 'helmx-copy-menu-trigger')}
          data-copied={copied ? 'true' : undefined}
          data-copy-failed={failed ? 'true' : undefined}
          onClick={(e) => e.stopPropagation()}
          title={resolvedTitle}
          aria-label={accessibleName}
        >
          <HelmxIcon name={stateIconName} size={12} />
          {labelNode}
          <HelmxIcon name="chevron-down" size={9} className="helmx-copy-menu-chevron" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent portalled inline={menuInline} side={menuSide} align={menuAlign} sideOffset={6} className="helmx-copy-menu-content">
        {menuOptions.map((opt) => (
          <DropdownMenuItem
            key={opt.id}
            icon={opt.icon}
            description={opt.description}
            onClick={(e) => e.stopPropagation()}
            onSelect={() => { void performCopy(opt.text) }}
          >
            {opt.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenuRoot>
  )
}
