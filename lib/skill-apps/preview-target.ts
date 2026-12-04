/**
 * What `preview <path>` puts in the preview pane: a page of the site, an app's document in the
 * app's screen, or a picture. Anything else has nothing to show, and the command says so instead of
 * reporting a navigation that did not happen.
 */

import type { VirtualFileSystem } from '@/lib/vfs';
import { normalizePath } from '@/lib/vfs/shell/paths';
import { listProjectApps, owns } from './registry';

/** What the preview pane shows in place of the site. */
export type PreviewShown =
  /** An app's document, in the screen of the app at `folder` (`/.skills/<name>/`). */
  | { kind: 'document'; path: string; folder: string }
  | { kind: 'image'; path: string };

/** What the pane is asked to show: one of the above, or a page of the site. */
export type PreviewRequest = PreviewShown | { kind: 'page'; path: string };

export type PreviewTarget =
  | { kind: 'page'; path: string }
  | { kind: 'document'; path: string; folder: string; command: string; screen: boolean }
  | { kind: 'image'; path: string }
  | { kind: 'missing'; path: string }
  /** A file that is none of the above. */
  | { kind: 'other'; path: string };

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
};

const extensionOf = (path: string) => (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? '').toLowerCase();

/** The media type of a picture the pane can show, or null. */
export function imageTypeOf(path: string): string | null {
  return IMAGE_TYPES[extensionOf(path)] ?? null;
}

export async function previewTarget(vfs: VirtualFileSystem, projectId: string, raw: string): Promise<PreviewTarget> {
  const path = normalizePath(raw) || '/';
  const extension = extensionOf(path);
  // A route or a page: the pane resolves it against the compiled site.
  if (path === '/' || path.endsWith('/') || !extension || extension === 'html' || extension === 'htm') return { kind: 'page', path };

  const { apps } = await listProjectApps(vfs, projectId);
  const app = apps.find((a) => owns(a, path));
  const exists = await vfs.fileExists(projectId, path).catch(() => false);
  if (app) {
    if (!exists) return { kind: 'missing', path };
    return { kind: 'document', path, folder: app.folder, command: app.manifest.command, screen: !!app.manifest.screen };
  }
  if (imageTypeOf(path)) return exists ? { kind: 'image', path } : { kind: 'missing', path };
  // A route may have a dot in it; only a file that is there and is not a page has nothing to show.
  return exists ? { kind: 'other', path } : { kind: 'page', path };
}

export type PreviewReply = { ok: true; text: string; request: PreviewRequest } | { ok: false; text: string };

/** The command's reply for a target and, when there is something to show, what the pane is asked for. */
export function previewReply(target: PreviewTarget): PreviewReply {
  switch (target.kind) {
    case 'page':
      return { ok: true, text: `Preview navigated to ${target.path}`, request: { kind: 'page', path: target.path } };
    case 'document':
      if (!target.screen) {
        return { ok: false, text: `Error: preview: ${target.path} is a ${target.command} document, and ${target.command} has no screen. \`${target.command} --help\` lists what it can show.` };
      }
      return {
        ok: true,
        text: `Preview shows ${target.path} in the ${target.command} screen, and follows each change to the file. \`preview /\` brings the site back.`,
        request: { kind: 'document', path: target.path, folder: target.folder },
      };
    case 'image':
      return { ok: true, text: `Preview shows ${target.path}. \`preview /\` brings the site back.`, request: { kind: 'image', path: target.path } };
    case 'missing':
      return { ok: false, text: `Error: preview: no file ${target.path}` };
    case 'other':
      return { ok: false, text: `Error: preview: ${target.path} is not a page, a picture or an app's document, so there is nothing to show. \`cat ${target.path}\` reads it.` };
  }
}

/**
 * Shows `request` in this tab's preview pane, bringing the pane on screen. Only a pane of project
 * `projectId` takes it: a run still working in a project the person has left shows nothing.
 */
export function showInPreview(projectId: string, request: PreviewRequest): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('showPreview', { detail: { projectId } }));
  window.dispatchEvent(new CustomEvent('previewNavigate', {
    detail: request.kind === 'page' ? { projectId, path: request.path, shown: null } : { projectId, path: request.path, shown: request },
  }));
}
