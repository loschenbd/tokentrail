// Folder tabs draw every sheet, with all but the open one `hidden` (so a tab
// switches on the client). A test about one sheet reads that sheet alone.

const OPEN = (name: string) => new RegExp(`<div class="fsheet" data-sheet-for="${name}"( hidden)?>`);

/** One sheet's HTML, from its opening `<div class="fsheet">` to the `</div>` that closes it. */
export function sheetOf(html: string, name: string): string {
  const open = html.search(OPEN(name));
  if (open < 0) throw new Error(`no "${name}" sheet`);
  const tags = /<div\b|<\/div>/g;
  tags.lastIndex = open;
  let depth = 0;
  for (let m = tags.exec(html); m; m = tags.exec(html)) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(open, m.index + m[0].length);
  }
  throw new Error(`the "${name}" sheet never closes`);
}

/** The sheets drawn, and the one that shows. */
export function sheetNames(html: string): { all: string[]; shown: string[] } {
  const all = [...html.matchAll(/<div class="fsheet" data-sheet-for="([^"]+)"( hidden)?>/g)];
  return { all: all.map((m) => m[1]!), shown: all.filter((m) => !m[2]).map((m) => m[1]!) };
}

/** The HTML of the sheet that shows. */
export function shownSheet(html: string): string {
  const { shown } = sheetNames(html);
  if (shown.length !== 1) throw new Error(`${shown.length} sheets show: ${shown.join(', ')}`);
  return sheetOf(html, shown[0]!);
}
