import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OswsToolExecutor } from '../tool-executor';
import type { ToolCall } from '../core/types';

const h = vi.hoisted(() => ({
  toolOutput: '',
}));

vi.mock('../tool-registry', () => ({
  toolRegistry: {
    execute: vi.fn(async () => h.toolOutput),
    getDefinitions: () => [],
  },
}));

function makeExecutor(): OswsToolExecutor {
  return new OswsToolExecutor({
    projectId: 'p1',
    progress: { onEvent: vi.fn() },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getAgent: () => ({ type: 'orchestrator', hasTool: () => true, tools: ['bash'] } as any),
    chatMode: false,
    abortSignal: new AbortController().signal,
  });
}

function statusCall(cmd: string): ToolCall {
  return {
    id: 'tc1',
    type: 'function',
    function: { name: 'bash', arguments: JSON.stringify({ command: cmd }) },
  };
}

describe('OswsToolExecutor status signal extraction', () => {
  beforeEach(() => {
    h.toolOutput = '';
  });

  it('extracts a complete status from the terse output format', async () => {
    h.toolOutput = 'Status recorded.\nRemaining: none\nComplete: yes';
    const result = await makeExecutor().execute(
      statusCall('status --task "build site" --done "all done" --remaining "none" --complete'),
      { agentType: 'orchestrator', isReadOnly: false },
    );

    expect(result.signals?.statusComplete).toBe(true);
    const statusResult = result.signals?.statusResult as { complete: boolean; remaining: string; hasExplicitFlag: boolean };
    expect(statusResult.complete).toBe(true);
    expect(statusResult.remaining).toBe('none');
    expect(statusResult.hasExplicitFlag).toBe(true);
  });

  it('extracts an incomplete status with remaining work from terse output', async () => {
    h.toolOutput = 'Status recorded.\nRemaining: fix the nav\nComplete: no';
    const result = await makeExecutor().execute(
      statusCall('status --task "t" --done "d" --remaining "fix the nav" --incomplete'),
      { agentType: 'orchestrator', isReadOnly: false },
    );

    expect(result.signals?.statusComplete).toBeUndefined();
    const statusResult = result.signals?.statusResult as { complete: boolean; remaining: string };
    expect(statusResult.complete).toBe(false);
    expect(statusResult.remaining).toBe('fix the nav');
  });

  it('prefers output lines over command parsing when they disagree (escaped quotes)', async () => {
    // The shell parses escaped quotes correctly; the command-regex fallback cannot.
    h.toolOutput = 'Status recorded.\nRemaining: add "About" page\nComplete: no';
    const result = await makeExecutor().execute(
      statusCall('status --task "t" --done "d" --remaining "add \\"About\\" page"'),
      { agentType: 'orchestrator', isReadOnly: false },
    );

    const statusResult = result.signals?.statusResult as { remaining: string };
    expect(statusResult.remaining).toBe('add "About" page');
  });

  it('extracts a complete status when status is chained after another command (build && status)', async () => {
    // The shell ran both; the combined output carries the status lines. The
    // completion signal must still be detected even though the command does
    // not start with "status".
    h.toolOutput = 'Build successful — 0 errors\nStatus recorded.\nRemaining: none\nComplete: yes';
    const result = await makeExecutor().execute(
      statusCall('build && status --task "impl" --done "all" --remaining "none" --complete'),
      { agentType: 'orchestrator', isReadOnly: false },
    );

    expect(result.signals?.statusComplete).toBe(true);
    const statusResult = result.signals?.statusResult as { complete: boolean };
    expect(statusResult.complete).toBe(true);
  });

  it('still extracts from the legacy full output format', async () => {
    h.toolOutput = 'Task: build site\nDone: all done\nRemaining: none\nComplete: yes';
    const result = await makeExecutor().execute(
      statusCall('status --task "build site" --done "all done" --remaining "none" --complete'),
      { agentType: 'orchestrator', isReadOnly: false },
    );

    expect(result.signals?.statusComplete).toBe(true);
  });

  it('does not complete on a chained status when the command failed before it ran', async () => {
    h.toolOutput = 'Error: ss --entity: selector not found in /index.html';
    const executor = makeExecutor();

    const result = await executor.execute(
      statusCall(`ss --entity /index.html << 'EOF'\n<h1>New</h1>\nEOF && build && status --task "t" --done "d" --remaining "none" --complete`),
      { agentType: 'orchestrator', isReadOnly: false },
    );

    expect(result.signals?.statusComplete).toBeUndefined();
    expect(result.signals?.statusResult).toBeUndefined();
  });
});

describe('OswsToolExecutor and a command\'s images', () => {
  it('hands the shell a way to pass images, and returns them as the result\'s images signal', async () => {
    const { toolRegistry } = await import('../tool-registry');
    const image = { mediaType: 'image/jpeg' as const, data: 'AAAA', width: 2, height: 2, region: { x: 0, y: 0, w: 2, h: 2 } };
    vi.mocked(toolRegistry.execute).mockImplementationOnce(async (_call, _project, context) => {
      context.onImages?.([image]);
      return 'Screenshot of /';
    });
    const executor = new OswsToolExecutor({
      projectId: 'p1',
      progress: { onEvent: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getAgent: () => ({ type: 'orchestrator', hasTool: () => true, tools: ['bash'] } as any),
      chatMode: false,
      abortSignal: new AbortController().signal,
      imageInput: true,
    });
    const result = await executor.execute(statusCall('screenshot /'), { agentType: 'orchestrator', isReadOnly: false });
    expect(result.signals?.images).toEqual([image]);
    expect(vi.mocked(toolRegistry.execute).mock.calls.at(-1)![2]).toMatchObject({ imageInput: true });
  });
});

describe('OswsToolExecutor on a server run', () => {
  it("hands the registry the run's way to run a skill app's engine in an open tab", async () => {
    const { toolRegistry } = await import('../tool-registry');
    vi.mocked(toolRegistry.execute).mockResolvedValueOnce('ok');
    const runEngineInBrowser = vi.fn();
    const executor = new OswsToolExecutor({
      projectId: 'p1',
      progress: { onEvent: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getAgent: () => ({ type: 'orchestrator', hasTool: () => true, tools: ['bash'] } as any),
      chatMode: false,
      abortSignal: new AbortController().signal,
      runEngineInBrowser,
    });
    await executor.execute(statusCall('modeller check'), { agentType: 'orchestrator', isReadOnly: false });
    expect(vi.mocked(toolRegistry.execute).mock.calls.at(-1)![2].runEngineInBrowser).toBe(runEngineInBrowser);
  });

  it("hands the registry the run's way to the tab's preview pane and the documents the run wrote", async () => {
    const { toolRegistry } = await import('../tool-registry');
    vi.mocked(toolRegistry.execute).mockResolvedValueOnce('ok');
    const onPreviewRequested = vi.fn();
    const appRun = { written: new Set<string>(), reminded: false };
    const executor = new OswsToolExecutor({
      projectId: 'p1',
      progress: { onEvent: vi.fn() },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getAgent: () => ({ type: 'orchestrator', hasTool: () => true, tools: ['bash'] } as any),
      chatMode: false,
      abortSignal: new AbortController().signal,
      onPreviewRequested,
      appRun,
    });
    await executor.execute(statusCall('preview /a.scene.json'), { agentType: 'orchestrator', isReadOnly: false });
    const context = vi.mocked(toolRegistry.execute).mock.calls.at(-1)![2];
    expect(context.onPreviewRequested).toBe(onPreviewRequested);
    expect(context.appRun).toBe(appRun);
  });
});
