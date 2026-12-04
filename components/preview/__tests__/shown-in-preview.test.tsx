// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { withMessages } from '@/lib/i18n/__tests__/test-helpers';
import type { ScreenOptions, ScreenState } from '@/lib/skill-apps/screen-host';

/**
 * What the preview pane shows in place of the site: an app's document in the app's screen, or a
 * picture, under a strip that names it and leads back to the site.
 */

const opened: Array<{ options: ScreenOptions; setDocument: ReturnType<typeof vi.fn>; setTheme: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
vi.mock('@/lib/skill-apps/screen-host', () => ({
  openScreen: (options: ScreenOptions) => {
    const screen = { options, setDocument: vi.fn(), setTheme: vi.fn(), close: vi.fn() };
    opened.push(screen);
    return screen;
  },
}));
let apps: Array<{ folder: string; manifest: { command: string; screen?: string } }> = [];
vi.mock('@/lib/skill-apps/registry', () => ({ listProjectApps: async () => ({ apps, problems: [] }) }));
let pictures: Record<string, { content: string; updatedAt: Date }> = {};
vi.mock('@/lib/vfs', () => ({
  vfs: { readFile: async (_: string, path: string) => { if (!pictures[path]) throw new Error('no file'); return { path, ...pictures[path] }; } },
}));
let theme = 'dark';
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: theme }) }));

import { ShownInPreview } from '../shown-in-preview';
import { useWorkspaceStore } from '@/lib/stores/workspace';
import type { PreviewShown } from '@/lib/skill-apps/preview-target';

const SCENE: PreviewShown = { kind: 'document', path: '/a.scene.json', folder: '/.skills/modeller/' };
const DOCS = [{ path: '/a.scene.json', folder: '/.skills/modeller/', command: 'modeller' }, { path: '/b.scene.json', folder: '/.skills/modeller/', command: 'modeller' }];

let container: HTMLElement;
let root: Root;
let size = 320;
const sized = { get() { return size; }, configurable: true };

async function render(shown: PreviewShown, documents = DOCS.slice(0, 1), extra: Record<string, unknown> = {}) {
  await act(async () => { root.render(withMessages(<ShownInPreview projectId="p1" shown={shown} documents={documents} {...extra} />)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const text = () => container.textContent ?? '';
const say = async (state: ScreenState, which = opened.length - 1) => { await act(async () => { opened[which].options.onState(state); }); };

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  opened.length = 0;
  size = 320;
  theme = 'dark';
  pictures = {};
  apps = [{ folder: '/.skills/modeller/', manifest: { command: 'modeller', screen: 'screen/index.html' } }];
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', sized);
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', sized);
  useWorkspaceStore.setState({ previewShown: SCENE });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
  vi.restoreAllMocks();
});

describe('a document', () => {
  it('is named in the strip and opened in its app\'s screen, on the document, theme and title', async () => {
    await render(SCENE);
    expect(text()).toContain('Site');
    expect(text()).toContain('modeller/a.scene.json');
    expect(opened).toHaveLength(1);
    expect(opened[0].options).toMatchObject({ projectId: 'p1', document: '/a.scene.json', theme: 'dark', title: 'modeller: /a.scene.json' });
    expect(opened[0].options.app.folder).toBe('/.skills/modeller/');
    expect(opened[0].options.container.isConnected).toBe(true);
  });

  it('says it is opening, then shows only the screen', async () => {
    await render(SCENE);
    expect(text()).toContain('Opening modeller…');
    await say({ status: 'ready' });
    expect(text()).not.toContain('Opening modeller…');
  });

  it('says why a screen could not be shown, and tries again when asked', async () => {
    await render(SCENE);
    await say({ status: 'failed', error: 'screen/index.html: no script.' });
    expect(text()).toContain('This screen could not be shown');
    expect(text()).toContain('screen/index.html: no script.');
    const again = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
    await act(async () => { again.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(opened).toHaveLength(2);
    expect(opened[0].close).toHaveBeenCalledTimes(1);
  });

  it('says so when the app is no longer in the project, and opens nothing', async () => {
    apps = [];
    await render(SCENE);
    expect(text()).toContain('The app this document belongs to is no longer in the project.');
    expect(opened).toHaveLength(0);
  });

  it('gives the same screen another document and another theme, without opening it again', async () => {
    await render(SCENE, DOCS);
    await say({ status: 'ready' });
    await render({ ...SCENE, path: '/b.scene.json' }, DOCS);
    theme = 'light';
    await render({ ...SCENE, path: '/b.scene.json' }, DOCS);
    expect(opened).toHaveLength(1);
    expect(opened[0].setDocument).toHaveBeenLastCalledWith('/b.scene.json');
    expect(opened[0].setTheme).toHaveBeenLastCalledWith('light');
    expect(opened[0].close).not.toHaveBeenCalled();
  });

  it('shows an error the screen did not catch, which can be dismissed', async () => {
    await render(SCENE);
    await say({ status: 'ready' });
    await act(async () => { opened[0].options.onError?.('x is not defined (screen/screen.js:3:1)'); });
    expect(text()).toContain('The screen reported an error: x is not defined (screen/screen.js:3:1)');
    await act(async () => { (container.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click(); });
    expect(text()).not.toContain('The screen reported an error');
  });

  it('offers the app\'s other documents when there are some', async () => {
    await render(SCENE);
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    await render(SCENE, [...DOCS, { path: '/c.plan.json', folder: '/.skills/planner/', command: 'planner' }]);
    const picker = container.querySelector('[role="combobox"]');
    expect(picker?.getAttribute('aria-label')).toBe('Show another document');
    expect(picker?.textContent).toContain('/a.scene.json');
  });

  it('is closed when the pane lets go of it', async () => {
    await render(SCENE);
    act(() => root.unmount());
    expect(opened[0].close).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });

  it('is not opened by a preview that is not laid out: the workspace keeps a hidden one mounted', async () => {
    size = 0;
    await render(SCENE);
    expect(opened).toHaveLength(0);
    expect(text()).toContain('/a.scene.json');
  });
});

describe('what is selected', () => {
  it('is named in the strip while the document is on show, as it goes with the next message', async () => {
    const { setAppSelection, clearAppSelection } = await import('@/lib/skill-apps/selection');
    await render(SCENE);
    expect(container.querySelector('[data-preview-selected]')).toBeNull();
    await act(async () => { setAppSelection('p1', '/a.scene.json', ['armchair'], { command: 'modeller', show: true }); });
    expect(container.querySelector('[data-preview-selected]')?.textContent).toBe('Selected: armchair');
    await act(async () => { setAppSelection('p1', '/b.scene.json', ['crate'], { command: 'modeller', show: true }); });
    expect(container.querySelector('[data-preview-selected]')).toBeNull();
    await act(async () => { setAppSelection('another', '/a.scene.json', ['x'], { command: 'modeller', show: true }); });
    expect(container.querySelector('[data-preview-selected]')).toBeNull();
    await act(async () => { setAppSelection('p1', '/a.scene.json', ['lamp', 'book'], { command: 'modeller', show: true }); });
    expect(container.querySelector('[data-preview-selected]')?.textContent).toBe('Selected: lamp, book');
    await act(async () => { clearAppSelection('p1'); });
    expect(container.querySelector('[data-preview-selected]')).toBeNull();
    clearAppSelection('another');
  });
});

describe('the way back', () => {
  it('the Site button brings the site back', async () => {
    await render(SCENE);
    const site = container.querySelector('button[aria-label="Back to the site\'s preview"]') as HTMLButtonElement;
    await act(async () => { site.click(); });
    expect(useWorkspaceStore.getState().previewShown).toBeNull();
  });

  it('offers full size and back, as the site\'s toolbar does', async () => {
    const onFullscreen = vi.fn();
    const onExitFullscreen = vi.fn();
    await render(SCENE, DOCS.slice(0, 1), { onFullscreen, onExitFullscreen });
    await act(async () => { (container.querySelector('button[aria-label="Full size preview"]') as HTMLButtonElement).click(); });
    expect(onFullscreen).toHaveBeenCalledTimes(1);
    await render(SCENE, DOCS.slice(0, 1), { onFullscreen, onExitFullscreen, isFullscreen: true });
    await act(async () => { (container.querySelector('button[aria-label="Exit full size preview"]') as HTMLButtonElement).click(); });
    expect(onExitFullscreen).toHaveBeenCalledTimes(1);
  });
});

describe('a picture', () => {
  beforeEach(() => {
    let n = 0;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => `blob:picture-${++n}`), revokeObjectURL: vi.fn() }));
  });

  it('is shown from the project\'s file, named in the strip, with no app', async () => {
    pictures['/renders/top.png'] = { content: 'png', updatedAt: new Date(1) };
    await render({ kind: 'image', path: '/renders/top.png' });
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('blob:picture-1');
    expect(img.alt).toBe('/renders/top.png');
    expect(text()).toContain('/renders/top.png');
    expect(text()).not.toContain('modeller');
    expect(opened).toHaveLength(0);
  });

  it('is read again when the file changes, and the old picture let go', async () => {
    pictures['/renders/top.png'] = { content: 'png', updatedAt: new Date(1) };
    await render({ kind: 'image', path: '/renders/top.png' });
    window.dispatchEvent(new Event('filesChanged'));
    await act(async () => { await new Promise((r) => setTimeout(r, 180)); });
    expect((container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe('blob:picture-1');
    pictures['/renders/top.png'] = { content: 'png2', updatedAt: new Date(2) };
    window.dispatchEvent(new Event('filesChanged'));
    await act(async () => { await new Promise((r) => setTimeout(r, 180)); });
    expect((container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe('blob:picture-2');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:picture-1');
  });

  it('says when the file is not there', async () => {
    await render({ kind: 'image', path: '/renders/gone.png' });
    expect(container.querySelector('img')).toBeNull();
    expect(text()).toContain('There is no file at /renders/gone.png');
  });
});
