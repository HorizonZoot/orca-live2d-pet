import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export interface ShellPaths {
  pocRoot: string
  webDir: string
  stateFile: string
}

/**
 * Manages the lifecycle of the native Win32/WebView2 Live2D overlay process.
 */
export class ShellProcessManager {
  private child: ChildProcess | null = null
  private readonly releaseExe: string
  private readonly debugExe: string
  private readonly webDir: string
  private readonly stateFile: string
  private readonly log: (message: string) => void

  constructor(paths: ShellPaths, logger: (message: string) => void) {
    this.releaseExe = join(paths.pocRoot, 'shell', 'target', 'release', 'orca-live2d-pet-shell.exe')
    this.debugExe = join(paths.pocRoot, 'shell', 'target', 'debug', 'orca-live2d-pet-shell.exe')
    this.webDir = paths.webDir
    this.stateFile = paths.stateFile
    this.log = logger
  }

  private resolveShellExecutable(): string | null {
    if (existsSync(this.releaseExe)) return this.releaseExe
    if (existsSync(this.debugExe)) return this.debugExe
    return null
  }

  private static resolveOrcaDataDir(): string {
    if (process.env.APPDATA) return join(process.env.APPDATA, 'orca')
    const home = process.env.USERPROFILE || process.env.HOME || ''
    return home ? join(home, 'AppData', 'Roaming', 'orca') : ''
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null)
  }

  start(onUnexpectedExit: () => void): boolean {
    if (this.isRunning()) return true
    const shellExe = this.resolveShellExecutable()
    if (!shellExe) {
      this.log(`shell exe not built yet: ${this.releaseExe}`)
      return false
    }

    const args = [
      '--web-dir',
      this.webDir,
      '--state-file',
      this.stateFile,
      '--parent-pid',
      String(process.pid)
    ]
    const orcaDataDir = ShellProcessManager.resolveOrcaDataDir()
    if (orcaDataDir) {
      args.push('--orca-data-dir', orcaDataDir)
    }

    const proc = spawn(shellExe, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: false
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim()
      if (line) this.log(line)
    })
    proc.on('exit', (code) => {
      this.log(`shell exited with code ${String(code)}`)
      if (this.child === proc) {
        this.child = null
        onUnexpectedExit()
      }
    })
    proc.unref()
    this.child = proc
    return true
  }

  stop(): void {
    if (!this.child) return
    const proc = this.child
    this.child = null
    try {
      proc.stderr?.removeAllListeners()
      proc.stderr?.destroy()
    } catch {
      // Ignore stream teardown errors.
    }
    try {
      proc.kill()
    } catch {
      // Process may already have exited.
    }
  }
}
