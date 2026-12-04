/**
 * What the person has selected in an app's screen, in this tab: the document and the ids of the
 * selected elements, as the screen names them (`mug`, `table.leg-1`). The screen says so with
 * `ctx.select(ids)`. Kept per project, for the document whose screen is open; closing the screen or
 * opening another document clears it.
 *
 * The agent learns of it two ways: `<app> selection`, and the person's next message, which carries
 * it once, as a page selection is carried (so "make this one green" names the one). A new selection
 * is carried again.
 */

export interface AppSelection {
  /** The document whose screen the selection was made in. */
  path: string;
  ids: string[];
}

interface Held extends AppSelection {
  /** The app's command, for naming it to the agent. */
  command?: string;
  /** Whether the app has `show`, which gives a selected element in detail. */
  show?: boolean;
  /** Carried with a message already. */
  sent: boolean;
}

/** Fired on `window` when a project's selection changes, with `{ projectId }`. */
export const APP_SELECTION_EVENT = 'appSelectionChanged';

const selections = new Map<string, Held>();

function changed(projectId: string): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(APP_SELECTION_EVENT, { detail: { projectId } }));
}

export function setAppSelection(projectId: string, path: string, given: string[], app?: { command: string; show: boolean }): void {
  // Ids come from the screen's code and go into the person's message: one line each, no backticks.
  const ids = given.map((id) => id.replace(/[\s`]+/g, ' ').trim()).filter(Boolean);
  if (ids.length === 0) {
    if (!selections.delete(projectId)) return;
  } else {
    selections.set(projectId, { path, ids: [...ids], ...(app ? { command: app.command, show: app.show } : {}), sent: false });
  }
  changed(projectId);
}

export function clearAppSelection(projectId: string): void {
  if (selections.delete(projectId)) changed(projectId);
}

/** The selection in the project's open screen, or null when nothing is selected. */
export function appSelection(projectId: string): AppSelection | null {
  const s = selections.get(projectId);
  return s ? { path: s.path, ids: [...s.ids] } : null;
}

const quoted = (ids: string[]) => ids.map((id) => `\`${id}\``).join(', ');

/** The selection as `<app> selection` prints it. */
export function selectionReply(selected: AppSelection, command: string, show: boolean): string {
  const detail = show ? `\nIn detail: ${command} show ${selected.path} ${selected.ids[0]}` : '';
  return `${selected.path}: the user has selected ${quoted(selected.ids)}${detail}`;
}

/**
 * The selection for the person's next message, as one line ahead of their words: null when nothing
 * is selected or this selection went with an earlier message. `markSelectionSent` spends it once the
 * message has been sent.
 */
export function selectionForMessage(projectId: string): string | null {
  const s = selections.get(projectId);
  if (!s || s.sent || !s.command) return null;
  const detail = s.show ? `; \`${s.command} show ${s.path} ${s.ids[0]}\` gives it in detail` : '';
  return `Selected in the ${s.command} screen: ${quoted(s.ids)} in ${s.path} (the user picked ${s.ids.length === 1 ? 'it' : 'them'} there${detail}).`;
}

/** Spends the selection `line` named, once its message is sent; a selection made since stays. */
export function markSelectionSent(projectId: string, line: string): void {
  const s = selections.get(projectId);
  if (s && !s.sent && selectionForMessage(projectId) === line) s.sent = true;
}

/** A selection as it arrives from a tab that answered for a server run or an MCP client, or null. */
export function readSelection(value: unknown): AppSelection | null {
  const v = value as Partial<AppSelection> | null;
  if (!v || typeof v.path !== 'string' || !Array.isArray(v.ids)) return null;
  const ids = v.ids.filter((id): id is string => typeof id === 'string').slice(0, 200);
  return ids.length ? { path: v.path, ids } : null;
}
