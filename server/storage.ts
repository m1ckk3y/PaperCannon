import fs from 'node:fs'
import path from 'node:path'
import type { PaperSnapshot } from './paper.ts'
import type {
  AlertConfig,
  PresetRecord,
  ReplayRecording,
  ReplayRecordingMeta,
  RuntimeSettings,
  SpreadResult,
} from './types.ts'

const RECORDING_ID_RE = /^[A-Za-z0-9_-]{1,48}$/
const MAX_RECORDINGS = 30
const SAVE_DEBOUNCE_MS = 1_500

export interface PersistedState {
  version: 1
  savedAt: string
  symbols: string[]
  settings: Partial<RuntimeSettings>
  presets: PresetRecord[]
  alerts: AlertConfig
  opportunities: SpreadResult[]
  paper: PaperSnapshot
}

export function validateRecordingId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('recording id must be a string')
  }
  const id = raw.trim()
  if (!RECORDING_ID_RE.test(id)) {
    throw new Error('recording id must be 1-48 chars (letters, digits, _, -)')
  }
  return id
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(data, null, 2)
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, filePath)
}

export class LocalStorageStore {
  private readonly baseDir: string
  private readonly statePath: string
  private readonly recordingsDir: string
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private pendingProvider: (() => PersistedState) | null = null

  constructor(persistDir: string) {
    this.baseDir = path.resolve(persistDir)
    this.statePath = path.join(this.baseDir, 'state.json')
    this.recordingsDir = path.join(this.baseDir, 'recordings')
  }

  private resolveRecordingPath(id: string): string {
    const cleanId = validateRecordingId(id)
    const dir = path.resolve(this.recordingsDir)
    const target = path.resolve(dir, `${cleanId}.json`)
    if (!target.startsWith(`${dir}${path.sep}`)) {
      throw new Error('invalid recording path')
    }
    return target
  }

  loadState(): PersistedState | null {
    try {
      if (!fs.existsSync(this.statePath)) return null
      const raw = fs.readFileSync(this.statePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedState>
      if (!parsed || parsed.version !== 1 || !parsed.paper) return null
      return parsed as PersistedState
    } catch {
      return null
    }
  }

  saveStateNow(state: PersistedState): void {
    try {
      writeJsonAtomic(this.statePath, state)
    } catch (err) {
      console.warn(
        `[Storage] Failed to save state: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  scheduleSave(provider: () => PersistedState): void {
    this.pendingProvider = provider
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      const fn = this.pendingProvider
      this.pendingProvider = null
      if (fn) this.saveStateNow(fn())
    }, SAVE_DEBOUNCE_MS)
  }

  flushSave(provider?: () => PersistedState): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    const fn = provider ?? this.pendingProvider
    this.pendingProvider = null
    if (fn) {
      this.saveStateNow(fn())
    }
  }

  listRecordings(): ReplayRecordingMeta[] {
    try {
      if (!fs.existsSync(this.recordingsDir)) return []
      const entries = fs.readdirSync(this.recordingsDir)
      const list: ReplayRecordingMeta[] = []
      for (const file of entries) {
        if (!file.endsWith('.json')) continue
        const id = file.slice(0, -5)
        if (!RECORDING_ID_RE.test(id)) continue
        try {
          const rec = this.loadRecording(id)
          if (rec) {
            list.push({
              id: rec.id,
              name: rec.name,
              created_at: rec.created_at,
              symbols: rec.symbols,
              frame_count: rec.frame_count,
              builtin: false,
            })
          }
        } catch {
          // Skip corrupted file
        }
      }
      return list.sort((a, b) => b.created_at.localeCompare(a.created_at))
    } catch {
      return []
    }
  }

  loadRecording(id: string): ReplayRecording | null {
    const filePath = this.resolveRecordingPath(id)
    try {
      if (!fs.existsSync(filePath)) return null
      const raw = fs.readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw) as ReplayRecording
      if (!parsed || !Array.isArray(parsed.frames)) return null
      return parsed
    } catch {
      return null
    }
  }

  saveRecording(recording: ReplayRecording): ReplayRecordingMeta {
    const cleanId = validateRecordingId(recording.id)
    const existing = this.listRecordings()
    if (existing.length >= MAX_RECORDINGS && !existing.some((r) => r.id === cleanId)) {
      throw new Error(`maximum of ${MAX_RECORDINGS} saved recordings reached`)
    }
    const filePath = this.resolveRecordingPath(cleanId)
    const clean: ReplayRecording = {
      id: cleanId,
      name: String(recording.name).slice(0, 64),
      created_at: recording.created_at,
      symbols: [...recording.symbols],
      frame_count: recording.frames.length,
      builtin: false,
      frames: recording.frames,
    }
    writeJsonAtomic(filePath, clean)
    return {
      id: clean.id,
      name: clean.name,
      created_at: clean.created_at,
      symbols: clean.symbols,
      frame_count: clean.frame_count,
      builtin: false,
    }
  }

  deleteRecording(id: string): boolean {
    const filePath = this.resolveRecordingPath(id)
    if (!fs.existsSync(filePath)) return false
    fs.unlinkSync(filePath)
    return true
  }
}
