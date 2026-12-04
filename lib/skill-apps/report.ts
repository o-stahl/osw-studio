/**
 * How an app's results read in the shell. Every app's output has the same shape, because the host
 * writes it: the first line names the document, findings are one per line, a clean result says
 * what was checked, and a long result says how many lines were left out and how to narrow it.
 */

import type { ProjectApp } from './registry';
import type { CheckReply, DocumentError, Finding } from './replies';
import { compareFindings } from './checks';

/** Findings or errors printed before the rest are counted. */
export const MAX_REPORT_LINES = 60;

/** Lines of a report under a write's reply: it sits beside the command's own output. */
export const MAX_WRITE_LINES = 8;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The verbs an app answers, `check` first, each with its summary and example. */
export function verbsOf(app: ProjectApp): Array<{ name: string; summary: string; example?: string }> {
  const declared = app.manifest.verbs;
  const check = { name: 'check', summary: declared.check?.summary ?? 'What is wrong in the document', example: declared.check?.example };
  const rest = Object.entries(declared).filter(([n]) => n !== 'check').map(([name, v]) => ({ name, summary: v.summary, example: v.example }));
  return [check, ...rest];
}

export function helpText(app: ProjectApp): string {
  const { command, version, documents } = app.manifest;
  const verbs = verbsOf(app);
  const width = Math.max(...verbs.map((v) => v.name.length));
  const lines = [
    `${command} ${version}${app.description ? `: ${app.description}` : ''}`,
    `Documents: ${documents.join(', ')}`,
    '',
    ...verbs.map((v) => `  ${command} ${v.name.padEnd(width)} [document] [id]   ${v.summary}`),
  ];
  if (app.manifest.screen) {
    const shows = 'preview <document>';
    const selected = `${command} selection`;
    const pad = Math.max(shows.length, selected.length);
    lines.push(
      '',
      "On the user's screen:",
      `  ${shows.padEnd(pad)}   Shows the document in the ${command} screen; it follows every change`,
      `  ${selected.padEnd(pad)}   What the user has selected there`,
    );
  }
  const examples = verbs.map((v) => v.example).filter((e): e is string => !!e);
  if (examples.length) lines.push('', 'Examples:', ...examples.map((e) => `  ${e}`));
  lines.push('', `The document can be left out when the project has one. Instructions: ${app.folder}SKILL.md`);
  return lines.join('\n');
}

export function usageText(app: ProjectApp, problem: string): string {
  const verbs = verbsOf(app);
  const example = verbs.find((v) => v.example)?.example ?? `${app.manifest.command} check`;
  return `${app.manifest.command}: ${problem}\nVerbs: ${verbs.map((v) => v.name).join(', ')}. Example: ${example}\nMore: ${app.manifest.command} --help`;
}

/** The line as the document has it, short enough to sit beside the error. */
function quoteLine(text: string, line: number): string {
  const raw = (text.split('\n')[line - 1] ?? '').trim();
  return raw.length > 60 ? `${raw.slice(0, 57)}…` : raw;
}

/**
 * Each error with its line quoted as written: after a refused write the numbers refer to text that
 * is no longer in the file.
 */
export function errorLines(text: string, errors: DocumentError[], max = MAX_REPORT_LINES): string[] {
  const lines = errors.slice(0, max).map((e) => {
    const quoted = quoteLine(text, e.line);
    return `line ${e.line}${quoted ? `   ${quoted}` : ''}\n    ${e.text}`;
  });
  if (errors.length > max) lines.push(`… and ${errors.length - max} more`);
  return lines;
}

/** A document that does not load: what is wrong with it, line by line, each line quoted as written. */
export function errorsReport(path: string, text: string, errors: DocumentError[]): string {
  return [`${path} does not load: ${plural(errors.length, 'error')}`, ...errorLines(text, errors)].join('\n');
}

function findingLine(prefix: string, f: Finding): string {
  const sentence = /[.!?]$/.test(f.text) ? f.text : `${f.text}.`;
  return `${prefix.padEnd(7)} ${f.id}: ${sentence}${f.hint ? ` ${f.hint}` : ''}`;
}

/**
 * A check after a write, as a change from the host's last check of the document: what is new, how
 * many were fixed, what remains. With no earlier check to compare with, what it found. `heading`
 * replaces the path in the first line.
 */
export function changeReport(app: ProjectApp, path: string, before: CheckReply | null, after: CheckReply, heading = path): string {
  const more = (n: number) => `… and ${n} more: ${app.manifest.command} check ${path}`;
  const problems = after.findings.filter((f) => f.level === 'problem');
  if (!before) {
    if (after.findings.length === 0) return `${heading}: no problems${after.summary ? `; checked ${after.summary}` : ''}`;
    const notes = after.findings.length - problems.length;
    const ordered = [...problems, ...after.findings.filter((f) => f.level === 'note')];
    const lines = ordered.slice(0, MAX_WRITE_LINES).map((f) => findingLine(f.level, f));
    if (ordered.length > MAX_WRITE_LINES) lines.push(more(ordered.length - MAX_WRITE_LINES));
    const counts = [problems.length ? plural(problems.length, 'problem') : '', notes ? plural(notes, 'note') : ''].filter(Boolean).join(', ');
    return [`${heading}: ${counts}`, ...lines].join('\n');
  }
  const { added, fixed, remaining } = compareFindings(before.findings, after.findings);
  const addedProblems = added.filter((f) => f.level === 'problem');
  const addedNotes = added.filter((f) => f.level === 'note');
  const remainingProblems = remaining.filter((f) => f.level === 'problem');
  const parts = [
    addedProblems.length ? `${addedProblems.length} new ${addedProblems.length === 1 ? 'problem' : 'problems'}` : '',
    addedNotes.length ? `${addedNotes.length} new ${addedNotes.length === 1 ? 'note' : 'notes'}` : '',
    fixed.length ? `${fixed.length} fixed` : '',
    remainingProblems.length ? `${remainingProblems.length} ${remainingProblems.length === 1 ? 'remains' : 'remain'}` : '',
  ].filter(Boolean);
  if (problems.length === 0 && addedNotes.length === 0) {
    return fixed.length
      ? `${heading}: ${fixed.length} fixed, no problems left`
      : `${heading}: no problems${after.summary ? `; checked ${after.summary}` : ''}`;
  }
  if (added.length === 0 && fixed.length === 0) parts.unshift('no change');
  const detail = [
    ...addedProblems.map((f) => findingLine('new', f)),
    ...addedNotes.map((f) => findingLine('note', f)),
    ...remainingProblems.map((f) => findingLine('remains', f)),
  ];
  const lines = detail.slice(0, MAX_WRITE_LINES);
  if (detail.length > MAX_WRITE_LINES) lines.push(more(detail.length - MAX_WRITE_LINES));
  return [`${heading}: ${parts.join(', ')}`, ...lines].join('\n');
}

/** A check's result. `target` narrows it to one element and what is inside it. */
export function checkReport(app: ProjectApp, path: string, reply: CheckReply, target: string | null): { text: string; problems: number } {
  const findings = target
    ? reply.findings.filter((f) => f.id === target || f.id.startsWith(`${target}.`))
    : reply.findings;
  const problems = findings.filter((f) => f.level === 'problem').length;
  const notes = findings.length - problems;
  const scope = target ? ` (${target})` : '';
  if (findings.length === 0) {
    return { text: `${path}${scope}: no problems${reply.summary ? `; checked ${reply.summary}` : ''}`, problems: 0 };
  }
  const counts = [problems ? plural(problems, 'problem') : '', notes ? plural(notes, 'note') : ''].filter(Boolean).join(', ');
  const ordered = [...findings.filter((f) => f.level === 'problem'), ...findings.filter((f) => f.level === 'note')];
  const shown = ordered.slice(0, MAX_REPORT_LINES);
  const lines = [`${path}${scope}: ${counts}`];
  for (const f of shown) lines.push(findingLine(f.level, f));
  if (ordered.length > shown.length) {
    lines.push(`… and ${ordered.length - shown.length} more. Narrow it to one element: ${app.manifest.command} check ${path} <id>`);
  }
  return { text: lines.join('\n'), problems };
}

/** A verb's lines under a first line naming the document, cut when long. */
export function linesReport(app: ProjectApp, verb: string, path: string, lines: string[]): string {
  const shown = lines.slice(0, MAX_REPORT_LINES * 4);
  const out = [path, ...shown];
  if (lines.length > shown.length) out.push(`… and ${lines.length - shown.length} more lines. Narrow it to one element: ${app.manifest.command} ${verb} ${path} <id>`);
  if (lines.length === 0) out.push('(nothing to show)');
  return out.join('\n');
}
