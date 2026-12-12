// ⌘K: one search over the trail's named things, for the palette in the
// header (client/jump.ts). It finds projects, features, pull requests,
// branches, sessions and days. A small grammar narrows it: `pr:212` or `#212`
// for a pull request; `project:`, `feature:`, `branch:` or `session:` for
// one kind; and a day as people write one ("dec 9", "9 December",
// "2026-12-09", "yesterday", "monday"), which opens that day on Spend.
// Hidden projects stay out, as they do on every page.

import type DatabaseType from 'better-sqlite3';
import type { JumpKind, JumpResponse, JumpResult } from '../client/payload-types.js';
import { UNCATEGORIZED_KEY } from '../lib/feature-colors.js';
import { eventsVisiblePredicate, hiddenFeatureKeys, matchesHiddenPattern } from '../lib/hidden-projects.js';
import { bucketProject } from '../lib/project-bucket.js';
import { isoDayLong } from '../ui/day-label.js';
import { addDays, localYmd } from './spend.js';

/** The kinds, in the order their groups show when they match as well. */
export const JUMP_KINDS: readonly JumpKind[] = ['day', 'project', 'feature', 'pr', 'branch', 'session'];

/** The most of each kind one answer lists. */
const CAPS: Record<JumpKind, number> = { day: 1, project: 4, feature: 6, pr: 5, branch: 4, session: 6 };
/** With nothing typed: recent work only, a few of each. */
const RECENT_KINDS: ReadonlySet<JumpKind> = new Set<JumpKind>(['feature', 'session']);
const RECENT_CAP = 4;
/** A session's heading or a PR's title, cut as the session page cuts a prompt. */
const SESSION_CHARS = 90;

const PREFIXES: Record<string, JumpKind> = {
  pr: 'pr',
  project: 'project',
  feature: 'feature',
  branch: 'branch',
  session: 'session',
  day: 'day',
};

export type JumpQuery = {
  /** The kind a prefix asked for, if any. */
  kind: JumpKind | null;
  /** What's left to match, lowercased, spaces collapsed. */
  text: string;
  tokens: string[];
  /** A pull request number: `pr:212`, `#212`, or a bare number. */
  pr: number | null;
  /** A day the text names, as yyyy-mm-dd: never one after today. */
  day: string | null;
};

export function parseJumpQuery(raw: string, now: Date): JumpQuery {
  let text = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  let kind: JumpKind | null = null;
  const prefixed = /^([a-z]+):\s*(.*)$/.exec(text);
  const asked = prefixed ? PREFIXES[prefixed[1]!] : undefined;
  if (prefixed && asked) {
    kind = asked;
    text = prefixed[2]!;
  }
  let pr: number | null = null;
  const num = /^#?(\d{1,7})$/.exec(text);
  if (num && (kind === null || kind === 'pr')) {
    pr = Number(num[1]);
    if (text.startsWith('#')) kind = 'pr';
  }
  const day = pr === null && (kind === null || kind === 'day') ? parseDay(text, now) : null;
  return { kind, text, tokens: text ? text.split(' ') : [], pr, day };
}

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** The index a name or its start names ("dec", "sept", "december"): three letters at least. */
function nameIndex(names: readonly string[], word: string): number | null {
  if (word.length < 3) return null;
  const i = names.findIndex((n) => n.startsWith(word));
  return i < 0 ? null : i;
}

/** yyyy-mm-dd for a calendar date, or null when there's no such day. */
function ymdOf(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}

/**
 * The day a query names, never after today: "dec 9" is the last Dec 9 on or
 * before today, "monday" the last Monday (today, on a Monday). Null when the
 * text isn't a day.
 */
export function parseDay(text: string, now: Date): string | null {
  const t = text.replace(/,/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!t) return null;
  const today = localYmd(now);
  if (t === 'today') return today;
  if (t === 'yesterday') return addDays(today, -1);

  const wd = /^[a-z]+$/.test(t) ? nameIndex(WEEKDAY_NAMES, t) : null;
  if (wd !== null) return addDays(today, -((now.getDay() - wd + 7) % 7));

  let y: number | null = null;
  let m: number | null = null;
  let d: number | null = null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  const monthFirst = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(t);
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)\.?(?: (\d{4}))?$/.exec(t);
  if (iso) {
    [y, m, d] = [Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])];
  } else if (monthFirst) {
    [m, d, y] = [nameIndex(MONTH_NAMES, monthFirst[1]!), Number(monthFirst[2]), monthFirst[3] ? Number(monthFirst[3]) : null];
  } else if (dayFirst) {
    [d, m, y] = [Number(dayFirst[1]), nameIndex(MONTH_NAMES, dayFirst[2]!), dayFirst[3] ? Number(dayFirst[3]) : null];
  }
  if (m === null || d === null) return null;
  if (y !== null) {
    const ymd = ymdOf(y, m, d);
    return ymd && ymd <= today ? ymd : null;
  }
  const year = now.getFullYear();
  const thisYear = ymdOf(year, m, d);
  if (thisYear && thisYear <= today) return thisYear;
  return ymdOf(year - 1, m, d);
}

/** What the search reads for one thing it can find. */
type Candidate = JumpResult & {
  /** Its name, lowercased: matches here rank first. */
  name: string;
  /** More text it answers to (a repo, a branch, an id), lowercased. */
  also: string;
  /** When it was last active, for ties and for recent work. */
  at: string;
  /** A pull request's number. */
  pr?: number;
  /** A session's id, found by its start (pasted from the CLI's list), never inside it. */
  id?: string;
};

/** The shortest id start worth matching: `tokentrail sessions` prints eight. */
const ID_PREFIX_MIN = 6;

const lc = (s: string | null | undefined): string => (s ?? '').toLowerCase();
const repoName = (repo: string): string => repo.split('/').pop() ?? repo;
const dirName = (dir: string | null): string | null => (dir ? (dir.replace(/\/+$/, '').split('/').pop() ?? null) : null);

/** Spaces collapsed, cut with an ellipsis past `max` (as the session page cuts a prompt). */
function cut(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** "Wed, Dec 9", with the year when it isn't this one. */
function dayWords(ymd: string, now: Date): string {
  const words = isoDayLong(ymd);
  return ymd.slice(0, 4) === String(now.getFullYear()) ? words : `${words}, ${ymd.slice(0, 4)}`;
}

/** The local day of a timestamp (sessions keep UTC ones), or null. */
function localDay(iso: string | null): string | null {
  if (!iso) return null;
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? null : localYmd(t);
}

type FeatureRow = { featureKey: string; featureName: string; repo: string | null; last: string };

/** Everything the palette can find, hidden projects left out. */
export function jumpCandidates(db: DatabaseType.Database, hidden: string[], now: Date): Candidate[] {
  const hiddenKeys = hiddenFeatureKeys(db, hidden);
  const hiddenSet = new Set(hiddenKeys);
  const out: Candidate[] = [];

  // Features, and the projects Spend files them under.
  const featureRows = db
    .prepare(
      `SELECT feature_key AS featureKey, MAX(feature_name) AS featureName, MAX(repo) AS repo, MAX(date) AS last
         FROM feature_rollups GROUP BY feature_key`,
    )
    .all() as FeatureRow[];
  const features = new Map<string, FeatureRow & { projectKey: string; projectName: string }>();
  const projects = new Map<string, { name: string; repo: string | null; last: string; features: number }>();
  for (const f of featureRows) {
    if (f.featureKey === UNCATEGORIZED_KEY || hiddenSet.has(f.featureKey)) continue;
    const p = bucketProject(f);
    features.set(f.featureKey, { ...f, ...p });
    if (!p.projectKey.startsWith('feature:')) {
      const seen = projects.get(p.projectKey);
      const repo = p.projectKey.startsWith('repo:') ? p.projectKey.slice(5) : null;
      if (!seen) projects.set(p.projectKey, { name: p.projectName, repo, last: f.last, features: 1 });
      else {
        seen.features += 1;
        if (f.last > seen.last) seen.last = f.last;
      }
    }
  }
  for (const [key, p] of projects) {
    out.push({
      kind: 'project',
      label: p.name,
      detail: [p.repo ?? 'Local repo', `last active ${dayWords(p.last, now)}`].join(' · '),
      href: `/project/${encodeURIComponent(key)}`,
      name: lc(p.name),
      also: lc(p.repo),
      at: p.last,
    });
  }
  for (const f of features.values()) {
    // A feature with no repo is its own project on Spend: say so, not its name twice.
    const where = f.projectKey.startsWith('feature:') ? 'No repo' : f.projectName;
    out.push({
      kind: 'feature',
      label: f.featureName,
      detail: `${where} · last active ${dayWords(f.last, now)}`,
      href: `/feature/${encodeURIComponent(f.featureKey)}`,
      name: lc(f.featureName),
      also: `${lc(f.featureKey)} ${lc(f.repo)}`,
      at: f.last,
    });
  }

  // Branches, each opening the feature it counts toward: GitHub's work units,
  // and the branches each day's rollup saw (a comma-separated list).
  type BranchRow = { branches: string | null; featureKey: string; at: string | null };
  const branchRows = db
    .prepare(
      `SELECT branch AS branches, feature_key AS featureKey, last_seen_at AS at FROM work_units
       UNION ALL
       SELECT branches, feature_key, MAX(date) FROM feature_rollups
        WHERE branches IS NOT NULL AND branches != '' GROUP BY feature_key, branches`,
    )
    .all() as BranchRow[];
  const branches = new Map<string, { branch: string; featureKey: string; at: string }>();
  for (const row of branchRows) {
    if (!features.has(row.featureKey)) continue;
    for (const part of (row.branches ?? '').split(',')) {
      const branch = part.trim();
      if (!branch) continue;
      const k = `${branch}\0${row.featureKey}`;
      const seen = branches.get(k);
      if (!seen) branches.set(k, { branch, featureKey: row.featureKey, at: row.at ?? '' });
      else if (row.at && row.at > seen.at) seen.at = row.at;
    }
  }
  for (const b of branches.values()) {
    const f = features.get(b.featureKey)!;
    out.push({
      kind: 'branch',
      label: b.branch,
      detail: f.projectKey.startsWith('feature:') ? f.featureName : `${f.featureName} · ${f.projectName}`,
      href: `/feature/${encodeURIComponent(b.featureKey)}`,
      name: lc(b.branch),
      also: lc(f.featureName),
      at: b.at,
    });
  }
  /** The feature a PR's branch counts toward: in the PR's own repo if one does, else the latest. */
  const featureOfBranch = (branch: string | null, repo: string): string | null => {
    let best: { featureKey: string; at: string; here: boolean } | null = null;
    for (const b of branches.values()) {
      if (b.branch !== branch) continue;
      const here = `,${features.get(b.featureKey)?.repo ?? ''},`.includes(`,${repo},`);
      if (!best || (here && !best.here) || (here === best.here && b.at > best.at)) best = { featureKey: b.featureKey, at: b.at, here };
    }
    return best?.featureKey ?? null;
  };

  // Pull requests, from the sessions that opened them and from GitHub's work
  // units. A merged one opens its own page; spend reaches a PR only when it
  // merges, so one still open (or closed unmerged) opens the feature its
  // branch counts toward, and is left out when that isn't known.
  type PrRow = {
    repo: string; n: number; title: string | null; state: string | null; merged: number;
    branch: string | null; at: string | null; featureKey: string | null;
  };
  const prRows = db
    .prepare(
      `SELECT p.repo AS repo, p.pr_number AS n, MAX(p.pr_title) AS title, MAX(p.pr_state) AS state,
              MAX(p.merged_at IS NOT NULL OR p.pr_state = 'merged') AS merged, MAX(p.head_branch) AS branch,
              COALESCE(MAX(p.merged_at), MAX(s.last_seen_at)) AS at, NULL AS featureKey
         FROM session_prs p LEFT JOIN sessions s ON s.session_id = p.session_id
        GROUP BY p.repo, p.pr_number
       UNION ALL
       SELECT repo, pr_number, pr_title, status, status = 'merged', branch, last_seen_at, feature_key
         FROM work_units WHERE pr_number IS NOT NULL`,
    )
    .all() as PrRow[];
  const prs = new Map<string, PrRow>();
  for (const r of prRows) {
    const k = `${r.repo}#${r.n}`;
    const seen = prs.get(k);
    if (!seen) prs.set(k, { ...r });
    else {
      seen.title ??= r.title;
      seen.state ??= r.state;
      seen.branch ??= r.branch;
      seen.featureKey ??= r.featureKey;
      seen.merged = Math.max(seen.merged, r.merged);
      if (r.at && (!seen.at || r.at > seen.at)) seen.at = r.at;
    }
  }
  for (const r of prs.values()) {
    const [owner, name, ...rest] = r.repo.split('/');
    if (!owner || !name || rest.length || owner === 'local') continue;
    if (matchesHiddenPattern(hidden, r.repo) || (r.featureKey && hiddenSet.has(r.featureKey))) continue;
    let href = `/pr/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${r.n}`;
    if (!r.merged) {
      const featureKey = r.featureKey && features.has(r.featureKey) ? r.featureKey : featureOfBranch(r.branch, r.repo);
      if (!featureKey) continue;
      href = `/feature/${encodeURIComponent(featureKey)}`;
    }
    const state = r.merged ? 'merged' : r.state === 'closed' ? 'closed' : 'open';
    const title = r.title ? cut(r.title, SESSION_CHARS) : 'Untitled pull request';
    out.push({
      kind: 'pr',
      label: `#${r.n} ${title}`,
      detail: `${name} · ${state}`,
      href,
      name: lc(r.title),
      also: `#${r.n} ${lc(r.branch)} ${lc(r.repo)}`,
      at: r.at ?? '',
      pr: r.n,
    });
  }

  // Sessions with a turn in a project that isn't hidden, named by their first
  // prompt as Today and the project pages name them. The title Claude Code
  // gives a session stays on its own page (README: "Your prompts, in the
  // ledger"), so the search neither shows nor reads it.
  type SessionRow = { id: string; title: string | null; dir: string | null; at: string | null };
  const sessions = db
    .prepare(
      `SELECT s.session_id AS id, s.title AS title, s.project_dir AS dir, s.last_seen_at AS at
         FROM sessions s
        WHERE EXISTS (SELECT 1 FROM usage_events e WHERE e.session_id = s.session_id AND ${eventsVisiblePredicate(hidden, hiddenKeys, 'e')})`,
    )
    .all() as SessionRow[];
  for (const s of sessions) {
    if (matchesHiddenPattern(hidden, s.dir)) continue;
    const heading = s.title ? cut(s.title, SESSION_CHARS) : null;
    const where = dirName(s.dir);
    const day = localDay(s.at);
    out.push({
      kind: 'session',
      label: heading ?? `Session ${s.id.slice(0, 8)}`,
      detail: [where, day ? dayWords(day, now) : null].filter(Boolean).join(' · '),
      href: `/session/${encodeURIComponent(s.id)}`,
      name: lc(s.title),
      also: lc(where),
      at: s.at ?? '',
      id: lc(s.id),
    });
  }
  return out;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const atWordStart = (hay: string, token: string): boolean => new RegExp(`(^|[^a-z0-9])${escapeRe(token)}`).test(hay);

/** How well a thing answers the query: 0 when it doesn't. */
export function jumpScore(c: Pick<Candidate, 'kind' | 'name' | 'also' | 'pr' | 'id'>, q: JumpQuery): number {
  if (q.kind && c.kind !== q.kind) return 0;
  if (q.pr !== null) return c.kind === 'pr' && c.pr === q.pr ? 100 : 0;
  if (q.tokens.length === 0) return 1;
  if (c.id && q.text.length >= ID_PREFIX_MIN && c.id.startsWith(q.text)) return 100;
  const all = `${c.name} ${c.also}`;
  if (!q.tokens.every((t) => all.includes(t))) return 0;
  if (c.name === q.text) return 100;
  if (c.name.startsWith(q.text)) return 80;
  if (q.tokens.every((t) => atWordStart(c.name, t))) return 60;
  if (q.tokens.every((t) => c.name.includes(t))) return 40;
  return 20;
}

/** Rank the candidates for a query: groups by kind, best group first. */
export function rankJump(candidates: Candidate[], q: JumpQuery, now: Date): JumpResult[] {
  const recent = q.kind === null && q.tokens.length === 0;
  const groups = new Map<JumpKind, Array<{ c: Candidate; s: number }>>();
  if (q.day) {
    groups.set('day', [{
      c: { kind: 'day', label: dayWords(q.day, now), detail: 'Spend that day', href: `/spend?from=${q.day}&to=${q.day}`, name: '', also: '', at: q.day },
      s: 100,
    }]);
  }
  for (const c of candidates) {
    if (recent && !RECENT_KINDS.has(c.kind)) continue;
    const s = jumpScore(c, q);
    if (s <= 0) continue;
    const g = groups.get(c.kind);
    if (g) g.push({ c, s });
    else groups.set(c.kind, [{ c, s }]);
  }
  const order = (k: JumpKind): number => JUMP_KINDS.indexOf(k);
  const ranked = [...groups.entries()].map(([kind, items]) => {
    items.sort((a, b) => b.s - a.s || (b.c.at > a.c.at ? 1 : b.c.at < a.c.at ? -1 : 0) || a.c.label.localeCompare(b.c.label));
    return { kind, best: items[0]!.s, items: items.slice(0, recent ? RECENT_CAP : CAPS[kind]) };
  });
  ranked.sort((a, b) => b.best - a.best || order(a.kind) - order(b.kind));
  return ranked.flatMap((g) => g.items.map(({ c }) => ({ kind: c.kind, label: c.label, detail: c.detail, href: c.href })));
}

/** The answer to one query, as /api/jump sends it. */
export function searchJump(db: DatabaseType.Database, raw: string, opts: { hidden: string[]; now: Date }): JumpResponse {
  const query = raw.slice(0, 200);
  const q = parseJumpQuery(query, opts.now);
  return { query, results: rankJump(jumpCandidates(db, opts.hidden, opts.now), q, opts.now) };
}
