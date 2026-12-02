#!/usr/bin/env node
// rove-chrome: call any bridge tool from a shell. Each run opens one MCP session
// against the bridge on *this* machine, makes one call and closes it, so it
// drives the browser of whichever machine the command runs on.
import './scripts/ensure-shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { TOOL_SCHEMAS_EN } from '@ethanwilkins/chrome-mcp-shared-2026';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const USAGE = `Usage:
  rove-chrome tools                      list tool names
  rove-chrome help <tool>                show a tool's input schema
  rove-chrome <tool> [json | key=value ...]
                                         call a tool; "chrome_" prefix optional,
                                         "-" reads the JSON args from stdin

Options (before the tool name):
  --workspace <name>  tab group for opened tabs (env MCP_WORKSPACE, default "cli")
  --url <url>         bridge endpoint (env ROVE_CHROME_URL, default http://127.0.0.1:12306/mcp)
  --timeout <sec>     per-call timeout (default 300)
  --out <dir>         where image results are written (default: OS temp dir)

Examples:
  rove-chrome navigate url=http://localhost:8918
  rove-chrome screenshot fullPage=false
  rove-chrome javascript code='return document.title' tabId=123
  rove-chrome workspace action=cleanup`;

const toolNames = TOOL_SCHEMAS_EN.map((t: { name: string }) => t.name);

function resolveTool(name: string): string | undefined {
  return [name, `chrome_${name}`].find((n) => toolNames.includes(n));
}

// key=value; values that parse as JSON keep their type (5, true, {"a":1}).
export function parseArgs(parts: string[]): Record<string, unknown> {
  if (parts.length === 1 && parts[0].trim().startsWith('{')) return JSON.parse(parts[0]);
  const args: Record<string, unknown> = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 1) throw new Error(`Expected key=value or a JSON object, got: ${part}`);
    const raw = part.slice(eq + 1);
    try {
      args[part.slice(0, eq)] = JSON.parse(raw);
    } catch {
      args[part.slice(0, eq)] = raw;
    }
  }
  return args;
}

async function main(argv: string[]): Promise<number> {
  const opts: Record<string, string> = {};
  while (argv[0]?.startsWith('--') && argv[0] !== '--help') {
    opts[argv.shift()!.slice(2)] = argv.shift() ?? '';
  }
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || (cmd === 'help' && !rest[0])) {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  if (cmd === 'tools') {
    console.log(toolNames.join('\n'));
    return 0;
  }
  if (cmd === 'help') {
    const name = resolveTool(rest[0]);
    const schema = TOOL_SCHEMAS_EN.find((t: { name: string }) => t.name === name);
    if (!schema) throw new Error(`Unknown tool: ${rest[0]} (see: rove-chrome tools)`);
    console.log(JSON.stringify(schema, null, 2));
    return 0;
  }

  const name = resolveTool(cmd);
  if (!name) throw new Error(`Unknown tool: ${cmd} (see: rove-chrome tools)`);
  const args = parseArgs(rest[0] === '-' ? [fs.readFileSync(0, 'utf8')] : rest);

  const url = opts.url || process.env.ROVE_CHROME_URL || 'http://127.0.0.1:12306/mcp';
  // The bridge names the tab group after clientInfo.name.
  const client = new Client(
    { name: opts.workspace || process.env.MCP_WORKSPACE || 'cli', version: '1.0.0' },
    { capabilities: {} },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url));
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(
      `Cannot reach the Chrome bridge at ${url}. Is Chrome open with the extension connected? (${
        error instanceof Error ? error.message : error
      })`,
    );
  }
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: Number(opts.timeout || 300) * 1000,
    });
    const outDir = opts.out || os.tmpdir();
    let i = 0;
    for (const item of (result.content ?? []) as any[]) {
      if (item.type === 'text') console.log(item.text);
      else if (item.type === 'image') {
        const ext = String(item.mimeType || 'image/png').split('/')[1] || 'png';
        const file = path.join(outDir, `rove-chrome-${Date.now()}-${i++}.${ext}`);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(file, Buffer.from(item.data, 'base64'));
        console.log(file);
      } else console.log(JSON.stringify(item));
    }
    return result.isError ? 1 : 0;
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
