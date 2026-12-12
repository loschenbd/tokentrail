import type { CommitLine } from '../data/feature-shipped.js';
import { isGithubSlug } from '../data/shipped-state.js';
import { html, type SafeHtml } from '../ui/html.js';

// The work a project's or feature's sessions committed, each piece once: a
// merged PR and the commits that made it are one line (see commitList in
// data/feature-shipped.ts).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Jun 3" from a date or a timestamp; '' when there's none. */
export function monthDay(iso: string | null | undefined): string {
  if (!iso) return '';
  const [, m, d] = iso.slice(0, 10).split('-').map(Number);
  return m && d ? `${MONTHS[m - 1]} ${d}` : '';
}

function sha(repo: string | null, s: string | null): SafeHtml | null {
  if (!s) return html`<span class="sha" aria-hidden="true"></span>`;
  return isGithubSlug(repo)
    ? html`<a class="sha" href="${`https://github.com/${repo}/commit/${s}`}" target="_blank" rel="noopener">${s.slice(0, 8)}</a>`
    : html`<span class="sha">${s.slice(0, 8)}</span>`;
}

function line(l: CommitLine): SafeHtml {
  if (l.kind === 'release') {
    return html`<li class="cl-row">${sha(l.repo, l.sha)}<span class="cl-tag">Release ${l.version}</span><span class="cl-when">${monthDay(l.at)}</span></li>`;
  }
  if (l.kind === 'commit') {
    return html`<li class="cl-row">${sha(l.repo, l.sha)}<span class="cl-subject">${l.subject}</span><span class="cl-when">${monthDay(l.at)}</span></li>`;
  }
  const title = l.pr.url
    ? html`<a href="${l.pr.url}" target="_blank" rel="noopener">#${l.pr.prNumber}</a> ${l.pr.title}`
    : html`#${l.pr.prNumber} ${l.pr.title}`;
  const made = l.commits > 1 ? html` <span class="cl-n">${l.commits} commits</span>` : null;
  return html`<li class="cl-row cl-pr">${sha(l.pr.repo, l.sha)}<span class="cl-subject">${title}${made}</span><span class="cl-when">${monthDay(l.at)}</span></li>`;
}

/** The lines as a list, under `heading` when there is one. */
export function commitList(lines: readonly CommitLine[], opts: { heading?: string } = {}): SafeHtml | null {
  if (lines.length === 0) return null;
  return html`${opts.heading ? html`<h3 class="cl-h">${opts.heading}</h3>` : null}<ul class="cl-list">${lines.map(line)}</ul>`;
}

export const COMMIT_LIST_NOTE = 'A merged PR is one line: its squash on main and the commits on its branch.';
