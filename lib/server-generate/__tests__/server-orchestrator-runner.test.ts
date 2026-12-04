import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runServerGeneration, awaitBuildResult, awaitImageResult } from '../server-orchestrator-runner';
import { imageDelegationTimeoutMs } from '@/lib/llm/image-gen-timeout';
import { claimImageRequest, settleImageRequest } from '../image-requests';
import { TaskManager } from '../task-manager';
import { SSEEventBus } from '../sse-event-bus';
import type { StartGenerationRequest, ServerOrchestratorContext } from '../types';
import { serverRunUser } from '../run-auth';
import type { VirtualFileSystem } from '@/lib/vfs';
import { MultiAgentOrchestrator } from '@/lib/llm/multi-agent-orchestrator';

const mockExecute = vi.fn().mockResolvedValue({ success: true });
const mockStop = vi.fn();
const mockImportConversation = vi.fn();

vi.mock('@/lib/llm/multi-agent-orchestrator', () => ({
  MultiAgentOrchestrator: vi.fn().mockImplementation(() => ({
    execute: mockExecute,
    stop: mockStop,
    importConversation: mockImportConversation,
  })),
}));

vi.mock('../vfs-context', () => ({
  runWithVFS: (_vfs: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/vfs', () => ({
  VirtualFileSystem: vi.fn(),
  registerContextVFSProvider: vi.fn(),
}));

vi.mock('@/lib/skill-apps/pins', () => ({ ensurePinnedMounts: vi.fn().mockResolvedValue([]) }));
vi.mock('../engine-requests', () => ({ requestEngineCall: vi.fn() }));
vi.mock('../preview-requests', () => ({ requestPreview: vi.fn() }));

function createMockVFS(): VirtualFileSystem {
  return {
    createFile: vi.fn(),
    updateFile: vi.fn(),
    deleteFile: vi.fn(),
    renameFile: vi.fn(),
    moveFile: vi.fn(),
    deleteDirectory: vi.fn(),
    createDirectory: vi.fn(),
    getAllFilesAndDirectories: vi.fn().mockResolvedValue([]),
  } as unknown as VirtualFileSystem;
}

function makeRequest(overrides?: Partial<StartGenerationRequest>): StartGenerationRequest {
  return {
    projectId: 'proj-1',
    prompt: 'add a button',
    model: 'gpt-4',
    apiKey: 'sk-test',
    conversationHistory: [],
    generationParams: {},
    ...overrides,
  };
}

describe('runServerGeneration', () => {
  let tm: TaskManager;
  let bus: SSEEventBus;
  let mockVFS: VirtualFileSystem;

  beforeEach(() => {
    tm = new TaskManager({ maxConcurrentPerScope: 5, keyTTLMs: 30 * 60 * 1000 });
    bus = new SSEEventBus({ maxBufferSize: 500 });
    mockVFS = createMockVFS();
    vi.clearAllMocks();
  });

  afterEach(() => {
    tm.dispose();
  });

  function makeDeps() {
    return {
      taskManager: tm,
      eventBus: bus,
      createVFS: vi.fn().mockResolvedValue(mockVFS),
      apiBaseUrl: 'http://localhost:3000',
    };
  }

  it('emits task_complete with result=success on happy path', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete).toBeDefined();
    expect(complete!.data.result).toBe('success');
    expect(tm.getTask(taskId)?.status).toBe('completed');
  });

  it('emits task_complete with result=failed when the loop reports failure without throwing', async () => {
    mockExecute.mockResolvedValueOnce({
      success: false,
      summary: 'Reached maximum iterations (40)',
      exitReason: 'max_iterations',
    });
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete!.data.result).toBe('failed');
    expect(complete!.data.error).toBe('Reached maximum iterations (40)');
    expect(tm.getTask(taskId)?.status).toBe('failed');
  });

  it('emits task_complete with result=stopped when the loop reports a user stop', async () => {
    mockExecute.mockResolvedValueOnce({
      success: false,
      summary: 'Stopped by user',
      exitReason: 'stopped',
    });
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete!.data.result).toBe('stopped');
    expect(tm.getTask(taskId)?.status).toBe('cancelled');
  });

  it('emits task_complete with result=failed when orchestrator throws', async () => {
    mockExecute.mockRejectedValueOnce(new Error('LLM API failed'));
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const errorEvt = emitted.find((e) => e.event === 'error');
    expect(errorEvt).toBeDefined();
    expect(errorEvt!.data.message).toBe('LLM API failed');

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete!.data.result).toBe('failed');
    expect(tm.getTask(taskId)?.status).toBe('failed');
  });

  it('emits task_complete with result=stopped when task is cancelled', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    mockExecute.mockImplementationOnce(async () => {
      tm.getTask(taskId)!.status = 'cancelled';
      throw new Error('Stopped');
    });
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete!.data.result).toBe('stopped');
    expect(tm.getTask(taskId)?.status).toBe('cancelled');
  });

  it('emits task_complete with result=stopped when task is paused', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    mockExecute.mockImplementationOnce(async () => {
      tm.getTask(taskId)!.status = 'paused';
      throw new Error('Paused');
    });
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete!.data.result).toBe('stopped');
    expect(tm.getTask(taskId)?.status).toBe('cancelled');
  });

  it('reports stopped (not success) when task paused without throw', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    mockExecute.mockImplementationOnce(async () => {
      tm.getTask(taskId)!.status = 'paused';
      return { success: true };
    });
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const complete = emitted.find((e) => e.event === 'task_complete');
    expect(complete!.data.result).toBe('stopped');
  });

  it('ends the task as failed when it cannot be set up, so the project takes a new one', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));
    const deps = { ...makeDeps(), createVFS: vi.fn().mockRejectedValue(new Error('SQLITE_CANTOPEN')) };

    await runServerGeneration(taskId, makeRequest(), deps).catch(() => {});

    expect(emitted.find((e) => e.event === 'task_complete')?.data).toMatchObject({ result: 'failed' });
    expect(tm.getTask(taskId)?.status).toBe('failed');
    expect(tm.createTask('proj-1', 'sess-1', 'sk-test')).toBeDefined();
  });

  it('runs nothing when a cancel came while it was being set up', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));
    let setUp!: () => void;
    const deps = { ...makeDeps(), createVFS: vi.fn(() => new Promise<VirtualFileSystem>((resolve) => { setUp = () => resolve(mockVFS); })) };

    const run = runServerGeneration(taskId, makeRequest(), deps);
    await vi.waitFor(() => expect(setUp).toBeDefined());
    expect(tm.getTask(taskId)?.runnerActive).toBe(true);
    // As the cancel route leaves a task whose runner has no loop yet.
    tm.getTask(taskId)!.status = 'stopping';
    setUp();
    await run;

    expect(mockExecute).not.toHaveBeenCalled();
    expect(emitted.filter((e) => e.event === 'task_complete').map((e) => e.data.result)).toEqual(['stopped']);
    expect(tm.getTask(taskId)?.status).toBe('cancelled');
    expect(tm.getTask(taskId)?.runnerActive).toBe(false);
  });

  it('runs nothing for a task a Stop closed before its runner started', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));
    await tm.completeTask(taskId, 'cancelled');
    const deps = makeDeps();

    await runServerGeneration(taskId, makeRequest(), deps);

    expect(deps.createVFS).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  });

  it('throws when task does not exist', async () => {
    await expect(runServerGeneration('nonexistent', makeRequest(), makeDeps()))
      .rejects.toThrow('Task nonexistent not found');
  });

  it('calls importConversation when conversationHistory is provided', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const history = [{ role: 'user', content: 'hello' }];

    await runServerGeneration(taskId, makeRequest({ conversationHistory: history }), makeDeps());

    expect(mockImportConversation).toHaveBeenCalledWith(history);
  });

  it('does not call importConversation when history is empty', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');

    await runServerGeneration(taskId, makeRequest({ conversationHistory: [] }), makeDeps());

    expect(mockImportConversation).not.toHaveBeenCalled();
  });

  // The agent only offers `generate-image` when the tab said it has an image model, and the
  // generation itself has to travel back to that tab.
  it('wires image generation through to the browser that asked for the run', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    await runServerGeneration(taskId, makeRequest({ imageGenAvailable: true }), makeDeps());

    const options = vi.mocked(MultiAgentOrchestrator).mock.calls[0][3] as { serverContext: {
      imageGenAvailable?: boolean;
      onImageRequested?: (prompt: string, opts: { aspectRatio?: string }) => Promise<unknown>;
    } };
    expect(options.serverContext.imageGenAvailable).toBe(true);

    const answer = options.serverContext.onImageRequested!('a lighthouse', { aspectRatio: '16:9' });
    const request = bus.getBuffer(taskId).find((e) => e.event === 'image_requested')!.data as unknown as { requestId: string; prompt: string; aspectRatio: string };
    expect(request).toMatchObject({ prompt: 'a lighthouse', aspectRatio: '16:9' });
    settleImageRequest(tm.getTask(taskId)!, request.requestId, { base64: 'iVBOR', mimeType: 'image/png' });
    await expect(answer).resolves.toEqual({ base64: 'iVBOR', mimeType: 'image/png' });
  });

  // A skill app's engine runs in a tab, like a render, on the files the tab has: what the run wrote
  // so far goes to it first. The pinned skills are shown to the run as a tab shows them.
  it('shows the pinned skills and runs app engines in the browser, after the files written so far', async () => {
    const { ensurePinnedMounts } = await import('@/lib/skill-apps/pins');
    const { requestEngineCall } = await import('../engine-requests');
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    await runServerGeneration(taskId, makeRequest(), makeDeps());
    expect(ensurePinnedMounts).toHaveBeenCalledWith(mockVFS, 'proj-1');

    const { serverContext } = vi.mocked(MultiAgentOrchestrator).mock.calls[0][3] as { serverContext: ServerOrchestratorContext };
    let flushedFirst: unknown = null;
    vi.mocked(requestEngineCall).mockImplementation(async () => {
      flushedFirst = bus.getBuffer(taskId).find((e) => e.event === 'files_changed')?.data.paths;
      return { ok: true, value: [], reads: [] };
    });
    await mockVFS.createFile('proj-1', '/room.scene.json', '{}');
    const job = { projectId: 'proj-1', folder: '/.skills/modeller/', fn: 'validate' as const, args: [], limitMs: 5000 };
    const onProgress = vi.fn();
    await expect(serverContext.runEngineInBrowser!(job, onProgress)).resolves.toEqual({ ok: true, value: [], reads: [] });
    expect(requestEngineCall).toHaveBeenCalledWith('sess-1', job, onProgress);
    expect(flushedFirst).toEqual(['/room.scene.json']);
  });

  // The preview pane is in the tab as well: what `preview` asks it to show may have just been written.
  it("asks the tab to show a preview for the run's project, after the files written so far", async () => {
    const { requestPreview } = await import('../preview-requests');
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const { serverContext } = vi.mocked(MultiAgentOrchestrator).mock.calls[0][3] as { serverContext: ServerOrchestratorContext };
    let flushedFirst: unknown = null;
    vi.mocked(requestPreview).mockImplementation(async () => {
      flushedFirst = bus.getBuffer(taskId).find((e) => e.event === 'files_changed')?.data.paths;
      return true;
    });
    await mockVFS.createFile('proj-1', '/about.html', '<p>about</p>');
    const show = { kind: 'page' as const, path: '/about.html' };
    await expect(serverContext.onPreviewRequested!(show)).resolves.toBe(true);
    expect(requestPreview).toHaveBeenCalledWith('sess-1', 'proj-1', show);
    expect(flushedFirst).toEqual(['/about.html']);
  });

  it("sends the run's model requests to this server as the run's own user", async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    await runServerGeneration(taskId, makeRequest(), makeDeps());
    const { serverContext } = vi.mocked(MultiAgentOrchestrator).mock.calls[0][3] as { serverContext: ServerOrchestratorContext };
    expect(serverContext.apiBaseUrl).toBe('http://localhost:3000');
    expect(serverRunUser(new Headers(serverContext.requestHeaders))).toBe('sess-1');
  });

  it('keeps the provider, model and key the request names, whatever generationParams carries', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const smuggled = { provider: 'openrouter', model: 'other/model', apiKey: 'other-key', providerBaseUrl: 'https://elsewhere.example' };
    await runServerGeneration(taskId, makeRequest({
      providerConfig: { provider: 'osws', baseUrl: undefined } as StartGenerationRequest['providerConfig'],
      model: 'osws/agent',
      apiKey: 'run-key',
      generationParams: smuggled as unknown as StartGenerationRequest['generationParams'],
    }), makeDeps());
    const { config } = (vi.mocked(MultiAgentOrchestrator).mock.calls[0][3] as { serverContext: ServerOrchestratorContext }).serverContext;
    expect(config.getSelectedProvider()).toBe('osws');
    expect(config.getProviderModel('osws')).toBe('osws/agent');
    expect(config.getProviderApiKey('osws')).toBe('run-key');
    expect(config.getProviderApiKey('openrouter' as never)).toBeNull();
  });

  it('does not advertise image generation when the tab has no image model', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    await runServerGeneration(taskId, makeRequest(), makeDeps());
    const options = vi.mocked(MultiAgentOrchestrator).mock.calls[0][3] as { serverContext: { imageGenAvailable?: boolean } };
    expect(options.serverContext.imageGenAvailable).toBeFalsy();
  });

  it('runs the interview agent on the template the browser sent', async () => {
    const template = { id: 'custom-x', title: 'Custom X', description: 'd', items: [], artifacts: [{ path: '/.interviews/x.md' }] };
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');

    await runServerGeneration(taskId, makeRequest({ mode: 'interview', interviewTemplate: template }), makeDeps());

    const [projectId, agentType, , options] = vi.mocked(MultiAgentOrchestrator).mock.calls[0];
    expect([projectId, agentType]).toEqual(['proj-1', 'interview']);
    expect(options).toMatchObject({ interviewTemplateId: 'custom-x', interviewTemplate: template, chatMode: false });
  });

  it.each([
    ['chat', 'orchestrator', true],
    ['code', 'orchestrator', false],
    [undefined, 'orchestrator', false],
  ] as const)('runs mode %s as the %s agent, reading only when it is chat', async (mode, agentType, chatMode) => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');

    await runServerGeneration(taskId, makeRequest({ mode }), makeDeps());

    const [, type, , options] = vi.mocked(MultiAgentOrchestrator).mock.calls[0];
    expect(type).toBe(agentType);
    expect((options as { chatMode?: boolean }).chatMode).toBe(chatMode);
    expect(options).not.toHaveProperty('interviewTemplateId');
  });

  it.each([
    ['chat', 'chat'],
    ['code', 'code'],
    [undefined, 'code'],
  ] as const)('reports mode %s with the run\'s ending as %s', async (mode, reported) => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest({ mode }), makeDeps());

    expect(emitted.find((e) => e.event === 'task_complete')?.data.mode).toBe(reported);
  });

  it('reports each call\'s cost once in task_complete', async () => {
    // Per call, the orchestrator's cost tracker records the cost on the run's config, and the
    // provider adapter reports the same call in a `usage` event that carries its cost.
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const { MultiAgentOrchestrator } = await import('@/lib/llm/multi-agent-orchestrator');
    (MultiAgentOrchestrator as any).mockImplementationOnce(
      (_projId: string, _role: string, progressCb: (event: string, data?: unknown) => void, opts: { serverContext: ServerOrchestratorContext }) => ({
        execute: vi.fn().mockImplementation(async () => {
          for (const cost of [0.25, 0.5]) {
            const usage = { promptTokens: 100, completionTokens: 10, totalTokens: 110 };
            progressCb('usage', { usage, cost });
            opts.serverContext.config.updateSessionCost(usage, cost);
            progressCb('usage', { usage, totalCost: cost });
          }
          return { success: true };
        }),
        stop: vi.fn(),
        importConversation: vi.fn(),
      }),
    );
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    expect(emitted.find((e) => e.event === 'task_complete')!.data.cost).toBeCloseTo(0.75);
  });

  it('flushes dirty paths as files_changed on tool_status completed', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const { MultiAgentOrchestrator } = await import('@/lib/llm/multi-agent-orchestrator');
    (MultiAgentOrchestrator as any).mockImplementationOnce(
      (_projId: string, _role: string, progressCb: (event: string, data?: unknown) => void) => ({
        execute: vi.fn().mockImplementation(async () => {
          // trackVFSMutations wraps createFile to add paths to dirtyPaths.
          // Call the wrapped createFile to populate dirtyPaths, then trigger flush via tool_status.
          await mockVFS.createFile('proj-1', '/new-file.html', '<h1>hi</h1>');
          progressCb('tool_status', { status: 'completed' });
          return { success: true };
        }),
        stop: vi.fn(),
        importConversation: vi.fn(),
      }),
    );

    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    await runServerGeneration(taskId, makeRequest(), makeDeps());

    const filesChanged = emitted.find((e) => e.event === 'files_changed');
    expect(filesChanged).toBeDefined();
    expect((filesChanged!.data.paths as string[])).toContain('/new-file.html');
  });
});

describe('awaitBuildResult', () => {
  let tm: TaskManager;
  let bus: SSEEventBus;

  beforeEach(() => {
    tm = new TaskManager({ maxConcurrentPerScope: 5, keyTTLMs: 30 * 60 * 1000 });
    bus = new SSEEventBus({ maxBufferSize: 500 });
    vi.clearAllMocks();
  });

  afterEach(() => {
    tm.dispose();
  });

  function makeDeps() {
    const mockVFS = createMockVFS();
    return {
      taskManager: tm,
      eventBus: bus,
      createVFS: vi.fn().mockResolvedValue(mockVFS),
      apiBaseUrl: 'http://localhost:3000',
    };
  }

  it('returns task-not-found error for nonexistent task', async () => {
    const result = await awaitBuildResult('nonexistent', makeDeps());
    expect(result).toEqual({ success: false, errors: ['Task not found'] });
  });

  it('resolves when pendingBuildResolve is called', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const deps = makeDeps();

    const resultPromise = awaitBuildResult(taskId, deps);

    // Simulate the client posting build-result
    const task = tm.getTask(taskId)!;
    await vi.waitFor(() => expect(task.pendingBuildResolve).not.toBeNull());
    task.pendingBuildResolve!({ success: true });

    const result = await resultPromise;
    expect(result).toEqual({ success: true });
  });

  it('tells the agent a build no tab answered did not run, rather than that it passed', async () => {
    vi.useFakeTimers();
    try {
      const { buildCommand } = await import('@/lib/vfs/shell/commands/build');
      const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
      const deps = makeDeps();
      const running = buildCommand({ vfs: {} as never, projectId: 'proj-1', args: [], ctx: { onBuildRequested: () => awaitBuildResult(taskId, deps) } } as never);
      await vi.advanceTimersByTimeAsync(30_000);
      const out = await running;
      expect(out.stdout).not.toContain('successful');
      expect(out.exitCode).not.toBe(0);
      expect(out.stderr).toContain('not run');
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves with deferred result after 30s timeout', async () => {
    vi.useFakeTimers();
    try {
      const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
      const deps = makeDeps();

      const resultPromise = awaitBuildResult(taskId, deps);

      // Flush microtasks so the Promise.race and setTimeout are set up
      await vi.advanceTimersByTimeAsync(30_000);

      const result = await resultPromise;
      expect(result.success).toBe(false);
      expect(result.deferred).toBe(true);

      const task = tm.getTask(taskId)!;
      expect(task.buildDeferred).toBe(true);
      expect(task.pendingBuildResolve).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits build_requested event with file manifest', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const deps = makeDeps();
    const mockVFS = await deps.createVFS('proj-1');
    (mockVFS.getAllFilesAndDirectories as any).mockResolvedValue([
      { id: 'f1', path: '/index.html', name: 'index.html', updatedAt: new Date('2026-01-01') },
      { path: '/src', name: 'src', type: 'directory' },
    ]);

    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    bus.addListener('sess-1', (e) => emitted.push(e));

    const resultPromise = awaitBuildResult(taskId, deps);

    // Resolve immediately to not hang the test
    const task = tm.getTask(taskId)!;
    await vi.waitFor(() => expect(task.pendingBuildResolve).not.toBeNull());
    task.pendingBuildResolve!({ success: true });
    await resultPromise;

    const buildReq = emitted.find((e) => e.event === 'build_requested');
    expect(buildReq).toBeDefined();
    expect(buildReq!.data.fileManifest).toBeDefined();
    const manifest = buildReq!.data.fileManifest as Record<string, number>;
    expect(manifest['/index.html']).toBeDefined();
    expect(manifest['/src']).toBeUndefined();
  });

  it('clears timeout when build resolves before 30s', async () => {
    vi.useFakeTimers();
    try {
      const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
      const deps = makeDeps();

      const resultPromise = awaitBuildResult(taskId, deps);

      // Let microtasks flush so pendingBuildResolve is set
      await vi.advanceTimersByTimeAsync(0);

      const task = tm.getTask(taskId)!;
      expect(task.pendingBuildResolve).not.toBeNull();
      task.pendingBuildResolve!({ success: true });
      await resultPromise;

      // Advance past timeout — should NOT set buildDeferred since we already resolved
      await vi.advanceTimersByTimeAsync(30_000);
      expect(task.buildDeferred).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('awaitImageResult', () => {
  let tm: TaskManager;
  let bus: SSEEventBus;

  beforeEach(() => {
    tm = new TaskManager({ maxConcurrentPerScope: 5, keyTTLMs: 30 * 60 * 1000 });
    bus = new SSEEventBus({ maxBufferSize: 500 });
  });
  afterEach(() => tm.dispose());

  const deps = () => ({ taskManager: tm, eventBus: bus, createVFS: vi.fn(), apiBaseUrl: 'http://localhost:3000' });
  const requests = (taskId: string) =>
    bus.getBuffer(taskId).filter((e) => e.event === 'image_requested').map((e) => e.data as unknown as { requestId: string; prompt: string });

  it('asks the browser for the image and returns what it posts back', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const result = awaitImageResult(taskId, deps(), 'a lighthouse', { aspectRatio: '16:9' });
    const [request] = requests(taskId);
    expect(request).toMatchObject({ taskId, prompt: 'a lighthouse', aspectRatio: '16:9', requestId: expect.any(String) });
    const task = tm.getTask(taskId)!;
    expect(settleImageRequest(task, request.requestId, { base64: 'iVBOR', mimeType: 'image/png' })).toBe(true);
    await expect(result).resolves.toEqual({ base64: 'iVBOR', mimeType: 'image/png' });
    expect(task.pendingImages?.size ?? 0).toBe(0);
  });

  it('gives parallel requests each their own answer, whichever finishes first', async () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const a = awaitImageResult(taskId, deps(), 'A', {});
    const b = awaitImageResult(taskId, deps(), 'B', {});
    const [reqA, reqB] = requests(taskId);
    const task = tm.getTask(taskId)!;
    settleImageRequest(task, reqB.requestId, { base64: 'BBBB', mimeType: 'image/png' });
    settleImageRequest(task, reqA.requestId, { base64: 'AAAA', mimeType: 'image/png' });
    await expect(a).resolves.toMatchObject({ base64: 'AAAA' });
    await expect(b).resolves.toMatchObject({ base64: 'BBBB' });
  });

  it('answers with an error for a task that no longer exists', async () => {
    await expect(awaitImageResult('missing', deps(), 'x', {})).resolves.toEqual({ error: 'task not found' });
  });

  it('lets one tab claim a request and turns the others away', () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    void awaitImageResult(taskId, deps(), 'x', {});
    const [request] = requests(taskId);
    const task = tm.getTask(taskId)!;
    expect(claimImageRequest(task, request.requestId)).toEqual({});
    expect(claimImageRequest(task, request.requestId)).toBe(false);
    expect(claimImageRequest(task, 'unknown')).toBe(false);
  });

  it('hands a source image to the tab that claims the request, and leaves it out of the event every tab gets', () => {
    const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
    const source = { base64: 'iVBORw0KGgo=', mimeType: 'image/png' };
    void awaitImageResult(taskId, deps(), 'paint it', { aspectRatio: '16:9', source });
    const event = bus.getBuffer(taskId).find((e) => e.event === 'image_requested')!.data as Record<string, unknown>;
    expect(event).toMatchObject({ prompt: 'paint it', aspectRatio: '16:9' });
    expect(event).not.toHaveProperty('source');
    const task = tm.getTask(taskId)!;
    expect(claimImageRequest(task, event.requestId as string)).toEqual({ source });
  });

  it('tells the agent to continue without it when no browser answers, and forgets only that request', async () => {
    vi.useFakeTimers();
    try {
      const taskId = tm.createTask('proj-1', 'sess-1', 'sk-test');
      const wait = imageDelegationTimeoutMs();
      let firstSettled = false;
      const first = awaitImageResult(taskId, deps(), 'x', {});
      void first.then(() => { firstSettled = true; });
      await vi.advanceTimersByTimeAsync(wait - 80_000);
      expect(firstSettled).toBe(false);
      const second = awaitImageResult(taskId, deps(), 'y', {});
      await vi.advanceTimersByTimeAsync(80_000);
      await expect(first).resolves.toMatchObject({ error: expect.stringContaining('Continue without it') });
      const task = tm.getTask(taskId)!;
      const [reqX, reqY] = requests(taskId);
      expect(task.pendingImages?.has(reqX.requestId)).toBe(false);
      expect(settleImageRequest(task, reqY.requestId, { base64: 'YYYY', mimeType: 'image/png' })).toBe(true);
      await expect(second).resolves.toMatchObject({ base64: 'YYYY' });
    } finally {
      vi.useRealTimers();
    }
  });
});
