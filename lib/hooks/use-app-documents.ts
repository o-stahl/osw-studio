import { useEffect, useState } from 'react';
import { vfs } from '@/lib/vfs';
import { logger } from '@/lib/utils';
import { documentsOf, listProjectApps } from '@/lib/skill-apps/registry';

/** A document the preview pane can show in its app's screen. */
export interface AppDocument {
  path: string;
  /** The app's skill folder, `/.skills/<name>/`. */
  folder: string;
  /** The app's command, which is also the name it goes by. */
  command: string;
}

/** File changes are gathered for this long before the list is read again. */
const SETTLE_MS = 400;

/**
 * The project's documents whose app has a screen, kept up to date as files come and go. Empty for a
 * project without apps, which is most of them.
 */
export function useAppDocuments(projectId: string): AppDocument[] {
  const [documents, setDocuments] = useState<AppDocument[]>([]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Another project's documents are not this one's, even for the moment the read takes.
    setDocuments((now) => (now.length ? [] : now));

    const read = async () => {
      timer = null;
      try {
        const { apps } = await listProjectApps(vfs, projectId);
        const withScreen = apps.filter((a) => a.manifest.screen);
        const paths = withScreen.length ? await vfs.listFilePaths(projectId) : [];
        const next = withScreen.flatMap((a) => documentsOf(a, paths).map((path) => ({ path, folder: a.folder, command: a.manifest.command })));
        if (!cancelled) setDocuments((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next));
      } catch (error) {
        logger.warn('[AppDocuments] Could not list the project\'s app documents', error);
        if (!cancelled) setDocuments((now) => (now.length ? [] : now));
      }
    };
    const schedule = () => {
      if (timer === null) timer = setTimeout(() => void read(), SETTLE_MS);
    };

    void read();
    window.addEventListener('filesChanged', schedule);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('filesChanged', schedule);
    };
  }, [projectId]);

  return documents;
}
