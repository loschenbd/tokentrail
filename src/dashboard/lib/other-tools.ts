// The tools besides Claude Code whose calls are in usage_events. Their
// sessions have no sessions row, so no title, no commit scan and no
// transcript to open, and the pages say why.
export type OtherTool = 'copilot' | 'codex';

export const TOOL_NAMES: Record<OtherTool, string> = { copilot: 'Copilot', codex: 'Codex' };

/** Why this tool's sessions show no title. */
export function untitledReason(tool: OtherTool): string {
  return `${TOOL_NAMES[tool]} sessions come in without a title.`;
}
