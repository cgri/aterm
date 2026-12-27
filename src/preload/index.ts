import { contextBridge, ipcRenderer } from 'electron'
import type {
  AgentActivityEvent,
  Appearance,
  CheckoutState,
  ClipboardPayload,
  PersistedState,
  PlanReviewAnswer,
  PlanReviewRequest,
  PtyDataEvent,
  PtyExitEvent,
  RecentSession,
  SessionDetectedEvent,
  SessionStatusEvent,
  StartSpec,
  StartResult,
  TabImagesEvent,
  UsageLimitEvent,
  TabCloseRequest,
  TabOpenRequest,
  TabRequestAnswer,
  TabStatusReport,
  TextReviewAnswer,
  TextReviewRequest,
  UpdateCheck,
  UpdateProgress,
  UpdateResult
} from '@shared/types'
import { IPC } from '../main/ipc'

const api = {
  pty: {
    start: (spec: StartSpec): Promise<StartResult> => ipcRenderer.invoke(IPC.ptyStart, spec),
    /** Settles once the process is gone: `true`, or `false` if it would not end. */
    kill: (tabId: string): Promise<boolean> => ipcRenderer.invoke(IPC.ptyKill, tabId),
    write: (tabId: string, data: string): void => ipcRenderer.send(IPC.ptyWrite, tabId, data),
    resize: (tabId: string, cols: number, rows: number): void =>
      ipcRenderer.send(IPC.ptyResize, tabId, cols, rows),
    onData: (cb: (e: PtyDataEvent) => void): void => {
      ipcRenderer.on(IPC.ptyData, (_e, payload: PtyDataEvent) => cb(payload))
    },
    onExit: (cb: (e: PtyExitEvent) => void): void => {
      ipcRenderer.on(IPC.ptyExit, (_e, payload: PtyExitEvent) => cb(payload))
    }
  },
  state: {
    load: (): Promise<PersistedState> => ipcRenderer.invoke(IPC.stateLoad),
    save: (state: PersistedState): Promise<void> => ipcRenderer.invoke(IPC.stateSave, state)
  },
  sessions: {
    recent: (): Promise<RecentSession[]> => ipcRenderer.invoke(IPC.sessionsRecent),
    resumable: (cwd: string, sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.sessionResumable, cwd, sessionId),
    /** What other sessions address a running one by; none while it does not run. */
    liveName: (sessionId: string): Promise<string | undefined> =>
      ipcRenderer.invoke(IPC.sessionLiveName, sessionId),
    newId: (): Promise<string> => ipcRenderer.invoke(IPC.newSessionId),
    onDetected: (cb: (e: SessionDetectedEvent) => void): void => {
      ipcRenderer.on(IPC.sessionDetected, (_e, payload: SessionDetectedEvent) => cb(payload))
    },
    /** A Claude tab's session has registered with Claude Code: it got past its startup questions. */
    onRegistered: (cb: (tabId: string) => void): void => {
      ipcRenderer.on(IPC.sessionRegistered, (_e, tabId: string) => cb(tabId))
    },
    /** What a Claude tab's session is doing, by Claude Code's registry. Sent on change. */
    onStatus: (cb: (e: SessionStatusEvent) => void): void => {
      ipcRenderer.on(IPC.sessionStatus, (_e, payload: SessionStatusEvent) => cb(payload))
    },
    onAgentActivity: (cb: (e: AgentActivityEvent) => void): void => {
      ipcRenderer.on(IPC.agentActivity, (_e, payload: AgentActivityEvent) => cb(payload))
    }
  },
  system: {
    homeDir: (): Promise<string> => ipcRenderer.invoke(IPC.homeDir),
    keymap: (): Promise<Record<string, string[]>> => ipcRenderer.invoke(IPC.keymapLoad),
    pickFolder: (startIn?: string): Promise<string | undefined> =>
      ipcRenderer.invoke(IPC.pickFolder, startIn),
    isGitRepo: (cwd: string): Promise<boolean> => ipcRenderer.invoke(IPC.isGitRepo, cwd),
    /**
     * Whether a session started in place there would share its working tree, and whether
     * `sessionId` was moved into a worktree already. Runs git.
     */
    checkoutState: (cwd: string, sessionId?: string): Promise<CheckoutState> =>
      ipcRenderer.invoke(IPC.checkoutState, cwd, sessionId),
    /**
     * Shows a tab's folder in Explorer: the worktree its conversation lives in, if any,
     * otherwise the folder its process runs in or would start in. False when none exists.
     */
    openTabFolder: (tabId: string, cwd: string, claudeSessionId?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC.openTabFolder, tabId, cwd, claudeSessionId),
    /** The absolute path each candidate names in a tab's folder, where one exists. */
    resolvePaths: (
      tabId: string,
      cwd: string,
      claudeSessionId: string | undefined,
      candidates: string[]
    ): Promise<(string | undefined)[]> =>
      ipcRenderer.invoke(IPC.resolvePaths, tabId, cwd, claudeSessionId, candidates),
    /** Opens a file or folder (a path or a file: URL) with its default application. */
    openPath: (target: string): Promise<boolean> => ipcRenderer.invoke(IPC.openPath, target),
    /** Directories this launch named — asked once while booting, then empty. */
    takePendingDirs: (): Promise<string[]> => ipcRenderer.invoke(IPC.takePendingDirs),
    /** A later launch — the Explorer entry — named a directory to open a tab in. */
    onOpenDirectory: (cb: (dir: string) => void): void => {
      ipcRenderer.on(IPC.openDirectory, (_e, dir: string) => cb(dir))
    },
    readClipboard: (): Promise<ClipboardPayload> => ipcRenderer.invoke(IPC.clipboardRead),
    /** Repaints the parts Electron draws itself: window controls and backdrop. */
    setAppearance: (appearance: Appearance): void =>
      ipcRenderer.send(IPC.setAppearance, appearance),
    /** A tab is waiting for input that the user has not looked at yet. */
    setAttention: (wanted: boolean): void => ipcRenderer.send(IPC.setAttention, wanted),
    writeClipboard: (text: string): Promise<void> =>
      ipcRenderer.invoke(IPC.clipboardWrite, text)
  },
  plan: {
    /** A plan Claude Code wants approved. Acknowledge it at once, answer it later. */
    onReview: (cb: (review: PlanReviewRequest) => void): void => {
      ipcRenderer.on(IPC.planReview, (_e, payload: PlanReviewRequest) => cb(payload))
    },
    /** The hook went away unanswered: Esc in the terminal, or Claude Code's timeout. */
    onClosed: (cb: (reviewId: string) => void): void => {
      ipcRenderer.on(IPC.planReviewClosed, (_e, reviewId: string) => cb(reviewId))
    },
    acknowledge: (reviewId: string): void => ipcRenderer.send(IPC.planAck, reviewId),
    answer: (reviewId: string, answer: PlanReviewAnswer): void =>
      ipcRenderer.send(IPC.planAnswer, reviewId, answer)
  },
  tabs: {
    /** A Claude session asked for a tab of its own. Answer it exactly once. */
    onOpen: (cb: (request: TabOpenRequest) => void): void => {
      ipcRenderer.on(IPC.tabsOpen, (_e, payload: TabOpenRequest) => cb(payload))
    },
    /** A Claude session asked to close a tab it opened. Answer it exactly once. */
    onClose: (cb: (request: TabCloseRequest) => void): void => {
      ipcRenderer.on(IPC.tabsClose, (_e, payload: TabCloseRequest) => cb(payload))
    },
    answer: (requestId: string, answer: TabRequestAnswer): void =>
      ipcRenderer.send(IPC.tabsAnswer, requestId, answer),
    /** What every tab is doing, for the aterm MCP server's tab tools. Sent on change. */
    reportState: (tabs: TabStatusReport[]): void => ipcRenderer.send(IPC.tabsState, tabs)
  },
  text: {
    /** A text a session wants approved before posting it. Acknowledge at once, answer later. */
    onReview: (cb: (review: TextReviewRequest) => void): void => {
      ipcRenderer.on(IPC.textReview, (_e, payload: TextReviewRequest) => cb(payload))
    },
    /** The call went away unanswered: Esc in the terminal, or the session ended. */
    onClosed: (cb: (reviewId: string) => void): void => {
      ipcRenderer.on(IPC.textReviewClosed, (_e, reviewId: string) => cb(reviewId))
    },
    acknowledge: (reviewId: string): void => ipcRenderer.send(IPC.textAck, reviewId),
    answer: (reviewId: string, answer: TextReviewAnswer): void =>
      ipcRenderer.send(IPC.textAnswer, reviewId, answer)
  },
  limits: {
    /** A tab's conversation ran into a usage limit, or is no longer held by one. */
    onLimit: (cb: (e: UsageLimitEvent) => void): void => {
      ipcRenderer.on(IPC.tabUsageLimit, (_e, payload: UsageLimitEvent) => cb(payload))
    }
  },
  images: {
    /** Images a tab's conversation has seen — pasted, or returned by a tool. */
    onImages: (cb: (e: TabImagesEvent) => void): void => {
      ipcRenderer.on(IPC.tabImages, (_e, payload: TabImagesEvent) => cb(payload))
    },
    /** Opens the file an image was read from in the default viewer, if it still exists. */
    open: (imageId: string): Promise<boolean> => ipcRenderer.invoke(IPC.imagesOpen, imageId)
  },
  update: {
    /** Newer releases on GitHub; `undefined` when GitHub could not be asked. */
    check: (): Promise<UpdateCheck | undefined> => ipcRenderer.invoke(IPC.updateCheck),
    /** Downloads and verifies the newest installer; progress arrives through `onProgress`. */
    download: (): Promise<UpdateResult> => ipcRenderer.invoke(IPC.updateDownload),
    /** Runs the verified installer and quits aterm, which comes back updated. */
    install: (): Promise<UpdateResult> => ipcRenderer.invoke(IPC.updateInstall),
    onProgress: (cb: (p: UpdateProgress) => void): void => {
      ipcRenderer.on(IPC.updateProgress, (_e, payload: UpdateProgress) => cb(payload))
    }
  }
}

export type AtermApi = typeof api

contextBridge.exposeInMainWorld('aterm', api)
