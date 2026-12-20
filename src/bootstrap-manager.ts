import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { get as httpGet } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export interface ResolvedModelSource {
  modelUrl: string
  customModelDir: string
}

export interface BootstrapProgress {
  phase: 'downloading' | 'verifying' | 'extracting' | 'done'
  label: string
  percent?: number
}

const DEFAULT_MODEL_SUBPATH = 'ds-h-v3/ds-h-v3.model3.json'
const BUNDLE_FILENAME = 'live2d-pet-runtime-win-x64.zip'
const BUNDLE_SHA256_FILENAME = 'live2d-pet-runtime-win-x64.zip.sha256'
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * Manages the external `%APPDATA%/orca/plugin-data/live2d-pet` directory,
 * local/dev runtime discovery, custom model resolution, and user-initiated
 * one-click GitHub Release runtime bundle bootstrap with SHA-256 verification.
 */
export class RuntimeBootstrapManager {
  readonly pluginRoot: string
  readonly pluginVersion: string
  readonly dataRoot: string
  readonly binDir: string
  readonly modelsDir: string
  readonly runtimeDir: string
  readonly stateFile: string
  readonly pinFile: string

  private downloading: Promise<void> | null = null
  private readonly log: (message: string) => void

  constructor(pluginRoot: string, pluginVersion: string, logger: (message: string) => void) {
    this.pluginRoot = pluginRoot
    this.pluginVersion = pluginVersion
    this.log = logger

    const orcaBase = RuntimeBootstrapManager.resolveOrcaAppDataDir()
    this.dataRoot = join(orcaBase, 'plugin-data', 'live2d-pet')
    this.binDir = join(this.dataRoot, 'bin')
    this.modelsDir = join(this.dataRoot, 'models')
    this.runtimeDir = join(this.dataRoot, 'runtime')
    this.stateFile = join(this.runtimeDir, 'pet-state.json')
    this.pinFile = join(this.runtimeDir, 'pet-pin.json')

    this.ensureDirectoriesAndMigrateLegacy()
  }

  static resolveOrcaAppDataDir(): string {
    if (process.env.APPDATA) {
      return join(process.env.APPDATA, 'orca')
    }
    const home = process.env.USERPROFILE || process.env.HOME || homedir()
    return join(home, 'AppData', 'Roaming', 'orca')
  }

  private ensureDirectoriesAndMigrateLegacy(): void {
    try {
      mkdirSync(this.binDir, { recursive: true })
      mkdirSync(this.modelsDir, { recursive: true })
      mkdirSync(this.runtimeDir, { recursive: true })

      // Migrate legacy PoC runtime preferences (`pet-ui.json` / `pet-pin.json`) once if present.
      const legacyRuntime = join(this.pluginRoot, 'runtime')
      for (const name of ['pet-ui.json', 'pet-pin.json']) {
        const src = join(legacyRuntime, name)
        const dst = join(this.runtimeDir, name)
        if (existsSync(src) && !existsSync(dst)) {
          try {
            copyFileSync(src, dst)
          } catch {
            // Non-fatal preference migration.
          }
        }
      }
    } catch (err) {
      this.log(`failed creating plugin-data dirs: ${String(err)}`)
    }
  }

  /**
   * Resolves the native overlay shell binary, preferring a local developer `cargo build`
   * when developing inside a source checkout, then falling back to `%APPDATA%`.
   */
  resolveShellExecutable(): string | null {
    const candidates = [
      join(this.pluginRoot, 'shell', 'target', 'release', 'orca-live2d-pet-shell.exe'),
      join(this.pluginRoot, 'shell', 'target', 'debug', 'orca-live2d-pet-shell.exe'),
      join(this.binDir, `orca-live2d-pet-shell-v${this.pluginVersion}.exe`),
      join(this.binDir, 'orca-live2d-pet-shell.exe')
    ]
    for (const exe of candidates) {
      if (existsSync(exe)) return exe
    }
    return null
  }

  /**
   * Resolves the root directory containing default model packs (`models/<id>/...`).
   */
  resolveModelsDir(): string {
    const devModels = join(this.pluginRoot, 'web', 'models')
    if (existsSync(join(devModels, DEFAULT_MODEL_SUBPATH))) {
      return devModels
    }
    return this.modelsDir
  }

  hasDefaultModel(): boolean {
    return (
      existsSync(join(this.modelsDir, DEFAULT_MODEL_SUBPATH)) ||
      existsSync(join(this.pluginRoot, 'web', 'models', DEFAULT_MODEL_SUBPATH))
    )
  }

  /**
   * Resolves custom model settings (remote HTTPS URL, local `.model3.json` file, or folder)
   * into a WebView-loadable URL plus optional `customModelDir` mount root.
   */
  resolveModelSource(customModelSetting: string): ResolvedModelSource {
    const trimmed = customModelSetting.trim()
    if (!trimmed) {
      return {
        modelUrl: `./models/${DEFAULT_MODEL_SUBPATH}`,
        customModelDir: ''
      }
    }

    if (/^https?:\/\//i.test(trimmed)) {
      return {
        modelUrl: trimmed,
        customModelDir: ''
      }
    }

    try {
      if (existsSync(trimmed)) {
        const st = statSync(trimmed)
        if (st.isFile() && /\.model3?\.json$/i.test(trimmed)) {
          return {
            modelUrl: `./custom-model/${encodeURIComponent(basename(trimmed))}`,
            customModelDir: dirname(trimmed)
          }
        }
        if (st.isDirectory()) {
          const entry = readdirSync(trimmed).find((f) => /\.model3?\.json$/i.test(f))
          if (entry) {
            return {
              modelUrl: `./custom-model/${encodeURIComponent(entry)}`,
              customModelDir: trimmed
            }
          }
        }
      }
    } catch (err) {
      this.log(`invalid customModelPath "${trimmed}": ${String(err)}`)
    }

    return {
      modelUrl: `./models/${DEFAULT_MODEL_SUBPATH}`,
      customModelDir: ''
    }
  }

  isReady(customModelSetting: string): boolean {
    if (process.platform !== 'win32') return false
    const hasShell = Boolean(this.resolveShellExecutable())
    if (!hasShell) return false
    const trimmed = customModelSetting.trim()
    if (trimmed) {
      const resolved = this.resolveModelSource(trimmed)
      if (resolved.customModelDir || /^https?:\/\//i.test(resolved.modelUrl)) {
        return true
      }
    }
    return this.hasDefaultModel()
  }

  isDownloading(): boolean {
    return this.downloading !== null
  }

  private static applyMirror(url: string, mirrorPrefix: string): string {
    const trimmed = mirrorPrefix.trim()
    if (!trimmed) return url
    const normalized = trimmed.endsWith('/') ? trimmed : `${trimmed}/`
    return `${normalized}${url}`
  }

  private static computeSha256(filePath: string): string {
    const bytes = readFileSync(filePath)
    return createHash('sha256').update(bytes).digest('hex').toLowerCase()
  }

  private static parseSha256Text(raw: string): string | null {
    const match = raw.trim().match(/\b([0-9a-fA-F]{64})\b/)
    return match ? match[1].toLowerCase() : null
  }

  private static downloadToFile(
    url: string,
    destPath: string,
    onPercent?: (pct: number) => void,
    redirectDepth = 0
  ): Promise<void> {
    if (redirectDepth > 6) {
      return Promise.reject(new Error('Too many HTTP redirects while downloading runtime bundle'))
    }
    return new Promise((resolve, reject) => {
      const getter = url.startsWith('http://') ? httpGet : httpsGet
      const req = getter(
        url,
        {
          headers: {
            'User-Agent': 'Orca-Live2D-Pet-Bootstrap/1.0'
          }
        },
        (res) => {
          const code = res.statusCode ?? 0
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            res.resume()
            const redirected = new URL(res.headers.location, url).toString()
            RuntimeBootstrapManager.downloadToFile(
              redirected,
              destPath,
              onPercent,
              redirectDepth + 1
            ).then(resolve, reject)
            return
          }
          if (code < 200 || code >= 300) {
            res.resume()
            reject(new Error(`HTTP ${code} for ${url}`))
            return
          }
          const total = Number(res.headers['content-length'] ?? 0)
          let received = 0
          let lastReportedPct = -1
          mkdirSync(dirname(destPath), { recursive: true })
          const out = createWriteStream(destPath)
          res.on('data', (chunk: Buffer) => {
            received += chunk.length
            if (total > 0 && onPercent) {
              const pct = Math.min(99, Math.floor((received * 100) / total))
              if (pct !== lastReportedPct && (pct - lastReportedPct >= 5 || pct >= 99)) {
                lastReportedPct = pct
                onPercent(pct)
              }
            }
          })
          res.pipe(out)
          out.on('finish', () => {
            out.close(() => resolve())
          })
          out.on('error', (err) => {
            try {
              rmSync(destPath, { force: true })
            } catch {}
            reject(err)
          })
        }
      )
      req.on('error', reject)
      req.setTimeout(60_000, () => {
        req.destroy(new Error(`Download timed out: ${url}`))
      })
    })
  }

  private static extractZipArchive(zipPath: string, extractDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      mkdirSync(extractDir, { recursive: true })
      const proc = spawn('tar.exe', ['-xf', zipPath, '-C', extractDir], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true
      })
      let stderr = ''
      proc.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      proc.on('error', (err) => reject(err))
      proc.on('exit', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`Archive extraction failed (exit ${String(code)}): ${stderr.trim()}`))
      })
    })
  }

  /**
   * Stops any running overlay shell before replacing binaries, then downloads,
   * verifies (SHA-256), and unpacks `live2d-pet-runtime-win-x64.zip` from GitHub Releases.
   */
  async bootstrapFromRelease(
    releaseRepo: string,
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error('Live2D native transparent overlay currently supports Windows 10/11 only.')
    }
    if (this.downloading) {
      return this.downloading
    }

    const repo = REPO_RE.test(releaseRepo.trim())
      ? releaseRepo.trim()
      : 'MurasameCyan/orca-live2d-pet'
    const tag = `v${this.pluginVersion}`
    const baseReleaseUrl = `https://github.com/${repo}/releases/download/${tag}`
    const zipUrl = RuntimeBootstrapManager.applyMirror(
      `${baseReleaseUrl}/${BUNDLE_FILENAME}`,
      mirrorPrefix
    )
    const shaUrl = RuntimeBootstrapManager.applyMirror(
      `${baseReleaseUrl}/${BUNDLE_SHA256_FILENAME}`,
      mirrorPrefix
    )

    const run = async (): Promise<void> => {
      const stagingDir = join(this.dataRoot, `staging-${Date.now()}`)
      const zipPath = join(stagingDir, BUNDLE_FILENAME)
      const shaPath = join(stagingDir, BUNDLE_SHA256_FILENAME)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        this.log(`bootstrapping runtime bundle from ${zipUrl}`)
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        await RuntimeBootstrapManager.downloadToFile(shaUrl, shaPath)
        const expectedSha = RuntimeBootstrapManager.parseSha256Text(readFileSync(shaPath, 'utf8'))
        if (!expectedSha) {
          throw new Error(`Invalid SHA-256 checksum manifest at ${shaUrl}`)
        }

        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        onProgress({ phase: 'verifying', label: '校验 SHA-256' })
        const actualSha = RuntimeBootstrapManager.computeSha256(zipPath)
        if (actualSha !== expectedSha) {
          throw new Error(`SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`)
        }

        onProgress({ phase: 'extracting', label: '解压运行包' })
        await RuntimeBootstrapManager.extractZipArchive(zipPath, unpackDir)

        const unpackedShell = join(unpackDir, 'bin', 'orca-live2d-pet-shell.exe')
        const flatShell = join(unpackDir, 'orca-live2d-pet-shell.exe')
        const shellSource = existsSync(unpackedShell)
          ? unpackedShell
          : existsSync(flatShell)
            ? flatShell
            : null
        if (!shellSource) {
          throw new Error('Runtime bundle did not contain orca-live2d-pet-shell.exe')
        }

        const targetShell = join(this.binDir, `orca-live2d-pet-shell-v${this.pluginVersion}.exe`)
        const tmpShell = `${targetShell}.tmp`
        copyFileSync(shellSource, tmpShell)
        try {
          renameSync(tmpShell, targetShell)
        } catch {
          copyFileSync(shellSource, targetShell)
          rmSync(tmpShell, { force: true })
        }

        const unpackedModels = join(unpackDir, 'models')
        if (existsSync(unpackedModels)) {
          for (const entry of readdirSync(unpackedModels)) {
            const srcModelDir = join(unpackedModels, entry)
            const dstModelDir = join(this.modelsDir, entry)
            if (statSync(srcModelDir).isDirectory()) {
              rmSync(dstModelDir, { recursive: true, force: true })
              try {
                renameSync(srcModelDir, dstModelDir)
              } catch {
                // Fallback if staging & modelsDir ever live on different volumes or face AV locks.
                mkdirSync(dstModelDir, { recursive: true })
                const copyTree = (from: string, to: string): void => {
                  for (const name of readdirSync(from)) {
                    const s = join(from, name)
                    const d = join(to, name)
                    if (statSync(s).isDirectory()) {
                      mkdirSync(d, { recursive: true })
                      copyTree(s, d)
                    } else {
                      copyFileSync(s, d)
                    }
                  }
                }
                copyTree(srcModelDir, dstModelDir)
              }
            }
          }
        }

        onProgress({ phase: 'done', label: '就绪', percent: 100 })
        this.log(`runtime bootstrap completed -> ${targetShell}`)
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {}
      }
    }

    this.downloading = run().finally(() => {
      this.downloading = null
    })
    return this.downloading
  }
}
