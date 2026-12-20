import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { RuntimeBootstrapManager } from './bootstrap-manager'
import { SessionRegistry, WorkspaceBucket } from './session-registry'
import { ShellProcessManager } from './shell-manager'
import {
  StateMapper,
  UNASSIGNED_WS,
  type ClickMode,
  type PetSettings,
  type PetState,
  type PetStateSnapshot,
  type PinConfig,
  type TargetMode
} from './types'
import { WorkspaceRegistry } from './workspace-registry'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const WEB_DIR = join(PLUGIN_ROOT, 'web')

function readManifestVersion(): string {
  try {
    const raw = readFileSync(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {}
  return '0.1.0'
}

class AtomicJsonFile {
  static write(filePath: string, data: unknown): void {
    const payload = JSON.stringify(data)
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmpFile = `${filePath}.tmp`
      writeFileSync(tmpFile, payload, 'utf8')
      try {
        renameSync(tmpFile, filePath)
      } catch {
        writeFileSync(filePath, payload, 'utf8')
      }
    } catch {
      // Best-effort local state sync.
    }
  }
}

/**
 * Top-level OOP controller coordinating Orca host events, workspace/session state,
 * plugin settings, status bar items, and the native Live2D overlay process.
 */
class Live2DPetController {
  private readonly orca: OrcaWorkerApi
  private readonly workspaces = new WorkspaceRegistry()
  private readonly sessions = new SessionRegistry()
  private readonly buckets = new Map<string, WorkspaceBucket>()
  private readonly bootstrap: RuntimeBootstrapManager
  private readonly shell: ShellProcessManager
  private readonly disposables: Disposable[] = []

  private activeWorkspaceId: string | null = null
  private activeWorkspaceName = ''
  private lastPublishedState: PetState = 'idle'
  private visible = true
  private clickMode: ClickMode = 'smart'
  private readonly orcaOnly = true
  private syncSeq = 0

  private bootstrapBadgeLabel = ''
  private bootstrapErrorMsg = ''

  private targetMode: TargetMode = 'workspace'
  private pinnedSessionId = ''
  private lastRefreshNonce = 0
  private lastPinRaw = ''
  private pinWatcher: FSWatcher | null = null
  private pinPollTimer: ReturnType<typeof setInterval> | null = null

  private settings: PetSettings = StateMapper.normalizeSettings(null)

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.bootstrap = new RuntimeBootstrapManager(PLUGIN_ROOT, readManifestVersion(), (msg) =>
      this.orca.log(msg)
    )
    this.shell = new ShellProcessManager(this.bootstrap, (msg) => this.orca.log(msg))
  }

  private getBucket(wsId: string): WorkspaceBucket {
    let bucket = this.buckets.get(wsId)
    if (!bucket) {
      bucket = new WorkspaceBucket(wsId)
      this.buckets.set(wsId, bucket)
    }
    return bucket
  }

  private computeWorkspaceState(wsId: string | null): PetState {
    if (!wsId) return 'idle'
    return this.buckets.get(wsId)?.computeAggregateState() ?? 'idle'
  }

  private savePinConfig(mode: TargetMode, sessionId: string): void {
    AtomicJsonFile.write(this.bootstrap.pinFile, {
      mode,
      session_id: sessionId,
      refresh_nonce: this.lastRefreshNonce
    })
  }

  private clearPinnedIfRemoved(removedIds: readonly string[]): void {
    if (this.targetMode === 'session' && removedIds.includes(this.pinnedSessionId)) {
      this.targetMode = 'workspace'
      this.pinnedSessionId = ''
      this.savePinConfig('workspace', '')
    }
  }

  private writeStateSnapshot(
    state: PetState,
    agent: string,
    wsId: string | null,
    wsName: string,
    targetKey: string,
    displayLabel: string
  ): void {
    this.lastPublishedState = state
    const modelSource = this.bootstrap.resolveModelSource(this.settings)
    const snapshot: PetStateSnapshot = {
      state,
      agent,
      workspace_id: wsId ?? '',
      workspace_name: wsName,
      target_mode: this.targetMode,
      pinned_session_id: this.pinnedSessionId,
      target_key: targetKey,
      display_label: displayLabel,
      model_id: modelSource.modelId,
      model_url: modelSource.modelUrl,
      custom_model_dir: modelSource.customModelDir,
      sessions: this.sessions.buildOrderedList(this.activeWorkspaceId, this.activeWorkspaceName),
      settings: this.settings,
      click_mode: this.clickMode,
      orca_only: this.orcaOnly,
      visible: this.visible,
      updatedAt: Date.now()
    }
    AtomicJsonFile.write(this.bootstrap.stateFile, snapshot)
  }

  private async updateStatusBar(): Promise<void> {
    try {
      if (this.bootstrap.isBusy()) {
        const taskName = this.bootstrap.currentTaskLabel() || '下载资源'
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: 'download',
          text: `Live2D: ${taskName} ${this.bootstrapBadgeLabel || '...'}`.trim(),
          tooltip: '正在从 GitHub Release 下载、校验 SHA-256 并部署到本地目录...',
          tone: 'accent',
          visible: true
        })
        return
      }

      if (!this.bootstrap.isShellReady()) {
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: 'download',
          text: this.bootstrapErrorMsg ? 'Live2D: 外壳安装失败（点击重试）' : 'Live2D: 点击一键安装悬浮窗',
          tooltip: this.bootstrapErrorMsg
            ? `上次初始化失败：${this.bootstrapErrorMsg}（点击重试，或在设置页配置 GitHub 镜像前缀）`
            : '首次使用：点击自动下载透明悬浮窗外壳（约 1 MB，SHA-256 校验）；默认模型通过 Live2D 官方 CDN 直载',
          tone: this.bootstrapErrorMsg ? 'danger' : 'warning',
          visible: true
        })
        return
      }

      const modelSource = this.bootstrap.resolveModelSource(this.settings)
      if (modelSource.needsDownload) {
        const pack = RuntimeBootstrapManager.getDownloadablePack(this.settings.modelPreset)
        await this.orca.host.call('statusBar.update', {
          id: 'pet-toggle',
          icon: 'download',
          text: this.bootstrapErrorMsg
            ? `Live2D: ${pack?.id ?? '模型'} 下载失败（点击重试）`
            : `Live2D: 点击下载模型 ${pack?.id ?? ''}`.trim(),
          tooltip: this.bootstrapErrorMsg
            ? `上次模型部署失败：${this.bootstrapErrorMsg}（点击重试，或在设置页配置 GitHub 镜像前缀）`
            : `点击自动下载并部署 ${pack?.displayName ?? this.settings.modelPreset} 到本地目录`,
          tone: this.bootstrapErrorMsg ? 'danger' : 'warning',
          visible: true
        })
        return
      }

      const modeLabel = !this.visible
        ? 'off'
        : this.clickMode === 'smart'
          ? '智能穿透'
          : this.clickMode === 'always'
            ? '全穿透'
            : '拖动'
      const pinned =
        this.targetMode === 'session' ? this.sessions.get(this.pinnedSessionId) : undefined
      const scopeTag = pinned
        ? ` [📌${pinned.agent || '会话'}:${(pinned.title || pinned.id).slice(0, 14)}]`
        : this.activeWorkspaceName
          ? ` [${this.activeWorkspaceName}]`
          : ''
      await this.orca.host.call('statusBar.update', {
        id: 'pet-toggle',
        icon: 'bot',
        text: this.visible ? `Live2D: ${this.lastPublishedState}${scopeTag} (${modeLabel})` : 'Live2D: off',
        tooltip: this.visible
          ? `${pinned ? `已固定会话：${pinned.title || pinned.id}` : `跟随工作区：${this.activeWorkspaceName || '未聚焦'}`} · 模型：${modelSource.modelId} · 右键角色切换会话 · 点击状态栏切换穿透/隐藏`
          : '点击显示 Live2D 桌宠',
        tone:
          this.lastPublishedState === 'waiting'
            ? 'warning'
            : this.lastPublishedState === 'error'
              ? 'danger'
              : this.lastPublishedState === 'thinking'
                ? 'accent'
                : this.lastPublishedState === 'done'
                  ? 'success'
                  : 'neutral',
        visible: true
      })
    } catch {
      // Ignore shutdown errors.
    }
  }

  publishCurrentState(): void {
    const wsId = this.activeWorkspaceId
    if (this.targetMode === 'session' && this.pinnedSessionId) {
      const rec = this.sessions.get(this.pinnedSessionId)
      if (rec) {
        const shortTitle = (rec.title || rec.id.slice(0, 8)).slice(0, 18)
        const prefix = rec.agent ? `${rec.agent}: ` : ''
        const displayLabel = `📌 ${prefix}${shortTitle}`
        this.writeStateSnapshot(
          rec.state,
          displayLabel,
          rec.workspaceId,
          rec.workspaceName || this.activeWorkspaceName,
          `session:${rec.id}`,
          displayLabel
        )
        void this.updateStatusBar()
        return
      }
    }
    const state = this.computeWorkspaceState(wsId)
    const label = this.activeWorkspaceName || ''
    this.writeStateSnapshot(state, label, wsId, label, `workspace:${wsId ?? ''}`, label)
    void this.updateStatusBar()
  }

  private scheduleBucketDoneRelease(wsId: string, bucket: WorkspaceBucket): void {
    bucket.scheduleDoneRelease(() => {
      if (this.activeWorkspaceId === wsId || this.targetMode === 'session') {
        this.publishCurrentState()
      }
    })
  }

  async syncFocusedWorkspace(rawWsId: string | null, rawWsName: string): Promise<void> {
    const mySeq = ++this.syncSeq
    if (rawWsId && !this.workspaces.isKnown(rawWsId)) {
      // Refresh workspace aliases once if a brand-new workspace arrived before workspace.list saw it.
      await this.seedWorkspaceMetadata()
    }
    let canonicalWsId = this.workspaces.resolveCanonicalId(rawWsId, rawWsName)
    if (mySeq !== this.syncSeq) return

    this.activeWorkspaceId = canonicalWsId
    this.activeWorkspaceName = rawWsName || this.workspaces.getName(canonicalWsId)
    if (!canonicalWsId) {
      this.publishCurrentState()
      return
    }
    if (this.activeWorkspaceName) {
      this.workspaces.recordObservedName(canonicalWsId, this.activeWorkspaceName)
    }

    const bucket = this.getBucket(canonicalWsId)
    const hadUnread = bucket.unreadDone
    bucket.unreadDone = false

    try {
      let listed: Awaited<ReturnType<typeof this.orca.host.call<'agents.list'>>>
      try {
        listed = await this.orca.host.call('agents.list', { workspaceId: canonicalWsId })
      } catch (err) {
        if (this.activeWorkspaceId === canonicalWsId) {
          listed = await this.orca.host.call('agents.list', undefined)
        } else {
          throw err
        }
      }
      if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return

      const liveKeys = new Set<string>()
      let hasWorkingOrWaiting = false
      for (const a of listed.agents) {
        const key =
          a.terminalId || a.sessionId || a.title || `${a.agent ?? 'agent'}:${liveKeys.size}`
        liveKeys.add(key)
        const mapped = StateMapper.fromAgentState(a.state)
        const prev = this.sessions.get(key)
        const preservedState: PetState =
          mapped === 'done' && prev?.state === 'error' ? 'error' : mapped
        this.sessions.upsert({
          id: key,
          workspaceId: canonicalWsId,
          workspaceName: this.activeWorkspaceName || this.workspaces.getName(canonicalWsId),
          agent: a.agent ?? prev?.agent ?? '',
          title: this.sessions.resolveTitle(key, a.title || a.task?.title, prev?.title),
          state: preservedState,
          updatedAt: a.stateStartedAt || prev?.updatedAt || Date.now()
        })
        if (mapped === 'thinking' || mapped === 'waiting') hasWorkingOrWaiting = true
        if (mapped !== 'done') {
          bucket.setPane(key, mapped)
        } else if (hadUnread || bucket.holdingDone) {
          bucket.setPane(key, 'done')
        } else if (bucket.getPane(key) !== 'error') {
          bucket.deletePane(key)
        }
      }

      const removed = this.sessions.pruneClosedForWorkspace(canonicalWsId, liveKeys)
      this.clearPinnedIfRemoved(removed)

      for (const existingKey of bucket.paneKeys()) {
        if (!liveKeys.has(existingKey) && bucket.getPane(existingKey) !== 'error') {
          bucket.deletePane(existingKey)
        }
      }
      if (!hasWorkingOrWaiting && hadUnread) {
        this.scheduleBucketDoneRelease(canonicalWsId, bucket)
      }
    } catch {
      // Retain tracked bucket entries if query transiently fails.
    }

    if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return

    if (!hadUnread && this.computeWorkspaceState(canonicalWsId) === 'idle') {
      try {
        const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
        for (const w of wsList.workspaces) this.workspaces.registerListRow(w)
        if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return
        const row = wsList.workspaces.find((w) => w.id === canonicalWsId)
        if (row?.status?.state === 'done' && row.status.unread) {
          this.scheduleBucketDoneRelease(canonicalWsId, bucket)
        } else if (row?.status?.state === 'permission') {
          bucket.setPane('__ws_status__', 'waiting')
        } else if (row?.status?.state === 'working') {
          bucket.setPane('__ws_status__', 'thinking')
        }
      } catch {
        // Optional enrichment only.
      }
    }

    if (mySeq !== this.syncSeq || this.activeWorkspaceId !== canonicalWsId) return
    this.publishCurrentState()
  }

  handleAgentStatusChanged(payload: {
    workspaceId: string | null
    workspaceListId?: string
    paneKey: string
    terminalId?: string
    sessionId?: string
    title?: string
    state: 'working' | 'blocked' | 'waiting' | 'done'
    mainAgent?: {
      state: 'working' | 'blocked' | 'waiting' | 'done'
      outcome?: string
    }
  }): void {
    const wsId =
      this.workspaces.resolveFromPair(payload.workspaceListId, payload.workspaceId) ?? UNASSIGNED_WS
    const bucket = this.getBucket(wsId)
    const paneId = payload.terminalId || payload.sessionId || payload.paneKey
    bucket.deletePane('__ws_status__')
    if (payload.paneKey !== paneId) {
      bucket.deletePane(payload.paneKey)
      this.sessions.delete(payload.paneKey)
    }

    const rawState = payload.mainAgent?.state ?? payload.state
    const mapped = StateMapper.fromAgentState(rawState, payload.mainAgent?.outcome)

    const prevRec = this.sessions.get(paneId)
    const wsName =
      (wsId === this.activeWorkspaceId ? this.activeWorkspaceName : '') ||
      this.workspaces.getName(wsId) ||
      prevRec?.workspaceName ||
      ''
    this.sessions.upsert({
      id: paneId,
      workspaceId: wsId,
      workspaceName: wsName,
      agent: prevRec?.agent ?? '',
      title: this.sessions.resolveTitle(paneId, payload.title, prevRec?.title),
      state: mapped,
      updatedAt: Date.now()
    })

    if (mapped === 'thinking' || mapped === 'waiting') {
      bucket.clearTimer()
      bucket.holdingDone = false
      bucket.unreadDone = false
      bucket.setPane(paneId, mapped)
    } else if (mapped === 'error') {
      bucket.clearTimer()
      bucket.holdingDone = false
      bucket.setPane(paneId, 'error')
    } else if (mapped === 'done') {
      bucket.setPane(paneId, 'done')
      if (wsId === this.activeWorkspaceId) {
        this.scheduleBucketDoneRelease(wsId, bucket)
      } else {
        bucket.unreadDone = true
      }
    } else {
      bucket.deletePane(paneId)
    }

    if (
      this.targetMode === 'session' ||
      wsId === this.activeWorkspaceId ||
      (this.activeWorkspaceId === null && wsId === UNASSIGNED_WS)
    ) {
      this.publishCurrentState()
    }
  }

  private reconcileCanonicalWorkspaces(): void {
    if (this.activeWorkspaceId) {
      const canonicalActive = this.workspaces.resolveCanonicalId(
        this.activeWorkspaceId,
        this.activeWorkspaceName
      )
      if (canonicalActive && canonicalActive !== this.activeWorkspaceId) {
        this.activeWorkspaceId = canonicalActive
      }
      if (!this.activeWorkspaceName && this.activeWorkspaceId) {
        this.activeWorkspaceName = this.workspaces.getName(this.activeWorkspaceId)
      }
    }

    for (const [oldId, bucket] of [...this.buckets.entries()]) {
      if (oldId === UNASSIGNED_WS) continue
      const canonical = this.workspaces.resolveCanonicalId(oldId)
      if (canonical && canonical !== oldId) {
        const target = this.getBucket(canonical)
        target.mergeFrom(bucket, () => {
          if (this.activeWorkspaceId === canonical || this.targetMode === 'session') {
            this.publishCurrentState()
          }
        })
        this.buckets.delete(oldId)
      }
    }

    this.sessions.reconcileWorkspaces((wsId, wsName) => {
      if (!wsId || wsId === UNASSIGNED_WS) return { id: wsId, name: wsName }
      const canonical = this.workspaces.resolveCanonicalId(wsId, wsName) ?? wsId
      const resolvedName = wsName || this.workspaces.getName(canonical)
      return { id: canonical, name: resolvedName }
    })
  }

  private async seedWorkspaceMetadata(): Promise<void> {
    try {
      const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
      for (const w of wsList.workspaces) {
        this.workspaces.registerListRow(w)
        if (!w.status) continue
        const bucket = this.getBucket(w.id)
        if (w.status.state === 'done' && w.status.unread) bucket.unreadDone = true
        else if (w.status.state === 'permission') bucket.setPane('__ws_status__', 'waiting')
        else if (w.status.state === 'working') bucket.setPane('__ws_status__', 'thinking')
      }
      this.reconcileCanonicalWorkspaces()
    } catch {
      // Non-fatal.
    }
  }

  private async refreshAllWorkspaceSessions(): Promise<void> {
    try {
      if (this.orca.host.has('agent.listSessions')) {
        const hist = await this.orca.host.call('agent.listSessions', { limit: 100 })
        for (const item of hist.sessions) {
          this.sessions.recordHistoryTitle(item.sessionId, item.title)
        }
      }
    } catch {
      // Optional title enrichment only.
    }

    try {
      const wsList = await this.orca.host.call('workspace.list', { includeStatus: true })
      for (const w of wsList.workspaces) {
        this.workspaces.registerListRow(w)
      }
      this.reconcileCanonicalWorkspaces()
      const prioritized = [...wsList.workspaces].sort((a, b) => {
        const aActive = a.status && a.status.state !== 'inactive' ? 0 : 1
        const bActive = b.status && b.status.state !== 'inactive' ? 0 : 1
        return aActive - bActive
      })
      for (const w of prioritized.slice(0, 20)) {
        try {
          const listed = await this.orca.host.call('agents.list', { workspaceId: w.id })
          const liveIds = new Set<string>()
          for (const a of listed.agents) {
            const key =
              a.terminalId || a.sessionId || a.title || `${a.agent ?? 'agent'}:${liveIds.size}`
            liveIds.add(key)
            const mapped = StateMapper.fromAgentState(a.state)
            const prev = this.sessions.get(key)
            this.sessions.upsert({
              id: key,
              workspaceId: w.id,
              workspaceName: w.name,
              agent: a.agent ?? prev?.agent ?? '',
              title: this.sessions.resolveTitle(key, a.title || a.task?.title, prev?.title),
              state: mapped === 'done' && prev?.state === 'error' ? 'error' : mapped,
              updatedAt: a.stateStartedAt || prev?.updatedAt || Date.now()
            })
          }
          const removed = this.sessions.pruneClosedForWorkspace(w.id, liveIds)
          this.clearPinnedIfRemoved(removed)
        } catch {
          // Ignore workspaces without accessible agent lists.
        }
      }
    } catch {
      // Non-fatal.
    }
  }

  private applyPinFile(): void {
    const pinFile = this.bootstrap.pinFile
    if (!existsSync(pinFile)) return
    let raw = ''
    try {
      raw = readFileSync(pinFile, 'utf8')
    } catch {
      return
    }
    if (!raw.trim() || raw === this.lastPinRaw) return
    try {
      const parsed = JSON.parse(raw) as PinConfig
      this.lastPinRaw = raw
      const nextMode: TargetMode =
        parsed.mode === 'session' && parsed.session_id ? 'session' : 'workspace'
      const nextSession = nextMode === 'session' ? String(parsed.session_id ?? '') : ''
      const nonce =
        typeof parsed.refresh_nonce === 'number' ? parsed.refresh_nonce : this.lastRefreshNonce
      const changed = nextMode !== this.targetMode || nextSession !== this.pinnedSessionId
      this.targetMode = nextMode
      this.pinnedSessionId = nextSession
      if (nonce !== this.lastRefreshNonce) {
        this.lastRefreshNonce = nonce
        void this.refreshAllWorkspaceSessions().then(() => this.publishCurrentState())
        return
      }
      if (changed) {
        this.orca.log(
          `target switched -> mode=${this.targetMode} session=${this.pinnedSessionId || '(none)'}`
        )
        if (this.targetMode === 'session' && !this.sessions.has(this.pinnedSessionId)) {
          void this.refreshAllWorkspaceSessions().then(() => this.publishCurrentState())
        } else {
          this.publishCurrentState()
        }
      }
    } catch {
      // Wait for next complete write.
    }
  }

  private startShell(): boolean {
    if (this.shell.isRunning()) return true
    if (!this.bootstrap.resolveShellExecutable()) {
      void this.updateStatusBar()
      return false
    }
    this.publishCurrentState()
    const modelSource = this.bootstrap.resolveModelSource(this.settings)
    return this.shell.start(
      {
        webDir: WEB_DIR,
        modelsDir: this.bootstrap.resolveModelsDir(),
        customModelDir: modelSource.customModelDir,
        stateFile: this.bootstrap.stateFile
      },
      () => {
        if (this.visible) {
          this.visible = false
          this.publishCurrentState()
        }
      }
    )
  }

  private async runShellBootstrap(): Promise<string> {
    if (this.bootstrap.isBusy()) {
      return '正在下载组件，请稍候...'
    }
    if (this.shell.isRunning()) {
      this.shell.stop()
    }
    this.bootstrapErrorMsg = ''
    this.bootstrapBadgeLabel = '准备中'
    void this.updateStatusBar()
    try {
      await this.bootstrap.bootstrapShellFromRelease(
        this.settings.releaseRepo,
        this.settings.downloadMirror,
        (progress) => {
          this.bootstrapBadgeLabel = progress.label
          void this.updateStatusBar()
        }
      )
      this.bootstrapBadgeLabel = ''
      this.visible = true
      this.clickMode = 'smart'
      const source = this.bootstrap.resolveModelSource(this.settings)
      if (source.needsDownload) {
        await this.runSelectedModelInstall()
      } else {
        this.startShell()
        this.publishCurrentState()
      }
      return '透明悬浮窗外壳安装完成，已启动桌宠！'
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.bootstrapErrorMsg = msg
      this.bootstrapBadgeLabel = ''
      this.orca.log(`shell bootstrap failed: ${msg}`)
      void this.updateStatusBar()
      throw new Error(`悬浮窗外壳安装失败：${msg}`)
    }
  }

  private async runSelectedModelInstall(): Promise<string> {
    const pack = RuntimeBootstrapManager.getDownloadablePack(this.settings.modelPreset)
    if (!pack) {
      return `当前模型「${this.settings.modelPreset}」为 CDN 直载或自定义路径，无需下载模型包。`
    }
    if (this.bootstrap.isBusy()) {
      return '正在执行下载部署任务，请稍候...'
    }
    this.bootstrapErrorMsg = ''
    this.bootstrapBadgeLabel = '准备中'
    void this.updateStatusBar()
    try {
      await this.bootstrap.installModelPack(
        pack.id,
        this.settings.downloadMirror,
        (progress) => {
          this.bootstrapBadgeLabel = progress.label
          void this.updateStatusBar()
        }
      )
      this.bootstrapBadgeLabel = ''
      this.publishCurrentState()
      if (this.visible && this.bootstrap.isShellReady() && !this.shell.isRunning()) {
        this.startShell()
      }
      return `模型「${pack.displayName}」已自动下载校验并部署完成！`
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.bootstrapErrorMsg = msg
      this.bootstrapBadgeLabel = ''
      this.orca.log(`model install failed (${pack.id}): ${msg}`)
      void this.updateStatusBar()
      throw new Error(`模型「${pack.displayName}」下载部署失败：${msg}`)
    }
  }

  async start(): Promise<void> {
    this.disposables.push(
      this.orca.commands.register('setup-runtime', async () => {
        return await this.runShellBootstrap()
      })
    )

    this.disposables.push(
      this.orca.commands.register('install-model', async () => {
        return await this.runSelectedModelInstall()
      })
    )

    this.disposables.push(
      this.orca.commands.register('toggle-pet', async () => {
        if (!this.bootstrap.isShellReady()) {
          return await this.runShellBootstrap()
        }
        const modelSource = this.bootstrap.resolveModelSource(this.settings)
        if (modelSource.needsDownload) {
          return await this.runSelectedModelInstall()
        }
        const running = this.shell.isRunning()
        if (this.visible && running && this.clickMode === 'smart') {
          this.clickMode = 'always'
        } else if (this.visible && running && this.clickMode === 'always') {
          this.visible = false
          this.shell.stop()
        } else {
          this.visible = true
          this.clickMode = 'smart'
          this.startShell()
        }
        this.publishCurrentState()
        return undefined
      })
    )

    this.disposables.push(
      this.orca.events.on('agent.status.changed', (payload) => {
        this.handleAgentStatusChanged(payload)
      })
    )

    this.disposables.push(
      this.orca.events.on('workspace.changed', (payload) => {
        const ctx = payload.context
        const nextRawId = ctx?.workspaceId ?? null
        const nextName = ctx?.displayName ?? ''
        const nextCanonicalId = this.workspaces.resolveCanonicalId(nextRawId, nextName)
        if (nextCanonicalId !== this.activeWorkspaceId || nextName !== this.activeWorkspaceName) {
          this.orca.log(
            `workspace switched -> ${nextName || '(none)'} (${nextCanonicalId ?? 'null'})`
          )
          void this.syncFocusedWorkspace(nextRawId, nextName)
        }
      })
    )

    try {
      const rawSettings = await this.orca.settings.get()
      this.settings = StateMapper.normalizeSettings(rawSettings)
    } catch {
      // Fall back to defaults if settings store is not yet ready.
    }
    this.disposables.push(
      this.orca.settings.onDidChange(() => {
        void this.orca.settings
          .get()
          .then((raw) => {
            const prevPreset = this.settings.modelPreset
            this.settings = StateMapper.normalizeSettings(raw)
            const source = this.bootstrap.resolveModelSource(this.settings)
            this.publishCurrentState()
            if (
              source.needsDownload &&
              (this.settings.modelPreset !== prevPreset || !this.bootstrap.isBusy())
            ) {
              // Selecting a downloadable model in Settings triggers one-click download & deployment automatically.
              void this.runSelectedModelInstall().catch(() => {})
            }
          })
          .catch(() => {})
      })
    )

    await this.seedWorkspaceMetadata()
    await this.refreshAllWorkspaceSessions()

    mkdirSync(this.bootstrap.runtimeDir, { recursive: true })
    this.applyPinFile()
    try {
      this.pinWatcher = watch(this.bootstrap.runtimeDir, (_event, filename) => {
        if (!filename || filename.startsWith('pet-pin.json')) {
          this.applyPinFile()
        }
      })
      this.pinWatcher.unref()
    } catch {
      // Fallback poll covers platforms where fs.watch misses atomic renames.
    }
    this.pinPollTimer = setInterval(() => this.applyPinFile(), 600)
    this.pinPollTimer.unref()

    try {
      const ctx = await this.orca.host.call('workspace.readContext', undefined)
      await this.syncFocusedWorkspace(ctx?.workspaceId ?? null, ctx?.displayName ?? '')
    } catch {
      this.publishCurrentState()
    }

    if (this.visible && this.bootstrap.isShellReady()) {
      this.startShell()
    } else {
      void this.updateStatusBar()
    }
  }

  dispose(): void {
    while (this.disposables.length > 0) {
      try {
        this.disposables.pop()?.dispose()
      } catch {}
    }
    if (this.pinWatcher) {
      try {
        this.pinWatcher.close()
      } catch {}
      this.pinWatcher = null
    }
    if (this.pinPollTimer) {
      clearInterval(this.pinPollTimer)
      this.pinPollTimer = null
    }
    for (const bucket of this.buckets.values()) {
      bucket.dispose()
    }
    this.buckets.clear()
    this.sessions.clear()
    this.workspaces.clear()
    this.shell.stop()
  }
}

let activeController: Live2DPetController | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeController?.dispose()
  activeController = new Live2DPetController(orca)
  await activeController.start()
}

export function deactivate(): void {
  activeController?.dispose()
  activeController = null
}
