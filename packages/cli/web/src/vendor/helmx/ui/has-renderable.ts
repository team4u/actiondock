import type { ForwardedRef, MutableRefObject, ReactNode } from 'react'

export function hasRenderable(node: ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean' && node !== ''
}

export function assignRef<T>(ref: ForwardedRef<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value)
  else if (ref !== undefined && ref !== null) (ref as MutableRefObject<T | null>).current = value
}
