import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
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
  sha256: string
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/**
 * Immutable pinned overlay shell release & dual SHA-256 digests (archive + extracted executable).
 * Publish any new native shell binary under an immutable `shell-v*` (or version) tag first, then
 * commit its verified digests here before tagging the plugin release.
 */
const PINNED_SHELL_RELEASE = Object.freeze({
  repo: DEFAULT_RELEASE_REPO,
  tag: 'v0.1.1',
  archiveFile: 'orca-live2d-pet-shell-win-x64.zip',
  archiveSha256: '45c5ecc14a6f3b7d46c8ee0ed2b43372718f965b5f51c8f1b8e8cca755e2f106',
  executableSha256: '6cb7b11bec6c18adb9822fc2288985137840e7cfea64b8d249b36f7d0aa22119'
})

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
    sha256: '866fb58848f2b01e80bc6d676f7b79b0a3e93f6576e90c3267dbd6b4f57c5420'
  },
  'gpt-little': {
    id: 'gpt-little',
    displayName: 'GPT · 白发龙角与云朵',
    folderName: 'gpt-little',
    entryFile: 'gpt-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gpt-little-20261130/gpt-little-runtime.zip`,
    sha256: '5c3c7650c020ca09010a5ba0a1fd1fcc35c8e1e097e440a3067f9ea10f739a04'
  },
  'gemini-little': {
    id: 'gemini-little',
    displayName: 'Gemini · 紫发猫耳与星星',
    folderName: 'gemini-little',
    entryFile: 'gemini-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-gemini-little-20261130/gemini-little-runtime.zip`,
    sha256: '2e5b02424eb09cc779fcaf20dbbae50b9d01b799515292893613e262f76bcd97'
  },
  'claude-little': {
    id: 'claude-little',
    displayName: 'Claude · 橙发读书',
    folderName: 'claude-little',
    entryFile: 'claude-little.model3.json',
    zipUrl: `https://github.com/${UPSTREAM_MODELS_REPO}/releases/download/model-claude-little-20261130/claude-little-runtime.zip`,
    sha256: 'c050cd1ff93e28c396da6f489488dfc2a3813b254c8ce528c343874f0a381f4e'
  }
}

/**
 * Manages `%APPDATA%/orca/plugin-data/live2d-pet`, native overlay shell bootstrap,
 * built-in Live2D official CDN samples, and one-click on-demand download & deployment
 * of upstream community model packs (`ds-h-v3`, `gpt-little`, `gemini-little`, `claude-little`).
 *
 * Security guarantees:
 * - All network fetches (including every HTTP redirect and optional `downloadMirror`) are HTTPS-only.
 * - Both the native shell archive/executable and every downloadable model pack are verified
 *   fail-closed against SHA-256 digests hardcoded in this committed plugin source.
 * - ZIP archives are inspected for path traversal, absolute paths, drive letters, and symlinks
 *   prior to extraction and verified symlink-free after extraction.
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

  private pinnedShellExePath(): string {
    return join(this.binDir, `orca-live2d-pet-shell-${PINNED_SHELL_RELEASE.tag}.exe`)
  }

  resolveShellExecutable(): string | null {
    const devCandidates = [
      join(this.pluginRoot, 'shell', 'target', 'release', 'orca-live2d-pet-shell.exe'),
      join(this.pluginRoot, 'shell', 'target', 'debug', 'orca-live2d-pet-shell.exe')
    ]
    for (const exe of devCandidates) {
      if (existsSync(exe)) return exe
    }

    const pinnedExe = this.pinnedShellExePath()
    if (existsSync(pinnedExe)) {
      try {
        if (RuntimeBootstrapManager.computeSha256(pinnedExe) === PINNED_SHELL_RELEASE.executableSha256) {
          return pinnedExe
        }
        this.log(`pinned shell binary at ${pinnedExe} failed SHA-256 check; re-download required`)
      } catch (err) {
        this.log(`failed reading pinned shell binary: ${String(err)}`)
      }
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
      if (/^https:\/\//i.test(trimmedCustom)) {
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

  private static assertHttpsUrl(rawUrl: string, context: string): string {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new Error(`Invalid URL for ${context}: ${rawUrl}`)
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`Only https:// URLs are permitted for ${context} (got ${parsed.protocol})`)
    }
    return parsed.toString()
  }

  private static applyMirror(url: string, mirrorPrefix: string): string {
    const safeUrl = RuntimeBootstrapManager.assertHttpsUrl(url, 'download target')
    const trimmed = mirrorPrefix.trim()
    if (!trimmed) return safeUrl
    const safeMirror = RuntimeBootstrapManager.assertHttpsUrl(trimmed, 'downloadMirror')
    const normalized = safeMirror.endsWith('/') ? safeMirror : `${safeMirror}/`
    return RuntimeBootstrapManager.assertHttpsUrl(`${normalized}${safeUrl}`, 'mirrored download target')
  }

  private static computeSha256(filePath: string): string {
    const bytes = readFileSync(filePath)
    return createHash('sha256').update(bytes).digest('hex').toLowerCase()
  }

  private static assertPinnedSha256(filePath: string, expectedSha256: string, label: string): void {
    const expected = expectedSha256.trim().toLowerCase()
    if (!SHA256_HEX_RE.test(expected)) {
      throw new Error(`Invalid pinned SHA-256 configuration for ${label}`)
    }
    const actual = RuntimeBootstrapManager.computeSha256(filePath)
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`)
    }
  }

  /**
   * Inspects a ZIP archive's Central Directory prior to extraction to fail closed on
   * path traversal (`..`), absolute paths, Windows drive letters / ADS colons, null bytes,
   * ZIP64 unsupported structures, or Unix symbolic link entries (`0o120000`).
   */
  static assertSafeZipArchive(zipPath: string, extractDir: string): void {
    const buf = readFileSync(zipPath)
    if (buf.length < 22) {
      throw new Error('Archive is truncated or not a valid ZIP file')
    }

    const minEocdOffset = Math.max(0, buf.length - 65557)
    let eocdOffset = -1
    for (let i = buf.length - 22; i >= minEocdOffset; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = buf.readUInt16LE(i + 20)
        if (i + 22 + commentLen === buf.length) {
          eocdOffset = i
          break
        }
      }
    }
    if (eocdOffset < 0) {
      throw new Error('Invalid ZIP archive: End of Central Directory record not found')
    }

    const entryCount = buf.readUInt16LE(eocdOffset + 10)
    const cdSize = buf.readUInt32LE(eocdOffset + 12)
    const cdOffset = buf.readUInt32LE(eocdOffset + 16)
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error('ZIP64 archives are not supported')
    }
    if (cdOffset + cdSize > eocdOffset) {
      throw new Error('Invalid ZIP archive: Central Directory bounds exceed file size')
    }

    const baseRoot = resolve(extractDir)
    const basePrefix = baseRoot.endsWith(sep) ? baseRoot : `${baseRoot}${sep}`
    let pos = cdOffset
    for (let idx = 0; idx < entryCount; idx++) {
      if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error('Invalid ZIP archive: malformed Central Directory header')
      }
      const nameLen = buf.readUInt16LE(pos + 28)
      const extraLen = buf.readUInt16LE(pos + 30)
      const commentLen = buf.readUInt16LE(pos + 32)
      const extAttr = buf.readUInt32LE(pos + 38)
      const unixMode = (extAttr >>> 16) & 0o170000
      if (unixMode === 0o120000) {
        throw new Error('Refusing ZIP archive containing a symbolic link entry')
      }

      const nameStart = pos + 46
      const nameEnd = nameStart + nameLen
      if (nameEnd > cdOffset + cdSize) {
        throw new Error('Invalid ZIP archive: entry filename exceeds Central Directory')
      }
      const entryName = buf.subarray(nameStart, nameEnd).toString('utf8')
      if (
        !entryName ||
        entryName.includes('\0') ||
        entryName.startsWith('/') ||
        entryName.startsWith('\\') ||
        entryName.includes(':')
      ) {
        throw new Error(`Refusing unsafe ZIP entry path: "${entryName}"`)
      }

      const segments = entryName.split(/[\\/]+/).filter(Boolean)
      if (segments.some((seg) => seg === '..')) {
        throw new Error(`Refusing ZIP entry with parent traversal: "${entryName}"`)
      }

      const resolvedTarget = resolve(baseRoot, ...segments)
      if (resolvedTarget !== baseRoot && !resolvedTarget.startsWith(basePrefix)) {
        throw new Error(`Refusing ZIP entry escaping extraction root: "${entryName}"`)
      }

      pos = nameEnd + extraLen + commentLen
    }
  }

  private static assertNoSymlinksRecursive(dir: string): void {
    for (const name of readdirSync(dir)) {
      const fullPath = join(dir, name)
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing extracted symbolic link: ${fullPath}`)
      }
      if (st.isDirectory()) {
        RuntimeBootstrapManager.assertNoSymlinksRecursive(fullPath)
      }
    }
  }

  private static copyDirectoryRecursive(fromDir: string, toDir: string): void {
    mkdirSync(toDir, { recursive: true })
    for (const name of readdirSync(fromDir)) {
      const src = join(fromDir, name)
      const dst = join(toDir, name)
      const st = lstatSync(src)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link while deploying files: ${src}`)
      }
      if (st.isDirectory()) {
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
      if (lstatSync(child).isDirectory()) {
        const found = RuntimeBootstrapManager.findDirectoryContainingModelJson(child, depth + 1)
        if (found) return found
      }
    }
    return null
  }

  private static downloadToFile(
    rawUrl: string,
    destPath: string,
    onPercent?: (pct: number) => void,
    redirectDepth = 0
  ): Promise<void> {
    if (redirectDepth > 6) {
      return Promise.reject(new Error('Too many HTTPS redirects while downloading asset'))
    }
    let url: string
    try {
      url = RuntimeBootstrapManager.assertHttpsUrl(rawUrl, 'asset download')
    } catch (err) {
      return Promise.reject(err)
    }

    return new Promise((resolvePromise, reject) => {
      const req = httpsGet(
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
            let redirected: string
            try {
              const resolved = new URL(res.headers.location, url).toString()
              redirected = RuntimeBootstrapManager.assertHttpsUrl(resolved, 'redirect target')
            } catch (err) {
              reject(err)
              return
            }
            RuntimeBootstrapManager.downloadToFile(
              redirected,
              destPath,
              onPercent,
              redirectDepth + 1
            ).then(resolvePromise, reject)
            return
          }
          if (code < 200 || code >= 300) {
            res.resume()
            reject(new Error(`HTTPS ${code} for ${url}`))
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
            out.close(() => resolvePromise())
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

  private static extractZipArchiveSafe(zipPath: string, extractDir: string): Promise<void> {
    RuntimeBootstrapManager.assertSafeZipArchive(zipPath, extractDir)
    return new Promise((resolvePromise, reject) => {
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
        if (code !== 0) {
          reject(new Error(`Archive extraction failed (exit ${String(code)}): ${stderr.trim()}`))
          return
        }
        try {
          RuntimeBootstrapManager.assertNoSymlinksRecursive(extractDir)
          resolvePromise()
        } catch (err) {
          reject(err)
        }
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
   * Downloads, verifies against hardcoded SHA-256 digests (both ZIP and EXE), safely extracts,
   * and installs the pinned native Win32/WebView2 overlay shell binary (~1 MB) over HTTPS only.
   */
  async bootstrapShellFromRelease(
    mirrorPrefix: string,
    onProgress: (progress: BootstrapProgress) => void
  ): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error('Live2D native transparent overlay currently supports Windows 10/11 only.')
    }

    const canonicalZipUrl = `https://github.com/${PINNED_SHELL_RELEASE.repo}/releases/download/${PINNED_SHELL_RELEASE.tag}/${PINNED_SHELL_RELEASE.archiveFile}`
    const zipUrl = RuntimeBootstrapManager.applyMirror(canonicalZipUrl, mirrorPrefix)

    return this.runExclusiveTask('安装悬浮窗外壳', async () => {
      const stagingDir = join(this.dataRoot, `staging-shell-${Date.now()}`)
      const zipPath = join(stagingDir, PINNED_SHELL_RELEASE.archiveFile)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        this.log(`downloading pinned overlay shell (${PINNED_SHELL_RELEASE.tag}) from ${zipUrl}`)
        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        onProgress({ phase: 'verifying', label: '校验 SHA-256' })
        RuntimeBootstrapManager.assertPinnedSha256(
          zipPath,
          PINNED_SHELL_RELEASE.archiveSha256,
          PINNED_SHELL_RELEASE.archiveFile
        )

        onProgress({ phase: 'extracting', label: '安全解压外壳' })
        await RuntimeBootstrapManager.extractZipArchiveSafe(zipPath, unpackDir)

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

        RuntimeBootstrapManager.assertPinnedSha256(
          shellSource,
          PINNED_SHELL_RELEASE.executableSha256,
          'orca-live2d-pet-shell.exe'
        )

        const targetShell = this.pinnedShellExePath()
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
   * Downloads, verifies fail-closed against hardcoded SHA-256 digests, safely extracts,
   * and deploys an upstream community model pack (`ds-h-v3`, `gpt-little`, `gemini-little`,
   * `claude-little`) into `%APPDATA%/orca/plugin-data/live2d-pet/models/<id>` over HTTPS only.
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

    const zipUrl = RuntimeBootstrapManager.applyMirror(pack.zipUrl, mirrorPrefix)

    await this.runExclusiveTask(`部署模型 ${pack.displayName}`, async () => {
      const stagingDir = join(this.dataRoot, `staging-model-${pack.id}-${Date.now()}`)
      const zipPath = join(stagingDir, `${pack.id}.zip`)
      const unpackDir = join(stagingDir, 'unpacked')

      try {
        mkdirSync(stagingDir, { recursive: true })
        this.log(`downloading pinned model pack ${pack.id} from ${zipUrl}`)
        onProgress({ phase: 'downloading', label: '0%', percent: 0 })

        await RuntimeBootstrapManager.downloadToFile(zipUrl, zipPath, (pct) => {
          onProgress({ phase: 'downloading', label: `${pct}%`, percent: pct })
        })

        onProgress({ phase: 'verifying', label: '校验 SHA-256' })
        RuntimeBootstrapManager.assertPinnedSha256(zipPath, pack.sha256, `model pack ${pack.id}`)

        onProgress({ phase: 'extracting', label: '安全部署模型' })
        await RuntimeBootstrapManager.extractZipArchiveSafe(zipPath, unpackDir)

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
