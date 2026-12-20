import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'

type PetState = 'idle' | 'thinking' | 'waiting' | 'done' | 'error'
type ClickMode = 'smart' | 'always' | 'never'

interface WorkspaceBucket {
  panes: Map<string, PetState>
  /** True when a pane finished in the background while the user was viewing another workspace. */
  unreadDone: boolean
  /** Sticky done display timer for the focused workspace. */
  doneTimer?: ReturnType<typeof setTimeout>
  /** Transient `done` hold flag for the focused workspace. */
  holdingDone: boolean
}

const DONE_HOLD_MS = 3500
const UNASSIGNED_WS = '__unassigned__'
const HERE = dirname(fileURLToPath(import.meta.url))
const POC_ROOT = resolve(HERE, '..', '..')
const SHELL_EXE = join(POC_ROOT, 'shell', 'target', 'debug', 'orca-live2d-pet-shell.exe')
const WEB_DIR = join(POC_ROOT, 'web')
const STATE_DIR = join(POC_ROOT, 'runtime')
const STATE_FILE = join(STATE_DIR, 'pet-state.json')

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

const buckets = new Map<string, WorkspaceBucket>()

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
    if (activeWorkspaceId === wsId) {
      publishActiveWorkspace(orca)
    }
  }, DONE_HOLD_MS)
}

function writePetState(state: PetState, agent: string, wsId: string | null, wsName: string): void {
  lastState = state
  lastAgent = agent
  const payload = JSON.stringify({
    state,
    agent,
    workspace_id: wsId ?? '',
    workspace_name: wsName,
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

async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  try {
    const modeLabel = !visible ? 'off' : clickMode === 'smart' ? '智能穿透' : clickMode === 'always' ? '全穿透' : '拖动'
    const wsTag = activeWorkspaceName ? ` [${activeWorkspaceName}]` : ''
    await orca.host.call('statusBar.update', {
      id: 'pet-toggle',
      text: visible ? `Live2D: ${lastState}${wsTag} (${modeLabel})` : 'Live2D: off',
      tooltip: visible
        ? `当前工作区：${activeWorkspaceName || '未聚焦'} · 点击切换：智能穿透 → 全穿透 → 隐藏 · Ctrl+滚轮缩放`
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
  const state = computeWorkspaceState(wsId)
  const label = activeWorkspaceName || ''
  writePetState(state, label, wsId, label)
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
      if (mapped === 'thinking' || mapped === 'waiting') hasWorkingOrWaiting = true
      if (mapped !== 'done') {
        bucket.panes.set(key, mapped)
      } else if (hadUnread || bucket.holdingDone) {
        bucket.panes.set(key, 'done')
      } else if (bucket.panes.get(key) !== 'error') {
        bucket.panes.delete(key)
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
  }
  const rawState = payload.mainAgent?.state ?? payload.state
  const mapped = mapState(rawState, payload.mainAgent?.outcome)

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

  if (wsId === activeWorkspaceId || (activeWorkspaceId === null && wsId === UNASSIGNED_WS)) {
    publishActiveWorkspace(orca)
  }
}

function startShell(orca: OrcaWorkerApi): void {
  if (child && child.exitCode === null) return
  if (!existsSync(SHELL_EXE)) {
    orca.log(`shell exe not built yet: ${SHELL_EXE}`)
    return
  }
  writePetState(lastState, lastAgent, activeWorkspaceId, activeWorkspaceName)
  const proc = spawn(
    SHELL_EXE,
    ['--web-dir', WEB_DIR, '--state-file', STATE_FILE, '--parent-pid', String(process.pid)],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false }
  )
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
        writePetState(lastState, lastAgent, activeWorkspaceId, activeWorkspaceName)
        void updateStatusBar(orca)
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

  // Seed initial unread completions from all workspaces so switching into one immediately shows `done`.
  try {
    const wsList = await orca.host.call('workspace.list', { includeStatus: true })
    for (const w of wsList.workspaces) {
      if (!w.status) continue
      const bucket = getBucket(w.id)
      if (w.status.state === 'done' && w.status.unread) bucket.unreadDone = true
      else if (w.status.state === 'permission') bucket.panes.set('__ws_status__', 'waiting')
      else if (w.status.state === 'working') bucket.panes.set('__ws_status__', 'thinking')
    }
  } catch {
    // Non-fatal.
  }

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
  for (const bucket of buckets.values()) {
    clearBucketTimer(bucket)
  }
  buckets.clear()
  stopShell()
}
