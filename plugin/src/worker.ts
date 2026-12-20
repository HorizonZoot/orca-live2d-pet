import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, watch, writeFileSync, existsSync, type FSWatcher } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'

type PetState = 'idle' | 'thinking' | 'waiting' | 'done' | 'error'
type ClickMode = 'smart' | 'always' | 'never'
type TargetMode = 'workspace' | 'session'
type BadgeVisibility = 'off' | 'hover' | 'always'

interface PetSettings {
  persona: string
  maxFps: number
  enableSing: boolean
  singDelaySec: number
  badgeVisibility: BadgeVisibility
}

interface WorkspaceBucket {
  panes: Map<string, PetState>
  /** True when a pane finished in the background while the user was viewing another workspace. */
  unreadDone: boolean
  /** Sticky done display timer for the focused workspace. */
  doneTimer?: ReturnType<typeof setTimeout>
  /** Transient `done` hold flag for the focused workspace. */
  holdingDone: boolean
}

interface SessionSummary {
  id: string
  workspaceId: string
  workspaceName: string
  agent: string
  title: string
  state: PetState
  updatedAt: number
}

interface PinConfig {
  mode?: TargetMode
  session_id?: string
  refresh_nonce?: number
}

const DONE_HOLD_MS = 3500
const UNASSIGNED_WS = '__unassigned__'
const HERE = dirname(fileURLToPath(import.meta.url))
const POC_ROOT = resolve(HERE, '..', '..')
const SHELL_RELEASE_EXE = join(POC_ROOT, 'shell', 'target', 'release', 'orca-live2d-pet-shell.exe')
const SHELL_DEBUG_EXE = join(POC_ROOT, 'shell', 'target', 'debug', 'orca-live2d-pet-shell.exe')
const WEB_DIR = join(POC_ROOT, 'web')
const STATE_DIR = join(POC_ROOT, 'runtime')
const STATE_FILE = join(STATE_DIR, 'pet-state.json')
const PIN_FILE = join(STATE_DIR, 'pet-pin.json')

const VALID_PERSONAS = new Set(['healing', 'tsundere', 'genki', 'airhead', 'kuudere', 'yandere'])

function resolveShellExe(): string | null {
  if (existsSync(SHELL_RELEASE_EXE)) return SHELL_RELEASE_EXE
  if (existsSync(SHELL_DEBUG_EXE)) return SHELL_DEBUG_EXE
  return null
}

function resolveOrcaDataDir(): string {
  if (process.env.APPDATA) return join(process.env.APPDATA, 'orca')
  const home = process.env.USERPROFILE || process.env.HOME || ''
  return home ? join(home, 'AppData', 'Roaming', 'orca') : ''
}

const PRIORITY: Record<PetState, number> = {
  idle: 0,
  done: 1,
  thinking: 2,
  error: 3,
  waiting: 4
}

let child: ChildProcess | null = null
let activeWorkspaceId: string | null = null
let activeWorkspaceName = ''
let lastState: PetState = 'idle'
let lastAgent = ''
let visible = true
// Default: smart pixel-level click-through (blank passes through, body is interactive/draggable).
let clickMode: ClickMode = 'smart'
let orcaOnly = true
let syncSeq = 0
let targetMode: TargetMode = 'workspace'
let pinnedSessionId = ''
let lastRefreshNonce = 0
let pinWatcher: FSWatcher | null = null
let pinPollTimer: ReturnType<typeof setInterval> | null = null
let petSettings: PetSettings = {
  persona: 'healing',
  maxFps: 30,
  enableSing: true,
  singDelaySec: 15,
  badgeVisibility: 'off'
}

function normalizeSettings(raw: Record<string, unknown> | null | undefined): PetSettings {
  const r = raw ?? {}
  const persona = typeof r.persona === 'string' && VALID_PERSONAS.has(r.persona) ? r.persona : 'healing'
  const maxFps = r.maxFps === 60 ? 60 : 30
  const enableSing = typeof r.enableSing === 'boolean' ? r.enableSing : true
  const rawDelay = typeof r.singDelaySec === 'number' && Number.isFinite(r.singDelaySec) ? Math.round(r.singDelaySec) : 15
  const singDelaySec = Math.max(0, Math.min(180, rawDelay))
  const badgeVisibility: BadgeVisibility =
    r.badgeVisibility === 'hover' || r.badgeVisibility === 'always' ? r.badgeVisibility : 'off'
  return { persona, maxFps, enableSing, singDelaySec, badgeVisibility }
}

const buckets = new Map<string, WorkspaceBucket>()
const sessions = new Map<string, SessionSummary>()
const workspaceNames = new Map<string, string>()
const historyTitles = new Map<string, string>()

function cleanSessionKeyAliases(rawId: string): string[] {
  const aliases = [rawId]
  const base = rawId.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, '') ?? ''
  if (base && base !== rawId) aliases.push(base)
  const uuidMatch = base.match(/_([0-9a-f]{8}-[0-9a-f-]{27})$/i)
  if (uuidMatch?.[1]) aliases.push(uuidMatch[1])
  return aliases
}

function lookupHistoryTitle(key: string): string | undefined {
  for (const alias of cleanSessionKeyAliases(key)) {
    const found = historyTitles.get(alias)
    if (found) return found
  }
  return undefined
}

function formatFallbackTitle(key: string): string {
  const base = key.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, '') ?? key
  const tsUuid = base.match(/^(\d{4}-\d{2}-\d{2})T[\d-]+Z_([0-9a-f]{8})/i)
  if (tsUuid) return `#${tsUuid[2]} (${tsUuid[1]})`
  return base.slice(0, 18)
}

function resolveSessionTitle(key: string, explicitTitle?: string | null, prevTitle?: string): string {
  const trimmed = explicitTitle?.trim()
  if (trimmed && !trimmed.includes(':\\') && !trimmed.startsWith('/')) return trimmed
  const fromHistory = lookupHistoryTitle(key)
  if (fromHistory) return fromHistory
  if (prevTitle && !prevTitle.includes(':\\') && !prevTitle.startsWith('C:\\')) return prevTitle
  return formatFallbackTitle(key)
}

function getBucket(wsId: string): WorkspaceBucket {
  let b = buckets.get(wsId)
  if (!b) {
    b = { panes: new Map(), unreadDone: false, holdingDone: false }
    buckets.set(wsId, b)
  }
  return b
}

function clearBucketTimer(bucket: WorkspaceBucket): void {
  if (bucket.doneTimer !== undefined) {
    clearTimeout(bucket.doneTimer)
    bucket.doneTimer = undefined
  }
}

function mapState(
  rawState: string | undefined,
  outcome?: string | undefined
): PetState {
  if (rawState === 'working') return 'thinking'
  if (rawState === 'blocked' || rawState === 'waiting') return 'waiting'
  if (rawState === 'done') {
    if (outcome === 'failure') return 'error'
    if (outcome === 'cancellation') return 'idle'
    return 'done'
  }
  return 'idle'
}

/** Computes aggregate state for one workspace strictly from its own pane records. */
function computeWorkspaceState(wsId: string | null): PetState {
  if (!wsId) return 'idle'
  const bucket = buckets.get(wsId)
  if (!bucket) return 'idle'
  let best: PetState = 'idle'
  for (const s of bucket.panes.values()) {
    if (s === 'done') {
      // Only surface `done` while holding freshly-finished turn or marked unread from background.
      if (bucket.holdingDone || bucket.unreadDone) {
        if (PRIORITY.done > PRIORITY[best]) best = 'done'
      }
      continue
    }
    if (PRIORITY[s] > PRIORITY[best]) best = s
  }
  if (best === 'idle' && (bucket.holdingDone || bucket.unreadDone)) {
    return 'done'
  }
  return best
}

function scheduleDoneRelease(orca: OrcaWorkerApi, wsId: string, bucket: WorkspaceBucket): void {
  clearBucketTimer(bucket)
  bucket.holdingDone = true
  bucket.doneTimer = setTimeout(() => {
    bucket.doneTimer = undefined
    bucket.holdingDone = false
    // Clear settled `done` pane entries after the hold window unless new state arrived.
    for (const [k, v] of bucket.panes.entries()) {
      if (v === 'done') bucket.panes.delete(k)
    }
    if (activeWorkspaceId === wsId || targetMode === 'session') {
      publishActiveWorkspace(orca)
    }
  }, DONE_HOLD_MS)
}

function buildOrderedSessions(): SessionSummary[] {
  const list = [...sessions.values()]
  list.sort((a, b) => {
    const aInActive =
      a.workspaceId === activeWorkspaceId ||
      Boolean(activeWorkspaceName && a.workspaceName === activeWorkspaceName)
        ? 0
        : 1
    const bInActive =
      b.workspaceId === activeWorkspaceId ||
      Boolean(activeWorkspaceName && b.workspaceName === activeWorkspaceName)
        ? 0
        : 1
    if (aInActive !== bInActive) return aInActive - bInActive
    if (PRIORITY[b.state] !== PRIORITY[a.state]) return PRIORITY[b.state] - PRIORITY[a.state]
    return b.updatedAt - a.updatedAt
  })
  return list.slice(0, 24)
}

function writePetState(
  state: PetState,
  agent: string,
  wsId: string | null,
  wsName: string,
  targetKey: string,
  displayLabel: string
): void {
  lastState = state
  lastAgent = agent
  const payload = JSON.stringify({
    state,
    agent,
    workspace_id: wsId ?? '',
    workspace_name: wsName,
    target_mode: targetMode,
    pinned_session_id: pinnedSessionId,
    target_key: targetKey,
    display_label: displayLabel,
    sessions: buildOrderedSessions(),
    settings: petSettings,
    click_mode: clickMode,
    orca_only: orcaOnly,
    visible,
    updatedAt: Date.now()
  })
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const tmpFile = `${STATE_FILE}.tmp`
    writeFileSync(tmpFile, payload, 'utf8')
    try {
      renameSync(tmpFile, STATE_FILE)
    } catch {
      writeFileSync(STATE_FILE, payload, 'utf8')
    }
  } catch {
    // Best-effort local state sync for PoC.
  }
}

function savePinConfig(mode: TargetMode, sessionId: string): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const payload = JSON.stringify({
      mode,
      session_id: sessionId,
      refresh_nonce: lastRefreshNonce
    })
    const tmpFile = `${PIN_FILE}.tmp`
    writeFileSync(tmpFile, payload, 'utf8')
    try {
      renameSync(tmpFile, PIN_FILE)
    } catch {
      writeFileSync(PIN_FILE, payload, 'utf8')
    }
  } catch {
    // Ignore persistence errors.
  }
}

async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  try {
    const modeLabel = !visible ? 'off' : clickMode === 'smart' ? '智能穿透' : clickMode === 'always' ? '全穿透' : '拖动'
    const pinned = targetMode === 'session' ? sessions.get(pinnedSessionId) : undefined
    const scopeTag = pinned
      ? ` [📌${pinned.agent || '会话'}:${(pinned.title || pinned.id).slice(0, 14)}]`
      : activeWorkspaceName
        ? ` [${activeWorkspaceName}]`
        : ''
    await orca.host.call('statusBar.update', {
      id: 'pet-toggle',
      text: visible ? `Live2D: ${lastState}${scopeTag} (${modeLabel})` : 'Live2D: off',
      tooltip: visible
        ? `${pinned ? `已固定会话：${pinned.title || pinned.id}` : `跟随工作区：${activeWorkspaceName || '未聚焦'}`} · 右键角色切换会话 · 点击状态栏切换穿透/隐藏`
        : '点击显示 Live2D 桌宠',
      tone:
        lastState === 'waiting'
          ? 'warning'
          : lastState === 'error'
            ? 'danger'
            : lastState === 'thinking'
              ? 'accent'
              : lastState === 'done'
                ? 'success'
                : 'neutral',
      visible: true
    })
  } catch {
    // Ignore shutdown errors.
  }
}

function publishActiveWorkspace(orca: OrcaWorkerApi): void {
  const wsId = activeWorkspaceId
  if (targetMode === 'session' && pinnedSessionId) {
    const rec = sessions.get(pinnedSessionId)
    if (rec) {
      const shortTitle = (rec.title || rec.id.slice(0, 8)).slice(0, 18)
      const prefix = rec.agent ? `${rec.agent}: ` : ''
      const displayLabel = `📌 ${prefix}${shortTitle}`
      writePetState(
        rec.state,
        displayLabel,
        rec.workspaceId,
        rec.workspaceName || activeWorkspaceName,
        `session:${rec.id}`,
        displayLabel
      )
      void updateStatusBar(orca)
      return
    }
  }
  const state = computeWorkspaceState(wsId)
  const label = activeWorkspaceName || ''
  writePetState(state, label, wsId, label, `workspace:${wsId ?? ''}`, label)
  void updateStatusBar(orca)
}

/**
 * Reconciles the focused workspace bucket from Orca's authoritative `agents.list`
 * and optional `workspace.list({ includeStatus: true })` (to catch background unread completions).
 */
async function syncFocusedWorkspace(
  orca: OrcaWorkerApi,
  wsId: string | null,
  wsName: string
): Promise<void> {
  const mySeq = ++syncSeq
  activeWorkspaceId = wsId
  activeWorkspaceName = wsName
  if (!wsId) {
    publishActiveWorkspace(orca)
    return
  }
  if (wsId && wsName) {
    workspaceNames.set(wsId, wsName)
  }
  const bucket = getBucket(wsId)
  // If user just switched into a workspace that finished in the background, surface `done` for DONE_HOLD_MS.
  const hadUnread = bucket.unreadDone
  bucket.unreadDone = false

  try {
    let listed: Awaited<ReturnType<typeof orca.host.call<'agents.list'>>>
    try {
      listed = await orca.host.call('agents.list', { workspaceId: wsId })
    } catch (err) {
      if (activeWorkspaceId === wsId) {
        listed = await orca.host.call('agents.list', undefined)
      } else {
        throw err
      }
    }
    if (mySeq !== syncSeq || activeWorkspaceId !== wsId) return
    const liveKeys = new Set<string>()
    let hasWorkingOrWaiting = false
    for (const a of listed.agents) {
      const key = a.terminalId || a.sessionId || a.title || `${a.agent ?? 'agent'}:${liveKeys.size}`
      liveKeys.add(key)
      const mapped = mapState(a.state)
      const prevSession = sessions.get(key)
      const preservedState: PetState =
        mapped === 'done' && prevSession?.state === 'error' ? 'error' : mapped
      sessions.set(key, {
        id: key,
        workspaceId: wsId,
        workspaceName: wsName || workspaceNames.get(wsId) || '',
        agent: a.agent ?? prevSession?.agent ?? '',
        title: resolveSessionTitle(key, a.title || a.task?.title, prevSession?.title),
        state: preservedState,
        updatedAt: a.stateStartedAt || prevSession?.updatedAt || Date.now()
      })
      if (mapped === 'thinking' || mapped === 'waiting') hasWorkingOrWaiting = true
      if (mapped !== 'done') {
        bucket.panes.set(key, mapped)
      } else if (hadUnread || bucket.holdingDone) {
        bucket.panes.set(key, 'done')
      } else if (bucket.panes.get(key) !== 'error') {
        bucket.panes.delete(key)
      }
    }
    // Remove closed sessions belonging to this workspace.
    for (const [sid, rec] of [...sessions.entries()]) {
      if (rec.workspaceId === wsId && !liveKeys.has(sid)) {
        sessions.delete(sid)
        if (targetMode === 'session' && pinnedSessionId === sid) {
          targetMode = 'workspace'
          pinnedSessionId = ''
          savePinConfig('workspace', '')
        }
      }
    }
    // Remove stale panes (including boot `__ws_status__`) no longer present in `agents.list`.
    for (const existingKey of [...bucket.panes.keys()]) {
      if (!liveKeys.has(existingKey) && bucket.panes.get(existingKey) !== 'error') {
        bucket.panes.delete(existingKey)
      }
    }
    if (!hasWorkingOrWaiting && hadUnread) {
      scheduleDoneRelease(orca, wsId, bucket)
    }
  } catch {
    // Keep previously tracked bucket events if query fails transiently.
  }

  if (mySeq !== syncSeq || activeWorkspaceId !== wsId) return

  // Fallback check: `workspace.list({ includeStatus: true })` captures background `done` / `unread`
  // even if the worker started after the completion event fired.
  if (!hadUnread && computeWorkspaceState(wsId) === 'idle') {
    try {
      const wsList = await orca.host.call('workspace.list', { includeStatus: true })
      if (mySeq !== syncSeq || activeWorkspaceId !== wsId) return
      const row = wsList.workspaces.find((w) => w.id === wsId)
      if (row?.status?.state === 'done' && row.status.unread) {
        scheduleDoneRelease(orca, wsId, bucket)
      } else if (row?.status?.state === 'permission') {
        bucket.panes.set('__ws_status__', 'waiting')
      } else if (row?.status?.state === 'working') {
        bucket.panes.set('__ws_status__', 'thinking')
      }
    } catch {
      // Optional enrichment only.
    }
  }

  if (mySeq !== syncSeq || activeWorkspaceId !== wsId) return
  publishActiveWorkspace(orca)
}

function handleAgentStatusChanged(
  orca: OrcaWorkerApi,
  payload: {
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
  }
): void {
  const wsId = payload.workspaceListId ?? payload.workspaceId ?? UNASSIGNED_WS
  const bucket = getBucket(wsId)
  const paneId = payload.terminalId || payload.sessionId || payload.paneKey
  bucket.panes.delete('__ws_status__')
  if (payload.paneKey !== paneId) {
    bucket.panes.delete(payload.paneKey)
    sessions.delete(payload.paneKey)
  }
  const rawState = payload.mainAgent?.state ?? payload.state
  const mapped = mapState(rawState, payload.mainAgent?.outcome)

  const prevRec = sessions.get(paneId)
  const wsName =
    (wsId === activeWorkspaceId ? activeWorkspaceName : '') ||
    workspaceNames.get(wsId) ||
    prevRec?.workspaceName ||
    ''
  sessions.set(paneId, {
    id: paneId,
    workspaceId: wsId,
    workspaceName: wsName,
    agent: prevRec?.agent ?? '',
    title: resolveSessionTitle(paneId, payload.title, prevRec?.title),
    state: mapped,
    updatedAt: Date.now()
  })

  if (mapped === 'thinking' || mapped === 'waiting') {
    clearBucketTimer(bucket)
    bucket.holdingDone = false
    bucket.unreadDone = false
    bucket.panes.set(paneId, mapped)
  } else if (mapped === 'error') {
    clearBucketTimer(bucket)
    bucket.holdingDone = false
    bucket.panes.set(paneId, 'error')
  } else if (mapped === 'done') {
    bucket.panes.set(paneId, 'done')
    if (wsId === activeWorkspaceId) {
      scheduleDoneRelease(orca, wsId, bucket)
    } else {
      // Finished in background: remember until the user switches to that workspace.
      bucket.unreadDone = true
    }
  } else {
    bucket.panes.delete(paneId)
  }

  if (
    targetMode === 'session' ||
    wsId === activeWorkspaceId ||
    (activeWorkspaceId === null && wsId === UNASSIGNED_WS)
  ) {
    publishActiveWorkspace(orca)
  }
}

async function refreshAllWorkspaceSessions(orca: OrcaWorkerApi): Promise<void> {
  try {
    if (orca.host.has('agent.listSessions')) {
      const hist = await orca.host.call('agent.listSessions', { limit: 100 })
      for (const item of hist.sessions) {
        const t = item.title?.trim()
        if (!t) continue
        for (const alias of cleanSessionKeyAliases(item.sessionId)) {
          historyTitles.set(alias, t)
        }
      }
    }
  } catch {
    // Optional title enrichment only.
  }

  try {
    const wsList = await orca.host.call('workspace.list', { includeStatus: true })
    for (const w of wsList.workspaces) {
      workspaceNames.set(w.id, w.name)
    }
    for (const w of wsList.workspaces.slice(0, 16)) {
      try {
        const listed = await orca.host.call('agents.list', { workspaceId: w.id })
        const liveIds = new Set<string>()
        for (const a of listed.agents) {
          const key = a.terminalId || a.sessionId || a.title || `${a.agent ?? 'agent'}:${liveIds.size}`
          liveIds.add(key)
          const mapped = mapState(a.state)
          const prev = sessions.get(key)
          sessions.set(key, {
            id: key,
            workspaceId: w.id,
            workspaceName: w.name,
            agent: a.agent ?? prev?.agent ?? '',
            title: resolveSessionTitle(key, a.title || a.task?.title, prev?.title),
            state: mapped === 'done' && prev?.state === 'error' ? 'error' : mapped,
            updatedAt: a.stateStartedAt || prev?.updatedAt || Date.now()
          })
        }
        for (const [sid, rec] of [...sessions.entries()]) {
          if (rec.workspaceId === w.id && !liveIds.has(sid)) {
            sessions.delete(sid)
            if (targetMode === 'session' && pinnedSessionId === sid) {
              targetMode = 'workspace'
              pinnedSessionId = ''
              savePinConfig('workspace', '')
            }
          }
        }
      } catch {
        // Ignore workspaces without accessible agent lists.
      }
    }
  } catch {
    // Non-fatal.
  }
}

let lastPinRaw = ''
function applyPinFile(orca: OrcaWorkerApi): void {
  if (!existsSync(PIN_FILE)) return
  let raw = ''
  try {
    raw = readFileSync(PIN_FILE, 'utf8')
  } catch {
    return
  }
  if (!raw.trim() || raw === lastPinRaw) return
  try {
    const parsed = JSON.parse(raw) as PinConfig
    lastPinRaw = raw
    const nextMode: TargetMode = parsed.mode === 'session' && parsed.session_id ? 'session' : 'workspace'
    const nextSession = nextMode === 'session' ? String(parsed.session_id ?? '') : ''
    const nonce = typeof parsed.refresh_nonce === 'number' ? parsed.refresh_nonce : lastRefreshNonce
    const changed = nextMode !== targetMode || nextSession !== pinnedSessionId
    targetMode = nextMode
    pinnedSessionId = nextSession
    if (nonce !== lastRefreshNonce) {
      lastRefreshNonce = nonce
      void refreshAllWorkspaceSessions(orca).then(() => publishActiveWorkspace(orca))
      return
    }
    if (changed) {
      orca.log(`target switched -> mode=${targetMode} session=${pinnedSessionId || '(none)'}`)
      if (targetMode === 'session' && !sessions.has(pinnedSessionId)) {
        void refreshAllWorkspaceSessions(orca).then(() => publishActiveWorkspace(orca))
      } else {
        publishActiveWorkspace(orca)
      }
    }
  } catch {
    // Wait for next complete write.
  }
}

function startShell(orca: OrcaWorkerApi): void {
  if (child && child.exitCode === null) return
  const shellExe = resolveShellExe()
  if (!shellExe) {
    orca.log(`shell exe not built yet: ${SHELL_RELEASE_EXE}`)
    return
  }
  publishActiveWorkspace(orca)
  const orcaDataDir = resolveOrcaDataDir()
  const args = ['--web-dir', WEB_DIR, '--state-file', STATE_FILE, '--parent-pid', String(process.pid)]
  if (orcaDataDir) {
    args.push('--orca-data-dir', orcaDataDir)
  }
  const proc = spawn(shellExe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false })
  proc.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString('utf8').trim()
    if (line) orca.log(line)
  })
  proc.on('exit', (code) => {
    orca.log(`shell exited with code ${String(code)}`)
    if (child === proc) {
      child = null
      if (visible) {
        visible = false
        publishActiveWorkspace(orca)
      }
    }
  })
  proc.unref()
  child = proc
}

function stopShell(): void {
  if (!child) return
  const proc = child
  child = null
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

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Status bar click cycles: smart -> always -> hidden -> smart
  orca.commands.register('toggle-pet', async () => {
    const shellRunning = Boolean(child && child.exitCode === null)
    if (visible && shellRunning && clickMode === 'smart') {
      clickMode = 'always'
    } else if (visible && shellRunning && clickMode === 'always') {
      visible = false
      stopShell()
    } else {
      visible = true
      clickMode = 'smart'
      startShell(orca)
    }
    publishActiveWorkspace(orca)
  })

  // Track every agent status update per workspace (never cross-contaminate buckets).
  orca.events.on('agent.status.changed', (payload) => {
    handleAgentStatusChanged(orca, payload)
  })

  // Track active workspace switches in real time.
  orca.events.on('workspace.changed', (payload) => {
    const ctx = payload.context
    const nextWsId = ctx?.workspaceId ?? null
    const nextWsName = ctx?.displayName ?? ''
    if (nextWsId !== activeWorkspaceId || nextWsName !== activeWorkspaceName) {
      orca.log(`workspace switched -> ${nextWsName || '(none)'} (${nextWsId ?? 'null'})`)
      void syncFocusedWorkspace(orca, nextWsId, nextWsName)
    }
  })

  // Load & subscribe to plugin settings (`settings:own`).
  try {
    const rawSettings = await orca.settings.get()
    petSettings = normalizeSettings(rawSettings)
  } catch {
    // Fall back to defaults if settings store is not yet ready.
  }
  orca.settings.onDidChange(() => {
    void orca.settings
      .get()
      .then((raw) => {
        petSettings = normalizeSettings(raw)
        publishActiveWorkspace(orca)
      })
      .catch(() => {})
  })

  // Seed initial unread completions & open sessions from workspaces.
  try {
    const wsList = await orca.host.call('workspace.list', { includeStatus: true })
    for (const w of wsList.workspaces) {
      workspaceNames.set(w.id, w.name)
      if (!w.status) continue
      const bucket = getBucket(w.id)
      if (w.status.state === 'done' && w.status.unread) bucket.unreadDone = true
      else if (w.status.state === 'permission') bucket.panes.set('__ws_status__', 'waiting')
      else if (w.status.state === 'working') bucket.panes.set('__ws_status__', 'thinking')
    }
  } catch {
    // Non-fatal.
  }

  await refreshAllWorkspaceSessions(orca)
  mkdirSync(STATE_DIR, { recursive: true })
  applyPinFile(orca)
  try {
    pinWatcher = watch(STATE_DIR, (_event, filename) => {
      if (!filename || filename.startsWith('pet-pin.json')) {
        applyPinFile(orca)
      }
    })
    pinWatcher.unref()
  } catch {
    // Fallback poll covers platforms where fs.watch misses atomic renames.
  }
  pinPollTimer = setInterval(() => applyPinFile(orca), 600)
  pinPollTimer.unref()

  // Initial focused workspace read.
  try {
    const ctx = await orca.host.call('workspace.readContext', undefined)
    await syncFocusedWorkspace(orca, ctx?.workspaceId ?? null, ctx?.displayName ?? '')
  } catch {
    publishActiveWorkspace(orca)
  }

  if (visible) startShell(orca)
}

export function deactivate(): void {
  if (pinWatcher) {
    try {
      pinWatcher.close()
    } catch {}
    pinWatcher = null
  }
  if (pinPollTimer) {
    clearInterval(pinPollTimer)
    pinPollTimer = null
  }
  for (const bucket of buckets.values()) {
    clearBucketTimer(bucket)
  }
  buckets.clear()
  sessions.clear()
  stopShell()
}
