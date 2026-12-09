// The daemon binds 127.0.0.1, but that alone doesn't keep web pages out. A
// site can point its own DNS name at 127.0.0.1 (DNS rebinding); the browser
// then treats the daemon as that site and lets its scripts read the answers.
// Such requests still carry the site's name in the Host header, so the
// daemon answers only to loopback names, plus any the user adds on purpose
// (say, a name a reverse proxy forwards).

export const ALLOWED_HOSTS_ENV = 'TOKENTRAIL_ALLOWED_HOSTS';

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The name part of a Host value, lowercased, without its port. Null when malformed. */
export function hostName(host: string): string | null {
  const h = host.trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? null : h.slice(0, end + 1);
  }
  const colon = h.indexOf(':');
  const name = colon === -1 ? h : h.slice(0, colon);
  return name || null;
}

/** Extra names from TOKENTRAIL_ALLOWED_HOSTS (comma-separated; ports ignored). */
export function allowedHostsFromEnv(raw: string | undefined = process.env[ALLOWED_HOSTS_ENV]): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => hostName(s))
    .filter((s): s is string => s !== null);
}

/**
 * Whether a request's Host header names this machine. A missing header
 * passes: browsers always send one, so only non-browser clients omit it.
 */
export function hostAllowed(host: string | undefined, extra: readonly string[] = []): boolean {
  if (host === undefined) return true;
  const name = hostName(host);
  return name !== null && (LOOPBACK_NAMES.has(name) || extra.includes(name));
}

export const HOST_DENIED =
  `Tokentrail answers only on 127.0.0.1 and localhost. To reach it under another name, add that name to ${ALLOWED_HOSTS_ENV}.`;
