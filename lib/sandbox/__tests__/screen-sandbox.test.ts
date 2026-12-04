// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ScreenSandbox, screenPolicy, type ScreenHandlers, type ScreenStart } from '../screen-sandbox';

/**
 * The screen's frames and the messages between them. A browser is needed to run the frames (the
 * end-to-end rig does that); here the host's side is held to its protocol: what it sends the
 * wrapper and the page, and that it reads only messages that come from its own wrapper.
 */

const start: ScreenStart = {
  page: { htmlAttributes: ' lang="en"', head: '<title>Notes</title>', bodyAttributes: ' class="x"', body: '<main id="app"></main>' },
  plan: { modules: [{ path: 'part.js', chunks: ['export const a = 1;'] }, { path: 'screen/screen.js', chunks: ['import "', { module: 0, quoted: false }, '";'] }], entry: 1 },
  entry: 1,
  document: '/a.note.json',
  theme: 'dark',
  title: 'notes: /a.note.json',
};

function open(over: Partial<ScreenHandlers> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const handlers: ScreenHandlers = { onContext: vi.fn(async () => 'answer'), onLoaded: vi.fn(), onSelect: vi.fn(), onError: vi.fn(), ...over };
  const sandbox = new ScreenSandbox(container, start, handlers);
  const frame = container.querySelector('iframe')!;
  const posted: Array<Record<string, unknown>> = [];
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(((m: Record<string, unknown>) => { posted.push(m); }) as never);
  const from = (source: unknown, data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }));
  const wrapper = (data: unknown) => from(frame.contentWindow, data);
  const screen = (data: unknown) => wrapper({ type: 'screen:message', data });
  /** What was posted on to the page, through the wrapper. */
  const toPage = () => posted.filter((m) => m.type === 'screen:post').map((m) => m.data as Record<string, unknown>);
  return { sandbox, frame, container, handlers, posted, wrapper, screen, toPage, from };
}

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('the screen\'s policy', () => {
  it('lets nothing in from the network, and no frame, form post or base change', () => {
    const policy = screenPolicy('abc');
    expect(policy.split('; ')).toEqual([
      "default-src 'none'", "script-src 'nonce-abc' blob: 'wasm-unsafe-eval'", "style-src 'unsafe-inline' blob:", 'img-src blob: data:', 'font-src blob: data:',
      'media-src blob: data:', 'connect-src blob: data:', 'worker-src blob:', "frame-src 'none'", "form-action 'none'", "base-uri 'none'",
    ]);
    expect(policy).not.toMatch(/https?:|\*|'self'|'unsafe-eval'/);
  });
});

describe('the screen\'s frames', () => {
  it('is a sandboxed frame without the app\'s origin, holding the wrapper', () => {
    const { frame } = open();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.title).toBe('notes: /a.note.json');
    const nonce = /nonce="([0-9a-f]{32})"/.exec(frame.srcdoc)![1];
    expect(frame.srcdoc).toContain(`content="${screenPolicy(nonce)}"`);
    expect(frame.srcdoc).toContain('f.setAttribute("sandbox","allow-scripts")');
  });

  it('gives the wrapper the page once, with the policy and the first script before anything of the skill\'s', () => {
    const { wrapper, posted, frame } = open();
    wrapper({ type: 'screen:ready' });
    wrapper({ type: 'screen:ready' });
    expect(posted.filter((m) => m.type === 'screen:start')).toHaveLength(1);
    const html = String(posted[0].html);
    const nonce = /nonce="([0-9a-f]{32})"/.exec(frame.srcdoc)![1];
    expect(html.startsWith(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${screenPolicy(nonce)}"><script nonce="${nonce}">`)).toBe(true);
    expect(html.indexOf('<title>Notes</title>')).toBeGreaterThan(html.indexOf('</script>'));
    expect(html.endsWith('<title>Notes</title></head><body class="x"><main id="app"></main></body></html>')).toBe(true);
    expect(posted[0].title).toBe('notes: /a.note.json');
  });

  it('starts the page on its modules, document and theme when the page asks', () => {
    const { screen, toPage } = open();
    screen({ type: 'ready' });
    expect(toPage()).toEqual([{ type: 'init', modules: [{ chunks: ['export const a = 1;'] }, { chunks: ['import "', { module: 0, quoted: false }, '";'] }], entry: 1, paths: ['part.js', 'screen/screen.js'], document: '/a.note.json', theme: 'dark', busy: false }]);
  });

  it('starts a page that was slow to ask on the latest document, theme and busy state', () => {
    const { sandbox, screen, toPage } = open();
    sandbox.send('document', { path: '/b.note.json' });
    sandbox.send('theme', { theme: 'light' });
    sandbox.send('busy', { busy: true });
    screen({ type: 'ready' });
    expect(toPage().at(-1)).toMatchObject({ type: 'init', document: '/b.note.json', theme: 'light', busy: true });
  });

  it('passes on undo and redo pressed in the screen, and nothing else as a key', () => {
    const onKey = vi.fn();
    const { screen } = open({ onKey });
    screen({ type: 'key', name: 'undo' });
    screen({ type: 'key', name: 'redo' });
    screen({ type: 'key', name: 'delete-everything' });
    expect(onKey.mock.calls).toEqual([['undo'], ['redo']]);
  });

  it('gives the screen\'s first script ctx.write, ctx.export, ctx.busy and the busy marker', () => {
    const { wrapper, posted } = open();
    wrapper({ type: 'screen:ready' });
    const html = String(posted[0].html);
    for (const part of ['write: function (path, text, options)', 'export: function (options)', 'get busy()', 'setAttribute("data-busy", "")', 'name: e.key === "y" || e.shiftKey ? "redo" : "undo"']) expect(html).toContain(part);
  });

  it('answers the page\'s ctx calls, and passes failures on as failures', async () => {
    const onContext = vi.fn(async (op: string) => { if (op === 'read') return { path: '/a', text: 'x', version: 1 }; throw new Error('ctx.list: give a glob'); });
    const { screen, toPage } = open({ onContext });
    screen({ type: 'ctx', id: 4, op: 'read', args: ['/a'] });
    screen({ type: 'ctx', id: 5, op: 'list', args: [] });
    screen({ type: 'ctx', id: 'x', op: 'read', args: [] });
    screen({ type: 'ctx', id: 6, op: 'read' });
    await vi.waitFor(() => expect(toPage()).toHaveLength(2));
    expect(onContext.mock.calls).toEqual([['read', ['/a']], ['list', []]]);
    expect(toPage()).toEqual([{ type: 'reply', id: 4, ok: true, value: { path: '/a', text: 'x', version: 1 } }, { type: 'reply', id: 5, ok: false, error: 'ctx.list: give a glob' }]);
  });

  it('passes on what loaded, what failed and what was selected, read field by field', () => {
    const { screen, handlers } = open();
    screen({ type: 'loaded', ok: true });
    screen({ type: 'loaded', ok: false, error: 'x is not defined (screen/screen.js:3:1)' });
    screen({ type: 'loaded', ok: 'yes' });
    screen({ type: 'error', error: 'boom' });
    screen({ type: 'error', error: { not: 'text' } });
    screen({ type: 'select', ids: ['mug', 7, null, 'table.top'] });
    screen({ type: 'select', ids: 'mug' });
    expect(vi.mocked(handlers.onLoaded).mock.calls).toEqual([[{ ok: true }], [{ ok: false, error: 'x is not defined (screen/screen.js:3:1)' }], [{ ok: false, error: 'the screen did not load' }]]);
    expect(vi.mocked(handlers.onError).mock.calls).toEqual([['boom']]);
    expect(vi.mocked(handlers.onSelect).mock.calls).toEqual([[['mug', 'table.top']]]);
  });

  it('sends the page events through the wrapper', () => {
    const { sandbox, toPage } = open();
    sandbox.send('changed', { path: '/a.note.json' });
    expect(toPage()).toEqual([{ type: 'event', name: 'changed', data: { path: '/a.note.json' } }]);
  });

  it('reads nothing that does not come from its own wrapper', () => {
    const { from, handlers, posted } = open();
    const other = document.createElement('iframe');
    document.body.appendChild(other);
    from(other.contentWindow, { type: 'screen:message', data: { type: 'select', ids: ['forged'] } });
    from(window, { type: 'screen:message', data: { type: 'select', ids: ['forged'] } });
    from(null, { type: 'screen:ready' });
    expect(handlers.onSelect).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it('goes away with its frame, and hears nothing after', () => {
    const { sandbox, container, screen, handlers } = open();
    sandbox.destroy();
    expect(container.querySelector('iframe')).toBeNull();
    screen({ type: 'select', ids: ['mug'] });
    expect(handlers.onSelect).not.toHaveBeenCalled();
  });
});
