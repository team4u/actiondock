import { ref } from 'vue';

const themeKey = 'actiondock-web-theme';
const preference = window.matchMedia('(prefers-color-scheme: dark)');
const dark = ref(preference.matches);
let followSystem = true;

function apply(isDark: boolean) {
  dark.value = isDark;
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
}

export function initTheme() {
  try {
    const saved = localStorage.getItem(themeKey);
    if (saved === 'dark' || saved === 'light') {
      followSystem = false;
      apply(saved === 'dark');
    }
  } catch {
    // Some browser policies disable storage.
  }
  if (followSystem) apply(preference.matches);
  preference.addEventListener('change', ({ matches }) => {
    if (followSystem) apply(matches);
  });
}

export function useTheme() {
  function toggleTheme() {
    followSystem = false;
    apply(!dark.value);
    try {
      localStorage.setItem(themeKey, dark.value ? 'dark' : 'light');
    } catch {
      // The theme still applies for this tab.
    }
  }
  return { dark, toggleTheme };
}
