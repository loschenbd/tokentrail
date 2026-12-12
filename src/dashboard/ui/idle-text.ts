// How long a pause lasted, in words: "36 min", "15 h 25 min", "2 days 3 h".
// Pure, so the server and the browser bundles say it the same way.

const MINUTE = 60_000;

export function idleText(ms: number): string {
  const min = Math.round(ms / MINUTE);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  const rest = h % 24;
  return `${d} day${d === 1 ? '' : 's'}${rest ? ` ${rest} h` : ''}`;
}
