import { getWorkspaceAdapter } from '@/lib/vfs/adapters/server';

type Adapter = Awaited<ReturnType<typeof getWorkspaceAdapter>>;

export interface WrittenFile {
  path: string;
  type: string;
  mimeType: string;
  size: number;
  created: boolean;
  /**
   * What the write did to the user's hand edits on the page, and to a skill app's document (the two
   * write guards), when it did anything. A refused app document write leads, starting "Error:".
   */
  note?: string;
}

/**
 * Writes one file through the VFS, creating or replacing it, and tells the open tab. Shared by
 * `files_write` and the upload URL route so both store bytes the same way and meet the same
 * per-type size limits and storage quota, and meet the same write guards as `bash`.
 */
export async function writeProjectFile(
  adapter: Adapter,
  notice: { userId: string; clientLabel: string },
  projectId: string,
  path: string,
  body: string | ArrayBuffer,
): Promise<WrittenFile> {
  const { VirtualFileSystem } = await import('@/lib/vfs');
  const projectVfs = new VirtualFileSystem(adapter);
  await projectVfs.init();

  const project = await adapter.getProject(projectId);
  const { notifyProjectChanged } = await import('./notify');
  const notify = () => notifyProjectChanged({
    userId: notice.userId, projectId, projectName: project?.name ?? projectId,
    created: false, clientLabel: notice.clientLabel,
  });

  const { beginWriteGuard } = await import('@/lib/direct-edit/write-guard');
  const { isMarkupFile } = await import('@/lib/direct-edit/targets');
  const guard = typeof body === 'string' && isMarkupFile(path) ? await beginWriteGuard(projectVfs, projectId) : null;
  // A skill app's engine checks the document in an open tab, which has to have the write first.
  let told = false;
  const { beginAppWriteGuard } = await import('@/lib/skill-apps/write-guard');
  const appGuard = typeof body === 'string'
    ? await beginAppWriteGuard(projectVfs, projectId, {
      inBrowser: async (job, onProgress) => {
        if (!told) notify();
        told = true;
        const { requestEngineCall } = await import('@/lib/server-generate/engine-requests');
        return requestEngineCall(notice.userId, job, onProgress);
      },
    }).catch(() => null)
    : null;

  // `createFile` refuses a path that exists, so the existing file decides which call to make.
  const existing = await adapter.getFile(projectId, path);
  const written = existing
    ? await projectVfs.updateFile(projectId, path, body)
    : await projectVfs.createFile(projectId, path, body);
  const apps = appGuard ? await appGuard.finish() : { lead: '', tail: '' };
  const markup = guard ? await guard.finish() : '';
  const note = [apps.lead, apps.tail, markup].filter(Boolean).join('\n\n');

  // Once more after a refusal, which put the file back after the tab was told.
  if (!told || apps.lead) notify();

  return {
    path: written.path,
    type: written.type,
    mimeType: written.mimeType,
    size: written.size,
    created: !existing,
    ...(note ? { note } : {}),
  };
}
