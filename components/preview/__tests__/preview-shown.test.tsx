// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act, createContext, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { withMessages } from '@/lib/i18n/__tests__/test-helpers';

/**
 * The preview pane with a document or a picture in place of the site. The `preview` command says
 * what to show; the site stays mounted underneath, so coming back finds it as it was; and a preview
 * in a dialog, which shows some other project, takes no part.
 */

/** Each project's files; a project with a `hold` promise answers its listing only once that settles. */
const projects = vi.hoisted(() => ({ files: new Map<string, Record<string, string>>(), hold: new Map<string, Promise<void>>() }));
vi.mock('@/lib/vfs', () => ({
  vfs: {
    init: async () => {},
    listFilePaths: async (projectId: string) => {
      await projects.hold.get(projectId);
      return Object.keys(projects.files.get(projectId) ?? {});
    },
    readFile: async (projectId: string, path: string) => {
      const content = projects.files.get(projectId)?.[path];
      if (content === undefined) throw new Error(`File not found: ${path}`);
      return { path, content, size: content.length, updatedAt: new Date(0) };
    },
  },
}));
// Radix's Select needs pointer capture and layout jsdom does not have; this stand-in keeps its
// contract (a value in, a chosen value out) and renders every item as a button.
vi.mock('@/components/ui/select', () => {
  const Chosen = createContext<(value: string) => void>(() => {});
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Select: ({ onValueChange, children }: { onValueChange?: (v: string) => void; children: React.ReactNode }) => (
      <Chosen.Provider value={onValueChange ?? (() => {})}>{children}</Chosen.Provider>
    ),
    SelectTrigger: Pass,
    SelectValue: () => null,
    SelectContent: Pass,
    SelectGroup: Pass,
    SelectLabel: Pass,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
      const choose = useContext(Chosen);
      return <button type="button" data-item={value} onClick={() => choose(value)}>{children}</button>;
    },
  };
});
vi.mock('@/lib/preview/virtual-server', () => ({
  VirtualServer: class {
    async compileProject() {
      return { entryPoint: '/index.html', routes: [], files: [{ path: '/index.html', content: '<html><head></head><body><main></main></body></html>' }], blobUrls: new Map<string, string>() };
    }
    cleanupBlobUrls() {}
  },
}));
vi.mock('../shown-in-preview', () => ({
  ShownInPreview: ({ shown }: { shown: { kind: string; path: string } }) => <div data-testid="shown">{shown.kind}:{shown.path}</div>,
}));

import { MultipagePreview } from '../multipage-preview';
import { useWorkspaceStore } from '@/lib/stores/workspace';

let container: HTMLElement;
let root: Root;

async function mount(props: Record<string, unknown> = {}) {
  await act(async () => { root.render(withMessages(<MultipagePreview projectId="p1" {...props} />)); });
  for (let i = 0; i < 10 && !container.querySelector('iframe'); i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const navigate = (detail: unknown) => act(() => { window.dispatchEvent(new CustomEvent('previewNavigate', { detail })); });
const shown = () => container.querySelector('[data-testid="shown"]')?.textContent ?? null;
const site = () => container.querySelector('iframe')?.closest('.hidden, .contents') as HTMLElement | null;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useWorkspaceStore.setState({ workspaceReady: true, previewShown: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useWorkspaceStore.setState({ workspaceReady: false, previewShown: null });
  projects.files.clear();
  projects.hold.clear();
});

describe('the preview pane', () => {
  it('shows the site until told otherwise', async () => {
    await mount();
    expect(shown()).toBeNull();
    expect(site()?.className).toBe('contents');
  });

  it("takes no part in another project's preview: a run still working where the person has left", async () => {
    await mount();
    navigate({ projectId: 'p2', path: '/a.scene.json', shown: { kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' } });
    expect(useWorkspaceStore.getState().previewShown).toBeNull();
    expect(shown()).toBeNull();
    navigate({ projectId: 'p1', path: '/a.scene.json', shown: { kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' } });
    expect(shown()).toBe('document:/a.scene.json');
  });

  it('shows a document when the command says so, with the site still mounted underneath', async () => {
    await mount();
    const frame = container.querySelector('iframe');
    navigate({ path: '/a.scene.json', shown: { kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' } });
    expect(useWorkspaceStore.getState().previewShown).toEqual({ kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' });
    expect(shown()).toBe('document:/a.scene.json');
    expect(site()?.className).toBe('hidden');
    expect(container.querySelector('iframe')).toBe(frame);
  });

  it('goes back to the site when the command names a page', async () => {
    await mount();
    const frame = container.querySelector('iframe');
    navigate({ path: '/r.png', shown: { kind: 'image', path: '/r.png' } });
    expect(shown()).toBe('image:/r.png');
    navigate({ path: '/', shown: null });
    expect(useWorkspaceStore.getState().previewShown).toBeNull();
    expect(shown()).toBeNull();
    expect(site()?.className).toBe('contents');
    expect(container.querySelector('iframe')).toBe(frame);
  });

  it('takes a navigation without that field as a page, as older callers send it', async () => {
    useWorkspaceStore.setState({ previewShown: { kind: 'image', path: '/r.png' } });
    await mount();
    expect(shown()).toBe('image:/r.png');
    navigate({ path: '/about' });
    expect(shown()).toBeNull();
  });

  it('in a dialog shows its own project\'s site whatever the workspace is showing', async () => {
    useWorkspaceStore.setState({ previewShown: { kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' } });
    await mount({ standalone: true });
    expect(shown()).toBeNull();
    expect(site()?.className).toBe('contents');
    // Nor does it change what the workspace shows when a command names a page or a document.
    navigate({ path: '/', shown: null });
    navigate({ path: '/b.scene.json', shown: { kind: 'document', path: '/b.scene.json', folder: '/.skills/modeller/' } });
    expect(useWorkspaceStore.getState().previewShown).toEqual({ kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' });
  });
});

describe("the page picker's documents", () => {
  const MODELLER = {
    '/.skills/modeller/app.json': JSON.stringify({ name: 'modeller', version: '0.1.0', command: 'modeller', documents: ['**/*.scene.json'], screen: 'screen/index.html', verbs: {} }),
    '/a.scene.json': '{}',
    '/b.scene.json': '{}',
  };
  const items = () => [...container.querySelectorAll<HTMLButtonElement>('[data-item^="document:"]')].map((b) => b.dataset.item);
  const settle = async () => {
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };

  it("lists the documents of the project's apps that have a screen, and picking one shows it", async () => {
    projects.files.set('p1', MODELLER);
    await mount();
    await settle();
    // Twice: the phone row and the desktop row each have the picker.
    expect(items()).toEqual(['document:/a.scene.json', 'document:/b.scene.json', 'document:/a.scene.json', 'document:/b.scene.json']);
    act(() => { container.querySelector<HTMLButtonElement>('[data-item="document:/b.scene.json"]')!.click(); });
    expect(useWorkspaceStore.getState().previewShown).toEqual({ kind: 'document', path: '/b.scene.json', folder: '/.skills/modeller/' });
    expect(shown()).toBe('document:/b.scene.json');
  });

  it("drops one project's documents as soon as another project is shown, before its own are read", async () => {
    projects.files.set('p1', MODELLER);
    let release!: () => void;
    projects.hold.set('p2', new Promise<void>((r) => { release = r; }));
    await mount();
    await settle();
    expect(items()).toHaveLength(4);
    await act(async () => { root.render(withMessages(<MultipagePreview projectId="p2" />)); });
    expect(items()).toEqual([]);
    await act(async () => { release(); });
  });
});
