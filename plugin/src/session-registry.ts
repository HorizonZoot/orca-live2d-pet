import {
  DONE_HOLD_MS,
  STATE_PRIORITY,
  type PetState,
  type SessionSummary
} from './types'

/**
 * Encapsulates per-workspace pane state aggregation and sticky `done` hold timers.
 */
export class WorkspaceBucket {
  readonly workspaceId: string
  private readonly panes = new Map<string, PetState>()
  private doneTimer: ReturnType<typeof setTimeout> | undefined
  unreadDone = false
  holdingDone = false

  constructor(workspaceId: string) {
    this.workspaceId = workspaceId
  }

  setPane(key: string, state: PetState): void {
    this.panes.set(key, state)
  }

  getPane(key: string): PetState | undefined {
    return this.panes.get(key)
  }

  deletePane(key: string): void {
    this.panes.delete(key)
  }

  paneKeys(): string[] {
    return [...this.panes.keys()]
  }

  clearTimer(): void {
    if (this.doneTimer !== undefined) {
      clearTimeout(this.doneTimer)
      this.doneTimer = undefined
    }
  }

  scheduleDoneRelease(onReleased: () => void): void {
    this.clearTimer()
    this.holdingDone = true
    this.doneTimer = setTimeout(() => {
      this.doneTimer = undefined
      this.holdingDone = false
      for (const [k, v] of this.panes.entries()) {
        if (v === 'done') this.panes.delete(k)
      }
      onReleased()
    }, DONE_HOLD_MS)
  }

  computeAggregateState(): PetState {
    let best: PetState = 'idle'
    for (const s of this.panes.values()) {
      if (s === 'done') {
        if (this.holdingDone || this.unreadDone) {
          if (STATE_PRIORITY.done > STATE_PRIORITY[best]) best = 'done'
        }
        continue
      }
      if (STATE_PRIORITY[s] > STATE_PRIORITY[best]) best = s
    }
    if (best === 'idle' && (this.holdingDone || this.unreadDone)) {
      return 'done'
    }
    return best
  }

  dispose(): void {
    this.clearTimer()
    this.panes.clear()
  }

  mergeFrom(other: WorkspaceBucket, onReleased: () => void): void {
    for (const [k, state] of other.panes.entries()) {
      const existing = this.panes.get(k)
      if (!existing || STATE_PRIORITY[state] >= STATE_PRIORITY[existing]) {
        this.panes.set(k, state)
      }
    }
    if (other.unreadDone) this.unreadDone = true
    if (other.holdingDone && !this.holdingDone) {
      this.scheduleDoneRelease(onReleased)
    }
    other.dispose()
  }
}

/**
 * Maintains canonical session records across workspaces with human-readable title enrichment.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, SessionSummary>()
  private readonly historyTitles = new Map<string, string>()

  private static extractKeyAliases(rawId: string): string[] {
    const aliases = [rawId]
    const base = rawId.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, '') ?? ''
    if (base && base !== rawId) aliases.push(base)
    const uuidMatch = base.match(/_([0-9a-f]{8}-[0-9a-f-]{27})$/i)
    if (uuidMatch?.[1]) aliases.push(uuidMatch[1])
    return aliases
  }

  private static formatFallbackTitle(key: string): string {
    const base = key.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, '') ?? key
    const tsUuid = base.match(/^(\d{4}-\d{2}-\d{2})T[\d-]+Z_([0-9a-f]{8})/i)
    if (tsUuid) return `#${tsUuid[2]} (${tsUuid[1]})`
    return base.slice(0, 18)
  }

  recordHistoryTitle(sessionId: string, title: string | null | undefined): void {
    const trimmed = title?.trim()
    if (!trimmed) return
    for (const alias of SessionRegistry.extractKeyAliases(sessionId)) {
      this.historyTitles.set(alias, trimmed)
    }
  }

  resolveTitle(key: string, explicitTitle?: string | null, prevTitle?: string): string {
    const trimmed = explicitTitle?.trim()
    if (trimmed && !trimmed.includes(':\\') && !trimmed.startsWith('/')) {
      return trimmed
    }
    for (const alias of SessionRegistry.extractKeyAliases(key)) {
      const fromHistory = this.historyTitles.get(alias)
      if (fromHistory) return fromHistory
    }
    if (prevTitle && !prevTitle.includes(':\\') && !prevTitle.startsWith('/')) {
      return prevTitle
    }
    return SessionRegistry.formatFallbackTitle(key)
  }

  get(sessionId: string): SessionSummary | undefined {
    return this.sessions.get(sessionId)
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  upsert(entry: SessionSummary): void {
    this.sessions.set(entry.id, entry)
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /**
   * Prunes closed sessions belonging to `workspaceId` and returns any removed IDs.
   */
  pruneClosedForWorkspace(workspaceId: string, liveIds: ReadonlySet<string>): string[] {
    const removed: string[] = []
    for (const [sid, rec] of [...this.sessions.entries()]) {
      if (rec.workspaceId === workspaceId && !liveIds.has(sid)) {
        this.sessions.delete(sid)
        removed.push(sid)
      }
    }
    return removed
  }

  buildOrderedList(
    activeWorkspaceId: string | null,
    activeWorkspaceName: string,
    limit = 24
  ): SessionSummary[] {
    const list = [...this.sessions.values()]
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
      if (STATE_PRIORITY[b.state] !== STATE_PRIORITY[a.state]) {
        return STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state]
      }
      return b.updatedAt - a.updatedAt
    })
    return list.slice(0, limit)
  }

  clear(): void {
    this.sessions.clear()
    this.historyTitles.clear()
  }

  reconcileWorkspaces(
    resolveFn: (wsId: string, wsName: string) => { id: string; name: string }
  ): void {
    for (const rec of this.sessions.values()) {
      const resolved = resolveFn(rec.workspaceId, rec.workspaceName)
      if (resolved.id && resolved.id !== rec.workspaceId) {
        rec.workspaceId = resolved.id
      }
      if (resolved.name && !rec.workspaceName) {
        rec.workspaceName = resolved.name
      }
    }
  }
}
