import { EventEmitter } from 'node:events'
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { nativeImage } from 'electron'
import type { TabImagesEvent, TranscriptImage } from '@shared/types'
import { parseJson } from '../util/json'
import { projectsDir } from './paths'

/** The scheme the renderer loads an image from; the host is always `img`. */
export const IMAGE_SCHEME = 'aterm-image'

/**
 * How far back a transcript is searched when a tab starts following it. Transcripts
 * reach hundreds of megabytes — every image is in them twice, as base64 — and the
 * panel is about what happened lately, not about the whole history.
 */
const HISTORY_BYTES = 32 * 1024 * 1024

/** Read in pieces, so a large transcript never sits in memory as one string. */
const CHUNK_BYTES = 4 * 1024 * 1024

/** Per tab. The oldest are forgotten first; the panel never shows more than this. */
const MAX_IMAGES = 200

/**
 * The longer side of a thumbnail, in pixels: the strip's widest entry at a device pixel
 * ratio of 2. The strip used to show the images themselves, and a long session's 150
 * screenshots came to 40 MB of PNG that had to be decoded again each time its tab came
 * to the front.
 */
const THUMB_PX = 240

/** Where an image's base64 lives: one transcript line, and the block inside it. */
interface ImageRef {
  file: string
  offset: number
  length: number
  /** Index into `message.content`, then into a tool result's own `content`. */
  block: number[]
}

interface Followed {
  conversationId: string
  file?: string
  /** Everything before this has been read; it is always the start of a line. */
  offset: number
  /** tool_use id → what the tool was asked for, so a result can say what it shows. */
  toolUses: Map<string, { name: string; path?: string }>
  /** What the panel has, oldest first, with the transcript line each came from. */
  images: { image: TranscriptImage; uuid?: string }[]
}

interface ContentBlock {
  type?: string
  tool_use_id?: string
  content?: unknown
  source?: { type?: string; data?: string; media_type?: string }
}

interface TranscriptLine {
  type?: string
  subtype?: string
  uuid?: string
  isSidechain?: boolean
  compactMetadata?: { preservedMessages?: { uuids?: unknown } }
  message?: { content?: unknown }
  toolUseResult?: { file?: { dimensions?: { displayWidth?: number; displayHeight?: number } } }
}

/**
 * The images a tab's conversation has seen: what the user pasted and what a tool
 * returned — the Read tool on an image file, a screenshot from an MCP server.
 *
 * Claude Code shows none of them in the terminal, but every one is in the transcript
 * as a base64 block. Only where it is gets remembered here — file, line offset and
 * block — and `serve` reads it back when the renderer asks, so nothing of the image
 * itself is held in memory or sent over IPC. That also keeps an image on show after
 * the file it was read from has been changed or deleted.
 *
 * Images a tool *wrote* are not in the transcript and cannot be shown; Claude Code's
 * Write tool takes text only, and anything else comes out of a Bash command that
 * nobody here can see into.
 *
 * A compaction is where images go. Claude Code writes a `compact_boundary` line, and
 * from there on the conversation holds only the summary and the messages that line
 * lists as preserved, so the images from anywhere else are no longer anything Claude
 * can see. The panel shows what the conversation holds, and drops them too.
 */
export class TranscriptImages extends EventEmitter {
  private readonly tabs = new Map<string, Followed>()
  private readonly images = new Map<string, StoredImage>()
  /** Thumbnails are made one at a time; see `makeThumb`. */
  private thumbQueue: Promise<unknown> = Promise.resolve()
  private nextId = 1

  /**
   * The conversation each running tab is in, after every change. A tab whose
   * conversation moved on (`/clear`, `/resume`) starts over with the new one.
   */
  follow(conversations: Map<string, string>): void {
    for (const [tabId, followed] of this.tabs) {
      if (conversations.get(tabId) !== followed.conversationId) this.drop(tabId)
    }
    for (const [tabId, conversationId] of conversations) {
      if (this.tabs.has(tabId)) continue
      const followed: Followed = { conversationId, offset: 0, toolUses: new Map(), images: [] }
      this.tabs.set(tabId, followed)
      followed.file = locate(conversationId)
      if (followed.file) this.read(followed, true)
      this.emitImages({ tabId, reset: true, images: followed.images.map((e) => e.image) })
    }
  }

  /**
   * Starts every tab over: a reloaded renderer has lost what it was sent, and the next
   * `follow` sends each tab its images again.
   */
  forgetAll(): void {
    for (const tabId of [...this.tabs.keys()]) this.drop(tabId)
  }

  /** A transcript under ~/.claude/projects was written to; `rel` is relative to it. */
  changed(rel: string): void {
    const conversationId = basename(rel, '.jsonl')
    for (const [tabId, followed] of this.tabs) {
      if (followed.conversationId !== conversationId) continue
      // A fresh conversation has no file until its first prompt.
      followed.file ??= join(projectsDir(), rel)
      const { added, compacted } = this.read(followed, false)
      if (compacted) this.emitImages({ tabId, reset: true, images: followed.images.map((e) => e.image) })
      else if (added.length > 0) this.emitImages({ tabId, reset: false, images: added })
    }
  }

  /** The file a tool result was read from, if it named one and it still exists. */
  pathOf(imageId: string): string | undefined {
    const path = this.images.get(imageId)?.path
    return path && existsSync(path) ? path : undefined
  }

  /**
   * Answers `aterm-image://img/<id>` with the image's own bytes, and
   * `aterm-image://thumb/<id>` with a small copy, made once and kept. An image that
   * needs no thumbnail, or one `nativeImage` cannot decode (WebP, GIF), is served as it
   * is — read again each time rather than kept, since it may be large.
   */
  async serve(url: string): Promise<Response> {
    const { host, pathname } = new URL(url)
    const id = pathname.replace(/^\//, '')
    const ref = this.images.get(id)
    if (!ref) return new Response(null, { status: 404 })
    let image: Thumb | undefined
    if (host === 'thumb') {
      if (ref.thumb === undefined) await this.makeThumb(id, ref)
      image = ref.thumb === 'original' ? await readImage(ref) : ref.thumb
    } else {
      image = await readImage(ref)
    }
    if (!image) return new Response(null, { status: 404 })
    return new Response(new Uint8Array(image.data), {
      headers: { 'content-type': image.mediaType, 'cache-control': 'max-age=31536000' }
    })
  }

  /**
   * Makes `ref.thumb`, once, behind every thumbnail asked for before it. Decoding and
   * scaling a screenshot holds the main process for some 30 ms, and a strip asks for
   * all of its images at once: run side by side they stalled every tab's terminal for
   * seconds, one after another with a turn of the event loop between them they do not.
   * Nothing is kept when it fails, so the next request tries again.
   */
  private makeThumb(id: string, ref: StoredImage): Promise<void> {
    ref.thumbing ??= this.thumbQueue
      .then(async () => {
        // Dropped while it waited — a compaction, or the tab moved on.
        if (!this.images.has(id)) return
        await new Promise((resolve) => setImmediate(resolve))
        const full = await readImage(ref)
        if (full) ref.thumb = thumbnail(full)
      })
      .catch(() => undefined)
      .finally(() => {
        ref.thumbing = undefined
      })
    this.thumbQueue = ref.thumbing
    return ref.thumbing
  }

  private drop(tabId: string): void {
    const followed = this.tabs.get(tabId)
    if (!followed) return
    for (const { image } of followed.images) this.images.delete(image.id)
    this.tabs.delete(tabId)
  }

  /**
   * Reads what was appended since the last time; `history` limits a first read to the
   * tail. `compacted` says that a compaction took images away, so `followed.images`
   * replaces what the panel had and `added` is moot.
   */
  private read(followed: Followed, history: boolean): { added: TranscriptImage[]; compacted: boolean } {
    const file = followed.file
    let added: TranscriptImage[] = []
    let compacted = false
    if (!file) return { added, compacted }
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const size = fstatSync(fd).size
      if (size < followed.offset) followed.offset = 0
      let from = followed.offset
      // Starting mid-file lands inside a line; the first one is skipped as cut.
      const skipFirst = history && size - from > HISTORY_BYTES
      if (skipFirst) from = size - HISTORY_BYTES
      let first = skipFirst
      followed.offset = scanLines(fd, from, size, (line, offset) => {
        if (first) {
          first = false
          return
        }
        if (line.includes('"compact_boundary"') && this.compact(followed, line)) {
          compacted = true
          added = []
          return
        }
        added.push(...this.inspect(followed, file, line, offset))
      })
    } catch {
      // A file being rotated or removed — the next change event tries again.
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    return { added, compacted }
  }

  /**
   * A compaction: keeps the images of the messages it preserved and forgets the rest.
   * false when the line was not one, or nothing was dropped.
   */
  private compact(followed: Followed, line: Buffer): boolean {
    const entry = parseJson<TranscriptLine>(line.toString('utf8'))
    if (entry?.type !== 'system' || entry.subtype !== 'compact_boundary' || entry.isSidechain) return false
    const uuids = entry.compactMetadata?.preservedMessages?.uuids
    const preserved = new Set(Array.isArray(uuids) ? uuids : [])
    const kept = followed.images.filter((e) => e.uuid !== undefined && preserved.has(e.uuid))
    if (kept.length === followed.images.length) return false
    for (const e of followed.images) if (!kept.includes(e)) this.images.delete(e.image.id)
    followed.images = kept
    // A tool call from before the compaction is never answered after it.
    followed.toolUses.clear()
    return true
  }

  private inspect(followed: Followed, file: string, line: Buffer, offset: number): TranscriptImage[] {
    // Cheap tests first: most lines are neither, and a line can be megabytes long.
    if (line.includes('"tool_use"')) rememberToolUses(followed, line)
    if (!line.includes('"type":"image"')) return []

    const entry = parseJson<TranscriptLine>(line.toString('utf8'))
    if (entry?.type !== 'user' || entry.isSidechain || !Array.isArray(entry.message?.content)) return []
    const dimensions = entry.toolUseResult?.file?.dimensions

    const found: TranscriptImage[] = []
    const add = (block: number[], label: string, source: TranscriptImage['source'], path?: string): void => {
      const id = String(this.nextId++)
      this.images.set(id, { file, offset, length: line.length, block, path })
      const image: TranscriptImage = {
        id,
        url: `${IMAGE_SCHEME}://img/${id}`,
        thumbUrl: `${IMAGE_SCHEME}://thumb/${id}`,
        label,
        source,
        hasFile: Boolean(path),
        width: dimensions?.displayWidth,
        height: dimensions?.displayHeight
      }
      followed.images.push({ image, uuid: entry.uuid })
      found.push(image)
    }

    ;(entry.message.content as ContentBlock[]).forEach((block, i) => {
      if (isImage(block)) add([i], 'Pasted image', 'user')
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) return
      const use = block.tool_use_id ? followed.toolUses.get(block.tool_use_id) : undefined
      if (block.tool_use_id) followed.toolUses.delete(block.tool_use_id)
      ;(block.content as ContentBlock[]).forEach((inner, j) => {
        if (isImage(inner)) add([i, j], use?.path ?? use?.name ?? 'Tool result', 'tool', use?.path)
      })
    })

    while (followed.images.length > MAX_IMAGES) {
      const oldest = followed.images.shift()
      if (oldest) this.images.delete(oldest.image.id)
    }
    return found
  }

  private emitImages(event: TabImagesEvent): void {
    this.emit('images', event)
  }
}

function isImage(block: ContentBlock): boolean {
  return block?.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string'
}

/** An assistant line's tool calls, by id — what a later tool result answers. */
function rememberToolUses(followed: Followed, line: Buffer): void {
  const entry = parseJson<{ type?: string; message?: { content?: unknown } }>(line.toString('utf8'))
  if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) return
  for (const block of entry.message.content as { type?: string; id?: string; name?: string; input?: { file_path?: unknown } }[]) {
    if (block?.type !== 'tool_use' || !block.id || !block.name) continue
    const path = typeof block.input?.file_path === 'string' ? block.input.file_path : undefined
    followed.toolUses.set(block.id, { name: block.name, path })
  }
}

/**
 * Hands every complete line in `[from, to)` to `onLine` with its offset, and returns
 * where the first incomplete one starts — the last line may still be half-written.
 */
function scanLines(fd: number, from: number, to: number, onLine: (line: Buffer, offset: number) => void): number {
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

interface Thumb {
  data: Buffer
  mediaType: string
}

interface StoredImage extends ImageRef {
  path?: string
  /** The strip's copy once made; `original` when the image itself serves. */
  thumb?: Thumb | 'original'
  thumbing?: Promise<void>
}

/** Read without blocking: the strip asks for dozens at once, each from a line of a megabyte. */
async function readImage(ref: ImageRef): Promise<Thumb | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(ref.file, 'r')
    const buffer = Buffer.allocUnsafe(ref.length)
    await handle.read(buffer, 0, ref.length, ref.offset)
    const entry = parseJson<TranscriptLine>(buffer.toString('utf8'))
    let block = (entry?.message?.content as ContentBlock[] | undefined)?.[ref.block[0]]
    if (ref.block.length > 1) block = (block?.content as ContentBlock[] | undefined)?.[ref.block[1]]
    if (!block || !isImage(block)) return undefined
    return {
      data: Buffer.from(block.source!.data!, 'base64'),
      mediaType: block.source!.media_type ?? 'image/png'
    }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * The image scaled to fit `THUMB_PX`, or `original` when it is already that small or
 * `nativeImage` cannot read it. JPEG unless the image is transparent anywhere, which
 * JPEG would turn black.
 */
function thumbnail(full: Thumb): Thumb | 'original' {
  const image = nativeImage.createFromBuffer(full.data)
  const { width, height } = image.getSize()
  if (image.isEmpty() || Math.max(width, height) <= THUMB_PX) return 'original'
  const scale = THUMB_PX / Math.max(width, height)
  const small = image.resize({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    quality: 'good'
  })
  const bitmap = small.toBitmap()
  let opaque = true
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] !== 255) {
      opaque = false
      break
    }
  }
  return opaque
    ? { data: small.toJPEG(85), mediaType: 'image/jpeg' }
    : { data: small.toPNG(), mediaType: 'image/png' }
}

/**
 * The transcript of a conversation, wherever Claude Code filed it — under the tab's
 * directory, under one of its worktrees, or under wherever a `/resume` came from.
 * One listing of the projects directory; nothing below it is read.
 */
function locate(conversationId: string): string | undefined {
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
