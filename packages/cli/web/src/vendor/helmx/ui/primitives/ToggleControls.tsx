import React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { useToggleControl } from './primitive-helpers.js'

export interface SwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  invalid?: boolean
  required?: boolean
  label?: React.ReactNode
  id?: string
  name?: string
  title?: string
  className?: string
  style?: React.CSSProperties
  'aria-label'?: string
  'aria-describedby'?: string
}

export interface CheckboxProps extends SwitchProps {
  indeterminate?: boolean
}

interface ToggleFrameProps extends SwitchProps {
  controlRole: 'switch' | 'checkbox'
  ariaChecked: boolean | 'mixed'
  wrapClass: string
  buttonClass: string
  labelClass: string
  indicator: React.ReactNode
  forwardedRef: React.ForwardedRef<HTMLButtonElement>
}

function ToggleFrame({
  checked, onChange, disabled = false, invalid, required, label, id, name, title, style,
  'aria-label': ariaLabel, 'aria-describedby': ariaDescribedBy, controlRole, ariaChecked,
  wrapClass, buttonClass, labelClass, indicator, forwardedRef,
}: ToggleFrameProps) {
  const control = useToggleControl({ checked, onChange, disabled, invalid, required, label, id, 'aria-label': ariaLabel, 'aria-describedby': ariaDescribedBy })
  return (
    <span className={wrapClass} style={style} title={title}>
      <button
        ref={forwardedRef}
        type="button"
        role={controlRole}
        id={control.controlId}
        name={name}
        aria-checked={ariaChecked}
        aria-label={control.ariaLabel}
        aria-invalid={control.ariaInvalid}
        aria-required={control.ariaRequired}
        aria-describedby={control.ariaDescribedBy}
        disabled={disabled}
        className={buttonClass}
        onClick={control.onClick}
        onKeyDown={control.onKeyDown}
        title={title}
      >
        {indicator}
      </button>
      {control.hasOwnLabel ? <label htmlFor={control.controlId} className={labelClass}>{label}</label> : null}
    </span>
  )
}

export const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(function Switch(props, ref) {
  return (
    <ToggleFrame
      {...props}
      forwardedRef={ref}
      controlRole="switch"
      ariaChecked={props.checked}
      wrapClass={joinClass('helmx-switch-wrap', props.disabled && 'is-disabled', props.className)}
      buttonClass={joinClass('helmx-switch', props.checked && 'is-checked')}
      labelClass="helmx-switch-label"
      indicator={<span className="helmx-switch-thumb" />}
    />
  )
})
Switch.displayName = 'Switch'

export const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(function Checkbox({ indeterminate = false, ...props }, ref) {
  return (
    <ToggleFrame
      {...props}
      forwardedRef={ref}
      controlRole="checkbox"
      ariaChecked={indeterminate ? 'mixed' : props.checked}
      wrapClass={joinClass('helmx-checkbox-wrap', props.disabled && 'is-disabled', props.className)}
      buttonClass={joinClass('helmx-checkbox', props.checked && 'is-checked', indeterminate && 'is-indeterminate')}
      labelClass="helmx-checkbox-label"
      indicator={
        indeterminate
          ? <HelmxIcon name="minus" size={10} className="helmx-checkbox-icon" />
          : props.checked
            ? <HelmxIcon name="check" size={10} className="helmx-checkbox-icon" />
            : null
      }
    />
  )
})
Checkbox.displayName = 'Checkbox'
