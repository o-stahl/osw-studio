// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A failed script's reply through the tool: when the script could not open a binary file of the
 * project, the reply ends with why, and otherwise it is the script's own output and nothing more.
 */

const binary = new ArrayBuffer(84);
vi.mock('@/lib/vfs', () => ({
  getActiveVFS: () => ({
    init: vi.fn(),
    readFile: vi.fn(async (_: string, path: string) => {
      if (path === '/print/table.stl') return { path, content: binary };
      throw new Error(`File not found: ${path}`);
    }),
    listFiles: vi.fn().mockResolvedValue([]),
    listDirectories: vi.fn().mockResolvedValue([]),
    hasServerContext: () => false,
    getRuntimeDeploymentId: () => null,
    refreshServerContext: vi.fn(),
  }),
}));
vi.mock('@/lib/vfs/cli-shell', () => ({ vfsShell: { execute: vi.fn().mockResolvedValue({ success: true, stdout: '' }) } }));

type Message = { type: string; data?: string; exitCode?: number };
const listeners: Array<(msg: Message) => void> = [];
vi.mock('@/lib/scripting/script-runner', () => ({
  scriptRunner: {
    execute: vi.fn(async () => {}),
    onOutput: (listener: (msg: Message) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
  },
}));
vi.mock('@/lib/utils', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

async function python(source: string, messages: Message[]): Promise<string> {
  const { ToolRegistry } = await import('../tool-registry');
  const call = { id: 't', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command: `python3 -c "${source}"` }) } };
  const pending = new ToolRegistry().execute(call, 'p', {} as never);
  await vi.waitFor(() => expect(listeners).toHaveLength(1));
  for (const m of messages) listeners[0](m);
  return String(await pending);
}

beforeEach(() => { listeners.length = 0; });

describe('a failed script', () => {
  it('is told that the binary file it could not open is one a script is not given', async () => {
    const out = await python("open('/print/table.stl','rb')", [
      { type: 'stderr', data: "FileNotFoundError: [Errno 44] No such file or directory: '/print/table.stl'" },
      { type: 'complete', exitCode: 1 },
    ]);
    expect(out).toBe("Error (exit 1):\n[stderr] FileNotFoundError: [Errno 44] No such file or directory: '/print/table.stl'\n\n(note: a script is given the project's text files only. /print/table.stl is a binary file, so a script cannot open it.)");
  });

  it('gets its own output and nothing more when the file is simply not there, or the failure is another', async () => {
    expect(await python("open('/nope.bin','rb')", [{ type: 'stderr', data: "FileNotFoundError: [Errno 44] No such file or directory: '/nope.bin'" }, { type: 'complete', exitCode: 1 }]))
      .toBe("Error (exit 1):\n[stderr] FileNotFoundError: [Errno 44] No such file or directory: '/nope.bin'");
    expect(await python('1/0', [{ type: 'stderr', data: 'ZeroDivisionError: division by zero' }, { type: 'complete', exitCode: 1 }]))
      .toBe('Error (exit 1):\n[stderr] ZeroDivisionError: division by zero');
  });

  it('leaves a script that worked as it was', async () => {
    expect(await python("print('ok')", [{ type: 'stdout', data: 'ok' }, { type: 'complete', exitCode: 0 }])).toBe('ok');
  });
});
