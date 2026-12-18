import * as React from 'react'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { FieldContext, mergeAriaDescribedBy, type FieldContextValue } from './field-context.js'

export type FieldLayout = 'vertical' | 'horizontal'
export interface HelperTextProps extends React.ComponentPropsWithoutRef<'p'> {}
export interface ErrorTextProps extends React.ComponentPropsWithoutRef<'p'> { live?: boolean }

export interface FieldProps {
  label?: React.ReactNode
  hint?: React.ReactNode
  error?: React.ReactNode
  required?: boolean
  layout?: FieldLayout
  htmlFor?: string | false
  className?: string
  children?: React.ReactNode
}

export const HelperText = React.forwardRef<HTMLParagraphElement, HelperTextProps>(function HelperText({ className, children, ...rest }, ref) {
  return <p ref={ref} className={joinClass('helmx-helper-text', className)} {...rest}>{children}</p>
})

export const ErrorText = React.forwardRef<HTMLParagraphElement, ErrorTextProps>(function ErrorText({ live = false, role, className, children, ...rest }, ref) {
  return <p ref={ref} role={live ? 'alert' : role} className={joinClass('helmx-error-text', className)} {...rest}>{children}</p>
})

export function Field({ label, hint, error, required = false, layout = 'vertical', htmlFor, className, children }: FieldProps): React.ReactNode {
  const generatedId = React.useId()
  const isGroup = htmlFor === false
  const controlId = isGroup ? undefined : (htmlFor ?? generatedId)
  const labelId = `${generatedId}-label`
  const hasLabel = hasRenderable(label)
  const hasHint = hasRenderable(hint)
  const hasError = hasRenderable(error)
  const errorId = hasError ? `${generatedId}-error` : undefined
  const hintId = hasHint ? `${generatedId}-hint` : undefined
  const describedBy = mergeAriaDescribedBy(errorId, hintId)

  const contextValue = React.useMemo<FieldContextValue>(
    () => ({ controlId, describedBy, invalid: hasError, required }),
    [controlId, describedBy, hasError, required],
  )

  return (
    <div
      className={joinClass('helmx-field', layout === 'horizontal' ? 'helmx-field-horizontal' : undefined, className)}
      role={isGroup && hasLabel ? 'group' : undefined}
      aria-labelledby={isGroup && hasLabel ? labelId : undefined}
    >
      {hasLabel ? (
        <div className="helmx-field-label-row">
          {isGroup
            ? <span id={labelId} className="helmx-field-label">{label}</span>
            : <label htmlFor={controlId} className="helmx-field-label">{label}</label>}
          {required ? <span className="helmx-field-required" aria-hidden="true">*</span> : null}
        </div>
      ) : null}
      <div className="helmx-field-control">
        <FieldContext.Provider value={contextValue}>{children}</FieldContext.Provider>
        {hasError ? <ErrorText id={errorId}>{error}</ErrorText> : null}
        {hasHint ? <HelperText id={hintId}>{hint}</HelperText> : null}
      </div>
    </div>
  )
}
