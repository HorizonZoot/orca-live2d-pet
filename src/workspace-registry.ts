export interface WorkspaceListEntry {
  id: string
  name: string
  path?: string | null
}

/**
 * Unifies Orca's dual workspace identifier formats (`identity:wt2:local:...` vs `repoId::path`)
 * into a single canonical workspace ID so folder workspaces and git worktrees never diverge.
 */
export class WorkspaceRegistry {
  private readonly knownCanonicals = new Set<string>()
  private readonly aliasToCanonical = new Map<string, string>()
  private readonly namesByCanonical = new Map<string, string>()
  private readonly nameToCanonical = new Map<string, string>()
  private readonly ambiguousNames = new Set<string>()

  private static normalizePath(rawPath: string): string {
    return rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }

  private static extractEmbeddedPath(rawId: string): string | null {
    const sepIdx = rawId.indexOf('::')
    if (sepIdx > 0 && sepIdx + 2 < rawId.length) {
      return rawId.slice(sepIdx + 2)
    }
    return null
  }

  registerListRow(row: WorkspaceListEntry): void {
    const canonical = row.id
    this.knownCanonicals.add(canonical)
    this.aliasToCanonical.set(canonical, canonical)
    if (row.name) {
      this.namesByCanonical.set(canonical, row.name)
      const nameKey = row.name.trim().toLowerCase()
      const existing = this.nameToCanonical.get(nameKey)
      if (existing && existing !== canonical) {
        this.ambiguousNames.add(nameKey)
      } else if (!this.ambiguousNames.has(nameKey)) {
        this.nameToCanonical.set(nameKey, canonical)
      }
    }
    if (row.path) {
      const pathKey = `path:${WorkspaceRegistry.normalizePath(row.path)}`
      this.aliasToCanonical.set(pathKey, canonical)
    }
  }

  recordObservedName(canonicalId: string, displayName: string): void {
    if (canonicalId && displayName) {
      this.namesByCanonical.set(canonicalId, displayName)
    }
  }

  isKnown(rawId: string | null | undefined): boolean {
    if (!rawId) return false
    if (this.knownCanonicals.has(rawId) || this.aliasToCanonical.has(rawId)) return true
    const embeddedPath = WorkspaceRegistry.extractEmbeddedPath(rawId)
    if (embeddedPath) {
      return this.aliasToCanonical.has(`path:${WorkspaceRegistry.normalizePath(embeddedPath)}`)
    }
    return this.aliasToCanonical.has(`path:${WorkspaceRegistry.normalizePath(rawId)}`)
  }

  resolveCanonicalId(rawId: string | null | undefined, displayName?: string): string | null {
    if (!rawId) return null
    const direct = this.aliasToCanonical.get(rawId)
    if (direct) return direct

    const embeddedPath = WorkspaceRegistry.extractEmbeddedPath(rawId)
    if (embeddedPath) {
      const byEmbedded = this.aliasToCanonical.get(
        `path:${WorkspaceRegistry.normalizePath(embeddedPath)}`
      )
      if (byEmbedded) {
        this.aliasToCanonical.set(rawId, byEmbedded)
        return byEmbedded
      }
    }

    const byRawPath = this.aliasToCanonical.get(`path:${WorkspaceRegistry.normalizePath(rawId)}`)
    if (byRawPath) {
      this.aliasToCanonical.set(rawId, byRawPath)
      return byRawPath
    }

    if (displayName) {
      const nameKey = displayName.trim().toLowerCase()
      if (!this.ambiguousNames.has(nameKey)) {
        const byName = this.nameToCanonical.get(nameKey)
        if (byName) {
          this.aliasToCanonical.set(rawId, byName)
          return byName
        }
      }
    }

    return rawId
  }

  /**
   * Resolves and cross-links `workspaceListId` + `workspaceId` pairs emitted by `agent.status.changed`.
   */
  resolveFromPair(
    listId: string | null | undefined,
    rawId: string | null | undefined,
    displayName?: string
  ): string | null {
    const cList = listId ? this.resolveCanonicalId(listId, displayName) : null
    const cRaw = rawId ? this.resolveCanonicalId(rawId, displayName) : null
    const canonical =
      (cList && this.knownCanonicals.has(cList) ? cList : null) ??
      (cRaw && this.knownCanonicals.has(cRaw) ? cRaw : null) ??
      cList ??
      cRaw
    if (canonical) {
      if (listId && listId !== canonical) this.aliasToCanonical.set(listId, canonical)
      if (rawId && rawId !== canonical) this.aliasToCanonical.set(rawId, canonical)
    }
    return canonical
  }

  getName(workspaceId: string | null | undefined): string {
    if (!workspaceId) return ''
    const canonical = this.resolveCanonicalId(workspaceId) ?? workspaceId
    return this.namesByCanonical.get(canonical) ?? ''
  }

  clear(): void {
    this.knownCanonicals.clear()
    this.aliasToCanonical.clear()
    this.namesByCanonical.clear()
    this.nameToCanonical.clear()
    this.ambiguousNames.clear()
  }
}
