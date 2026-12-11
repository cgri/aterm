import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import * as pty from 'node-pty'
import type { StartSpec, StartResult } from '@shared/types'
import { worktreeName } from '@shared/paths'
import {
  findConversation,
  hasTranscript,
  transcriptWorktree,
  type ConversationLocation
} from '../claude/transcripts'
import { branchExists } from '../util/git'
import { claudeLaunch, powershellLaunch } from './launchers'

/** A worktree name read from a transcript goes onto the command line, so only plain ones. */
const WORKTREE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

interface Running {
  proc: pty.IPty
  pid: number
  cwd: string
  kind: StartSpec['kind']
  /**
   * The session the process was launched with. It stays put for the life of the
   * process, while the conversation in the tab may move on — which is why session
   * switches are matched against this and not against state.json.
   */
  sessionId?: string
  /**
   * aterm asked this process to end, so its exit code says nothing about how the program
   * fared: killing a ConPTY closes the pseudoconsole *and* terminates the console process
   * list, and what the program makes of that is its own business — a clean shutdown on a
   * closed console reports 0. The flag rides on the record of this one process, so marking
   * the old one before a restart cannot affect its successor.
   */
  killed?: boolean
  /** Settles when this process has ended — what a restart has to wait for. */
  exited: Promise<void>
  /** The first output of the process, up to `HEAD_LIMIT`: why it ended, if it ended early. */
  head: string
}

/** How a tab's last process ended: its exit code and the first thing it wrote. */
export interface EndedProcess {
  exitCode: number
  killed: boolean
  head: string
}

/** Enough for an error message and the screen around it; nothing a session writes later. */
const HEAD_LIMIT = 8 * 1024

/**
 * How long `kill` waits for a process to be gone. Ending a ConPTY takes a few dozen
 * milliseconds; anything past this is a process that is not going to end on its own.
 */
const EXIT_TIMEOUT_MS = 5000

/**
 * Holds at most one PTY process per tab. Tabs without an entry are pure records
 * (lazy restore) — which is the normal state right after startup.
 */
export class PtyManager extends EventEmitter {
  private running = new Map<string, Running>()
  /** The `--settings` file of the plan review hook, once `PlanReviewServer` has one. */
  private planSettings?: string
  /** Writes a tab's `--mcp-config` file for aterm's tab tools, once `TabSpawnServer` is up. */
  private mcpConfig?: (tabId: string) => string | undefined
  /** How each tab's last process ended, until the tab starts again. */
  private ended = new Map<string, EndedProcess>()

  constructor(private readonly runtimeDir: string) {
    super()
  }

  setPlanSettings(file: string | undefined): void {
    this.planSettings = file
  }

  setMcpConfig(configFor: ((tabId: string) => string | undefined) | undefined): void {
    this.mcpConfig = configFor
  }

  start(spec: StartSpec): StartResult {
    void this.kill(spec.tabId)
    this.ended.delete(spec.tabId)

    const cwd = existsSync(spec.cwd) ? spec.cwd : homedir()

    // Only resume when a conversation really exists, otherwise `--resume` fails
    // with "No conversation found with session ID". What the renderer asked for
    // does not decide this — Claude Code's own storage does. A worktree tab's
    // conversation lives under its worktree, and it has to be resumed from there.
    const conversation =
      spec.kind === 'claude' && spec.claudeSessionId
        ? findConversation(cwd, spec.claudeSessionId)
        : undefined
    const resume = conversation !== undefined
    const launchCwd = conversation?.cwd ?? cwd

    // An id can own a transcript without owning a conversation: `/clear` creates the
    // file, only the first prompt fills it. Handing that id to `--session-id` asks
    // Claude Code for a session it already has a file for, so the tab gets a fresh one
    // instead — the renderer learns from the result which id was really used.
    let sessionId = spec.claudeSessionId
    const taken =
      spec.kind === 'claude' &&
      !resume &&
      Boolean(sessionId) &&
      hasTranscript(cwd, sessionId!)
    if (taken) sessionId = randomUUID()

    const worktree = spec.kind === 'claude' ? this.worktreeFor(spec, conversation, launchCwd) : false

    const mcpConfig = this.mcpConfig?.(spec.tabId)
    let launch
    try {
      launch =
        spec.kind === 'claude'
          ? claudeLaunch({
              tabId: spec.tabId,
              sessionId: sessionId!,
              resume,
              worktree,
              planSettings: this.planSettings,
              mcpConfig,
              prompt: spec.initialPrompt,
              name: spec.sessionName
            })
          : powershellLaunch(spec.tabId, this.runtimeDir, true, this.planSettings, mcpConfig)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    let proc: pty.IPty
    try {
      proc = pty.spawn(launch.file, launch.args, {
        name: 'xterm-256color',
        cols: Math.max(spec.cols, 20),
        rows: Math.max(spec.rows, 5),
        cwd: launchCwd,
        env: launch.env as Record<string, string>,
        useConpty: true,
        // node-pty's own ConPTY rather than Windows': the one in Windows 11 23H2
        // swallows OSC 11 and the answers to mode 2031, so Claude Code's "auto"
        // theme could never learn whether the terminal is dark or light.
        useConptyDll: true
      })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    let settleExit!: () => void
    const entry: Running = {
      proc,
      pid: proc.pid,
      cwd: launchCwd,
      kind: spec.kind,
      sessionId,
      exited: new Promise((resolve) => (settleExit = resolve)),
      head: ''
    }
    this.running.set(spec.tabId, entry)

    proc.onData((data) => {
      if (entry.head.length < HEAD_LIMIT) entry.head += data.slice(0, HEAD_LIMIT - entry.head.length)
      this.emit('data', { tabId: spec.tabId, data })
    })
    proc.onExit(({ exitCode }) => {
      // Only clean up while the same process is still registered — a restart
      // that happened in between must not be torn down.
      if (this.running.get(spec.tabId)?.proc === proc) {
        this.running.delete(spec.tabId)
        this.ended.set(spec.tabId, { exitCode, killed: Boolean(entry.killed), head: entry.head })
      }
      this.emit('exit', { tabId: spec.tabId, exitCode, killed: Boolean(entry.killed) })
      settleExit()
    })

    return { ok: true, claudeSessionId: sessionId, resumed: resume, worktree: worktree !== false }
  }

  /**
   * `--worktree` for this start: `true` for a fresh one, a name to bring a removed one
   * back, `false` for none.
   *
   * A resumed conversation can be moved into a fresh worktree, and keeps it on every later
   * resume, so one that is in a worktree already never branches off a second time. One
   * whose worktree `/exit` removed gets it back under its old name, whether asked or not:
   * it was working apart from the checkout, and resuming it there would put it among
   * whatever else works in it. Removing took its branch along, and only uncommitted work
   * could have been lost with it — `/exit` removes a worktree with commits only when
   * told to, and says they go with it. The name is given only while no branch of that
   * name exists, because `--worktree <name>` resets an existing branch to `HEAD` and its
   * commits with it (measured in 2.1.345); a branch that is still there, after a worktree
   * was removed by hand, is left alone and the session gets a fresh worktree beside it.
   */
  private worktreeFor(
    spec: StartSpec,
    conversation: ConversationLocation | undefined,
    launchCwd: string
  ): boolean | string {
    if (!conversation) return Boolean(spec.worktree)
    if (worktreeName(launchCwd)) return false
    const state = transcriptWorktree(conversation.file)
    if (state.path) return false
    const removed = state.removed
    if (removed && WORKTREE_NAME.test(removed.name)) {
      return removed.branch && branchExists(launchCwd, removed.branch) ? true : removed.name
    }
    return Boolean(spec.worktree)
  }

  write(tabId: string, data: string): void {
    this.running.get(tabId)?.proc.write(data)
  }

  resize(tabId: string, cols: number, rows: number): void {
    const entry = this.running.get(tabId)
    if (!entry) return
    try {
      entry.proc.resize(Math.max(cols, 20), Math.max(rows, 5))
    } catch {
      // The process died between the check and the resize — harmless.
    }
  }

  /**
   * Ends the tab's process. The tab is free for a new start straight away, but the
   * promise only settles once the old process has really exited — `true` — or has
   * outlasted the timeout — `false`. Resuming a session while its previous `claude`
   * still holds it destroys the conversation, so a restart waits for this.
   */
  kill(tabId: string): Promise<boolean> {
    this.ended.delete(tabId)
    const entry = this.running.get(tabId)
    if (!entry) return Promise.resolve(true)
    entry.killed = true
    this.running.delete(tabId)
    try {
      entry.proc.kill()
    } catch {
      // already gone
    }
    return settlesWithin(entry.exited, EXIT_TIMEOUT_MS)
  }

  /** Nothing is waited for: this runs while aterm quits. */
  killAll(): void {
    for (const tabId of [...this.running.keys()]) void this.kill(tabId)
  }

  /** How the tab's last process ended, while the tab has not been started again. */
  endedProcess(tabId: string): EndedProcess | undefined {
    return this.ended.get(tabId)
  }

  isRunning(tabId: string): boolean {
    return this.running.has(tabId)
  }

  /** tabId → root PID, used when walking the process tree. */
  pids(): Map<string, number> {
    const out = new Map<string, number>()
    for (const [tabId, entry] of this.running) out.set(tabId, entry.pid)
    return out
  }

  shellTabIds(): string[] {
    return [...this.running.entries()]
      .filter(([, e]) => e.kind === 'powershell')
      .map(([tabId]) => tabId)
  }

  /** The running Claude tabs with the session each of them was launched with. */
  claudeTabs(): { tabId: string; cwd: string; pid: number; sessionId: string }[] {
    const out: { tabId: string; cwd: string; pid: number; sessionId: string }[] = []
    for (const [tabId, entry] of this.running) {
      if (entry.kind === 'claude' && entry.sessionId) {
        out.push({ tabId, cwd: entry.cwd, pid: entry.pid, sessionId: entry.sessionId })
      }
    }
    return out
  }

  /** tabId → the directory each running tab started in. */
  cwds(): Map<string, string> {
    const out = new Map<string, string>()
    for (const [tabId, entry] of this.running) out.set(tabId, entry.cwd)
    return out
  }

  cwdOf(tabId: string): string | undefined {
    return this.running.get(tabId)?.cwd
  }
}

/** `true` once `promise` settles, `false` if `ms` pass first. */
function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    void promise.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}
