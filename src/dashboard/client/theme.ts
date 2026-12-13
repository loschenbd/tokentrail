// Theme helpers shared by the client bundles.

// Resolve a themed CSS custom property to its current value, with a fallback
// for the rare case the stylesheet hasn't applied yet. Read live (not cached)
// so a theme toggle picks up the new value on re-render.
export function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
