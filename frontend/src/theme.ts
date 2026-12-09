// Theme handling: flat, modern design with a persistent dark/light toggle.

export type Theme = 'dark' | 'light'

const STORAGE_KEY = 'arb.theme'

export function getInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'dark' || stored === 'light') return stored
  } catch {
    /* localStorage unavailable (e.g. SSR) — fall through */
  }
  return 'dark'
}

export function setTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    /* ignore */
  }
}