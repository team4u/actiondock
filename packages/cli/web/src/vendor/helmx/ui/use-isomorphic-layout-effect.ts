/**
 * SSR-safe layout effect: `useLayoutEffect` in browser environments, `useEffect`
 * on the server (React warns when `useLayoutEffect` runs without a DOM).
 *
 * Single source for `@helmx/ui` primitives and `@helmx/web` consumers so the
 * hydration strategy is decided in one place instead of per-file copies.
 */
import { useEffect, useLayoutEffect } from 'react'

export const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect
