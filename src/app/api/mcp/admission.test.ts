import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const toolCall = (name: string, args: Record<string, unknown> = {}, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

describe('MCP admission classification', () => {
  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as any).dgrAdmission;
  });

  it('treats handshakes, listings, status polls and cancellation as control traffic', async () => {
    const { classifyMcpMessage } = await import('./admission');
    expect(classifyMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).toBe('control');
    expect(classifyMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBe('control');
    expect(classifyMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).toBe('control');
    expect(classifyMcpMessage(toolCall('get-task-status', { taskId: 't' }))).toBe('control');
    expect(classifyMcpMessage(toolCall('cancel-research-run', { taskId: 't' }))).toBe('control');
    expect(classifyMcpMessage({ jsonrpc: '2.0', id: 3, result: {} })).toBe('control');
  });

  it('charges research, unknown, malformed, and mixed batches to the research window', async () => {
    const { classifyMcpMessage } = await import('./admission');
    expect(classifyMcpMessage(toolCall('deep-gene-research'))).toBe('research');
    expect(classifyMcpMessage(toolCall('write-research-plan'))).toBe('research');
    expect(classifyMcpMessage(toolCall('unknown-tool'))).toBe('research');
    expect(classifyMcpMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call' })).toBe('research');
    expect(classifyMcpMessage({ jsonrpc: '2.0', id: 5, method: 'sampling/unknown' })).toBe('research');
    expect(classifyMcpMessage(null)).toBe('research');
    expect(classifyMcpMessage([])).toBe('research');
    expect(classifyMcpMessage([
      toolCall('get-task-status', { taskId: 't' }, 1),
      toolCall('deep-gene-research', {}, 2),
    ])).toBe('research');
  });

  it('classifies a request without consuming the body the transport reads', async () => {
    const { classifyMcpRequest } = await import('./admission');
    const request = new Request('http://localhost/api/mcp', {
      method: 'POST',
      body: JSON.stringify(toolCall('get-task-status', { taskId: 't' })),
    });
    await expect(classifyMcpRequest(request)).resolves.toBe('control');
    await expect(request.json()).resolves.toMatchObject({ params: { name: 'get-task-status' } });

    const malformed = new Request('http://localhost/api/mcp', { method: 'POST', body: '{' });
    await expect(classifyMcpRequest(malformed)).resolves.toBe('research');
  });

  it('keeps separate per-workspace windows for control and research traffic', async () => {
    const { admitResearchRequest, ADMISSION_LIMITS_PER_MINUTE } = await import('./admission');
    for (let index = 0; index < ADMISSION_LIMITS_PER_MINUTE.research; index += 1) {
      expect(admitResearchRequest('ws-a', 'research')).toBeUndefined();
    }
    const limited = admitResearchRequest('ws-a', 'research');
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get('Retry-After'))).toBeGreaterThan(0);

    // Exhausting research admission must not block status polls or other workspaces.
    expect(admitResearchRequest('ws-a', 'control')).toBeUndefined();
    expect(admitResearchRequest('ws-b', 'research')).toBeUndefined();
    // The default class remains research for existing callers.
    expect(admitResearchRequest('ws-a')?.status).toBe(429);
  });
});

describe.sequential('MCP route admission and tool metadata', () => {
  const ACCESS_TOKEN = 'route-test-access-token-0123456789';
  const originalPassword = process.env.ACCESS_PASSWORD;
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'dgr-mcp-route-'));
    process.env.MCP_TASK_STORAGE_FILE = path.join(directory, 'tasks.json');
    delete process.env.VERCEL;
    delete process.env.CF_PAGES;
    process.env.ACCESS_PASSWORD = ACCESS_TOKEN;
    delete process.env.DGR_WORKER_COUNT;
    delete process.env.WEB_CONCURRENCY;
    delete (globalThis as any).dgrAdmission;
    vi.resetModules();
  });

  afterEach(async () => {
    // Loading the MCP route starts durable-queue recovery in the background;
    // let it settle before its storage directory is removed.
    const { taskQueue } = await import('@/services/task-queue');
    await taskQueue.start().catch(() => undefined);
    delete process.env.MCP_TASK_STORAGE_FILE;
    if (originalPassword === undefined) delete process.env.ACCESS_PASSWORD;
    else process.env.ACCESS_PASSWORD = originalPassword;
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  function post(body: unknown) {
    return new NextRequest('http://localhost/api/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ACCESS_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });
  }

  async function rpc(POST: (request: NextRequest) => Promise<Response>, body: unknown) {
    const response = await POST(post(body));
    return { status: response.status, payload: await response.json() };
  }

  it('advertises the server identity and behavioural annotations for every tool', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { POST } = await import('./route');
    const packageMetadata = (await import('../../../../package.json')).default;

    const initialized = await rpc(POST, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect(initialized.payload.result.serverInfo).toEqual({
      name: 'deep-gene-research',
      version: packageMetadata.version,
    });

    const listed = await rpc(POST, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = Object.fromEntries(listed.payload.result.tools.map((tool: any) => [tool.name, tool]));
    expect(Object.keys(tools).sort()).toEqual([
      'cancel-research-run',
      'deep-gene-research',
      'generate-SERP-query',
      'get-task-status',
      'search-task',
      'write-final-report',
      'write-research-plan',
    ]);
    for (const tool of Object.values<any>(tools)) {
      expect(typeof tool.annotations?.title).toBe('string');
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
    }
    expect(tools['get-task-status'].annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(tools['deep-gene-research'].annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(tools['cancel-research-run'].annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(tools['cancel-research-run'].inputSchema.properties.taskId).toMatchObject({ minLength: 1, maxLength: 128 });
  });

  it('does not let status polling exhaust the research admission window', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { POST } = await import('./route');
    const { ADMISSION_LIMITS_PER_MINUTE } = await import('./admission');

    // Five annotation runs polled every 5 s for one minute already exceed the
    // research window: 5 * 12 = 60 polls, plus their submissions.
    for (let index = 0; index < ADMISSION_LIMITS_PER_MINUTE.research + 10; index += 1) {
      const polled = await rpc(POST, toolCall('get-task-status', { taskId: `missing-${index}` }, index));
      expect(polled.status).toBe(200);
      expect(polled.payload.result.isError).toBe(true);
      expect(polled.payload.result.content[0].text).toContain('not found');
    }

    // A research submission is still admitted: validation rejects the empty
    // arguments, which proves the request reached the MCP server.
    const submitted = await rpc(POST, toolCall('deep-gene-research', {}, 999));
    expect(submitted.status).toBe(200);
    expect(JSON.stringify(submitted.payload)).toContain('geneSymbol');
  });
});
