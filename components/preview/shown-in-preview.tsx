'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useTheme } from 'next-themes';
import { ChevronLeft, Maximize, Minimize, Redo2, RefreshCw, Undo2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';
import { vfs } from '@/lib/vfs';
import { logger } from '@/lib/utils';
import { useWorkspaceStore } from '@/lib/stores/workspace';
import type { AppDocument } from '@/lib/hooks/use-app-documents';
import { imageTypeOf, type PreviewShown } from '@/lib/skill-apps/preview-target';
import { listProjectApps } from '@/lib/skill-apps/registry';
import { openScreen, type History, type OpenScreen, type SaveState, type ScreenState } from '@/lib/skill-apps/screen-host';
import { APP_SELECTION_EVENT, appSelection } from '@/lib/skill-apps/selection';

/**
 * What the preview pane shows in place of the site: an app's document in the app's screen, or a
 * picture. A strip names it and leads back to the site, which stays as it was underneath.
 *
 * The workspace keeps two previews mounted, one of them hidden by CSS. A screen holds a WebGL
 * context, so it is opened only by the preview that is laid out.
 */

interface ShownInPreviewProps {
  projectId: string;
  shown: PreviewShown;
  /** The project's documents that have a screen, for the strip's picker. */
  documents: AppDocument[];
  isFullscreen?: boolean;
  onFullscreen?: () => void;
  onExitFullscreen?: () => void;
}

/** Whether `ref`'s element takes up room on screen. */
function useLaidOut(ref: React.RefObject<HTMLElement | null>): boolean {
  const [laidOut, setLaidOut] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setLaidOut(el.clientWidth > 0 && el.clientHeight > 0);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return laidOut;
}

const appNameOf = (folder: string) => folder.replace(/^\/\.skills\//, '').replace(/\/$/, '');

/** The ids selected in this project's screen for `path`, kept up to date: they go with the next message. */
function useSelectedIds(projectId: string, path: string): string[] {
  const read = () => {
    const s = appSelection(projectId);
    return s && s.path === path ? s.ids : [];
  };
  const [ids, setIds] = useState<string[]>(read);
  useEffect(() => {
    const update = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string }>).detail;
      if (detail?.projectId !== projectId) return;
      const s = appSelection(projectId);
      const next = s && s.path === path ? s.ids : [];
      setIds((now) => (now.join('\n') === next.join('\n') ? now : next));
    };
    update(new CustomEvent(APP_SELECTION_EVENT, { detail: { projectId } }));
    window.addEventListener(APP_SELECTION_EVENT, update);
    return () => window.removeEventListener(APP_SELECTION_EVENT, update);
  }, [projectId, path]);
  return ids;
}

interface ScreenControls {
  onSave: (state: SaveState) => void;
  onHistory: (history: History) => void;
  /** The open screen, for the strip's Undo and Redo; null when none is open. */
  onScreen: (screen: OpenScreen | null) => void;
}

function DocumentScreen({ projectId, path, folder, laidOut, busy, controls }: { projectId: string; path: string; folder: string; laidOut: boolean; busy: boolean; controls: ScreenControls }) {
  const t = useTranslations('preview');
  const tc = useTranslations('common');
  const { resolvedTheme } = useTheme();
  const theme: 'light' | 'dark' = resolvedTheme === 'dark' ? 'dark' : 'light';
  const container = useRef<HTMLDivElement | null>(null);
  const screen = useRef<OpenScreen | null>(null);
  const [state, setState] = useState<ScreenState>({ status: 'loading' });
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  // The screen opens on these as they are then; later changes reach it as events.
  const latest = useRef({ path, theme, busy, controls });
  latest.current = { path, theme, busy, controls };
  const title = t('frameTitle', { app: appNameOf(folder), path });
  const titleRef = useRef(title);
  titleRef.current = title;
  const goneText = t('screenGone');

  useEffect(() => {
    if (!laidOut || !container.current) return;
    let cancelled = false;
    let opened: OpenScreen | null = null;
    setState({ status: 'loading' });
    setRuntimeError(null);
    void (async () => {
      let app;
      try {
        app = (await listProjectApps(vfs, projectId)).apps.find((a) => a.folder === folder);
      } catch (error) {
        logger.warn('[ShownInPreview] Could not list the project\'s apps', error);
        app = undefined;
      }
      if (cancelled || !container.current) return;
      if (!app) {
        setState({ status: 'failed', error: goneText });
        return;
      }
      opened = openScreen({
        vfs,
        projectId,
        app,
        document: latest.current.path,
        container: container.current,
        theme: latest.current.theme,
        title: titleRef.current,
        onState: (next) => { if (!cancelled) setState(next); },
        onError: (error) => { if (!cancelled) setRuntimeError(error); },
        busy: latest.current.busy,
        onSave: (s) => { if (!cancelled) latest.current.controls.onSave(s); },
        onHistory: (h) => { if (!cancelled) latest.current.controls.onHistory(h); },
      });
      screen.current = opened;
      latest.current.controls.onScreen(opened);
    })();
    return () => {
      cancelled = true;
      opened?.close();
      if (screen.current === opened) {
        screen.current = null;
        latest.current.controls.onScreen(null);
      }
    };
  }, [laidOut, projectId, folder, retry, goneText]);

  useEffect(() => { screen.current?.setDocument(path); }, [path]);
  useEffect(() => { screen.current?.setTheme(theme); }, [theme]);
  useEffect(() => { screen.current?.setBusy(busy); }, [busy]);

  return (
    <div className="absolute inset-0">
      <div ref={container} className="absolute inset-0" data-app-screen={appNameOf(folder)} data-screen-status={state.status} />
      {state.status === 'loading' && (
        <div className="absolute inset-0 flex items-center justify-center bg-background/60">
          <div className="text-center space-y-2">
            <RefreshCw className="w-6 h-6 animate-spin mx-auto text-primary" />
            <p className="text-sm text-muted-foreground">{t('screenLoading', { app: appNameOf(folder) })}</p>
          </div>
        </div>
      )}
      {state.status === 'failed' && (
        <div className="absolute inset-0 flex items-center justify-center bg-background p-4">
          <div className="max-w-md text-center space-y-2">
            <p className="text-sm font-medium text-destructive">{t('screenFailed')}</p>
            {/* i18n-ignore: the detail is the app's own words (its engine, its page) or the host's as the screen gets them; the heading above is translated */}
            <p className="text-xs text-muted-foreground break-words whitespace-pre-wrap">{state.error}</p>
            <Button size="sm" className="mt-2" onClick={() => setRetry((n) => n + 1)}>{tc('actions.tryAgain')}</Button>
          </div>
        </div>
      )}
      {runtimeError && state.status === 'ready' && (
        <div role="status" className="absolute inset-x-2 bottom-2 flex items-start gap-2 rounded-md border border-destructive/40 bg-card px-3 py-2 text-xs text-destructive shadow-sm">
          <span className="min-w-0 flex-1 break-words">{t('screenError', { error: runtimeError })}</span>
          <button type="button" className="shrink-0 text-muted-foreground hover:text-foreground" onClick={() => setRuntimeError(null)} aria-label={t('dismissScreenError')}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

function Picture({ projectId, path, laidOut }: { projectId: string; path: string; laidOut: boolean }) {
  const t = useTranslations('preview');
  const [url, setUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!laidOut) return;
    let cancelled = false;
    let current: string | null = null;
    let version: unknown = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const read = async () => {
      timer = null;
      try {
        const file = await vfs.readFile(projectId, path);
        if (cancelled) return;
        const stamp = file.updatedAt instanceof Date ? file.updatedAt.getTime() : file.updatedAt;
        if (current && stamp === version) return;
        version = stamp;
        const next = URL.createObjectURL(new Blob([file.content], { type: imageTypeOf(path) ?? 'application/octet-stream' }));
        if (current) URL.revokeObjectURL(current);
        current = next;
        setUrl(next);
        setMissing(false);
      } catch {
        if (cancelled) return;
        if (current) URL.revokeObjectURL(current);
        current = null;
        setUrl(null);
        setMissing(true);
      }
    };
    const schedule = () => {
      if (timer === null) timer = setTimeout(() => void read(), 120);
    };
    void read();
    window.addEventListener('filesChanged', schedule);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('filesChanged', schedule);
      if (current) URL.revokeObjectURL(current);
    };
  }, [laidOut, projectId, path]);

  return (
    <div className="absolute inset-0 flex items-center justify-center overflow-auto p-4">
      {url && (
        // eslint-disable-next-line @next/next/no-img-element -- a project file shown from a blob URL
        <img src={url} alt={path} className="max-h-full max-w-full rounded-lg object-contain shadow-2xl" data-preview-picture={path} />
      )}
      {missing && <p className="text-sm text-muted-foreground">{t('pictureMissing', { path })}</p>}
    </div>
  );
}

export function ShownInPreview({ projectId, shown, documents, isFullscreen = false, onFullscreen, onExitFullscreen }: ShownInPreviewProps) {
  const t = useTranslations('preview');
  const body = useRef<HTMLDivElement | null>(null);
  const laidOut = useLaidOut(body);
  const backToSite = () => useWorkspaceStore.getState().setPreviewShown(null);
  const app = shown.kind === 'document' ? appNameOf(shown.folder) : null;
  const selected = useSelectedIds(projectId, shown.path);
  // An agent run on the project: the screen hides its controls and refuses edits until it ends.
  const busy = useWorkspaceStore((s) => s.generating);
  const [save, setSave] = useState<SaveState | null>(null);
  const [history, setHistory] = useState<History>({ undo: null, redo: null });
  const [openScreenRef, setOpenScreenRef] = useState<OpenScreen | null>(null);
  const controls = useRef<ScreenControls>({ onSave: setSave, onHistory: setHistory, onScreen: setOpenScreenRef });
  useEffect(() => {
    setSave(null);
    setHistory({ undo: null, redo: null });
  }, [shown.path]);
  const siblings = shown.kind === 'document' ? documents.filter((d) => d.folder === shown.folder) : [];

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-preview-shown={shown.kind}>
      <div className="border-b p-2 flex items-center gap-2">
        <Tip label={t('tips.backToSite')} side="bottom">
          <Button size="sm" variant="ghost" className="h-6 gap-1 px-2 text-xs" onClick={backToSite} aria-label={t('tips.backToSite')}>
            <ChevronLeft className="h-3 w-3" />
            {t('backToSite')}
          </Button>
        </Tip>

        <div className="flex min-w-0 flex-1 items-center gap-2 rounded bg-muted px-3 py-1 text-sm">
          {app && <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-primary">{app}</span>}
          {/* The path keeps some room however much else the strip says; the notes give way first. */}
          <span className="min-w-16 truncate" style={{ flexShrink: 0.2 }} title={shown.path}>{shown.path}</span>
          {app && save && (
            <span
              role="status"
              className={`shrink-0 text-xs ${save.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}
              // i18n-ignore: the refusal as the screen also gets it from ctx.write; the status itself is translated
              title={save.state === 'failed' ? save.error : undefined}
              data-preview-save={save.state}
            >
              {save.state === 'saving' ? t('saving') : save.state === 'saved' ? t('saved') : t('notSaved')}
            </span>
          )}
          {app && history.cleared && <span className="min-w-0 truncate text-xs text-muted-foreground" title={t('historyCleared')} data-preview-history-cleared>{t('historyCleared')}</span>}
          {app && selected.length > 0 && (
            <Tip label={t('tips.selected')} side="bottom">
              <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground" data-preview-selected={selected.join(' ')}>
                {t('selected', { ids: selected.join(', ') })}
              </span>
            </Tip>
          )}
        </div>

        {shown.kind === 'document' && (
          <div className="flex items-center gap-0.5">
            <Tip label={history.undo ? t('tips.undo', { edit: history.undo }) : t('tips.nothingToUndo')} side="bottom">
              <Button size="icon" variant="ghost" className="h-6 w-6" disabled={!history.undo || busy || !openScreenRef} onClick={() => void openScreenRef?.undo()} aria-label={t('undo')}>
                <Undo2 className="h-3.5 w-3.5" />
              </Button>
            </Tip>
            <Tip label={history.redo ? t('tips.redo', { edit: history.redo }) : t('tips.nothingToRedo')} side="bottom">
              <Button size="icon" variant="ghost" className="h-6 w-6" disabled={!history.redo || busy || !openScreenRef} onClick={() => void openScreenRef?.redo()} aria-label={t('redo')}>
                <Redo2 className="h-3.5 w-3.5" />
              </Button>
            </Tip>
          </div>
        )}

        {shown.kind === 'document' && siblings.length > 1 && (
          <Select
            value={shown.path}
            onValueChange={(path) => useWorkspaceStore.getState().setPreviewShown({ kind: 'document', path, folder: shown.folder })}
          >
            <Tip label={t('tips.document')} side="bottom" wrap>
              <SelectTrigger className="hidden h-8 w-[200px] md:flex" aria-label={t('tips.document')}>
                <SelectValue />
              </SelectTrigger>
            </Tip>
            <SelectContent>
              {siblings.map((d) => (
                <SelectItem key={d.path} value={d.path}>{d.path}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {(isFullscreen ? onExitFullscreen : onFullscreen) && (
          <div className="hidden items-center gap-1 border-l pl-2 md:flex">
            <Tip label={isFullscreen ? t('exitFullSize') : t('fullSize')} side="bottom" align="end">
              <Button
                size="icon"
                variant="ghost"
                className="h-5 w-5 rounded-sm"
                onClick={isFullscreen ? onExitFullscreen : onFullscreen}
                aria-label={isFullscreen ? t('exitFullSize') : t('fullSize')}
              >
                {isFullscreen ? <Minimize className="h-3 w-3" /> : <Maximize className="h-3 w-3" />}
              </Button>
            </Tip>
          </div>
        )}
      </div>

      <div ref={body} className="relative min-h-0 flex-1 bg-muted/20 dark:bg-muted/10">
        {shown.kind === 'document'
          ? <DocumentScreen projectId={projectId} path={shown.path} folder={shown.folder} laidOut={laidOut} busy={busy} controls={controls.current} />
          : <Picture projectId={projectId} path={shown.path} laidOut={laidOut} />}
      </div>
    </div>
  );
}
