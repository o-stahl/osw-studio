/**
 * A skill app's command in the shell: `<app> <verb> [document] [id] [options]`.
 *
 * The shell looks a command up here when it is not built in. The host answers `--help` from
 * `app.json` without running the engine, finds the document when it is left out, has the engine
 * validate it first, and writes every result in the same shape (`./report.ts`). Exit status: 0 when
 * clean, 1 when `check` found problems or the document does not load, 2 when the command could not
 * run.
 *
 * Engines run in the browser. A server run or an MCP client has each engine call run by an open tab
 * of the account (`./engines.ts`); with none, the command says so.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { asText } from '@/lib/vfs/as-text';
import { normalizePath } from '@/lib/vfs/shell/paths';
import type { ShellEnv, ShellResult } from '@/lib/vfs/shell/types';
import { applyRedirectGuarded } from '@/lib/vfs/shell/runtime';
import { dotFolderNote, writeOut } from './files';
import { arrayBufferToBase64 } from '@/lib/vfs/binary-encoding';
import { documentsOf, listProjectApps, owns, type ProjectApp } from './registry';
import { readVerb } from './replies';
import { checkReport, errorsReport, helpText, linesReport, usageText, verbsOf } from './report';
import { checkText, checkWithin, lastState, runningCheck, validateText, type Checked } from './checks';
import { engineRunner, type EngineRunner } from './engines';
import { appSelection, readSelection, selectionReply, type AppSelection } from './selection';

const DEFAULT_LIMIT_S = 60;

/** What a file holds, by its extension: asked of the engine for `--out`, and checked against what it made. */
const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', stl: 'model/stl', obj: 'model/obj',
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', mid: 'audio/midi', midi: 'audio/midi', mp4: 'video/mp4', webm: 'video/webm',
  pdf: 'application/pdf', json: 'application/json', csv: 'text/csv', txt: 'text/plain', html: 'text/html',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const extensionOf = (path: string) => (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
const typeOfPath = (path: string): string | null => MEDIA_TYPES[extensionOf(path)] ?? null;

/** Picture types a model reads. */
const MODEL_IMAGE_TYPES = new Set(['image/png', 'image/jpeg']);

const fail = (stderr: string, exitCode = 2): ShellResult => ({ stdout: '', stderr, exitCode });

/** The app whose command is `program` in this project, or null. Problems in other apps' manifests do not stop it. */
export async function appForCommand(vfs: VirtualFileSystem, projectId: string, program: string): Promise<ProjectApp | null> {
  if (!/^[a-z][a-z0-9-]*$/.test(program)) return null;
  const { apps } = await listProjectApps(vfs, projectId);
  return apps.find((a) => a.manifest.command === program) ?? null;
}

interface Parsed {
  verb: string | null;
  positional: string[];
  options: Record<string, string | true>;
  help: boolean;
}

function parseArgs(args: readonly string[]): Parsed {
  const out: Parsed = { verb: null, positional: [], options: {}, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq !== -1) out.options[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < args.length && !args[i + 1].startsWith('-')) out.options[a.slice(2)] = args[++i];
      else out.options[a.slice(2)] = true;
      continue;
    }
    if (out.verb === null) out.verb = a;
    else out.positional.push(a);
  }
  if (out.verb === 'help') out.help = true;
  return out;
}

type DocumentChoice = { path: string; rest: string[] } | { error: string };

/** The document named first among `positional`, or the project's only one when none is named. */
async function chooseDocument(env: ShellEnv, app: ProjectApp, positional: string[]): Promise<DocumentChoice> {
  const { command, documents } = app.manifest;
  const paths = await env.vfs.listFilePaths(env.projectId);
  const first = positional[0];
  if (first !== undefined) {
    const path = normalizePath(first);
    const looksLikePath = first.startsWith('/') || first.startsWith('./') || first.includes('/') || /\.[a-z0-9]+$/i.test(first);
    if (path && (owns(app, path) || looksLikePath)) {
      if (!owns(app, path)) return { error: `${command}: ${path} is not a ${command} document. ${command} works on ${documents.join(', ')}` };
      if (!paths.includes(path)) return { error: `${command}: no file ${path}` };
      return { path, rest: positional.slice(1) };
    }
  }
  const owned = documentsOf(app, paths);
  if (owned.length === 1) return { path: owned[0], rest: positional };
  if (owned.length === 0) {
    const example = paths.find((p) => p.startsWith(`${app.folder}examples/`));
    return { error: `${command}: there is no ${command} document in the project (${documents.join(', ')}).${example ? ` A complete one to start from: ${example}` : ''}` };
  }
  const listed = owned.slice(0, 20).map((p) => `  ${p}`).join('\n');
  return { error: `${command}: the project has ${owned.length} documents; name one:\n${listed}${owned.length > 20 ? `\n  … and ${owned.length - 20} more` : ''}` };
}

export async function runAppCommand(env: ShellEnv, app: ProjectApp): Promise<ShellResult> {
  const result = await run(env, app);
  // `> file` takes what a command printed; a failure's message stays on screen, as in a shell.
  if (env.redirect && result.exitCode === 0) return applyRedirectGuarded(env.vfs, env.projectId, result.stdout, env.redirect, env.ctx);
  return result;
}

function checked(app: ProjectApp, path: string, result: Checked, target: string | null): ShellResult {
  const { command } = app.manifest;
  if (!result.ok) return fail(`${command}: ${result.unavailable ? result.error : `check ${result.stopped ? result.error : `failed: ${result.error}`}`}`);
  const report = checkReport(app, path, result.reply, target);
  return report.problems > 0 ? fail(report.text, 1) : { stdout: report.text, stderr: '', exitCode: 0 };
}

/** One line on the document's check, to follow a picture or a saved file. */
async function checkLine(env: ShellEnv, engine: EngineRunner, app: ProjectApp, path: string, text: string): Promise<string> {
  const command = `${app.manifest.command} check ${path}`;
  const state = lastState(env.projectId, path);
  let reply = state && state.text === text && state.errors.length === 0 ? state.check : null;
  if (!reply) {
    const checked = await checkWithin(engine, env.projectId, app, path, text);
    if (checked === null) return `check still running: ${command}`;
    if (!checked.ok) return checked.unavailable ? `not checked: ${checked.error}` : `check failed: ${checked.error}`;
    reply = checked.reply;
  }
  const problems = reply.findings.filter((f) => f.level === 'problem').length;
  const notes = reply.findings.length - problems;
  if (reply.findings.length === 0) return `no problems${reply.summary ? `; checked ${reply.summary}` : ''}`;
  const counts = [problems ? `${problems} ${problems === 1 ? 'problem' : 'problems'}` : '', notes ? `${notes} ${notes === 1 ? 'note' : 'notes'}` : ''].filter(Boolean).join(', ');
  return `${counts}: ${command}`;
}

/** Writes what a verb made to `out`, making its folders. The reply says where, how big, and whether it ships. */
async function save(env: ShellEnv, engine: EngineRunner, app: ProjectApp, verb: string, path: string, text: string, out: string, made: { bytes: Uint8Array; type: string; what: string }): Promise<ShellResult> {
  const { command } = app.manifest;
  const wanted = typeOfPath(out);
  if (wanted && made.type !== wanted) return fail(`${command} ${verb}: made ${made.type}, which does not go in a .${extensionOf(out)} file`);
  try {
    await writeOut(env.vfs, env.projectId, out, made.bytes.slice().buffer);
  } catch (error) {
    return fail(`${command} ${verb}: could not write ${out}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const lines = [`${path}: saved ${out} (${made.bytes.byteLength} bytes): ${made.what}`];
  const note = dotFolderNote(out);
  if (note) lines.push(note);
  lines.push(await checkLine(env, engine, app, path, text));
  return { stdout: lines.join('\n'), stderr: '', exitCode: 0 };
}

/** What the user has selected in the app's screen: the document and the ids, as the document names them. */
async function selection(env: ShellEnv, app: ProjectApp): Promise<ShellResult> {
  const { command } = app.manifest;
  if (!app.manifest.screen) return fail(`${command} selection: ${command} has no screen, so there is nothing to select in`);
  let selected: AppSelection | null;
  if (typeof window !== 'undefined') {
    selected = appSelection(env.projectId);
  } else {
    const asked = env.ctx?.runEngineInBrowser
      ? await env.ctx.runEngineInBrowser({ projectId: env.projectId, folder: app.folder, fn: 'selection', args: [], limitMs: 5_000 })
      : null;
    if (!asked) return fail(`${command} selection: the ${command} screen is in an OSW Studio tab, and this shell cannot reach one. Open the project in OSW Studio.`);
    if (!asked.ok) {
      return fail(asked.unavailable
        ? `${command} selection: the ${command} screen is in an OSW Studio tab, and none has this project open. Open the project in OSW Studio.`
        : `${command} selection: ${asked.error}`);
    }
    selected = readSelection(asked.value);
  }
  if (!selected || !owns(app, selected.path)) {
    return { stdout: `nothing is selected. The user selects in the ${command} screen; \`preview <document>\` opens it.`, stderr: '', exitCode: 0 };
  }
  return { stdout: selectionReply(selected, command, verbsOf(app).some((v) => v.name === 'show')), stderr: '', exitCode: 0 };
}

/** `<app> open` is not a verb: the preview pane shows documents, and the reply says how. */
async function openHint(env: ShellEnv, app: ProjectApp, positional: string[]): Promise<string> {
  const { command } = app.manifest;
  if (!app.manifest.screen) return usageText(app, `no verb \`open\`, and ${command} has no screen to open a document in`);
  const chosen = await chooseDocument(env, app, positional);
  const document = 'path' in chosen ? chosen.path : '<document>';
  return `${command}: no verb \`open\`. The preview pane shows a document in the ${command} screen: preview ${document}`;
}

async function run(env: ShellEnv, app: ProjectApp): Promise<ShellResult> {
  const { command } = app.manifest;
  const parsed = parseArgs(env.args);
  if (parsed.help || parsed.verb === null) return { stdout: helpText(app), stderr: '', exitCode: 0 };

  const verbs = verbsOf(app).map((v) => v.name);
  const verb = parsed.verb;
  // The host's own verbs, the same for every app.
  if (verb === 'selection') return selection(env, app);
  if (verb === 'open') return fail(await openHint(env, app, parsed.positional));
  if (!verbs.includes(verb)) return fail(usageText(app, `no verb \`${verb}\``));

  const engine = engineRunner(env.vfs, env.projectId, env.ctx?.runEngineInBrowser);
  if (!engine) return fail(`${command}: apps run in an OSW Studio tab, and this shell cannot reach one. Open the project in OSW Studio and run it there.`);

  // `--out`: the host writes the file. A verb that can save one and is given none shows its picture
  // to the model instead.
  const declared = app.manifest.verbs[verb];
  const { out: outOption, ...options } = parsed.options;
  const out = typeof outOption === 'string' ? normalizePath(outOption) : null;
  if (outOption !== undefined && !out) return fail(`${command}: --out takes a file path, for example --out /renders/view.png`);
  if (out && !declared?.out) return fail(`${command} ${verb}: prints its result and saves no file. To keep what it prints, end the command with > ${out}`);
  if (!out && declared?.out === 'required') {
    return fail(`${command} ${verb}: needs --out <file>.${declared.example ? ` Example: ${declared.example}` : ''}`);
  }
  const toModel = !out && declared?.out === 'optional';
  if (toModel && !env.ctx?.onImages) return fail(`${command} ${verb}: this shell cannot pass pictures on. Save one with --out <file.png>.`);

  const chosen = await chooseDocument(env, app, parsed.positional);
  if ('error' in chosen) return fail(chosen.error);
  const { path } = chosen;
  const target = chosen.rest[0] ?? null;
  if (chosen.rest.length > 1) return fail(usageText(app, `too many arguments: ${chosen.rest.slice(1).join(' ')}`));

  let text: string;
  try {
    text = asText((await env.vfs.readFile(env.projectId, path)).content);
  } catch {
    return fail(`${command}: no file ${path}`);
  }
  const doc = { path, text };

  const progress = (line: string) => env.ctx?.onProgress?.('app_progress', { command, text: line });

  // A check of this text already running (one a write's reply stopped waiting for) is the answer.
  const joined = verb === 'check' ? runningCheck(env.projectId, path, text) : null;
  if (joined) return checked(app, path, await joined, target);

  const validated = await validateText(engine, env.projectId, app, path, text);
  if (!validated.ok) return fail(`${command}: ${validated.error}`);
  if (validated.errors.length > 0) return fail(errorsReport(path, text, validated.errors), verb === 'check' ? 1 : 2);

  if (verb === 'check') return checked(app, path, await checkText(engine, env.projectId, app, path, text, progress), target);

  const call = async (name: string, request: Record<string, unknown>) => {
    const ran = await engine(app, {
      fn: 'verb',
      verb: name,
      args: [{ doc, target, options, ...request }],
      limitMs: (app.manifest.verbs[name]?.limit ?? DEFAULT_LIMIT_S) * 1000,
      onProgress: progress,
    });
    if (!ran.ok) return `${command} ${name}: ${ran.stopped ? `${ran.error}; nothing was written` : ran.error}`;
    const reply = readVerb(ran.value, name);
    if (typeof reply === 'string') return `${command}: the engine's ${reply}`;
    if ('error' in reply) return `${command} ${name}: ${reply.error}`;
    return reply;
  };

  // A model that reads no pictures gets the outline in a picture's place.
  if (toModel && env.ctx?.imageInput === false) {
    if (!verbs.includes('show')) return fail(`${command} ${verb}: the model doing this task does not read pictures. Save one with --out <file.png>.`);
    const shown = await call('show', {});
    if (typeof shown === 'string') return fail(shown);
    if (!('lines' in shown)) return fail(`${command}: the engine's show() returns { lines: [...] }`);
    return { stdout: [`${path}: the model doing this task does not read pictures; the outline (${command} show) in its place:`, ...linesReport(app, 'show', path, shown.lines).split('\n').slice(1)].join('\n'), stderr: '', exitCode: 0 };
  }

  // Without --out a picture is for the model, so the engine is asked for a JPEG, as screenshots are.
  const reply = await call(verb, { type: out ? typeOfPath(out) : toModel ? 'image/jpeg' : null });
  if (typeof reply === 'string') return fail(reply);

  if ('lines' in reply) {
    if (out) return fail(`${command} ${verb}: the engine printed text instead of making a file`);
    return { stdout: linesReport(app, verb, path, reply.lines), stderr: '', exitCode: 0 };
  }
  if ('file' in reply) {
    if (!out) return fail(`${command} ${verb}: made a file; save it with --out <file>`);
    return save(env, engine, app, verb, path, text, out, { bytes: reply.file.bytes, type: reply.file.type, what: reply.caption });
  }
  const size = `${reply.width}×${reply.height}`;
  if (out) return save(env, engine, app, verb, path, text, out, { bytes: reply.image, type: reply.type, what: `${reply.caption}, ${size}` });
  if (!env.ctx?.onImages) return fail(`${command} ${verb}: this shell cannot pass pictures on. Save one with --out <file.png>.`);
  if (!MODEL_IMAGE_TYPES.has(reply.type)) return fail(`${command} ${verb}: made a ${reply.type} picture; a model reads PNG or JPEG. Save it with --out instead.`);
  env.ctx.onImages([{
    mediaType: reply.type as 'image/png' | 'image/jpeg',
    data: arrayBufferToBase64(reply.image.slice().buffer),
    width: reply.width,
    height: reply.height,
    region: { x: 0, y: 0, w: reply.width, h: reply.height },
  }]);
  return { stdout: [`${path}: ${reply.caption}, ${size}`, await checkLine(env, engine, app, path, text)].join('\n'), stderr: '', exitCode: 0 };
}
