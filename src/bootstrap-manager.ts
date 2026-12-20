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
import {
  DEFAULT_RELEASE_REPO,
  UPSTREAM_MODELS_REPO,
  type ModelPresetId,
  type PetSettings
} from './types'

export interface ResolvedModelSource {
  modelId: string
  modelUrl: string
  customModelDir: string
  needsDownload: boolean
}

export interface BootstrapProgress {
  phase: 'downloading' | 'verifying' | 'extracting' | 'done'
  label: string
  percent?: number
}

export interface DownloadableModelPack {
  id: Exclude<ModelPresetId, 'hiyori' | 'haru' | 'mao' | 'mark' | 'natori' | 'custom'>
  displayName: string
  folderName: string
  entryFile: string
  zipUrl: string
  sha256Url?: string
}

const SHELL_BUNDLE_FILENAME = 'orca-live2d-pet-shell-win-x64.zip'
const SHELL_BUNDLE_SHA256_FILENAME = 'orca-live2d-pet-shell-win-x64.zip.sha256'
const LEGACY_BUNDLE_FILENAME = 'live2d-pet-runtime-win-x64.zip'
const LEGACY_BUNDLE_SHA256_FILENAME = 'live2d-pet-runtime-win-x64.zip.sha256'
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const CDN_SAMPLE_MODELS: Readonly<Record<string, string>> = {
  hiyori:
    'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Hiyori/Hiyori.model3.json',
  haru: 'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Haru/Haru.model3.json',
  mao: 'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Mao/Mao.model3.json',
  mark: 'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Mark/Mark.model3.json',
  natori:
    'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@develop/Samples/Resources/Natori/Natori.model3.json'
}

const DOWNLOADABLE_MODEL_PACKS: Readonly<Record<string, DownloadableModelPack>> = {
  'ds-h-v3': {
    id: 'ds-h-v3',
    displayName: '大肥鱼 ds-h-v3',
    folderName: 'ds-h-v3',
    entryFile: 'ds-h-v3.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-ds-h-v3-20261018/ds-h-v3-runtime.zip`,
    sha256Url: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-ds-h-v3-20261018/ds-h-v3-runtime.sha256`
  },
  'gpt-little': {
    id: 'gpt-little',
    displayName: 'GPT · 白发龙角与云朵',
    folderName: 'gpt-little',
    entryFile: 'gpt-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gpt-little-20261130/gpt-little-runtime.zip`,
    sha256Url: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gpt-little-20261130/gpt-little-runtime.sha256`
  },
  'gemini-little': {
    id: 'gemini-little',
    displayName: 'Gemini · 紫发猫耳与星星',
    folderName: 'gemini-little',
    entryFile: 'gemini-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gemini-little-20261130/gemini-little-runtime.zip`,
    sha256Url: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gemini-little-20261130/gemini-little-runtime.sha256`
  },
  'claude-little': {
    id: 'claude-little',
    displayName: 'Claude · 橙发读书',
    folderName: 'claude-little',
    entryFile: 'claude-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-claude-little-20261130/claude-little-runtime.zip`,
    sha256Url: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-claude-little-20261130/claude-little-runtime.sha256`
  }
}

/**
 * Manages `%APPDATA%/orca/plugin-data/live2d-pet`, native overlay shell bootstrap,
 * built-in Live2D official CDN samples, and one-click on-demand download & deployment
 * of upstream community model packs (`ds-h-v3`, `gpt-little`, `gemini-little`, `claude-little`).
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

  private activeTask: Promise<void> | null = null
  private activeTaskLabel = ''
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

  static getDownloadablePack(presetId: ModelPresetId): DownloadableModelPack | null {
    return DOWNLOADABLE_MODEL_PACKS[presetId] ?? null
  }

  private ensureDirectoriesAndMigrateLegacy(): void {
    try {
      mkdirSync(this.binDir, { recursive: true })
      mkdirSync(this.modelsDir, { recursive: true })
      mkdirSync(this.runtimeDir, { recursive: true })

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

  resolveModelsDir(): string {
    return this.modelsDir
  }

  private findModelEntryInDir(dir: string, preferredEntry?: string): string | null {
    if (!existsSync(dir)) return null
    if (preferredEntry && existsSync(join(dir, preferredEntry))) {
      return preferredEntry
    }
    try {
      const files = readdirSync(dir)
      const hit = files.find((f) => /\.model3?\.json$/i.test(f))
      return hit ?? null
    } catch {
      return null
    }
  }

  hasDownloadedModelPack(presetId: ModelPresetId): boolean {
    const pack = RuntimeBootstrapManager.getDownloadablePack(presetId)
    if (!pack) return false
    const entry = this.findModelEntryInDir(join(this.modelsDir, pack.folderName), pack.entryFile)
    return Boolean(entry)
  }

  /**
   * Resolves the active `modelPreset` + `customModelPath` settings into a WebView-loadable URL,
   * optional `customModelDir` mount root, and whether a downloadable pack still needs deployment.
   */
  resolveModelSource(settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>): ResolvedModelSource {
    const preset = settings.modelPreset
    const trimmedCustom = settings.customModelPath.trim()

    if (preset === 'custom' && trimmedCustom) {
      if (/^https?:\/\//i.test(trimmedCustom)) {
        return {
          modelId: 'custom',
          modelUrl: trimmedCustom,
          customModelDir: '',
          needsDownload: false
        }
      }
      try {
        if (existsSync(trimmedCustom)) {
          const st = statSync(trimmedCustom)
          if (st.isFile() && /\.model3?\.json$/i.test(trimmedCustom)) {
            return {
              modelId: 'custom',
              modelUrl: `./custom-model/${encodeURIComponent(basename(trimmedCustom))}`,
              customModelDir: dirname(trimmedCustom),
              needsDownload: false
            }
          }
          if (st.isDirectory()) {
            const entry = this.findModelEntryInDir(trimmedCustom)
            if (entry) {
              return {
                modelId: 'custom',
                modelUrl: `./custom-model/${encodeURIComponent(entry)}`,
                customModelDir: trimmedCustom,
                needsDownload: false
              }
            }
          }
        }
      } catch (err) {
        this.log(`invalid customModelPath "${trimmedCustom}": ${String(err)}`)
      }
    }

    const pack = RuntimeBootstrapManager.getDownloadablePack(preset)
    if (pack) {
      const entry = this.findModelEntryInDir(join(this.modelsDir, pack.folderName), pack.entryFile)
      if (entry) {
        return {
          modelId: pack.id,
          modelUrl: `./models/${pack.folderName}/${encodeURIComponent(entry)}`,
          customModelDir: '',
          needsDownload: false
        }
      }
      return {
        modelId: pack.id,
        modelUrl: CDN_SAMPLE_MODELS.hiyori,
        customModelDir: '',
        needsDownload: true
      }
    }

    const cdnUrl = CDN_SAMPLE_MODELS[preset] ?? CDN_SAMPLE_MODELS.hiyori
    return {
      modelId: CDN_SAMPLE_MODELS[preset] ? preset : 'hiyori',
      modelUrl: cdnUrl,
      customModelDir: '',
      needsDownload: false
    }
  }

  isShellReady(): boolean {
    return process.platform === 'win32' && Boolean(this.resolveShellExecutable())
  }

  isBusy(): boolean {
    return this.activeTask !== null
  }

  currentTaskLabel(): string {
    return this.activeTaskLabel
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

  private static copyDirectoryRecursive(fromDir: string, toDir: string): void {
    mkdirSync(toDir, { recursive: true })
    for (const name of readdirSync(fromDir)) {
      const src = join(fromDir, name)
      const dst = join(toDir, name)
      if (statSync(src).isDirectory()) {
        RuntimeBootstrapManager.copyDirectoryRecursive(src, dst)
      } else {
        copyFileSync(src, dst)
      }
    }
  }

  private static findDirectoryContainingModelJson(rootDir: string, depth = 0): string | null {
    if (depth > 3 || !existsSync(rootDir)) return null
    const entries = readdirSync(rootDir)
    if (entries.some((name) => /\.model3?\.json$/i.test(name))) {
      return rootDir
    }
    for (const name of entries) {
      const child = join(rootDir, name)
      if (statSync(child).isDirectory()) {
        const found = RuntimeBootstrapManager.findDirectoryContainingModelJson(child, depth + 1)
        if (found) return found
      }
    }
    return null
  }

  private static downloadToFile(
    url: string,
    destPath: string,
    onPercent?: (pct: number) => void,
    redirectDepth = 0
  ): Promise<void> {
    if (redirectDepth > 6) {
      return Promise.reject(new Error('Too many HTTP redirects while downloading asset'))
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
      req.setTimeout(90_000, () => {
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

  private runExclusiveTask(label: string, fn: () => Promise<void>): Promise<void> {
    if (this.activeTask) {
      return this.activeTask
    }
    this.activeTaskLabel = label
    const p = fn().finally(() => {
      this.activeTask = null
      this.activeTaskLabel = ''
    })
    this.activeTask = p
    return p
  }

  /**
   * Downloads, SHA-256 verifies, and installs the native Win32/WebView2 overlay shell binary
   * (`orca-live2d-pet-shell-win-x64.zip`, ~1 MB) from the configured GitHub Release.
   */
  async bootstrapShellFromRelease(
    releaseRepo: string,
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error('Live2D native transparent overlay currently supports Windows 10/11 only.')
    }

    const repo = REPO_RE.test(releaseRepo.trim()) ? releaseRepo.trim() : DEFAULT_RELEASE_REPO
    const tag = `v${this.pluginVersion}`
    const baseReleaseUrl = `https://github.com/${repo}/releases/download/${tag}`

    return this.runExclusiveTask('安装悬浮窗外壳', async () => {
      const stagingDir = join(this.dataRoot, `staging-shell-${Date.now()}`)
      const zipPath = join(stagingDir, SHELL_BUNDLE_FILENAME)
      const shaPath = join(stagingDir, SHELL_BUNDLE_SHA256_FILENAME)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        // Try current shell-only artifact name first; fall back to legacy combined bundle name if present.
        let zipUrl = RuntimeBootstrapManager.applyMirror(
          `${baseReleaseUrl}/${SHELL_BUNDLE_FILENAME}`,
          mirrorPrefix
        )
        let shaUrl = RuntimeBootstrapManager.applyMirror(
          `${baseReleaseUrl}/${SHELL_BUNDLE_SHA256_FILENAME}`,
          mirrorPrefix
        )
        try {
          await RuntimeBootstrapManager.downloadToFile(shaUrl, shaPath)
        } catch {
          zipUrl = RuntimeBootstrapManager.applyMirror(
            `${baseReleaseUrl}/${LEGACY_BUNDLE_FILENAME}`,
            mirrorPrefix
          )
          shaUrl = RuntimeBootstrapManager.applyMirror(
            `${baseReleaseUrl}/${LEGACY_BUNDLE_SHA256_FILENAME}`,
            mirrorPrefix
          )
          await RuntimeBootstrapManager.downloadToFile(shaUrl, shaPath)
        }

        const expectedSha = RuntimeBootstrapManager.parseSha256Text(readFileSync(shaPath, 'utf8'))
        if (!expectedSha) {
          throw new Error(`Invalid SHA-256 checksum manifest at ${shaUrl}`)
        }

        this.log(`downloading overlay shell from ${zipUrl}`)
        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        onProgress({ phase: 'verifying', label: '校验 SHA-256' })
        const actualSha = RuntimeBootstrapManager.computeSha256(zipPath)
        if (actualSha !== expectedSha) {
          throw new Error(`SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`)
        }

        onProgress({ phase: 'extracting', label: '解压外壳' })
        await RuntimeBootstrapManager.extractZipArchive(zipPath, unpackDir)

        const unpackedShell = join(unpackDir, 'bin', 'orca-live2d-pet-shell.exe')
        const flatShell = join(unpackDir, 'orca-live2d-pet-shell.exe')
        const shellSource = existsSync(unpackedShell)
          ? unpackedShell
          : existsSync(flatShell)
            ? flatShell
            : null
        if (!shellSource) {
          throw new Error('Release archive did not contain orca-live2d-pet-shell.exe')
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

        onProgress({ phase: 'done', label: '就绪', percent: 100 })
        this.log(`overlay shell bootstrap completed -> ${targetShell}`)
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {}
      }
    })
  }

  /**
   * Downloads, SHA-256 verifies, and deploys an upstream community model pack
   * (`ds-h-v3`, `gpt-little`, `gemini-little`, `claude-little`) into `%APPDATA%/.../models/<id>`.
   */
  async installModelPack(
    presetId: ModelPresetId,
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<DownloadableModelPack> {
    const pack = RuntimeBootstrapManager.getDownloadablePack(presetId)
    if (!pack) {
      throw new Error(`Model preset "${presetId}" does not require a pack download.`)
    }

    await this.runExclusiveTask(`部署模型 ${pack.displayName}`, async () => {
      const stagingDir = join(this.dataRoot, `staging-model-${pack.id}-${Date.now()}`)
      const zipPath = join(stagingDir, `${pack.id}.zip`)
      const shaPath = join(stagingDir, `${pack.id}.sha256`)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        const zipUrl = RuntimeBootstrapManager.applyMirror(pack.zipUrl, mirrorPrefix)
        this.log(`downloading model pack ${pack.id} from ${zipUrl}`)
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        let expectedSha: string | null = null
        if (pack.sha256Url) {
          const shaUrl = RuntimeBootstrapManager.applyMirror(pack.sha256Url, mirrorPrefix)
          try {
            await RuntimeBootstrapManager.downloadToFile(shaUrl, shaPath)
            expectedSha = RuntimeBootstrapManager.parseSha256Text(readFileSync(shaPath, 'utf8'))
          } catch (err) {
            this.log(`checksum file unavailable for ${pack.id} (${String(err)}), proceeding with archive verification`)
          }
        }

        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        if (expectedSha) {
          onProgress({ phase: 'verifying', label: '校验 SHA-256' })
          const actualSha = RuntimeBootstrapManager.computeSha256(zipPath)
          if (actualSha !== expectedSha) {
            throw new Error(`Model SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`)
          }
        }

        onProgress({ phase: 'extracting', label: '部署模型' })
        await RuntimeBootstrapManager.extractZipArchive(zipPath, unpackDir)

        const modelContentDir = RuntimeBootstrapManager.findDirectoryContainingModelJson(unpackDir)
        if (!modelContentDir) {
          throw new Error(`Downloaded archive for "${pack.id}" contains no .model3.json`)
        }

        const targetModelDir = join(this.modelsDir, pack.folderName)
        rmSync(targetModelDir, { recursive: true, force: true })
        try {
          renameSync(modelContentDir, targetModelDir)
        } catch {
          RuntimeBootstrapManager.copyDirectoryRecursive(modelContentDir, targetModelDir)
        }

        onProgress({ phase: 'done', label: '就绪', percent: 100 })
        this.log(`model pack deployed -> ${targetModelDir}`)
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true })
        } catch {}
      }
    })

    return pack
  }
}
