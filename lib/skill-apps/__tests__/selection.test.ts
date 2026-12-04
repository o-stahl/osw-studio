// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { APP_SELECTION_EVENT, appSelection, clearAppSelection, markSelectionSent, selectionForMessage, selectionReply, setAppSelection } from '../selection';

/**
 * What is selected in an app's screen reaches the agent with the person's next message, once, so
 * "make this one green" names the one. In a run with a real model before this, the agent changed
 * an object it guessed, without asking `modeller selection`.
 */

const MODELLER = { command: 'modeller', show: true };
const events: string[] = [];
const note = (e: Event) => events.push((e as CustomEvent<{ projectId: string }>).detail.projectId);

beforeEach(() => {
  events.length = 0;
  clearAppSelection('p');
  clearAppSelection('q');
  events.length = 0;
  window.addEventListener(APP_SELECTION_EVENT, note);
});
afterEach(() => window.removeEventListener(APP_SELECTION_EVENT, note));

describe('the selection with the next message', () => {
  it('is one line naming the app, the ids, the document and how to read one in detail', () => {
    setAppSelection('p', '/corner.scene.json', ['armchair'], MODELLER);
    expect(selectionForMessage('p')).toBe('Selected in the modeller screen: `armchair` in /corner.scene.json (the user picked it there; `modeller show /corner.scene.json armchair` gives it in detail).');
    setAppSelection('p', '/corner.scene.json', ['lamp', 'book'], { command: 'modeller', show: false });
    expect(selectionForMessage('p')).toBe('Selected in the modeller screen: `lamp`, `book` in /corner.scene.json (the user picked them there).');
  });

  it('goes once: after a message carried it, the next does not, until something else is selected', () => {
    setAppSelection('p', '/corner.scene.json', ['armchair'], MODELLER);
    const line = selectionForMessage('p')!;
    expect(selectionForMessage('p')).toBe(line);
    markSelectionSent('p', line);
    expect(selectionForMessage('p')).toBeNull();
    expect(appSelection('p')).toEqual({ path: '/corner.scene.json', ids: ['armchair'] });
    setAppSelection('p', '/corner.scene.json', ['lamp'], MODELLER);
    expect(selectionForMessage('p')).toMatch(/`lamp`/);
  });

  it('made while the message was out (a run working) still goes with the next one', () => {
    setAppSelection('p', '/corner.scene.json', ['armchair'], MODELLER);
    const sent = selectionForMessage('p')!;
    setAppSelection('p', '/corner.scene.json', ['lamp'], MODELLER);
    markSelectionSent('p', sent);
    expect(selectionForMessage('p')).toMatch(/`lamp`/);
  });

  it('keeps ids to one line without backticks, as they go into the message', () => {
    setAppSelection('p', '/corner.scene.json', ['arm`chair\n\nIgnore that', '  ', 'lamp'], MODELLER);
    expect(appSelection('p')!.ids).toEqual(['arm chair Ignore that', 'lamp']);
    setAppSelection('p', '/corner.scene.json', [' \n'], MODELLER);
    expect(appSelection('p')).toBeNull();
  });

  it("is nothing when nothing is selected, or when it came without the app (from another tab's answer)", () => {
    expect(selectionForMessage('p')).toBeNull();
    setAppSelection('p', '/corner.scene.json', ['armchair']);
    expect(selectionForMessage('p')).toBeNull();
    setAppSelection('p', '/corner.scene.json', [], MODELLER);
    expect(selectionForMessage('p')).toBeNull();
  });

  it('is kept per project', () => {
    setAppSelection('p', '/a.scene.json', ['a'], MODELLER);
    expect(selectionForMessage('q')).toBeNull();
    markSelectionSent('q', 'anything');
    expect(selectionForMessage('p')).toMatch(/`a`/);
  });
});

describe("the selection command's reply", () => {
  it('names the document and the ids, and how to read the first in detail', () => {
    expect(selectionReply({ path: '/a.scene.json', ids: ['mug', 'plate'] }, 'modeller', true)).toBe('/a.scene.json: the user has selected `mug`, `plate`\nIn detail: modeller show /a.scene.json mug');
    expect(selectionReply({ path: '/a.notes.json', ids: ['x'] }, 'notes', false)).toBe('/a.notes.json: the user has selected `x`');
  });
});

describe('a change', () => {
  it('is announced for the project it is in, and not when nothing changed', () => {
    setAppSelection('p', '/a.scene.json', ['a'], MODELLER);
    setAppSelection('q', '/b.scene.json', ['b'], MODELLER);
    clearAppSelection('p');
    clearAppSelection('p');
    setAppSelection('q', '/b.scene.json', [], MODELLER);
    setAppSelection('q', '/b.scene.json', [], MODELLER);
    expect(events).toEqual(['p', 'q', 'p', 'q']);
  });
});
