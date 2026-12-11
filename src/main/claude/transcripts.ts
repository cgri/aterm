import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseJson } from '../util/json'
import { projectsDir, transcriptPath } from './paths'

export interface TranscriptHead {
  sessionId: string
  cwd: string
}

/**
 * The two identities a transcript line carries. They differ as soon as the user
 * runs `/clear` or `/resume`: the process keeps the session it was started with,
 * while the conversation moves on to another id.
 */
export interface TranscriptOrigin {
  /** `sessionId` — the conversation stored in this file. */
  sessionId: string
  /** `session_id` — the session the writing process was launched with. */
  processSessionId: string
}

/** Enough of the tail to hold a whole line; transcripts reach several megabytes. */
const TAIL_BYTES = 64 * 1024

/** Reads the first `type:"user"` line — it carries both sessionId and cwd. */
export function firstUserEntry(file: string): TranscriptHead | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    // The last line may still be half-written — just move on.
    const entry = parseJson<{ type?: string; sessionId?: string; cwd?: string }>(line)
    if (entry?.type === 'user' && entry.sessionId && entry.cwd) {
      return { sessionId: entry.sessionId, cwd: entry.cwd }
    }
  }
  return undefined
}

function originOf(line: string): TranscriptOrigin | undefined {
  const entry = parseJson<{ sessionId?: string; session_id?: string }>(line)
  if (!entry?.sessionId || !entry.session_id) return undefined
  return { sessionId: entry.sessionId, processSessionId: entry.session_id }
}

/**
 * The first line carrying both ids — the answer to "which session forked this file
 * off?". Only the beginning answers that: a later run resuming this conversation
 * writes its own `session_id` into the same file.
 */
export function transcriptOrigin(file: string): TranscriptOrigin | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const origin = originOf(line)
    if (origin) return origin
  }
  return undefined
}

/**
 * The last line carrying both ids — the answer to "which conversation is the
 * process that started as X writing into right now?". That changes when a running
 * tab resumes another session. Reads the tail only.
 */
export function transcriptTail(file: string): TranscriptOrigin | undefined {
  const lines = tailLines(file)
  for (let i = lines.length - 1; i >= 0; i--) {
    const origin = originOf(lines[i])
    if (origin) return origin
  }
  return undefined
}

/**
 * The name Claude Code shows for the conversation: a `/rename` (`custom-title`)
 * or its own summary (`ai-title`). Both are written again every few lines, the
 * latest one wins, so the tail answers it.
 */
export function transcriptTitle(file: string): string | undefined {
  const lines = tailLines(file)
  for (let i = lines.length - 1; i >= 0; i--) {
    // Cheap test first: most lines are large and none of these.
    if (!lines[i].includes('-title"')) continue
    const entry = parseJson<{ type?: string; customTitle?: string; aiTitle?: string }>(lines[i])
    const title =
      entry?.type === 'custom-title' ? entry.customTitle
        : entry?.type === 'ai-title' ? entry.aiTitle
          : undefined
    if (title?.trim()) return title
  }
  return undefined
}

/** The whole lines in the last `TAIL_BYTES` of a file. */
function tailLines(file: string): string[] {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.allocUnsafe(length)
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n')
    // Unless the whole file fitted, the first line is cut in half.
    if (length < size) lines.shift()
    return lines
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Does a resumable conversation exist for this session?
 *
 * Claude Code only creates the transcript once something actually happened. A
 * session that was merely started and closed again has none, and
 * `claude --resume` then fails with "No conversation found with session ID".
 * That is why this looks at the file rather than at a flag in state.json.
 */
export function hasConversation(cwd: string, sessionId: string): boolean {
  return findConversation(cwd, sessionId) !== undefined
}

/** Where a conversation lives, and the directory `claude` has to run in to resume it. */
export interface ConversationLocation {
  file: string
  cwd: string
}

/**
 * Finds the conversation a tab in `cwd` can resume — in `cwd` itself, or wherever else
 * Claude Code filed it. A tab started with `claude --worktree` keeps the project as its
 * directory, while Claude Code runs in a worktree and files the transcript under *that*.
 * The worktree is not always below the tab's directory: started in a linked git
 * worktree, `--worktree` puts it under the main repository. Looking only under the tab's
 * directory took such a tab for one without a conversation, and the next start opened an
 * empty session under the same id instead.
 *
 * So anything but the tab's own directory is found by the session id alone, which is a
 * UUID and names one session wherever it lies. The directory to resume in is taken from
 * the transcript rather than decoded from the directory name, which loses every
 * character that is not a letter or digit. A directory that has since been removed has
 * nothing left to resume in, so it does not count.
 */
export function findConversation(cwd: string, sessionId: string): ConversationLocation | undefined {
  const own = transcriptPath(cwd, sessionId)
  // A file holding nothing but mode lines does not count as a conversation.
  if (existsSync(own) && firstUserEntry(own)) return { file: own, cwd }

  for (const file of transcriptsOf(sessionId)) {
    if (file === own) continue
    const head = firstUserEntry(file)
    if (head && existsSync(head.cwd)) return { file, cwd: head.cwd }
  }
  return undefined
}

/** Where a conversation stands with Claude Code's worktrees, see `transcriptWorktree`. */
export interface TranscriptWorktree {
  /** The worktree it is in, while that still exists. */
  path?: string
  /**
   * The worktree it was in until it was removed — by `/exit`, or by hand — as long as no
   * prompt was sent outside it since. `branch` is the one Claude Code made for it.
   */
  removed?: { name: string; branch?: string }
}

type WorktreeSession = { worktreePath?: string; worktreeName?: string; worktreeBranch?: string }

/**
 * What the `worktree-state` lines say. Claude Code writes one whenever a session enters
 * a worktree — started with `--worktree`, or resumed with it, which keeps the transcript
 * where it was — and a later plain `--resume` goes back into that worktree by itself. The
 * last line wins, and `null` means the session left it: `/exit` writes that when it
 * removes the worktree, branch and all (measured in 2.1.345).
 *
 * A removed worktree only counts while no `user` line follows the `null`: a session that
 * went on working in the checkout after leaving it has moved on, and whatever it did
 * there is not the worktree's.
 *
 * Read as a Buffer and searched by bytes: a transcript can run to hundreds of megabytes,
 * and only a few of its lines are wanted.
 */
export function transcriptWorktree(file: string): TranscriptWorktree {
  let raw: Buffer
  try {
    raw = readFileSync(file)
  } catch {
    return {}
  }
  const lineAt = (at: number): string => {
    const start = raw.lastIndexOf(0x0a, at) + 1
    const end = raw.indexOf(0x0a, at)
    return raw.toString('utf8', start, end < 0 ? raw.length : end)
  }
  const sessionAt = (at: number): WorktreeSession | null | undefined =>
    parseJson<{ worktreeSession?: WorktreeSession | null }>(lineAt(at))?.worktreeSession

  const marker = '"type":"worktree-state"'
  const last = raw.lastIndexOf(marker)
  if (last < 0) return {}
  const current = sessionAt(last)
  if (current) return gone(current) ?? { path: current.worktreePath }
  if (current !== null || raw.indexOf('"type":"user"', last) >= 0) return {}

  // The worktree the session was in before it left: the last line that names one.
  for (let at = raw.lastIndexOf(marker, last - 1); at >= 0; at = raw.lastIndexOf(marker, at - 1)) {
    const before = sessionAt(at)
    if (before?.worktreeName) return gone(before) ?? {}
  }
  return {}
}

/** A worktree that is no longer there, as `TranscriptWorktree.removed`; undefined while it is. */
function gone(session: WorktreeSession): TranscriptWorktree | undefined {
  if (session.worktreePath && existsSync(session.worktreePath)) return undefined
  return session.worktreeName
    ? { removed: { name: session.worktreeName, branch: session.worktreeBranch } }
    : {}
}

/**
 * Does a transcript for this session exist at all, conversation or not, wherever it is
 * filed? Such an id is taken: Claude Code has a file for it, so it must not be handed to
 * `--session-id`.
 */
export function hasTranscript(cwd: string, sessionId: string): boolean {
  return existsSync(transcriptPath(cwd, sessionId)) || transcriptsOf(sessionId).length > 0
}

/**
 * Every transcript of this session, newest first. One listing of the projects directory
 * finds them without reading anything but directory entries.
 */
function transcriptsOf(sessionId: string): string[] {
  let names: string[]
  try {
    names = readdirSync(projectsDir())
  } catch {
    return []
  }
  const found: { file: string; mtime: number }[] = []
  for (const name of names) {
    const file = join(projectsDir(), name, `${sessionId}.jsonl`)
    try {
      found.push({ file, mtime: statSync(file).mtimeMs })
    } catch {
      // Not in this project.
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime).map((f) => f.file)
}
