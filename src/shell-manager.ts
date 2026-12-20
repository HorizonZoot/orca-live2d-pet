import { spawn, type ChildProcess } from 'node:child_process'
import { RuntimeBootstrapManager } from './bootstrap-manager'

export interface ShellLaunchOptions {
  webDir: string
  modelsDir: string
  customModelDir: string
  stateFile: string
}

/**
 * Manages the lifecycle of the native Win32/WebView2 Live2D overlay process.
 */
export class ShellProcessManager {
  private child: ChildProcess | null = null
  private readonly bootstrap: RuntimeBootstrapManager
  private readonly log: (message: string) => void

  constructor(bootstrap: RuntimeBootstrapManager, logger: (message: string) => void) {
    this.bootstrap = bootstrap
    this.log = logger
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null)
  }

  start(opts: ShellLaunchOptions, onUnexpectedExit: () => void): boolean {
    if (this.isRunning()) return true
    const shellExe = this.bootstrap.resolveShellExecutable()
    if (!shellExe) {
      this.log('native shell executable not installed yet; awaiting one-click bootstrap')
      return false
    }

    const args = [
      '--web-dir',
      opts.webDir,
      '--models-dir',
      opts.modelsDir,
      '--state-file',
      opts.stateFile,
      '--parent-pid',
      String(process.pid)
    ]
    if (opts.customModelDir) {
      args.push('--custom-model-dir', opts.customModelDir)
    }
    const orcaDataDir = RuntimeBootstrapManager.resolveOrcaAppDataDir()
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
      proc.removeAllListeners()
      proc.kill()
    } catch {
      // Ignore already exited child errors.
    }
  }
}
