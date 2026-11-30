import { NextResponse } from 'next/server';
import { runWithResearchBudget } from '@/services/research-run-budget';
import { readBoundedJson } from '@/utils/request-json';

/**
 * Admission classes share one per-workspace window each.
 *
 * - `research` covers operations that start or run research (queueing a task,
 *   synchronous LLM tools, document uploads, SSE research streams).
 * - `control` covers cheap protocol and task-control traffic: MCP handshakes,
 *   listings, status polls, and cancellation.
 *
 * CodeXomics polls every active task every few seconds, so a handful of
 * concurrent annotation runs produces more status requests per minute than the
 * research window allows. Charging those polls to the research window starved
 * both the polls and new submissions with 429 responses even though no
 * research capacity was being consumed.
 */
export type AdmissionClass = 'research' | 'control';

export const ADMISSION_LIMITS_PER_MINUTE: Readonly<Record<AdmissionClass, number>> = {
  research: 60,
  control: 600,
};

const ADMISSION_WINDOW_MS = 60_000;
const MAX_CLASSIFIED_BODY_BYTES = 2 * 1024 * 1024;

const CONTROL_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'completion/complete',
  'logging/setLevel',
]);
const CONTROL_TOOLS = new Set(['get-task-status', 'cancel-research-run']);

const runtime = globalThis as typeof globalThis & {
  dgrAdmission?: {
    windows: Map<string, { expires: number; requests: number }>;
    synchronousTools: Set<string>;
  };
};
const { windows, synchronousTools } = runtime.dgrAdmission ??= {
  windows: new Map(),
  synchronousTools: new Set(),
};

/** A bounded admission window for authenticated operations that can consume resources. */
export function admitResearchRequest(
  workspaceId?: string,
  admissionClass: AdmissionClass = 'research',
): NextResponse | undefined {
  const now = Date.now();
  for (const [key, window] of windows) {
    if (window.expires <= now) windows.delete(key);
  }
  const key = `${admissionClass}\u0000${workspaceId ?? ''}`;
  const window = windows.get(key) ?? { expires: now + ADMISSION_WINDOW_MS, requests: 0 };
  if (window.requests >= ADMISSION_LIMITS_PER_MINUTE[admissionClass]) {
    return NextResponse.json(
      {
        error: admissionClass === 'research'
          ? 'Research request limit reached'
          : 'MCP control request limit reached',
      },
      { status: 429, headers: { 'Retry-After': String(Math.ceil((window.expires - now) / 1000)) } },
    );
  }
  window.requests += 1;
  windows.set(key, window);
}

function isControlMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method === undefined) {
    // A client's response to a server-initiated request carries no work.
    return 'result' in message || 'error' in message;
  }
  if (typeof method !== 'string') return false;
  if (method.startsWith('notifications/')) return true;
  if (method === 'tools/call') {
    const name = params && typeof params === 'object' ? (params as { name?: unknown }).name : undefined;
    return typeof name === 'string' && CONTROL_TOOLS.has(name);
  }
  return CONTROL_METHODS.has(method);
}

/**
 * Classify a parsed JSON-RPC message or batch. A batch is `control` only when
 * every member is; anything unrecognized is charged as research.
 */
export function classifyMcpMessage(message: unknown): AdmissionClass {
  const messages = Array.isArray(message) ? message : [message];
  return messages.length > 0 && messages.every(isControlMessage) ? 'control' : 'research';
}

/**
 * Classify an MCP POST without consuming its body. Unreadable or malformed
 * bodies are charged as research; the transport still rejects them itself.
 */
export async function classifyMcpRequest(request: Request): Promise<AdmissionClass> {
  try {
    return classifyMcpMessage(await readBoundedJson(request.clone(), MAX_CLASSIFIED_BODY_BYTES));
  } catch {
    return 'research';
  }
}

// Synchronous MCP calls have no durable queue slot. Bound them separately.
export async function runAdmittedResearchTool<T>(workspaceId: string | undefined, tool: () => Promise<T>): Promise<T> {
  const key = workspaceId ?? '';
  if (synchronousTools.size >= 4 || synchronousTools.has(key)) throw new Error('Synchronous research tool capacity reached');
  synchronousTools.add(key);
  try {
    return await runWithResearchBudget(tool);
  } finally {
    synchronousTools.delete(key);
  }
}
