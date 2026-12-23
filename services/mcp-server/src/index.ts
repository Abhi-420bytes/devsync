import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { isDevSyncError } from '@devsync/core';
import { DaemonClient } from '@devsync/daemon/client';
import { MCP_INSTRUCTIONS, MCP_TOOLS, MCP_TOOL_ALIASES, type McpToolName } from '@devsync/shared-types';

export const MCP_SERVER_VERSION = '0.3.0';

export interface McpOptions {
  socketPath: string;
  cwd: string;
  /** From the environment Claude Code gives the server (R1). */
  claudeSessionId?: string | undefined;
  claudePid?: number | undefined;
  ppid?: number | undefined;
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

/**
 * Connection to the daemon, attached to this server's project and Claude session. Reconnects and re-attaches
 * after a daemon restart; the daemon re-authorizes every call (§10).
 */
class DaemonLink {
  private client: DaemonClient | null = null;
  private token: string | null = null;

  constructor(private readonly opts: McpOptions) {}

  private async attach(): Promise<{ client: DaemonClient; token: string }> {
    if (!this.client || this.client.closed) {
      this.client = await DaemonClient.connect(this.opts.socketPath);
      this.token = null;
    }
    if (!this.token) {
      const r = await this.client.call<{ token: string }>('mcp.attach', {
        cwd: this.opts.cwd,
        ...(this.opts.claudeSessionId ? { claudeSessionId: this.opts.claudeSessionId } : {}),
        ...(this.opts.claudePid ? { claudePid: this.opts.claudePid } : {}),
        ...(this.opts.ppid ? { ppid: this.opts.ppid } : {}),
      });
      this.token = r.token;
    }
    return { client: this.client, token: this.token };
  }

  async call(tool: string, args: Record<string, unknown>): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const { client, token } = await this.attach();
      try {
        const r = await client.call<{ text: string }>('mcp.call', { token, tool, args });
        return r.text;
      } catch (err) {
        if (attempt === 0 && isDevSyncError(err) && (err.code === 'unauthenticated' || err.code === 'unavailable')) {
          this.token = null;
          continue;
        }
        throw err;
      }
    }
  }

  close(): void {
    this.client?.close();
  }
}

function errorText(err: unknown): string {
  if (isDevSyncError(err)) {
    if (err.code === 'not_found') return 'DevSync: this folder is not a DevSync project you have access to.';
    if (err.code === 'unavailable') return 'DevSync: the DevSync daemon is not running (start it with `devsync daemon`).';
    if (err.code === 'unauthenticated') return 'DevSync: not signed in (run `devsync login`).';
    return `DevSync: ${err.message}`;
  }
  return 'DevSync: internal error';
}

/** Build the MCP server with the Phase 3 core tools. Each tool is a thin forward to the daemon. */
export function createMcpServer(opts: McpOptions): { server: McpServer; close: () => void } {
  const link = new DaemonLink(opts);
  const server = new McpServer({ name: 'devsync', version: MCP_SERVER_VERSION }, { instructions: MCP_INSTRUCTIONS });
  const register = (name: string, tool: McpToolName) => {
    const def = MCP_TOOLS[tool];
    server.registerTool(
      name,
      { description: def.description, inputSchema: def.input, annotations: { readOnlyHint: true, openWorldHint: false } },
      async (args: Record<string, unknown>): Promise<ToolResult> => {
        try {
          return { content: [{ type: 'text', text: await link.call(tool, args) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: errorText(err) }], isError: true };
        }
      },
    );
  };
  for (const name of Object.keys(MCP_TOOLS) as McpToolName[]) register(name, name);
  for (const [alias, target] of Object.entries(MCP_TOOL_ALIASES)) register(alias, target);
  return { server, close: () => link.close() };
}

/** Run over stdio (`devsync mcp`). Nothing else may write to stdout. */
export async function runMcpServer(opts: McpOptions, transport: Transport = new StdioServerTransport()): Promise<void> {
  const { server, close } = createMcpServer(opts);
  transport.onclose = close;
  await server.connect(transport);
}
