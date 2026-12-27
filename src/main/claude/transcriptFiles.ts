import { existsSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { projectsDir } from './paths'

/** Read in pieces, so a large transcript never sits in memory as one string. */
const CHUNK_BYTES = 4 * 1024 * 1024

/**
 * Hands every complete line in `[from, to)` to `onLine` with its offset, and returns
 * where the first incomplete one starts — the last line may still be half-written.
 */
export function scanLines(fd: number, from: number, to: number, onLine: (line: Buffer, offset: number) => void): number {
  let carry: Buffer[] = []
  let lineStart = from
  let pos = from
  while (pos < to) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, to - pos))
    const n = readSync(fd, buffer, 0, buffer.length, pos)
    if (n <= 0) break
    let start = 0
    for (;;) {
      const nl = buffer.indexOf(10, start)
      if (nl < 0 || nl >= n) break
      const piece = buffer.subarray(start, nl)
      const line = carry.length > 0 ? Buffer.concat([...carry, piece]) : piece
      carry = []
      if (line.length > 0) onLine(line, lineStart)
      start = nl + 1
      lineStart = pos + start
    }
    if (start < n) carry.push(buffer.subarray(start, n))
    pos += n
  }
  return lineStart
}

/**
 * The transcript of a conversation, wherever Claude Code filed it — under the tab's
 * directory, under one of its worktrees, or under wherever a `/resume` came from.
 * One listing of the projects directory; nothing below it is read.
 */
export function locate(conversationId: string): string | undefined {
  const root = projectsDir()
  let projects: string[]
  try {
    projects = readdirSync(root)
  } catch {
    return undefined
  }
  for (const project of projects) {
    const file = join(root, project, `${conversationId}.jsonl`)
    if (existsSync(file)) return file
  }
  return undefined
}
