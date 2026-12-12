/**
 * Time left as a clock, "3:12": seconds rounded up, so a warm cache never
 * reads 0:00. Running now and the statusline both write a prompt cache's
 * last minutes this way (the dashboard's script ticks the same format).
 */
export function clockLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
