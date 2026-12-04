import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { NextRequest } from 'next/server';

/**
 * Skill apps over MCP, through the real route and a workspace database. The client's process has
 * no browser, so an app's engine calls go to an open tab of the account. The tab here is a listener
 * on the account's channel that claims each call and answers it with the modeller's own engine.
 */

vi.mock('server-only', () => ({}));

const MODELLER = path.resolve(__dirname, '../../../../public/skill-apps/modeller');
const EXAMPLE = fs.readFileSync(path.join(MODELLER, 'examples/dining.scene.json'), 'utf8');
const TEAK = EXAMPLE.replace('"material": "glaze"', '"material": "teak"');
const NO_TAB = 'apps run in the browser, and no OSW Studio tab is open for this account. Open the workspace in a browser and try again';

let dir: string;
let workspaceId: string;
let userId: string;
const TOKEN = 'dev-token-for-tests';

async function seed() {
  const { createUser, createWorkspace } = await import('@/lib/auth/system-database');
  userId = createUser('agent@a.test', 'hash');
  workspaceId = createWorkspace('Agents', userId);
  const { getWorkspaceAdapter } = await import('@/lib/vfs/adapters/server');
  const adapter = getWorkspaceAdapter(workspaceId);
  await adapter.init();
  const now = new Date();
  await adapter.createProject({ id: 'p1', name: 'Scene', createdAt: now, updatedAt: now, settings: { runtime: 'static' } });
  const { VirtualFileSystem } = await import('@/lib/vfs');
  const projectVfs = new VirtualFileSystem(adapter);
  await projectVfs.init();
  await projectVfs.createFile('p1', '/.skills.json', '{ "modeller": "0.1.0" }\n');
  await projectVfs.createFile('p1', '/dining.scene.json', EXAMPLE);
}

async function callTool(name: string, args: Record<string, unknown>) {
  const { POST } = await import('@/app/api/mcp/route');
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
    authorization: `Bearer ${TOKEN}`,
  });
  const request = new Request('http://localhost/api/mcp', {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const res = await POST(request as unknown as NextRequest);
  const body = await res.text();
  const line = body.split('\n').find(l => l.startsWith('data: '));
  const message = JSON.parse(line ? line.slice(6) : body);
  return String(message.result?.content?.[0]?.text ?? '');
}
const bash = (command: string) => callTool('bash', { workspaceId, projectId: 'p1', command });

async function stored(filePath: string): Promise<string> {
  const { getWorkspaceAdapter } = await import('@/lib/vfs/adapters/server');
  return String((await getWorkspaceAdapter(workspaceId).getFile('p1', filePath))?.content);
}

/** An open tab of the account, answering engine calls with the modeller's engine. */
const answered: string[] = [];
async function openTab() {
  const { eventBus } = await import('@/lib/server-generate/singleton');
  const { claimEngineCall, settleEngineCall } = await import('@/lib/server-generate/engine-requests');
  const engine = await import(/* @vite-ignore */ path.join(MODELLER, 'engine.js'));
  eventBus.addListener(userId, async (e: { event: string; data: Record<string, unknown> }) => {
    if (e.event !== 'engine_requested') return;
    const { requestId, job } = e.data as { requestId: string; job: { fn: string; verb?: string; args: unknown[] } };
    claimEngineCall(requestId, userId);
    answered.push(job.verb ? `verb:${job.verb}` : job.fn);
    const value = job.fn === 'verb' ? await engine.verbs[job.verb!](...job.args) : await engine[job.fn](...job.args);
    settleEngineCall(requestId, userId, { ok: true, value, reads: [] });
  });
}

beforeEach(async () => {
  answered.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osws-mcp-apps-'));
  vi.resetModules();
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('MCP_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_SERVER_MODE', 'true');
  vi.stubEnv('MCP_DEV_TOKEN', TOKEN);
  await seed();
  vi.stubEnv('MCP_DEV_USER_ID', userId);
  vi.stubEnv('MCP_DEV_WORKSPACE_ID', workspaceId);
});

afterEach(async () => {
  const { closeWorkspaceAdapter } = await import('@/lib/vfs/adapters/server');
  const { closeSystemDatabase } = await import('@/lib/auth/system-database');
  closeWorkspaceAdapter(workspaceId);
  closeSystemDatabase();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('skill apps over MCP', () => {
  it('shows a pinned skill to bash, read-only and never stored', async () => {
    expect(await bash('head -n 2 /.skills/modeller/SKILL.md')).toBe('---\nname: modeller');
    expect(await bash('rm /.skills/modeller/app.json')).toContain('/.skills/modeller/ is the built-in skill modeller, pinned in /.skills.json and read-only');
    expect(await stored('/.skills/modeller/app.json')).toBe('undefined');
  });

  it('runs an app command in the open tab', async () => {
    await openTab();
    expect(await bash('modeller check')).toBe('/dining.scene.json: no problems; checked 5 objects, 5 parts');
    expect(answered).toEqual(['validate', 'check']);
  });

  it('refuses a bash write that breaks a document, as the tab\'s engine finds', async () => {
    await openTab();
    const out = await bash(`cat > /dining.scene.json << 'EOF'\n${TEAK}\nEOF`);
    expect(out.split('\n')[0]).toBe('Error: Not written: /dining.scene.json would no longer load. The file is as it was.');
    expect(await stored('/dining.scene.json')).toBe(EXAMPLE);
  });

  it('refuses a files_write that breaks a document', async () => {
    await openTab();
    const out = JSON.parse(await callTool('files_write', { workspaceId, projectId: 'p1', path: '/dining.scene.json', content: TEAK }));
    expect(out.note.split('\n')[0]).toBe('Error: Not written: /dining.scene.json would no longer load. The file is as it was.');
    expect(await stored('/dining.scene.json')).toBe(EXAMPLE);
  });

  it('says so when no tab is open: a command fails, a write stands unchecked', async () => {
    expect(await bash('modeller check')).toBe(`Error: modeller: ${NO_TAB}`);
    const out = JSON.parse(await callTool('files_write', { workspaceId, projectId: 'p1', path: '/dining.scene.json', content: TEAK }));
    expect(out.note).toBe(`/dining.scene.json: written; not checked: ${NO_TAB}`);
    expect(await stored('/dining.scene.json')).toBe(TEAK);
  });
});
