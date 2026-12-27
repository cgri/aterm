import { EventEmitter } from 'node:events'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { UsageLimitEvent } from '@shared/types'
import { parseJson } from '../util/json'
import { projectsDir } from './paths'
import { locate, scanLines } from './transcriptFiles'

interface Followed {
  conversationId: string
  file?: string
  /** Everything before this has been read; it is always the start of a line. */
  offset: number
  /** When the limit the conversation is held by resets, in ms; unset when it is not held. */
  resetsAt?: number
  /** Whether the renderer has been told the current `resetsAt`. */
  sent: boolean
}

interface AssistantLine {
  type?: string
  isSidechain?: boolean
  apiError?: string
  apiErrorParams?: { rate_limit_info?: { resetsAt?: unknown } }
  quotaLimits?: { resetsAt?: unknown }
  message?: { model?: string }
}

/**
 * Which running tabs' conversations are held by a usage limit, and until when.
 *
 * When a turn runs into the limit, Claude Code writes a synthetic assistant line with
 * `apiError: "usage_limit_reached"` and the reset time as Unix seconds in
 * `apiErrorParams.rate_limit_info.resetsAt`. Once the limit resets it is meant to go
 * on by itself, with a meta user line saying so, but it does not always — measured in
 * 2.1.358, where one limit was continued at once and the next sat idle for three
 * hours. Any real assistant line after the limit line means the conversation went on,
 * by itself or because the user typed something, and the limit no longer holds.
 *
 * Only what is written while a tab is followed counts, never its history: a limit
 * found in a transcript the tab was restored with is from a process long gone, and
 * whether to take that work up again is the user's call.
 */
export class UsageLimits extends EventEmitter {
  private readonly tabs = new Map<string, Followed>()

  /** The conversation each running tab is in, after every change; as `TranscriptImages.follow`. */
  follow(conversations: Map<string, string>): void {
    for (const [tabId, followed] of this.tabs) {
      if (conversations.get(tabId) === followed.conversationId) continue
      this.tabs.delete(tabId)
      if (followed.resetsAt !== undefined) this.emitLimit({ tabId })
    }
    for (const [tabId, conversationId] of conversations) {
      if (this.tabs.has(tabId)) continue
      const file = locate(conversationId)
      this.tabs.set(tabId, { conversationId, file, offset: file ? endOf(file) : 0, sent: true })
    }
    for (const [tabId, followed] of this.tabs) {
      if (followed.sent) continue
      followed.sent = true
      this.emitLimit({ tabId, resetsAt: followed.resetsAt })
    }
  }

  /** A reloaded renderer has lost what it was told; the next `follow` tells it again. */
  forgetAll(): void {
    for (const followed of this.tabs.values()) followed.sent = followed.resetsAt === undefined
  }

  /** A transcript under ~/.claude/projects was written to; `rel` is relative to it. */
  changed(rel: string): void {
    const conversationId = basename(rel, '.jsonl')
    for (const [tabId, followed] of this.tabs) {
      if (followed.conversationId !== conversationId) continue
      // A fresh conversation has no file until its first prompt, and nothing to skip.
      followed.file ??= join(projectsDir(), rel)
      const before = followed.resetsAt
      this.read(followed)
      if (followed.resetsAt !== before) this.emitLimit({ tabId, resetsAt: followed.resetsAt })
    }
  }

  private read(followed: Followed): void {
    const file = followed.file
    if (!file) return
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const size = fstatSync(fd).size
      if (size < followed.offset) followed.offset = 0
      followed.offset = scanLines(fd, followed.offset, size, (line) => {
        // Cheap tests first: a line can be megabytes long, and only the model's count.
        if (!line.includes('"type":"assistant"') || !line.includes('"isSidechain":false')) return
        const entry = parseJson<AssistantLine>(line.toString('utf8'))
        if (entry?.type !== 'assistant' || entry.isSidechain) return
        if (entry.apiError === 'usage_limit_reached') {
          const resetsAt = entry.apiErrorParams?.rate_limit_info?.resetsAt ?? entry.quotaLimits?.resetsAt
          if (typeof resetsAt === 'number') followed.resetsAt = resetsAt * 1000
        } else if (entry.message?.model !== '<synthetic>') {
          // Other synthetic lines are errors too — a lost connection — and answer nothing.
          followed.resetsAt = undefined
        }
      })
    } catch {
      // A file being rotated or removed — the next change event tries again.
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  private emitLimit(event: UsageLimitEvent): void {
    this.emit('limit', event)
  }
}

/**
 * Where reading starts for a tab that begins to be followed: the start of the first
 * line not yet complete, so a line being written right now is read whole.
 */
function endOf(file: string): number {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const tail = Buffer.allocUnsafe(Math.min(size, 64 * 1024))
    const n = readSync(fd, tail, 0, tail.length, size - tail.length)
    const nl = tail.subarray(0, n).lastIndexOf(10)
    // No line break in the tail: a line longer than that is still being written.
    return nl < 0 ? size : size - n + nl + 1
  } catch {
    return 0
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
