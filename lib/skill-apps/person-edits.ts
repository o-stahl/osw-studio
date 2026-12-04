/**
 * What the person changed in an app's screen since the agent's last turn, for the agent.
 *
 * Every accepted screen write leaves a short label from the app ("moved armchair"). The person's
 * next message carries one line naming them, ahead of their words, as a selection is carried, so
 * the agent does not work from a stale picture of the document. A write with no label is counted
 * by its file. What a message carried is spent once it is sent. The same for every app: the host
 * keeps it, and an app only gives labels.
 */

interface Edit {
  path: string;
  /** The app's command, for naming its screen. */
  command: string;
  /** Empty for a write that came with no label. */
  label: string;
}

/** Labels named before the rest are counted. */
const MOST = 8;
/** The longest label kept; a screen's label is the skill's text. */
const LABEL_CHARS = 120;

/** Each project's edits since its last message, oldest first. */
const edits = new Map<string, Edit[]>();
/** The last line made for a project, and how many edits it named: what sending it spends. */
const made = new Map<string, { line: string; count: number }>();

export function notePersonEdit(projectId: string, path: string, command: string, label?: string): void {
  let list = edits.get(projectId);
  if (!list) edits.set(projectId, (list = []));
  list.push({ path, command, label: typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().slice(0, LABEL_CHARS) : '' });
}

/** The line for the person's next message, or null when they changed nothing since the last one. */
export function personEditsForMessage(projectId: string): string | null {
  const list = edits.get(projectId);
  if (!list || list.length === 0) return null;
  const byPath = new Map<string, { command: string; labels: string[]; unlabelled: number }>();
  for (const e of list) {
    let doc = byPath.get(e.path);
    if (!doc) byPath.set(e.path, (doc = { command: e.command, labels: [], unlabelled: 0 }));
    if (e.label) doc.labels.push(e.label);
    else doc.unlabelled++;
  }
  const lines = [...byPath].map(([path, doc]) => {
    const named = doc.labels.slice(0, MOST);
    const rest = doc.labels.length - named.length + doc.unlabelled;
    const parts = [...named, ...(rest > 0 ? [named.length ? `and ${rest} more ${rest === 1 ? 'edit' : 'edits'}` : `${rest} ${rest === 1 ? 'edit' : 'edits'}`] : [])];
    return `${path} in the ${doc.command} screen: ${parts.join(', ')}`;
  });
  const line = lines.length === 1
    ? `Since your last turn the user edited ${lines[0]}.`
    : `Since your last turn the user edited:\n${lines.map((l) => `- ${l}`).join('\n')}`;
  made.set(projectId, { line, count: list.length });
  return line;
}

/**
 * `line` went with a message: the edits it named are spent. One saved since the line was made
 * stays for the next message.
 */
export function markPersonEditsSent(projectId: string, line: string): void {
  const last = made.get(projectId);
  if (!last || last.line !== line) return;
  made.delete(projectId);
  const list = edits.get(projectId);
  if (!list) return;
  list.splice(0, last.count);
  if (list.length === 0) edits.delete(projectId);
}

/** Drops a project's record, sent or not. */
export function forgetPersonEdits(projectId: string): void {
  edits.delete(projectId);
  made.delete(projectId);
}
