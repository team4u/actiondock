import { useSyncExternalStore } from 'react';

const key = 'actiondock-web-theme';
const preference = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
let explicit: 'light' | 'dark' | undefined;
try {
  const saved = localStorage.getItem(key);
  if (saved === 'light' || saved === 'dark') explicit = saved;
} catch {
  // Browser storage may be unavailable in a private session.
}

function apply() {
  document.documentElement.dataset.theme = explicit ?? (preference.matches ? 'dark' : 'light');
  for (const listener of listeners) listener();
}

apply();
preference.addEventListener('change', apply);

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTheme() {
  const dark = useSyncExternalStore(subscribe, () => document.documentElement.dataset.theme === 'dark');
  function toggle() {
    explicit = dark ? 'light' : 'dark';
    try { localStorage.setItem(key, explicit); } catch { /* The current tab still applies the preference. */ }
    apply();
  }
  return { dark, toggle };
}
