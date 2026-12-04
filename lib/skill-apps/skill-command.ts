/**
 * `skill`: the skills a project uses. `list` reads; `add`, `remove`, `new`, `eject`, `import` and
 * `export` write.
 *
 * A built-in skill is added by pinning it in `/.skills.json` and is shown read-only from the
 * library (`./pins.ts`). A local skill is a folder of project files at `/.skills/<name>/`, made with
 * `new`, `eject` or `import`, and wins over a pin of the same name.
 */

import JSZip from 'jszip';
import type { VirtualFileSystem } from '@/lib/vfs';
import { asText } from '@/lib/vfs/as-text';
import { isKnownShellCommand } from '@/lib/vfs/shell-commands';
import { normalizePath } from '@/lib/vfs/shell/paths';
import type { ShellEnv, ShellResult } from '@/lib/vfs/shell/types';
import { dotFolderNote, writeOut } from './files';
import { compareVersions, libraryFiles, libraryIndex, TEXT, type LibrarySkill } from './library';
import { RESERVED_COMMANDS } from './manifest';
import { ensurePinnedMounts, localSkillNames, PINS_PATH, readPins, writePins } from './pins';
import { descriptionOf, documentsOf, listProjectApps, skillPaths } from './registry';
import { skeletonFiles } from './skeleton';

const NAME = /^[a-z][a-z0-9-]*$/;
/** What `skill import` unpacks at most, so a crafted zip cannot fill the project. */
const MAX_IMPORT_FILES = 2000;
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

export const SKILL_HELP = `skill: the skills this project uses.

  skill list                        In this project, and built in to add
  skill add <name>                  Use a built-in skill: pins it in ${PINS_PATH}, its files read-only at /.skills/<name>/
  skill remove <name>               Stop using a built-in skill (its documents stay)
  skill new <name>                  Make a skill app of your own at /.skills/<name>/, working, to change
  skill eject <name>                Copy a built-in skill into the project to change it; removes its pin
  skill export <name> --out <file.zip>   Save a skill folder as a zip
  skill import <file.zip>           Unpack a skill's zip into /.skills/<name>/

A local folder at /.skills/<name>/ wins over a pin of the same name.`;

const ok = (stdout: string): ShellResult => ({ stdout, stderr: '', exitCode: 0 });
const fail = (stderr: string, exitCode = 1): ShellResult => ({ stdout: '', stderr, exitCode });
const quoted = (names: Iterable<string>) => [...names].map((n) => `\`${n}\``).join(', ');
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function kib(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function library(): Promise<{ skills: Map<string, LibrarySkill>; error?: string }> {
  try {
    return { skills: await libraryIndex() };
  } catch (e) {
    return { skills: new Map(), error: `the built-in skills could not be read: ${message(e)}` };
  }
}

/** The description in a skill folder's SKILL.md, or empty. */
async function folderDescription(vfs: VirtualFileSystem, projectId: string, name: string): Promise<string> {
  try {
    return descriptionOf(asText((await vfs.readFile(projectId, `/.skills/${name}/SKILL.md`)).content));
  } catch {
    return '';
  }
}

/** The files of the skill folder `name`, local or pinned: path inside the folder → content. */
async function folderFiles(vfs: VirtualFileSystem, projectId: string, name: string): Promise<Map<string, string | ArrayBuffer>> {
  const prefix = `/.skills/${name}/`;
  const files = new Map<string, string | ArrayBuffer>();
  for (const path of (await skillPaths(vfs, projectId)).filter((p) => p.startsWith(prefix)).sort()) {
    const f = await vfs.readFile(projectId, path);
    files.set(path.slice(prefix.length), f.content as string | ArrayBuffer);
  }
  return files;
}

async function writeFolder(vfs: VirtualFileSystem, projectId: string, name: string, files: Map<string, string | ArrayBuffer> | Record<string, string>): Promise<number> {
  let bytes = 0;
  for (const [rel, content] of files instanceof Map ? files : Object.entries(files)) {
    await writeOut(vfs, projectId, `/.skills/${name}/${rel}`, content);
    bytes += typeof content === 'string' ? new Blob([content]).size : content.byteLength;
  }
  return bytes;
}

/** How to start on a skill that is in the project: its instructions, and its command if it is an app. */
async function startLine(vfs: VirtualFileSystem, projectId: string, name: string): Promise<string[]> {
  const { apps, problems } = await listProjectApps(vfs, projectId);
  const app = apps.find((a) => a.folder === `/.skills/${name}/`);
  const lines = [app ? `Read /.skills/${name}/SKILL.md; \`${app.manifest.command} --help\` lists its commands.` : `Read /.skills/${name}/SKILL.md.`];
  if (app) {
    const docs = documentsOf(app, await vfs.listFilePaths(projectId));
    if (docs.length) lines.push(`Its documents here: ${docs.slice(0, 5).join(', ')}${docs.length > 5 ? `, and ${docs.length - 5} more` : ''}.`);
  }
  const mine = problems.filter((p) => p.includes(`/.skills/${name}/`) || p.includes(`\`${name}\``));
  if (mine.length) lines.push(...mine.map((p) => `Problem: ${p}`));
  return lines;
}

async function list(env: ShellEnv): Promise<ShellResult> {
  const { vfs, projectId } = env;
  const { pins, error: pinsError } = await readPins(vfs, projectId);
  const { apps, problems } = await listProjectApps(vfs, projectId);
  const local = await localSkillNames(vfs, projectId);
  const lib = await library();
  const names = [...new Set([...local, ...Object.keys(pins)])].sort();

  const lines: string[] = [];
  if (names.length === 0) lines.push('No skills in this project.');
  else lines.push('In this project:');
  for (const name of names) {
    const app = apps.find((a) => a.folder === `/.skills/${name}/`);
    const isLocal = local.has(name);
    const where = isLocal
      ? `in the project at /.skills/${name}/${pins[name] ? ` (wins over its pin, ${pins[name]})` : ''}`
      : `built in, pinned in ${PINS_PATH}`;
    const version = app?.manifest.version ?? (isLocal ? '' : pins[name]);
    const what = app ? `the \`${app.manifest.command}\` command, for ${app.manifest.documents.join(', ')}` : 'instructions only';
    const description = app?.description || (await folderDescription(vfs, projectId, name));
    lines.push(`- ${name}${version ? ` ${version}` : ''}, ${where}: ${what}.${description ? ` ${description}` : ''}`);
  }

  const available = [...lib.skills.values()].filter((s) => !names.includes(s.name));
  if (available.length) {
    lines.push('', 'Built in, not added:');
    for (const s of available) lines.push(`- ${s.name} ${s.version}: ${s.description}`);
    lines.push('Add one with: skill add <name>');
  } else if (lib.error) {
    lines.push('', `Built in: ${lib.error}.`);
  }

  const all = [...(pinsError ? [pinsError] : []), ...problems.filter((p) => p !== pinsError)];
  if (all.length) lines.push('', 'Problems:', ...all.map((p) => `- ${p}`));
  return { stdout: lines.join('\n'), stderr: '', exitCode: all.length ? 1 : 0 };
}

async function add(env: ShellEnv, name: string): Promise<ShellResult> {
  const { vfs, projectId } = env;
  const { pins, error } = await readPins(vfs, projectId);
  if (error) return fail(`skill add: ${error}`);
  if ((await localSkillNames(vfs, projectId)).has(name)) {
    return fail(`skill add: /.skills/${name}/ is already in the project as a local skill, and a local folder wins over a pin. To use the built-in one instead, delete the folder first.`);
  }
  const lib = await library();
  if (lib.error) return fail(`skill add: ${lib.error}.`);
  const skill = lib.skills.get(name);
  if (!skill) return fail(`skill add: no built-in skill \`${name}\`; built in: ${quoted(lib.skills.keys()) || 'none'}. To make one of your own: skill new ${name}`);

  const had = pins[name];
  if (had && compareVersions(had, skill.version) >= 0) {
    return ok([`${name} ${had} is already added.`, ...(await startLine(vfs, projectId, name))].join('\n'));
  }
  await writePins(vfs, projectId, { ...pins, [name]: skill.version });
  const mountProblems = await ensurePinnedMounts(vfs, projectId);
  const failed = mountProblems.filter((p) => p.startsWith(`${name} `));
  if (failed.length) return fail(`skill add: pinned ${name} ${skill.version} in ${PINS_PATH}, but ${failed.join('; ')}`);
  const head = had
    ? `Updated ${name} from ${had} to ${skill.version} in ${PINS_PATH}.`
    : `Added ${name} ${skill.version}: pinned in ${PINS_PATH}, its files at /.skills/${name}/ (read-only).`;
  return ok([head, ...(await startLine(vfs, projectId, name))].join('\n'));
}

async function remove(env: ShellEnv, name: string): Promise<ShellResult> {
  const { vfs, projectId } = env;
  const { pins, error } = await readPins(vfs, projectId);
  if (error) return fail(`skill remove: ${error}`);
  const local = (await localSkillNames(vfs, projectId)).has(name);
  if (!pins[name]) {
    if (local) return fail(`skill remove: ${name} is a local skill, files in the project at /.skills/${name}/; it is removed by deleting them.`);
    return fail(`skill remove: \`${name}\` is not in this project. skill list shows what is.`);
  }
  const app = (await listProjectApps(vfs, projectId)).apps.find((a) => a.folder === `/.skills/${name}/`);
  const docs = app ? documentsOf(app, await vfs.listFilePaths(projectId)) : [];
  const { [name]: _gone, ...rest } = pins;
  await writePins(vfs, projectId, rest);
  await ensurePinnedMounts(vfs, projectId);
  const lines = [`Removed ${name} from ${PINS_PATH}.`];
  if (local) lines.push(`The local folder /.skills/${name}/ stays, and is what runs now.`);
  else if (app) lines.push(`\`${app.manifest.command}\` is no longer a command here.${docs.length ? ` Its ${docs.length} document${docs.length === 1 ? '' : 's'} stay${docs.length === 1 ? 's' : ''} as ${docs.length === 1 ? 'it is' : 'they are'}.` : ''}`);
  return ok(lines.join('\n'));
}

async function nameFree(env: ShellEnv, verb: string, name: string): Promise<ShellResult | null> {
  if (!NAME.test(name)) return fail(`skill ${verb}: a skill's name is lowercase letters, digits and -, starting with a letter: "notes"`, 2);
  if (isKnownShellCommand(name) || RESERVED_COMMANDS.has(name)) return fail(`skill ${verb}: \`${name}\` is a built-in command, and a skill app's command is its name; choose another`, 2);
  if ((await localSkillNames(env.vfs, env.projectId)).has(name)) return fail(`skill ${verb}: /.skills/${name}/ is already in the project`);
  const { pins } = await readPins(env.vfs, env.projectId);
  if (pins[name]) return fail(`skill ${verb}: \`${name}\` is the built-in skill pinned in ${PINS_PATH}. To change it: skill eject ${name}`);
  return null;
}

async function make(env: ShellEnv, name: string): Promise<ShellResult> {
  const taken = await nameFree(env, 'new', name);
  if (taken) return taken;
  const lib = await library();
  if (lib.error) return fail(`skill new: ${lib.error}.`);
  if (lib.skills.has(name)) return fail(`skill new: \`${name}\` is a built-in skill. skill add ${name} uses it; skill eject ${name} copies it here to change.`);
  // The skeleton reads its documents with the JSON reader skill-authoring carries.
  let jsonc: string | ArrayBuffer | undefined;
  try {
    const authoring = lib.skills.get('skill-authoring');
    jsonc = authoring ? (await libraryFiles(authoring)).get('jsonc.js') : undefined;
  } catch {
    jsonc = undefined;
  }
  if (typeof jsonc !== 'string') return fail('skill new: the built-in skill-authoring, whose jsonc.js the new app uses, could not be read.');
  const files = skeletonFiles(name, jsonc);
  try {
    await writeFolder(env.vfs, env.projectId, name, files);
  } catch (e) {
    return fail(`skill new: could not write /.skills/${name}/: ${message(e)}`);
  }
  const ext = `.${name}.json`;
  const lines = [
    `Made /.skills/${name}/: ${Object.keys(files).join(', ')}. It works as it is: documents are *${ext} files, and \`${name} check\` finds empty and repeated items.`,
    `Try it: cp /.skills/${name}/examples/example${ext} /.work/example${ext} && ${name} check /.work/example${ext}`,
    `Then change it into the app you want: the format and the check in engine.js, the verbs in app.json, the instructions in SKILL.md.`,
  ];
  if (lib.skills.has('skill-authoring') && !(await localSkillNames(env.vfs, env.projectId)).has('skill-authoring')) {
    const { pins } = await readPins(env.vfs, env.projectId);
    lines.push(pins['skill-authoring'] ? 'How to write one well: /.skills/skill-authoring/SKILL.md' : 'How to write one well: skill add skill-authoring, then read /.skills/skill-authoring/SKILL.md');
  }
  return ok(lines.join('\n'));
}

async function eject(env: ShellEnv, name: string): Promise<ShellResult> {
  const { vfs, projectId } = env;
  const { pins, error } = await readPins(vfs, projectId);
  if (error) return fail(`skill eject: ${error}`);
  if ((await localSkillNames(vfs, projectId)).has(name)) return fail(`skill eject: /.skills/${name}/ is already in the project, to change as it is.`);
  if (!pins[name]) return fail(`skill eject: \`${name}\` is not added. skill add ${name} adds a built-in skill; skill new ${name} makes one of your own.`);
  const mountProblems = await ensurePinnedMounts(vfs, projectId);
  const files = await folderFiles(vfs, projectId, name);
  if (files.size === 0) return fail(`skill eject: ${name} could not be read${mountProblems.length ? `: ${mountProblems.join('; ')}` : ''}`);

  const { [name]: version, ...rest } = pins;
  await writePins(vfs, projectId, rest);
  await ensurePinnedMounts(vfs, projectId);
  let bytes: number;
  try {
    bytes = await writeFolder(vfs, projectId, name, files);
  } catch (e) {
    return fail(`skill eject: removed the pin, but could not copy every file of ${name}: ${message(e)}. What was copied is at /.skills/${name}/; delete it and run skill add ${name} to go back.`);
  }
  return ok([
    `Copied ${name} ${version} into the project at /.skills/${name}/ (${files.size} files, ${kib(bytes)}) and removed its pin. The files are the project's now, to change; checkpoints carry them.`,
    ...(await startLine(vfs, projectId, name)),
  ].join('\n'));
}

async function exportZip(env: ShellEnv, name: string, out: string | undefined): Promise<ShellResult> {
  const { vfs, projectId } = env;
  if (!out) return fail(`skill export: needs --out <file.zip>. Example: skill export ${name} --out /.work/${name}.zip`, 2);
  const path = normalizePath(out) || '/';
  if (!/\.zip$/i.test(path)) return fail(`skill export: writes a .zip file: --out /.work/${name}.zip`, 2);
  if (path.startsWith('/.skills/')) return fail('skill export: a zip does not go in /.skills/; save it elsewhere, such as /.work/', 2);
  await ensurePinnedMounts(vfs, projectId);
  const files = await folderFiles(vfs, projectId, name);
  if (files.size === 0) return fail(`skill export: \`${name}\` is not in this project. skill list shows what is.`);
  const zip = new JSZip();
  for (const [rel, content] of files) zip.file(`${name}/${rel}`, content);
  const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  try {
    await writeOut(vfs, projectId, path, bytes);
  } catch (e) {
    return fail(`skill export: could not write ${path}: ${message(e)}`);
  }
  const lines = [`Saved ${path} (${files.size} files, ${kib(bytes.byteLength)}): the skill ${name}. Another project takes it with: skill import <file.zip>`];
  const note = dotFolderNote(path);
  if (note) lines.push(note);
  return ok(lines.join('\n'));
}

async function importZip(env: ShellEnv, given: string): Promise<ShellResult> {
  const { vfs, projectId } = env;
  const path = normalizePath(given) || '/';
  let zip: JSZip;
  try {
    const f = await vfs.readFile(projectId, path);
    if (typeof f.content === 'string') throw new Error('it is stored as text');
    zip = await JSZip.loadAsync(new Uint8Array(f.content as ArrayBuffer));
  } catch (e) {
    return fail(`skill import: ${path} is not a zip that can be read: ${message(e)}`);
  }
  const entries = Object.values(zip.files).filter((f) => !f.dir && !f.name.startsWith('__MACOSX/') && !f.name.endsWith('.DS_Store'));
  if (entries.some((f) => f.name.startsWith('/') || f.name.split('/').includes('..'))) return fail(`skill import: ${path} has paths that leave its folder`);
  if (entries.length > MAX_IMPORT_FILES) return fail(`skill import: ${path} holds ${entries.length} files; a skill has at most ${MAX_IMPORT_FILES}`);

  // One folder with the skill in it, as `skill export` writes, or the skill's files at the top.
  const tops = new Set(entries.map((f) => (f.name.includes('/') ? f.name.split('/')[0] : '')));
  const prefix = tops.size === 1 && !tops.has('') ? `${[...tops][0]}/` : '';
  const skillMd = entries.find((f) => f.name === `${prefix}SKILL.md`);
  if (!skillMd) return fail(`skill import: ${path} has no SKILL.md${prefix ? ` in ${prefix}` : ' at its top'}; a skill's zip holds one folder with SKILL.md in it`);
  const front = /^---\s*\n([\s\S]*?)\n---/.exec(await skillMd.async('string'));
  const name = (front && /^name:\s*(.+)$/m.exec(front[1])?.[1].trim().replace(/^(['"])(.*)\1$/, '$2')) || prefix.slice(0, -1);
  const taken = await nameFree(env, 'import', name);
  if (taken) return taken;

  const files = new Map<string, string | ArrayBuffer>();
  let total = 0;
  for (const f of entries) {
    const rel = f.name.slice(prefix.length);
    const content = TEXT.test(rel) ? await f.async('string') : await f.async('arraybuffer');
    total += typeof content === 'string' ? content.length : content.byteLength;
    if (total > MAX_IMPORT_BYTES) return fail(`skill import: ${path} unpacks to more than ${kib(MAX_IMPORT_BYTES)}`);
    files.set(rel, content);
  }
  try {
    await writeFolder(vfs, projectId, name, files);
  } catch (e) {
    return fail(`skill import: could not write /.skills/${name}/: ${message(e)}`);
  }
  return ok([`Imported ${name} into /.skills/${name}/ (${files.size} files, ${kib(total)}).`, ...(await startLine(vfs, projectId, name))].join('\n'));
}

export async function skillCommand(env: ShellEnv): Promise<ShellResult> {
  const args = env.args.filter(Boolean);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') return ok(SKILL_HELP);
  const [sub = 'list', ...rest] = args;
  const outAt = rest.findIndex((a) => a === '--out' || a.startsWith('--out='));
  const out = outAt === -1 ? undefined : rest[outAt].startsWith('--out=') ? rest[outAt].slice('--out='.length) : rest[outAt + 1];
  const operands = rest.filter((a, i) => !a.startsWith('-') && !(outAt !== -1 && i === outAt + 1 && !rest[outAt].includes('=')));
  const name = operands[0];

  if (sub === 'list') return list(env);
  if (!['add', 'remove', 'new', 'eject', 'export', 'import'].includes(sub)) return fail(`skill: no subcommand \`${sub}\`.\n\n${SKILL_HELP}`, 2);
  if (!name) return fail(`skill ${sub}: needs ${sub === 'import' ? 'a zip file' : 'a skill name'}.\n\n${SKILL_HELP}`, 2);
  if (sub !== 'import' && !NAME.test(name)) return fail(`skill ${sub}: \`${name}\` is not a skill name; names are lowercase letters, digits and -`, 2);

  switch (sub) {
    case 'add': return add(env, name);
    case 'remove': return remove(env, name);
    case 'new': return make(env, name);
    case 'eject': return eject(env, name);
    case 'export': return exportZip(env, name, out);
    default: return importZip(env, name);
  }
}
