import { Help, type Command } from 'commander';

// `tokentrail --help` lists the commands in groups, by what each is for,
// in place of one flat list of forty. A subcommand's own help
// (`tokentrail report --help`) is commander's, unchanged.

export type CommandGroup = { title: string; commands: readonly string[] };

/** Most-used first within each group. Every command belongs to exactly one. */
export const COMMAND_GROUPS: readonly CommandGroup[] = [
  {
    title: 'Look',
    commands: [
      'dashboard', 'report', 'trail', 'budget', 'limits', 'plan', 'meter', 'sessions',
      'prs', 'commits', 'anomaly', 'context', 'agents', 'pricing', 'demo',
    ],
  },
  {
    title: 'Set up',
    commands: [
      'welcome', 'setup', 'init', 'doctor', 'smoke', 'footprint', 'network', 'llm',
      'install-skills', 'install-hook', 'dashboard-url', 'uninstall',
    ],
  },
  { title: 'Sync & export', commands: ['sync', 'export', 'mcp', 'statusline'] },
  {
    title: 'Maintain',
    commands: [
      'run-all', 'ingest', 'cursor', 'copilot', 'codex', 'rollup', 'cluster', 'enrich',
      'infer-mainline', 'merges', 'label', 'attribute',
    ],
  },
];

/** Where a command no group names goes, so it still shows. A test keeps it empty. */
export const UNGROUPED = 'Other';

/**
 * The commands present, in their groups' order. Names a group lists that
 * aren't commands are skipped; commands no group lists go under "Other".
 * Commander's own `help` command is left out: the help ends with a line
 * about it instead.
 */
export function groupCommands(
  names: readonly string[],
  groups: readonly CommandGroup[] = COMMAND_GROUPS,
): Array<{ title: string; names: string[] }> {
  const present = new Set(names);
  const placed = new Set<string>(['help']);
  const out: Array<{ title: string; names: string[] }> = [];
  for (const g of groups) {
    const shown = g.commands.filter((n) => present.has(n) && !placed.has(n));
    for (const n of shown) placed.add(n);
    if (shown.length) out.push({ title: g.title, names: shown });
  }
  const rest = names.filter((n) => !placed.has(n));
  if (rest.length) out.push({ title: UNGROUPED, names: rest });
  return out;
}

/** Commander's help layout (usage, description, options), then the commands in groups. */
export function formatGroupedHelp(cmd: Command, helper: Help): string {
  const termWidth = helper.padWidth(cmd, helper);
  const helpWidth = helper.helpWidth || 80;
  const item = (term: string, description: string) =>
    description
      ? helper.wrap(`${term.padEnd(termWidth + 2)}${description}`, helpWidth - 2, termWidth + 2)
      : term;
  const list = (lines: string[]) => lines.join('\n').replace(/^/gm, '  ');

  const out = [`Usage: ${helper.commandUsage(cmd)}`, ''];
  const description = helper.commandDescription(cmd);
  if (description) out.push(helper.wrap(description, helpWidth, 0), '');
  const options = helper.visibleOptions(cmd).map((o) => item(helper.optionTerm(o), helper.optionDescription(o)));
  if (options.length) out.push('Options:', list(options), '');

  const byName = new Map(helper.visibleCommands(cmd).map((c) => [c.name(), c] as const));
  for (const g of groupCommands([...byName.keys()])) {
    const lines = g.names.map((n) => {
      const c = byName.get(n)!;
      return item(helper.subcommandTerm(c), helper.subcommandDescription(c));
    });
    out.push(`${g.title}:`, list(lines), '');
  }
  out.push(`\`${cmd.name()} help <command>\` shows a command's options.`, '');
  return out.join('\n');
}

/** Group the commands in `program`'s own help; its subcommands keep commander's. */
export function groupHelp(program: Command): void {
  program.configureHelp({
    formatHelp: (cmd, helper) =>
      cmd === program ? formatGroupedHelp(cmd, helper) : Help.prototype.formatHelp.call(helper, cmd, helper),
  });
}
