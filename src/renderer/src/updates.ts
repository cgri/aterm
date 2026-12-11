import type { UpdateCheck } from '@shared/types'
import { UpdateDialog, type UpdatePhase } from './UpdateDialog'
import { icon } from './icons'

/**
 * A check asks GitHub's website which version is the newest and goes to the rate-limited
 * API only when that changed (`checkForUpdates` in main), so it can run often. A timer
 * stands still while the machine sleeps, so coming back to the window checks too, once
 * the last check is that old.
 */
const CHECK_INTERVAL_MS = 10 * 60 * 1000

/** How long every tab has to have stopped working before a scheduled install runs. */
const QUIET_MS = 1000
const QUIET_POLL_MS = 200

export interface UpdatesOptions {
  /**
   * Installing quits aterm, which ends every running tab — the caller knows which. Shown
   * in the dialog instead of asked once more: the button that installs is the question.
   */
  describeRunning: () => string
  /** Whether any tab is working right now — the same as its breathing in the tab bar. */
  anyWorking: () => boolean
  /** Called after the dialog is gone, so the caller can take the focus back. */
  onClosed: () => void
}

/**
 * Looks for newer releases, and owns the tab-bar button and the dialog that come with
 * one. The button stays hidden until a check finds something; a check that could not
 * reach GitHub changes nothing, so a flaky connection does not make it come and go.
 */
export class Updates {
  readonly button: HTMLButtonElement
  private readonly dialog: UpdateDialog
  private check?: UpdateCheck
  private phase: UpdatePhase = { kind: 'available' }
  /** When the last check was started, for the one a returning window makes. */
  private checkedAt = 0
  /** The poll behind a scheduled install, while one is pending. */
  private quietTimer?: number

  constructor(private readonly options: UpdatesOptions) {
    this.button = document.createElement('button')
    this.button.id = 'update-button'
    this.button.appendChild(icon('update'))
    this.button.hidden = true
    this.button.addEventListener('click', () => this.openDialog())

    this.dialog = new UpdateDialog(
      () => void this.act(),
      () => this.schedule(),
      options.describeRunning,
      () => {
        // Waiting is only safe behind the dialog: with it gone the user types into a
        // terminal again, and aterm would vanish mid-keystroke.
        if (this.phase.kind === 'scheduled') {
          this.stopWaiting()
          this.setPhase({ kind: 'ready' })
        }
        options.onClosed()
      }
    )

    window.aterm.update.onProgress(({ received, total }) => {
      if (this.phase.kind !== 'downloading' || !total) return
      const percent = Math.min(100, Math.floor((received / total) * 100))
      if (percent !== this.phase.percent) this.setPhase({ kind: 'downloading', percent })
    })
  }

  start(): void {
    void this.refresh()
    window.setInterval(() => void this.refresh(), CHECK_INTERVAL_MS)
    window.addEventListener('focus', () => {
      if (Date.now() - this.checkedAt >= CHECK_INTERVAL_MS) void this.refresh()
    })
  }

  isOpen(): boolean {
    return this.dialog.isOpen()
  }

  private async refresh(): Promise<void> {
    // Once a download has started, the version it is for is the one on offer.
    if (this.phase.kind !== 'available' && this.phase.kind !== 'failed') return
    this.checkedAt = Date.now()
    const check = await window.aterm.update.check()
    if (!check) return
    this.check = check.releases.length > 0 ? check : undefined
    this.setPhase({ kind: 'available' })
  }

  private openDialog(): void {
    if (this.check) this.dialog.show(this.check, this.phase)
  }

  /** The dialog's primary button. */
  private async act(): Promise<void> {
    const check = this.check
    if (!check) return
    const newest = check.releases[0]

    if (check.mode !== 'installer') {
      // Handed to the browser by the main process's window-open handler.
      window.open(newest.url)
      return
    }

    if (this.phase.kind === 'available' || this.phase.kind === 'failed') {
      this.setPhase({ kind: 'downloading', percent: 0 })
      const result = await window.aterm.update.download()
      this.setPhase(result.ok ? { kind: 'ready' } : { kind: 'failed', error: result.error ?? 'Download failed.' })
      return
    }

    if (this.phase.kind === 'ready' || this.phase.kind === 'scheduled') {
      this.dialog.close()
      await this.install()
    }
  }

  private async install(): Promise<void> {
    this.stopWaiting()
    const result = await window.aterm.update.install()
    // On success aterm is quitting; there is nothing left to show.
    if (result.ok) return
    this.setPhase({ kind: 'failed', error: result.error ?? 'The installer did not start.' })
    this.openDialog()
  }

  /**
   * The dialog's second button: install once every tab has stopped working for
   * `QUIET_MS`. A tab that waits for the user counts as quiet — it is ended like any
   * other and started again by the new version. The dialog stays open while it waits,
   * and closing it (Cancel) stops the wait, so nobody is typing when aterm goes.
   */
  private schedule(): void {
    if (this.phase.kind !== 'ready') return

    this.setPhase({ kind: 'scheduled' })
    let quietSince = Date.now()
    this.quietTimer = window.setInterval(() => {
      if (this.options.anyWorking()) quietSince = Date.now()
      else if (Date.now() - quietSince >= QUIET_MS) void this.install()
    }, QUIET_POLL_MS)
  }

  private stopWaiting(): void {
    if (this.quietTimer === undefined) return
    window.clearInterval(this.quietTimer)
    this.quietTimer = undefined
  }

  private setPhase(phase: UpdatePhase): void {
    this.phase = phase
    this.dialog.setPhase(phase)

    const check = this.check
    this.button.hidden = !check
    if (!check) return
    const version = check.releases[0].version
    this.button.dataset.state = phase.kind
    this.button.title =
      phase.kind === 'downloading'
        ? `Downloading aterm ${version}… ${phase.percent}%`
        : phase.kind === 'ready'
          ? `aterm ${version} is ready to install`
          : phase.kind === 'failed'
            ? `Updating to aterm ${version} failed — click for details`
            : `aterm ${version} is available — click to see what's new`
  }
}
