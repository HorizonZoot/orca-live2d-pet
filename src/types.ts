export type PetState = 'idle' | 'thinking' | 'waiting' | 'done' | 'error'
export type ClickMode = 'smart' | 'always' | 'never'
export type TargetMode = 'workspace' | 'session'
export type BadgeVisibility = 'off' | 'hover' | 'always'
export type ModelPresetId =
  | 'hiyori'
  | 'haru'
  | 'mao'
  | 'mark'
  | 'natori'
  | 'ds-h-v3'
  | 'gpt-little'
  | 'gemini-little'
  | 'claude-little'
  | 'custom'

export interface PetSettings {
  modelPreset: ModelPresetId
  persona: string
  maxFps: number
  enableSing: boolean
  singDelaySec: number
  badgeVisibility: BadgeVisibility
  customModelPath: string
  releaseRepo: string
  downloadMirror: string
}

export interface SessionSummary {
  id: string
  workspaceId: string
  workspaceName: string
  agent: string
  title: string
  state: PetState
  updatedAt: number
}

export interface PinConfig {
  mode?: TargetMode
  session_id?: string
  refresh_nonce?: number
}

export interface PetStateSnapshot {
  state: PetState
  agent: string
  workspace_id: string
  workspace_name: string
  target_mode: TargetMode
  pinned_session_id: string
  target_key: string
  display_label: string
  model_id: string
  model_url: string
  custom_model_dir: string
  sessions: SessionSummary[]
  settings: PetSettings
  click_mode: ClickMode
  orca_only: boolean
  visible: boolean
  updatedAt: number
}

export const DONE_HOLD_MS = 3500
export const UNASSIGNED_WS = '__unassigned__'
export const DEFAULT_RELEASE_REPO = 'HorizonZoot/orca-live2d-pet'
export const UPSTREAM_MODELS_REPO = 'MurasameCyan/ccgui-plugin-live2d-pets'

export const STATE_PRIORITY: Readonly<Record<PetState, number>> = {
  idle: 0,
  done: 1,
  thinking: 2,
  error: 3,
  waiting: 4
}

const VALID_PERSONAS = new Set([
  'healing',
  'tsundere',
  'genki',
  'airhead',
  'kuudere',
  'yandere'
])

const VALID_MODEL_PRESETS = new Set<ModelPresetId>([
  'hiyori',
  'haru',
  'mao',
  'mark',
  'natori',
  'ds-h-v3',
  'gpt-little',
  'gemini-little',
  'claude-little',
  'custom'
])

export class StateMapper {
  static fromAgentState(rawState: string | undefined, outcome?: string): PetState {
    if (rawState === 'working') return 'thinking'
    if (rawState === 'blocked' || rawState === 'waiting') return 'waiting'
    if (rawState === 'done') {
      if (outcome === 'failure') return 'error'
      if (outcome === 'cancellation') return 'idle'
      return 'done'
    }
    return 'idle'
  }

  static normalizeSettings(raw: Record<string, unknown> | null | undefined): PetSettings {
    const src = raw ?? {}
    const modelPreset: ModelPresetId =
      typeof src.modelPreset === 'string' && VALID_MODEL_PRESETS.has(src.modelPreset as ModelPresetId)
        ? (src.modelPreset as ModelPresetId)
        : 'hiyori'
    const persona =
      typeof src.persona === 'string' && VALID_PERSONAS.has(src.persona)
        ? src.persona
        : 'healing'
    const maxFps = src.maxFps === 60 ? 60 : 30
    const enableSing = typeof src.enableSing === 'boolean' ? src.enableSing : true
    const rawDelay =
      typeof src.singDelaySec === 'number' && Number.isFinite(src.singDelaySec)
        ? Math.round(src.singDelaySec)
        : 15
    const singDelaySec = Math.max(0, Math.min(180, rawDelay))
    const badgeVisibility: BadgeVisibility =
      src.badgeVisibility === 'hover' || src.badgeVisibility === 'always'
        ? src.badgeVisibility
        : 'off'
    const customModelPath =
      typeof src.customModelPath === 'string' ? src.customModelPath.trim() : ''
    const releaseRepo =
      typeof src.releaseRepo === 'string' && src.releaseRepo.trim()
        ? src.releaseRepo.trim()
        : DEFAULT_RELEASE_REPO
    const downloadMirror =
      typeof src.downloadMirror === 'string' ? src.downloadMirror.trim() : ''

    return {
      modelPreset,
      persona,
      maxFps,
      enableSing,
      singDelaySec,
      badgeVisibility,
      customModelPath,
      releaseRepo,
      downloadMirror
    }
  }
}
