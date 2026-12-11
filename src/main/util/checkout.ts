import { listLiveSessions } from '../claude/sessionRegistry'
import { hasChanges, workingTreeRoot } from './git'

/**
 * Would a session started in place in `cwd` share its working tree with someone? With
 * changes nobody has committed, or with another session — Claude's anywhere, or one of
 * aterm's tabs (`tabDirs`) — that runs in the same working tree. `root` is the working
 * tree `cwd` lies in, from `workingTreeRoot`.
 */
export async function checkoutOccupied(cwd: string, root: string, tabDirs: Iterable<string>): Promise<boolean> {
  if (await hasChanges(cwd)) return true
  const dirs = new Set([...listLiveSessions().map((s) => s.cwd), ...tabDirs])
  for (const dir of dirs) {
    if (dir && (await workingTreeRoot(dir)) === root) return true
  }
  return false
}
