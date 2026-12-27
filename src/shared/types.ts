export type TabKind = 'claude' | 'powershell'

/** What the user picked; 'system' follows the Windows setting. */
export type ThemeMode = 'system' | 'light' | 'dark'

/** What 'system' resolves to — the palette actually in use. */
export type Appearance = 'light' | 'dark'

/** What aterm remembers about a tab. This is what ends up in state.json. */
export interface TabState {
  id: string
  kind: TabKind
  /**
   * What the session is about — its first prompt, once there is one. The tab is
   * named after its directory, so this is only the part behind that; a tab
   * without a summary is named by the folder alone.
   */
  summary?: string
  cwd: string
  /**
   * The Claude conversation this tab was last in — what a restart resumes. For
   * kind==='claude' that is the id aterm assigned only until the session moves on
   * (`/clear`, `/resume`); from then on it is the conversation's id, not the one the
   * process was started with. For kind==='powershell' it is the session most
   * recently detected in that tab. Both are kept up to date by SessionDetector.
   */
  claudeSessionId?: string
  /** Whether a resumable conversation exists — decided from the transcript. */
  everStarted: boolean
  /** The group this tab belongs to, if any. Absent is the normal case. */
  groupId?: string
  /**
   * The tab whose Claude session opened this one through aterm's `open_tab` tool. Only
   * that tab may close it again, and a tab opened that way opens no tabs of its own.
   */
  openedBy?: string
  order: number
}

/**
 * A group's colour, as a name rather than a value: it is persisted, and it has to
 * work in both palettes, which only `theme.css` knows. A colour it does not know
 * falls back to 'grey' while loading, so a ninth colour added later can still be
 * opened by an older aterm.
 */
export const TAB_GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan'
] as const

export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number]

/** A named, coloured run of neighbouring tabs. */
export interface TabGroup {
  id: string
  /** Absent = nameless: the header is the colour swatch alone. */
  name?: string
  color: TabGroupColor
  collapsed: boolean
}

export type TabRunState =
  /** No process — freshly restored tab, waiting to be activated. */
  | { status: 'stopped' }
  | { status: 'running'; agentRunning: boolean }
  | { status: 'exited'; exitCode: number }

export interface PersistedState {
  version: number
  window?: { x?: number; y?: number; width: number; height: number; maximized?: boolean }
  tabs: TabState[]
  activeTabId?: string
  /**
   * The tab groups, in no particular order — where a group sits on screen follows
   * from its members' `order`, not from this list.
   *
   * Adding this did not raise `SCHEMA_VERSION`, and neither should the next
   * additive field: `SessionStore.load` sets a state.json aside whose version is
   * *newer* than its own, so a bump costs every tab of anyone who goes back to an
   * older aterm — for a field that older aterm would simply have ignored.
   */
  groups?: TabGroup[]
  /**
   * Last resolved appearance, written by the main process. It only exists so the
   * next window can be created in the right colours — the mode itself belongs to
   * the renderer, which applies it before anything is drawn.
   */
  appearance?: Appearance
}

export interface RecentSession {
  sessionId: string
  cwd: string
  title: string
  lastUsed: number
  promptCount: number
}

export interface PtyDataEvent {
  tabId: string
  data: string
}

export interface PtyExitEvent {
  tabId: string
  exitCode: number
  /**
   * aterm ended this process — the tab was closed, restarted, or the app is quitting —
   * rather than the program finishing on its own. A killed process can report exit code
   * 0 as well, so the code alone says nothing about who ended it.
   */
  killed: boolean
}

/**
 * The main process worked out which Claude conversation a tab is in: one started
 * inside a shell tab ('wrapper', 'transcript'), or one a running Claude tab moved
 * to by itself when the user ran `/clear` or `/resume`, which leave the old id
 * behind — read from the transcript ('switch') or from Claude Code's own registry
 * of running sessions ('registry', which knows it first).
 */
export interface SessionDetectedEvent {
  tabId: string
  sessionId: string
  source: 'wrapper' | 'transcript' | 'switch' | 'registry'
}

/**
 * What Claude Code's registry says a Claude tab's session is doing. `busy` also covers
 * a finished turn while background agents or workflows still run; background shells
 * and scheduled wakeups do not count, so the session reads `idle` then.
 */
export type SessionStatus = 'busy' | 'idle' | 'waiting'

export interface SessionStatusEvent {
  tabId: string
  status: SessionStatus
}

/** An image a tab's conversation has seen, found in its transcript. */
export interface TranscriptImage {
  id: string
  /** `aterm-image://img/<id>` — served by the main process from the transcript. */
  url: string
  /** `aterm-image://thumb/<id>` — the same image scaled down, for the strip. */
  thumbUrl: string
  /** The file a tool read it from, the tool's name, or "Pasted image". */
  label: string
  source: 'user' | 'tool'
  /** Whether a file was named that `images:open` can hand to the default viewer. */
  hasFile: boolean
  width?: number
  height?: number
}

/**
 * `reset`: `images` replaces what the tab had — it follows a conversation anew, or the
 * conversation was compacted and only what survived the compaction is left.
 */
export interface TabImagesEvent {
  tabId: string
  reset: boolean
  images: TranscriptImage[]
}

/**
 * A tab's conversation ran into a usage limit that resets at `resetsAt` (ms since the
 * epoch), or — without it — is no longer held by one.
 */
export interface UsageLimitEvent {
  tabId: string
  resetsAt?: number
}

export interface AgentActivityEvent {
  /** tabId → is a claude.exe descendant running in that tab right now? */
  running: Record<string, boolean>
}

export type ClipboardPayload =
  | { kind: 'text'; text: string }
  | { kind: 'image'; path: string }
  | { kind: 'empty' }

export interface StartSpec {
  tabId: string
  kind: TabKind
  cwd: string
  /** The session id to use (freshly generated or restored). */
  claudeSessionId?: string
  /** true → --resume instead of --session-id */
  resume: boolean
  /**
   * true → ask Claude Code for a fresh git worktree (`--worktree`), for a new session or
   * a resumed one. Ignored for a conversation that is in a worktree already: it must not
   * branch off a second time.
   */
  worktree?: boolean
  /** The first prompt of a new session. Never used for a resume. */
  initialPrompt?: string
  /** The display name of a new session (`--name`). Never used for a resume. */
  sessionName?: string
  cols: number
  rows: number
}

export interface StartResult {
  ok: boolean
  /** The session id actually used (may differ from the requested one). */
  claudeSessionId?: string
  /** Was --resume used? The main process makes that call. */
  resumed?: boolean
  /** Was --worktree passed? Then the session registers only once the worktree exists. */
  worktree?: boolean
  error?: string
}

/** What a folder offers for a new worktree, see `system.checkoutState`. */
export interface CheckoutState {
  /** In a git working tree, so `--worktree` can work at all. */
  repo: boolean
  /** Its working tree has changes, or a session runs in it. */
  occupied: boolean
  /** The session asked about was moved into a worktree already, so it gets no second one. */
  inWorktree?: boolean
}

/**
 * How this copy of aterm was delivered, which decides what an update can do: only
 * the NSIS install can replace itself. The portable exe and a dev run are pointed
 * at the release page instead.
 */
export type InstallMode = 'installer' | 'portable' | 'dev'

/** A published GitHub release newer than the running version. */
export interface ReleaseInfo {
  /** Without the tag's `v`: `1.9.0`. */
  version: string
  title: string
  /** The release notes as written on GitHub, Markdown. */
  notes: string
  /** The release page. */
  url: string
  publishedAt: string
}

export interface UpdateCheck {
  /** The version the check compared against. */
  current: string
  mode: InstallMode
  /** Newest first. Empty when aterm is up to date. */
  releases: ReleaseInfo[]
}

export interface UpdateProgress {
  received: number
  total: number
}

export interface UpdateResult {
  ok: boolean
  error?: string
}

/**
 * A plan Claude Code wants approved, caught by aterm's `ExitPlanMode` hook. The hook
 * process waits until the review is answered, so every request gets exactly one answer.
 */
export interface PlanReviewRequest {
  reviewId: string
  tabId: string
  /** The plan as Claude Code wrote it: Markdown. */
  plan: string
}

/**
 * The permission mode an approved plan is carried out in — the first two choices of
 * Claude Code's own "Would you like to proceed?" menu. `default` asks before each edit.
 */
export type PlanStartMode = 'auto' | 'default'

/**
 * `approve` lets the plan through in `mode`, with the user's comments appended to the
 * plan as `notes`; `revise` sends it back with them; `pass` gives no decision at all,
 * so Claude Code asks in the terminal as usual.
 */
export type PlanReviewAnswer =
  | { kind: 'approve'; mode: PlanStartMode; notes?: string }
  | { kind: 'revise'; feedback: string }
  | { kind: 'pass' }

/**
 * A text a Claude session means to post somewhere on the user's behalf, held by aterm's
 * `review_text` tool until the user decides in the tab's review panel.
 */
export interface TextReviewRequest {
  reviewId: string
  tabId: string
  /** What the text is, e.g. "PR description". */
  title: string
  /** Where it is going, e.g. "GitHub cgri/aterm#66". */
  target: string
  text: string
  /** What the text is written in, which is what it is drawn as. */
  format: TextFormat
}

/** Markdown, or Jira's wiki markup (Server and Data Center), where `# ` is a numbered list. */
export type TextFormat = 'markdown' | 'jira'

/**
 * `approve` hands back the text to post, word for word — the user's own edit of it, if
 * `edited`. `revise` sends comments back for another round; `reject` means it is not to
 * be posted at all; `pass` is no decision, and Claude asks in the terminal.
 */
export type TextReviewAnswer =
  | { kind: 'approve'; text: string; edited: boolean }
  | { kind: 'revise'; feedback: string }
  | { kind: 'reject'; reason?: string }
  | { kind: 'pass' }

/**
 * A Claude session asks for a tab of its own through aterm's `open_tab` tool. The main
 * process has settled the directory, the isolation and the prompt; the renderer makes
 * the tab, or refuses it, and answers exactly once.
 */
export interface TabOpenRequest {
  requestId: string
  /** The tab whose session called the tool. */
  parentTabId: string
  cwd: string
  prompt: string
  worktree: boolean
  /** Names the tab and the session, already safe for a command line. */
  title: string
}

/** The renderer's answer to a `TabOpenRequest`, or to closing a tab it opened. */
export type TabRequestAnswer =
  | { ok: true; tabId: string; claudeSessionId?: string }
  | { ok: false; error: string }

export interface TabCloseRequest {
  requestId: string
  parentTabId: string
  tabId: string
}

/**
 * A tab as the renderer sees it, reported to main for the aterm MCP server's `tab_status`
 * and `wait_for_idle`. Only the renderer knows it: working and waiting are read off the
 * title and Claude Code's registry there, with the same `isWorking` and `isWaiting` the tab
 * bar draws with.
 */
export interface TabStatusReport {
  tabId: string
  /** The tab's whole name, `<folder> - <summary>`. */
  name: string
  /** An agent tab (✳) or a shell (❯), as the tab bar tells them apart. */
  agent: boolean
  /**
   * `working` breathes, `waiting` waits for the user, `idle` runs and does neither;
   * `stopped` has not started (a restored placeholder), `exited` has ended.
   */
  state: 'working' | 'waiting' | 'idle' | 'stopped' | 'exited'
  /** Waiting and not looked at yet — the red dot. */
  unseen: boolean
}
