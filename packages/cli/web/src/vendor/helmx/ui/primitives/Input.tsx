import * as React from 'react'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { useFieldControlProps } from './field-context.js'

export type InputSize = 'sm' | 'md'

export interface InputProps extends Omit<React.ComponentPropsWithoutRef<'input'>, 'size' | 'prefix'> {
  size?: InputSize
  invalid?: boolean
  mono?: boolean
  htmlSize?: number
  prefix?: React.ReactNode
  suffix?: React.ReactNode
  inputClassName?: string
}

export interface TextareaProps extends React.ComponentPropsWithoutRef<'textarea'> {
  invalid?: boolean
  mono?: boolean
}

const INPUT_SIZE_CLASS: Record<InputSize, string> = { md: 'input', sm: 'input input-sm' }

export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = 'md', invalid, mono = false, htmlSize, prefix, suffix, inputClassName, id, required, disabled, style, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, className, ...rest },
  ref,
) {
  const fieldProps = useFieldControlProps({ id, required, invalid, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy })
  const hasPrefix = hasRenderable(prefix)
  const hasSuffix = hasRenderable(suffix)

  if (hasPrefix || hasSuffix) {
    const isInvalid = fieldProps['aria-invalid'] === true || fieldProps['aria-invalid'] === 'true'
    return (
      <div
        className={joinClass('helmx-input-wrap', size === 'sm' ? 'helmx-input-wrap-sm' : undefined, mono ? 'mono' : undefined, isInvalid ? 'is-invalid' : undefined, disabled ? 'is-disabled' : undefined, className)}
        style={style}
      >
        {hasPrefix ? <span className="helmx-input-prefix">{prefix}</span> : null}
        <input ref={ref} {...fieldProps} disabled={disabled} size={htmlSize} className={joinClass('helmx-input-inner', mono ? 'mono' : undefined, inputClassName)} {...rest} />
        {hasSuffix ? <span className="helmx-input-suffix">{suffix}</span> : null}
      </div>
    )
  }

  return (
    <input
      ref={ref}
      {...fieldProps}
      disabled={disabled}
      size={htmlSize}
      style={style}
      className={joinClass(INPUT_SIZE_CLASS[size], mono ? 'mono' : undefined, inputClassName, className)}
      {...rest}
    />
  )
})

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { invalid, mono = false, id, required, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy, className, ...rest },
  ref,
) {
  const fieldProps = useFieldControlProps({ id, required, invalid, 'aria-invalid': ariaInvalid, 'aria-describedby': ariaDescribedBy })
  return <textarea ref={ref} {...fieldProps} className={joinClass('textarea', mono ? 'mono' : undefined, className)} {...rest} />
})
