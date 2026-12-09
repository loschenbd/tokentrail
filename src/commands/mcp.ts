import { createInterface } from 'node:readline';
import { closeDb, getDb } from '../db/db.js';
import { createTokentrailMcpServer } from '../mcp/server.js';

/**
 * `tokentrail mcp`: a read-only MCP server on stdio. Newline-delimited
 * JSON-RPC in on stdin, responses out on stdout; nothing else may touch
 * stdout, so every log line goes to stderr.
 */
export async function runMcp(opts: { version: string }): Promise<void> {
  const toStderr = (...args: unknown[]): void => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;

  const db = getDb();
  const server = createTokentrailMcpServer(db, { version: opts.version });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      const out = server.handleLine(line);
      if (out !== null) process.stdout.write(out + '\n');
    }
  } finally {
    closeDb();
  }
}
