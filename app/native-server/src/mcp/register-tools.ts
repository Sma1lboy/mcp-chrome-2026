import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import nativeMessagingHostInstance from '../native-messaging-host';
import {
  NativeMessageType,
  TOOL_NAMES,
  TOOL_SCHEMAS_EN,
} from '@ethanwilkins/chrome-mcp-shared-2026';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { readLocalEnv } from '../util/local-env';

interface ToolActivity {
  requestId: string;
  name: string;
  tabId?: number;
  workspace?: string;
  startedAt: string;
  queueMs?: number;
  executionStartedAt?: string;
  elapsedMs?: number;
  outcome: 'running' | 'success' | 'error' | 'cancelled';
  error?: string;
}
const recentToolCalls: ToolActivity[] = [];
export const getRecentToolCalls = (): ToolActivity[] => recentToolCalls.slice(-20).reverse();
const WRITE_TOOL =
  /(?:navigate|click|scroll|fill|keyboard|key|dialog|computer|upload|paste|proxy_rotate|locate_element|select_all_items|step)/;
// A native browser dialog can block the helper call used to resolve the active tab.
// Let the dialog tool resolve its own tab instead of adding a second request that
// is guaranteed to time out while beforeunload is visible.
// chrome_navigate also picks its own target: it reuses a tab already showing the
// URL or opens a new one. Injecting the active tab here made every navigate
// hijack whatever tab the user was looking at.
const SELF_RESOLVING_WRITE_TOOLS = new Set([
  TOOL_NAMES.BROWSER.HANDLE_DIALOG,
  TOOL_NAMES.BROWSER.POST_TO_X,
  TOOL_NAMES.BROWSER.NAVIGATE,
]);
// A call may be issued while another tab is active (side panels, devtools,
// file:// tabs, etc.). Keep single-tab inspection/interaction tools attached
// to the tab used by the previous browser operation when tabId is omitted.
const RECENT_TAB_DEFAULT_TOOLS = new Set([
  'chrome_javascript',
  'chrome_secret_sink',
  'chrome_extract',
  'chrome_get_web_content',
  'chrome_get_page_text',
  'chrome_read_page',
  'chrome_get_interactive_elements',
  'chrome_console',
  'chrome_screenshot',
  'chrome_scroll',
  'chrome_get_scroll_state',
  'chrome_wait',
  'chrome_keyboard',
  'chrome_paste_text',
  'chrome_paste_image',
  'chrome_get_form_value',
  'chrome_computer',
  'chrome_click_element',
  'chrome_fill_or_select',
  'chrome_upload_file',
]);
const LONG_TOOL =
  /(?:performance|trace|record|download|upload|proxy_diagnostics|collect_virtual_list|select_all_items)/;
const tabQueues = new Map<string, Promise<void>>();
// Tabs this server opens land in their own tab group so they stay separate from
// the user's own tabs. Chrome starts one shared server for every harness, so the
// group has to come from the MCP session's clientInfo rather than the process
// environment; MCP_WORKSPACE is only a fallback (it does fit stdio, where each
// harness runs its own process).
const FALLBACK_WORKSPACE = process.env.MCP_WORKSPACE || 'agent';

/**
 * Reduce an MCP clientInfo.name to a workspace name: 'claude-code' -> 'claude',
 * 'Codex CLI' -> 'codex'. Returns undefined when nothing usable is left.
 */
export function workspaceFromClientName(clientName?: string): string | undefined {
  return /[a-z0-9]+/.exec(String(clientName ?? '').toLowerCase())?.[0];
}
const MIN_TOOL_TRANSPORT_TIMEOUT_MS = 20_000;
type ToolProgressReporter = (progress: Record<string, unknown>) => void | Promise<void>;

export const setupTools = (server: Server) => {
  // List tools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Agents are English-first, so the served catalog is the EN one; tools.ts
    // stays the source of truth and a test keeps the two in step.
    return { tools: TOOL_SCHEMAS_EN };
  });

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const progressToken = extra._meta?.progressToken;
    let lastProgress = -1;
    const reportProgress: ToolProgressReporter | undefined =
      progressToken === undefined
        ? undefined
        : (progress) =>
            (() => {
              const candidate =
                typeof progress.completed === 'number' && Number.isFinite(progress.completed)
                  ? Math.max(0, Math.floor(progress.completed))
                  : 0;
              const nextProgress = Math.max(lastProgress + 1, candidate);
              lastProgress = nextProgress;
              const total =
                typeof progress.total === 'number' &&
                Number.isFinite(progress.total) &&
                progress.total >= nextProgress
                  ? progress.total
                  : undefined;
              return extra.sendNotification({
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: nextProgress,
                  ...(total === undefined ? {} : { total }),
                  message: JSON.stringify(progress),
                },
              });
            })();

    return handleToolCall(
      request.params.name,
      request.params.arguments || {},
      extra.signal,
      reportProgress,
      // getMcpServer() builds one Server per MCP session, and the SDK records the
      // peer's clientInfo on it during initialize, so this is already per-session.
      workspaceFromClientName(server.getClientVersion()?.name),
    );
  });
};

function timeoutFor(name: string, args: any): number {
  const ceiling = LONG_TOOL.test(name) ? 120_000 : 60_000;
  const requested = Number(args.timeoutMs ?? args.timeout);
  return Number.isFinite(requested)
    ? Math.min(Math.max(requested, MIN_TOOL_TRANSPORT_TIMEOUT_MS), ceiling)
    : ceiling;
}

function serialByTab<T>(
  name: string,
  args: any,
  task: () => Promise<T>,
  onStart?: () => void,
): Promise<T> {
  if (args.newWindow || !WRITE_TOOL.test(name)) {
    onStart?.();
    return task();
  }
  const key = `tab:${typeof args.tabId === 'number' ? args.tabId : 'active'}`;
  const previous = tabQueues.get(key) || Promise.resolve();
  const result = previous
    .catch(() => undefined)
    .then(() => {
      onStart?.();
      return task();
    });
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tabQueues.set(key, tail);
  void tail.finally(() => {
    if (tabQueues.get(key) === tail) tabQueues.delete(key);
  });
  return result;
}

// Only this session's own calls count: the server is shared by every agent on
// the machine, so an unscoped search would hand agent B the tab agent A just
// touched — usually the tab that agent is mid-task on.
function getRecentTargetTabId(
  excludeRequestId: string,
  workspace: string | undefined,
): number | undefined {
  for (let i = recentToolCalls.length - 1; i >= 0; i--) {
    const call = recentToolCalls[i];
    if (call.requestId === excludeRequestId) continue;
    if (call.workspace !== workspace) continue;
    if (typeof call.tabId === 'number' && call.outcome !== 'cancelled') return call.tabId;
  }
  return undefined;
}

export function tabIdFromResult(data: any): number | undefined {
  try {
    const tabId = JSON.parse(data?.content?.[0]?.text).tabId;
    return typeof tabId === 'number' ? tabId : undefined;
  } catch {
    return undefined;
  }
}

// Never falls back to the tab the user is looking at: an agent works in tabs it
// opened (its tab group) or in one it was handed by an explicit tabId.
function resolveOwnTab(args: any, excludeRequestId: string, workspace: string | undefined): any {
  if (typeof args.tabId === 'number' || args.newWindow || Array.isArray(args.tabIds)) return args;
  const recentTabId = getRecentTargetTabId(excludeRequestId, workspace);
  if (typeof recentTabId === 'number') return { ...args, tabId: recentTabId };
  throw new Error(
    'No tab of yours yet: open one with chrome_navigate first, or pass tabId to work in an existing tab',
  );
}

export function batchToolName(tool: unknown): string | undefined {
  if (typeof tool !== 'string') return undefined;
  const name = tool.startsWith('chrome_') ? tool : `chrome_${tool}`;
  if (name === TOOL_NAMES.BROWSER.BATCH) return undefined;
  return TOOL_SCHEMAS_EN.some((t) => t.name === name) ? name : undefined;
}

async function runBatch(
  args: any,
  signal: AbortSignal | undefined,
  sessionWorkspace: string | undefined,
): Promise<CallToolResult> {
  const steps = Array.isArray(args.steps) ? args.steps : [];
  if (steps.length === 0) throw new Error('steps must be a non-empty array');
  const content: CallToolResult['content'] = [];
  let failed = false;
  for (const [i, step] of steps.entries()) {
    const name = batchToolName(step?.tool);
    const result: CallToolResult = name
      ? await handleToolCall(name, { ...(step.args ?? {}) }, signal, undefined, sessionWorkspace)
      : { content: [{ type: 'text', text: `Unknown tool: ${step?.tool}` }], isError: true };
    content.push({
      type: 'text',
      text: `[${i + 1}/${steps.length}] ${name ?? step?.tool}: ${result.isError ? 'error' : 'ok'}`,
    });
    content.push(...result.content);
    if (result.isError) {
      failed = true;
      if (!args.continueOnError) {
        if (i + 1 < steps.length)
          content.push({ type: 'text', text: `Stopped; ${steps.length - i - 1} step(s) not run` });
        break;
      }
    }
  }
  return { content, isError: failed };
}

/**
 * Deliver chrome_secret_sink's value to a 0600 file or a command's stdin. The
 * value is returned by the extension outside `content`; this is the only place
 * it is read, and the reply carries just its length and a hash prefix.
 */
export async function deliverSecret(
  value: string,
  args: { file?: unknown; command?: unknown },
): Promise<CallToolResult> {
  const sha256 = createHash('sha256').update(value).digest('hex').slice(0, 12);
  if (typeof args.file === 'string') {
    await writeFile(args.file, value, { mode: 0o600 });
    await chmod(args.file, 0o600); // writeFile's mode only applies to new files
  } else {
    const command = String(args.command);
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>(
      (resolve, reject) => {
        const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderr }));
        child.stdin.end(value);
      },
    );
    // stderr may echo what it was fed; drop any line containing the value.
    const safeStderr = stderr
      .split('\n')
      .filter((line) => !line.includes(value))
      .join('\n')
      .slice(-500);
    if (code !== 0) throw new Error(`command exited with ${code}: ${safeStderr}`);
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          success: true,
          length: value.length,
          sha256,
          ...(typeof args.file === 'string' ? { file: args.file } : { command: args.command }),
        }),
      },
    ],
  };
}

function secretSinkArgsError(args: any): string | undefined {
  const hasFile = typeof args.file === 'string' && args.file.trim() !== '';
  const hasCommand = typeof args.command === 'string' && args.command.trim() !== '';
  if (hasFile === hasCommand) return 'Provide exactly one of file or command';
  if (hasFile && !isAbsolute(args.file)) return 'file must be an absolute path';
  return undefined;
}

const handleToolCall = async (
  name: string,
  args: any,
  signal?: AbortSignal,
  reportProgress?: ToolProgressReporter,
  sessionWorkspace?: string,
): Promise<CallToolResult> => {
  const activity: ToolActivity = {
    requestId: randomUUID(),
    name,
    startedAt: new Date().toISOString(),
    outcome: 'running',
    workspace: sessionWorkspace || FALLBACK_WORKSPACE,
  };
  recentToolCalls.push(activity);
  if (recentToolCalls.length > 100) recentToolCalls.shift();
  try {
    if (
      name === TOOL_NAMES.BROWSER.NAVIGATE &&
      args.workspace === undefined &&
      args.tabId === undefined
    )
      args = { ...args, workspace: sessionWorkspace || FALLBACK_WORKSPACE };
    // chrome_workspace without a name means *this* session's group. Without
    // this default, `cleanup` wiped every agent's group on the machine.
    if (name === TOOL_NAMES.BROWSER.WORKSPACE && args.name === undefined)
      args = { ...args, name: sessionWorkspace || FALLBACK_WORKSPACE };
    // A URL sweep must not reach outside the caller's own tab group.
    if (name === TOOL_NAMES.BROWSER.CLOSE_TABS && args.workspace === undefined)
      args = { ...args, workspace: sessionWorkspace || FALLBACK_WORKSPACE };
    // The key stays on this side: read from the environment, or ~/.env when
    // Chrome spawned us without the user's shell environment. It is handed to
    // the extension per call over the local native-messaging pipe and is never
    // written to extension storage or the browser profile.
    if (name === TOOL_NAMES.BROWSER.STEP) {
      const apiKey = readLocalEnv('TYPESAFE_API_KEY');
      if (!apiKey)
        throw new Error(
          'chrome_step is not configured: no TypeSafe API key. Set TYPESAFE_API_KEY in the ' +
            'native server environment or add a TYPESAFE_API_KEY line to ~/.env.',
        );
      const baseUrl = readLocalEnv('TYPESAFE_BASE_URL');
      const model = readLocalEnv('TYPESAFE_MODEL');
      args = {
        ...args,
        _typesafeApiKey: apiKey,
        ...(baseUrl ? { _typesafeBaseUrl: baseUrl } : {}),
        ...(model ? { _typesafeModel: model } : {}),
      };
    }
    if (name === TOOL_NAMES.BROWSER.BATCH) {
      const result = await runBatch(args, signal, sessionWorkspace);
      activity.outcome = result.isError ? 'error' : 'success';
      return result;
    }
    if (
      RECENT_TAB_DEFAULT_TOOLS.has(name) ||
      (WRITE_TOOL.test(name) && !SELF_RESOLVING_WRITE_TOOLS.has(name))
    )
      args = resolveOwnTab(args, activity.requestId, activity.workspace);
    activity.tabId = args.tabId;
    if (name === TOOL_NAMES.BROWSER.SECRET_SINK) {
      const argsError = secretSinkArgsError(args);
      if (argsError) throw new Error(argsError);
    }
    // 发送请求到Chrome扩展并等待响应
    const queuedAt = Date.now();
    const response = await serialByTab(
      name,
      args,
      () =>
        nativeMessagingHostInstance.sendRequestToExtensionAndWait(
          { name, args },
          NativeMessageType.CALL_TOOL,
          timeoutFor(name, args),
          signal,
          reportProgress,
        ),
      () => {
        activity.queueMs = Date.now() - queuedAt;
        activity.executionStartedAt = new Date().toISOString();
      },
    );
    if (response.status === 'success') {
      activity.outcome = 'success';
      // A navigate that opened a tab only learns its id from the reply; record it
      // so the next call without tabId lands on that tab, not the user's active one.
      activity.tabId ??= tabIdFromResult(response.data);
      if (name === TOOL_NAMES.BROWSER.SECRET_SINK) {
        const { secret, ...rest } = response.data ?? {};
        if (typeof secret !== 'string') return rest; // extension-side error result
        return await deliverSecret(secret, args);
      }
      return response.data;
    } else {
      activity.outcome = 'error';
      activity.error = response.error;
      return {
        content: [
          {
            type: 'text',
            text: `Error calling tool: ${response.error}`,
          },
        ],
        isError: true,
      };
    }
  } catch (error: any) {
    activity.outcome = error.message === 'Request cancelled' ? 'cancelled' : 'error';
    activity.error = error.message;
    return {
      content: [
        {
          type: 'text',
          text: `Error calling tool: ${error.message}`,
        },
      ],
      isError: true,
    };
  } finally {
    activity.elapsedMs = Date.now() - new Date(activity.startedAt).getTime();
  }
};
