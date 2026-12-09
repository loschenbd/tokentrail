// A minimal Model Context Protocol server core: JSON-RPC 2.0 messages in,
// responses out, no transport and no dependencies. Tokentrail only serves
// tools, so this covers what a tools server needs and nothing else.
//
// Dual-era, per the 2026-07-28 spec's "Versioning and Compatibility" page:
//   - Modern clients (2026-07-28) send the protocol version and client
//     capabilities in every request's params._meta and may probe with
//     `server/discover`. Each request is served on its own; nothing carries
//     over between requests.
//   - Legacy clients (2025-11-25 and earlier) open with `initialize`, send
//     `notifications/initialized`, then use tools/list and tools/call.

export const MODERN_VERSIONS = ['2026-07-28'] as const;
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const SUPPORTED_VERSIONS: string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CLIENT_CAPS = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

export const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
} as const;

export type JsonRpcId = string | number;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: Record<string, unknown> }
  | { jsonrpc: '2.0'; id: JsonRpcId | null; error: { code: number; message: string; data?: unknown } };

export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type ToolDefinition = {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
};

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export class UnknownToolError extends Error {}

export type McpServerOptions = {
  name: string;
  title?: string;
  version: string;
  instructions?: string;
  tools: ToolDefinition[];
  callTool: (name: string, args: Record<string, unknown>) => ToolResult;
};

type Request = { id: JsonRpcId; method: string; params: Record<string, unknown> };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export class McpServer {
  // The legacy revision an `initialize` negotiated on this connection, if any.
  // Modern requests never read it.
  private legacyVersion: string | null = null;

  constructor(private readonly opts: McpServerOptions) {}

  /** The version a legacy `initialize` settled on, or null. */
  get negotiatedLegacyVersion(): string | null {
    return this.legacyVersion;
  }

  /** One line of newline-delimited JSON in, one line out (or nothing for a notification). */
  handleLine(line: string): string | null {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return JSON.stringify(errorResponse(null, ERR.parse, 'Parse error'));
    }
    const res = this.handle(msg);
    return res ? JSON.stringify(res) : null;
  }

  /** Handle one parsed JSON-RPC message. Returns null when no response is due. */
  handle(msg: unknown): JsonRpcResponse | null {
    if (Array.isArray(msg)) {
      return errorResponse(null, ERR.invalidRequest, 'Batch requests are not supported');
    }
    if (!isObject(msg) || msg.jsonrpc !== '2.0') {
      return errorResponse(idOf(msg), ERR.invalidRequest, 'Invalid Request');
    }
    if (typeof msg.method !== 'string') {
      // A response to a request we never send, or junk: nothing to answer.
      return null;
    }
    if (!('id' in msg)) {
      // Notifications (notifications/initialized, notifications/cancelled, …)
      // need no reply, and this server keeps no state they could change.
      return null;
    }
    const id = msg.id;
    if (typeof id !== 'string' && typeof id !== 'number') {
      return errorResponse(null, ERR.invalidRequest, 'Request id must be a string or number');
    }
    if (msg.params !== undefined && !isObject(msg.params)) {
      return errorResponse(id, ERR.invalidParams, 'params must be an object');
    }
    const req: Request = { id, method: msg.method, params: (msg.params as Record<string, unknown>) ?? {} };
    const meta = isObject(req.params._meta) ? req.params._meta : null;
    const modernVersion = meta && typeof meta[META_VERSION] === 'string' ? (meta[META_VERSION] as string) : null;

    if (req.method === 'initialize') return this.initialize(req);
    if (modernVersion !== null || req.method === 'server/discover') return this.modern(req, meta, modernVersion);
    return this.legacy(req);
  }

  private serverInfo(): Record<string, string> {
    const info: Record<string, string> = { name: this.opts.name, version: this.opts.version };
    if (this.opts.title) info.title = this.opts.title;
    return info;
  }

  private capabilities(): Record<string, unknown> {
    return { tools: { listChanged: false } };
  }

  private initialize(req: Request): JsonRpcResponse {
    const requested = typeof req.params.protocolVersion === 'string' ? req.params.protocolVersion : null;
    // Echo a legacy revision we speak; otherwise offer our newest legacy one
    // and let the client decide whether it can continue.
    const version =
      requested && (LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : LEGACY_VERSIONS[0];
    this.legacyVersion = version;
    const result: Record<string, unknown> = {
      protocolVersion: version,
      capabilities: this.capabilities(),
      serverInfo: this.serverInfo(),
    };
    if (this.opts.instructions) result.instructions = this.opts.instructions;
    return { jsonrpc: '2.0', id: req.id, result };
  }

  private modern(req: Request, meta: Record<string, unknown> | null, version: string | null): JsonRpcResponse {
    if (!meta || version === null) {
      return errorResponse(req.id, ERR.invalidParams, `Missing required _meta field ${META_VERSION}`);
    }
    if (!(MODERN_VERSIONS as readonly string[]).includes(version)) {
      return errorResponse(req.id, ERR.unsupportedVersion, 'Unsupported protocol version', {
        supported: SUPPORTED_VERSIONS,
        requested: version,
      });
    }
    if (!isObject(meta[META_CLIENT_CAPS])) {
      return errorResponse(req.id, ERR.invalidParams, `Missing required _meta field ${META_CLIENT_CAPS}`);
    }
    const done = (body: Record<string, unknown>): JsonRpcResponse => ({
      jsonrpc: '2.0',
      id: req.id,
      result: { resultType: 'complete', ...body, _meta: { [META_SERVER_INFO]: this.serverInfo() } },
    });
    switch (req.method) {
      case 'server/discover': {
        const body: Record<string, unknown> = {
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: this.capabilities(),
        };
        if (this.opts.instructions) body.instructions = this.opts.instructions;
        return done(body);
      }
      case 'ping':
        return done({});
      case 'tools/list':
        return done({ tools: this.opts.tools });
      case 'tools/call': {
        const r = this.callTool(req);
        return 'error' in r ? r : done(r.result);
      }
      default:
        return errorResponse(req.id, ERR.methodNotFound, `Method not found: ${req.method}`);
    }
  }

  private legacy(req: Request): JsonRpcResponse {
    const ok = (result: Record<string, unknown>): JsonRpcResponse => ({ jsonrpc: '2.0', id: req.id, result });
    switch (req.method) {
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: this.opts.tools });
      case 'tools/call': {
        const r = this.callTool(req);
        return 'error' in r ? r : ok(r.result);
      }
      default:
        return errorResponse(req.id, ERR.methodNotFound, `Method not found: ${req.method}`);
    }
  }

  private callTool(req: Request): JsonRpcResponse | { result: Record<string, unknown> } {
    const name = req.params.name;
    if (typeof name !== 'string' || name.length === 0) {
      return errorResponse(req.id, ERR.invalidParams, 'tools/call needs a tool name');
    }
    const args = req.params.arguments ?? {};
    if (!isObject(args)) {
      return errorResponse(req.id, ERR.invalidParams, 'arguments must be an object');
    }
    if (!this.opts.tools.some((t) => t.name === name)) {
      return errorResponse(req.id, ERR.invalidParams, `Unknown tool: ${name}`);
    }
    try {
      return { result: { ...this.opts.callTool(name, args) } };
    } catch (err) {
      if (err instanceof UnknownToolError) return errorResponse(req.id, ERR.invalidParams, `Unknown tool: ${name}`);
      // A failure inside a tool is a tool result the model can read, not a
      // protocol error.
      const message = err instanceof Error ? err.message : String(err);
      return { result: { content: [{ type: 'text', text: `Tokentrail could not answer: ${message}` }], isError: true } };
    }
  }
}

function idOf(msg: unknown): JsonRpcId | null {
  if (isObject(msg) && (typeof msg.id === 'string' || typeof msg.id === 'number')) return msg.id;
  return null;
}

export function errorResponse(id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error: { code: number; message: string; data?: unknown } = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}
