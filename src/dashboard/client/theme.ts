// Theme helpers shared by the client bundles.

// Resolve a themed CSS custom property to its current value, with a fallback
// for the rare case the stylesheet hasn't applied yet. Read live (not cached)
// so a theme toggle picks up the new value on re-render.
export function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

// Is the dark theme currently effective? Mirrors the tokens' resolution:
// explicit data-theme wins, else the OS preference.
export function isDark(): boolean {
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}
