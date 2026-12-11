import type DatabaseType from 'better-sqlite3';
import { hiddenPatternsSafe } from '../lib/output-format.js';
import { pseudonymSalt } from './names.js';
import { McpServer } from './protocol.js';
import { callTool, SERVER_INSTRUCTIONS, TOOL_DEFINITIONS, type ToolContext } from './tools.js';

/** The Tokentrail MCP server over an open ledger. Transport-free: feed it messages. */
export function createTokentrailMcpServer(
  db: DatabaseType.Database,
  opts: { version: string; hidden?: () => string[]; now?: () => Date; salt?: string }
): McpServer {
  const ctx: ToolContext = {
    db,
    salt: opts.salt ?? pseudonymSalt(db),
    // Read per call, so editing settings.json applies without a restart.
    hidden: opts.hidden ?? hiddenPatternsSafe,
    now: opts.now,
  };
  return new McpServer({
    name: 'tokentrail',
    title: 'Tokentrail',
    version: opts.version,
    instructions: SERVER_INSTRUCTIONS,
    tools: TOOL_DEFINITIONS,
    callTool: (name, args) => callTool(ctx, name, args),
  });
}
