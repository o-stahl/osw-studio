import type { PreviewRequest } from '@/lib/skill-apps/preview-target';
import { requestEngineCall } from './engine-requests';

/**
 * The `preview` command of a server run or an MCP client. The preview pane is in a browser tab, so
 * what to show is asked of the account's tabs the way an engine call is (`engine-requests.ts`): the
 * tab that has the project open takes it, shows it once it has the files, and answers.
 *
 * False when no tab has the project open, so the command can say there is no pane instead of
 * reporting something nobody saw.
 */
export async function requestPreview(userId: string, projectId: string, show: PreviewRequest): Promise<boolean> {
  const outcome = await requestEngineCall(userId, { projectId, folder: show.kind === 'document' ? show.folder : '', fn: 'preview', args: [show], limitMs: 5_000 });
  return outcome.ok && outcome.value === true;
}
