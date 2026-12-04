import type { ShellEnv, ShellResult } from '../types';

/** `skill` — the skills a project uses: list, add, remove, new, eject, export, import. */
export async function skillCommand(env: ShellEnv): Promise<ShellResult> {
  const { skillCommand: run } = await import('@/lib/skill-apps/skill-command');
  return run(env);
}
