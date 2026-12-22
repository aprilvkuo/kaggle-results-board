import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import {
  collectRsiExperimentsSnapshot,
  enforceExperimentsPayloadBudget,
  MAX_EXPERIMENTS_SNAPSHOT_BYTES
} from './experiments-probe'
import {
  buildExecEnv,
  collectKaggleSnapshot,
  collectOrcaBotItems,
  defaultExecRunner,
  enforceSnapshotPayloadBudget,
  MAX_SNAPSHOT_BYTES,
  sanitizeLoopbackHttpUrl,
  sanitizeOrcaBotName,
  type CommandExecFn
} from './probe'
import {
  buildStatusBarSummary,
  clampInteger,
  computeOptimizationSummary,
  DEFAULT_UI_FILTERS,
  isFrameworkTrackText,
  matchCompetitionSlugFromText,
  normalizeOrcaItemStatus,
  normalizeUiFilterState
} from './scoring'
import type {
  DefaultAccountScope,
  KaggleBoardSnapshot,
  PluginSettings,
  RsiExperimentsSnapshot,
  StatusBarMode,
  StatusBarSummary,
  UiFilterState
} from './types'

export const PANEL_ID = 'board'
export const STATUS_BAR_ITEM_ID = 'summary'
export const OPEN_COMMAND_ID = 'kaggle-results-board.open'
export const REFRESH_COMMAND_ID = 'kaggle-results-board.refresh'
export const DEFAULT_FILTER_CACHE_PATH = join(
  homedir(),
  '.cache',
  'orca-kaggle-results-board',
  'ui-filters.json'
)
export const DEFAULT_RESULTS_CACHE_PATH = join(
  homedir(),
  '.cache',
  'orca-kaggle-results-board',
  'results-v1.json'
)
export const LEGACY_SNAPSHOT_CACHE_PATH = join(
  homedir(),
  '.cache',
  'orca-kaggle-results-board',
  'snapshot-v1.json'
)
export const DEFAULT_SNAPSHOT_CACHE_PATH = DEFAULT_RESULTS_CACHE_PATH
export const DEFAULT_EXPERIMENTS_CACHE_PATH = join(
  homedir(),
  '.cache',
  'orca-kaggle-results-board',
  'experiments-v1.json'
)
export const BOOT_REFRESH_DELAY_MS = 1200

const PLUGIN_KEY_CANDIDATES = ['aprilvkuo.kaggle-results-board', 'local.kaggle-results-board']
const CACHE_TTL_MS = 5000
const MAX_PERSISTED_SNAPSHOT_BYTES = 180 * 1024
const MAX_PERSISTED_EXPERIMENTS_BYTES = 180 * 1024

export const DEFAULT_SETTINGS: PluginSettings = {
  sshHosts: 'gpu3_ali,gpu3',
  dbPath: '/mnt/disk2/guohongjie_home/Projects/kaggle_dashboard/data/dashboard.db',
  dashboardUrl: 'https://kaggle.egguo.com',
  refreshIntervalSec: 120,
  sshTimeoutSec: 12,
  statusBarMode: 'summary',
  dbUsername: '',
  defaultAccountScope: 'primary',
  defaultAccount: '',
  enableOptimizationTracking: true,
  gpuPoolOwner: 'guohongjie',
  gpuPoolApiUrl: 'http://127.0.0.1:8601',
  orcaBotName: 'rsi-kaggle',
  experimentLedgerPath: '/mnt/disk2/guohongjie_home/Projects/kaggle-auto/runs/.experiment-ledger.jsonl'
}

export interface WorkerDeps {
  runner?: CommandExecFn
  now?: () => number
  disableBackgroundPolling?: boolean
  filterCachePath?: string
  snapshotCachePath?: string
  experimentsCachePath?: string
  bootRefreshDelayMs?: number
}

export function loadPersistedUiFilters(
  cachePath: string = DEFAULT_FILTER_CACHE_PATH
): UiFilterState {
  try {
    const raw = readFileSync(cachePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return normalizeUiFilterState(parsed)
  } catch {
    return { ...DEFAULT_UI_FILTERS }
  }
}

export function savePersistedUiFilters(
  filters: Partial<UiFilterState>,
  cachePath: string = DEFAULT_FILTER_CACHE_PATH
): boolean {
  const normalized = normalizeUiFilterState(filters)
  const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf8')
    renameSync(tmpPath, cachePath)
    return true
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup failure
    }
    return false
  }
}

function isUsableSnapshotObject(raw: unknown): raw is KaggleBoardSnapshot {
  if (!raw || typeof raw !== 'object') return false
  const s = raw as Partial<KaggleBoardSnapshot>
  if (typeof s.collectedAt !== 'number' || !Number.isFinite(s.collectedAt)) return false
  if (!Array.isArray(s.competitions) || !Array.isArray(s.accounts) || !Array.isArray(s.groups)) {
    return false
  }
  return s.ok === true || s.competitions.length > 0
}

export function loadPersistedSnapshot(
  cachePath: string = DEFAULT_SNAPSHOT_CACHE_PATH
): KaggleBoardSnapshot | null {
  const candidates =
    cachePath === DEFAULT_RESULTS_CACHE_PATH ? [cachePath, LEGACY_SNAPSHOT_CACHE_PATH] : [cachePath]
  for (const candidate of candidates) {
    try {
      const raw = readFileSync(candidate, 'utf8')
      if (Buffer.byteLength(raw, 'utf8') > 256 * 1024) {
        continue
      }
      const parsed: unknown = JSON.parse(raw)
      if (!isUsableSnapshotObject(parsed)) continue
      return enforceSnapshotPayloadBudget(parsed, MAX_SNAPSHOT_BYTES)
    } catch {
      // try next candidate
    }
  }
  return null
}

function isUsableExperimentsSnapshot(raw: unknown): raw is RsiExperimentsSnapshot {
  if (!raw || typeof raw !== 'object') return false
  const s = raw as Partial<RsiExperimentsSnapshot>
  if (typeof s.collectedAt !== 'number' || !Number.isFinite(s.collectedAt)) return false
  if (!Array.isArray(s.competitions) || !Array.isArray(s.experiments)) return false
  return s.ok === true || s.experiments.length > 0 || s.competitions.length > 0
}

export function loadPersistedExperimentsSnapshot(
  cachePath: string = DEFAULT_EXPERIMENTS_CACHE_PATH
): RsiExperimentsSnapshot | null {
  try {
    const raw = readFileSync(cachePath, 'utf8')
    if (Buffer.byteLength(raw, 'utf8') > 256 * 1024) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isUsableExperimentsSnapshot(parsed)) return null
    return enforceExperimentsPayloadBudget(parsed, MAX_EXPERIMENTS_SNAPSHOT_BYTES)
  } catch {
    return null
  }
}

export function savePersistedExperimentsSnapshot(
  snapshot: RsiExperimentsSnapshot,
  cachePath: string = DEFAULT_EXPERIMENTS_CACHE_PATH
): boolean {
  if (!isUsableExperimentsSnapshot(snapshot)) return false
  const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`
  try {
    const compacted = enforceExperimentsPayloadBudget(snapshot, MAX_EXPERIMENTS_SNAPSHOT_BYTES)
    const serialized = JSON.stringify(compacted)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSISTED_EXPERIMENTS_BYTES) {
      return false
    }
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(tmpPath, serialized, 'utf8')
    renameSync(tmpPath, cachePath)
    return true
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup failure
    }
    return false
  }
}

export function savePersistedSnapshot(
  snapshot: KaggleBoardSnapshot,
  cachePath: string = DEFAULT_SNAPSHOT_CACHE_PATH
): boolean {
  if (!isUsableSnapshotObject(snapshot)) return false
  const tmpPath = `${cachePath}.tmp.${process.pid}`
  try {
    let serialized = JSON.stringify(snapshot)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSISTED_SNAPSHOT_BYTES) {
      const compacted = enforceSnapshotPayloadBudget(snapshot)
      serialized = JSON.stringify(compacted)
      if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSISTED_SNAPSHOT_BYTES) {
        return false
      }
    }
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(tmpPath, serialized, 'utf8')
    renameSync(tmpPath, cachePath)
    return true
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup failure
    }
    return false
  }
}

let activeCleanup: (() => void) | null = null

function parseStatusBarMode(raw: unknown): StatusBarMode {
  if (raw === 'summary' || raw === 'errors-only' || raw === 'off') return raw
  return DEFAULT_SETTINGS.statusBarMode
}

function parseDefaultAccountScope(raw: unknown): DefaultAccountScope {
  if (raw === 'primary' || raw === 'non-test' || raw === 'all') return raw
  return DEFAULT_SETTINGS.defaultAccountScope
}

function sanitizeUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (/^https?:\/\/[^\s]+$/i.test(trimmed)) return trimmed
  return fallback
}

function sanitizePath(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.replace(/[\r\n\0]/g, '').trim()
  if (!trimmed) return ''
  return trimmed.startsWith('/') ? trimmed : fallback
}

export async function readPluginSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const [
      sshHosts,
      dbPath,
      dashboardUrl,
      refreshIntervalSec,
      sshTimeoutSec,
      statusBarMode,
      dbUsername,
      defaultAccountScope,
      defaultAccount,
      enableOptimizationTracking,
      gpuPoolOwner,
      gpuPoolApiUrl,
      orcaBotName,
      experimentLedgerPath
    ] = await Promise.all([
      orca.settings.get('sshHosts'),
      orca.settings.get('dbPath'),
      orca.settings.get('dashboardUrl'),
      orca.settings.get('refreshIntervalSec'),
      orca.settings.get('sshTimeoutSec'),
      orca.settings.get('statusBarMode'),
      orca.settings.get('dbUsername'),
      orca.settings.get('defaultAccountScope'),
      orca.settings.get('defaultAccount'),
      orca.settings.get('enableOptimizationTracking'),
      orca.settings.get('gpuPoolOwner'),
      orca.settings.get('gpuPoolApiUrl'),
      orca.settings.get('orcaBotName'),
      orca.settings.get('experimentLedgerPath')
    ])

    return {
      sshHosts:
        typeof sshHosts === 'string' && sshHosts.trim()
          ? sshHosts.trim()
          : DEFAULT_SETTINGS.sshHosts,
      dbPath: typeof dbPath === 'string' && dbPath.trim() ? dbPath.trim() : DEFAULT_SETTINGS.dbPath,
      dashboardUrl: sanitizeUrl(dashboardUrl, DEFAULT_SETTINGS.dashboardUrl),
      refreshIntervalSec: clampInteger(
        refreshIntervalSec,
        DEFAULT_SETTINGS.refreshIntervalSec,
        0,
        3600
      ),
      sshTimeoutSec: clampInteger(sshTimeoutSec, DEFAULT_SETTINGS.sshTimeoutSec, 3, 60),
      statusBarMode: parseStatusBarMode(statusBarMode),
      dbUsername: typeof dbUsername === 'string' ? dbUsername.trim() : '',
      defaultAccountScope: parseDefaultAccountScope(defaultAccountScope),
      defaultAccount: typeof defaultAccount === 'string' ? defaultAccount.trim() : '',
      enableOptimizationTracking:
        typeof enableOptimizationTracking === 'boolean'
          ? enableOptimizationTracking
          : DEFAULT_SETTINGS.enableOptimizationTracking,
      gpuPoolOwner:
        typeof gpuPoolOwner === 'string'
          ? gpuPoolOwner.replace(/[\r\n\0]/g, '').trim().slice(0, 64)
          : DEFAULT_SETTINGS.gpuPoolOwner,
      gpuPoolApiUrl: sanitizeLoopbackHttpUrl(gpuPoolApiUrl, DEFAULT_SETTINGS.gpuPoolApiUrl),
      orcaBotName: sanitizeOrcaBotName(orcaBotName, DEFAULT_SETTINGS.orcaBotName),
      experimentLedgerPath:
        experimentLedgerPath === undefined
          ? DEFAULT_SETTINGS.experimentLedgerPath
          : sanitizePath(experimentLedgerPath, DEFAULT_SETTINGS.experimentLedgerPath)
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function resolveOrcaBinary(): Promise<string> {
  const candidates = [
    process.env.ORCA_CLI_COMMAND,
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ].filter((c): c is string => Boolean(c && c.trim()))

  for (const bin of candidates) {
    try {
      await access(bin)
      return bin
    } catch {
      // try next candidate
    }
  }
  return 'orca'
}

function settingsKey(s: PluginSettings): string {
  return JSON.stringify([
    s.sshHosts,
    s.dbPath,
    s.dashboardUrl,
    s.refreshIntervalSec,
    s.sshTimeoutSec,
    s.statusBarMode,
    s.dbUsername,
    s.defaultAccountScope,
    s.defaultAccount,
    s.enableOptimizationTracking,
    s.gpuPoolOwner,
    s.gpuPoolApiUrl,
    s.orcaBotName,
    s.experimentLedgerPath
  ])
}

function toStrictJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDeps = {}): () => void {
  const runner = deps.runner ?? defaultExecRunner
  const now = deps.now ?? Date.now
  const filterCachePath = deps.filterCachePath ?? DEFAULT_FILTER_CACHE_PATH
  const snapshotCachePath =
    deps.snapshotCachePath ??
    (deps.filterCachePath
      ? join(dirname(deps.filterCachePath), 'results-v1.json')
      : DEFAULT_RESULTS_CACHE_PATH)
  const experimentsCachePath =
    deps.experimentsCachePath ??
    (deps.filterCachePath
      ? join(dirname(deps.filterCachePath), 'experiments-v1.json')
      : DEFAULT_EXPERIMENTS_CACHE_PATH)

  let disposed = false
  const preloadedSnapshot = loadPersistedSnapshot(snapshotCachePath)
  const preloadedExperiments = loadPersistedExperimentsSnapshot(experimentsCachePath)
  let lastSnapshot: KaggleBoardSnapshot | null = preloadedSnapshot
  let lastGoodSnapshot: KaggleBoardSnapshot | null = preloadedSnapshot
  let lastExperiments: RsiExperimentsSnapshot | null = preloadedExperiments
  let lastGoodExperiments: RsiExperimentsSnapshot | null = preloadedExperiments
  let lastSettings: PluginSettings | null = null
  let activeFilters: UiFilterState = loadPersistedUiFilters(filterCachePath)
  let lastSettingsKey = ''
  let lastStatusBarSig = ''
  let inFlight: Promise<KaggleBoardSnapshot> | null = null
  let inFlightExperiments: Promise<RsiExperimentsSnapshot> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let bootTimer: ReturnType<typeof setTimeout> | null = null
  let currentPollMs = 0

  const log = (msg: string) => {
    try {
      orca.log(`[kaggle-results-board] ${msg}`)
    } catch {
      // ignore logging failures
    }
  }

  async function updateStatusBar(
    snapshot: KaggleBoardSnapshot | null,
    settings: PluginSettings
  ): Promise<StatusBarSummary> {
    const summary = buildStatusBarSummary(
      snapshot,
      settings.statusBarMode,
      settings.defaultAccountScope,
      settings.defaultAccount,
      activeFilters,
      now()
    )
    if (disposed) return summary
    const sig = JSON.stringify(summary)
    if (sig === lastStatusBarSig) return summary
    lastStatusBarSig = sig

    try {
      if (typeof orca.host?.call === 'function') {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ITEM_ID,
          text: summary.text,
          tone: summary.tone,
          tooltip: summary.tooltip.length > 256 ? `${summary.tooltip.slice(0, 255)}…` : summary.tooltip,
          visible: summary.visible
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`statusBar.update skipped: ${msg}`)
    }
    return summary
  }

  function broadcastSnapshot(snapshot: KaggleBoardSnapshot): void {
    if (disposed) return
    try {
      orca.panels?.post('kaggle.updated', snapshot)
    } catch {
      // non-fatal when no panel is open
    }
  }

  function broadcastExperiments(snapshot: RsiExperimentsSnapshot): void {
    if (disposed) return
    try {
      orca.panels?.post('kaggle.experimentsUpdated', snapshot)
    } catch {
      // non-fatal when no panel is open
    }
  }

  async function collectExperiments(force = false): Promise<RsiExperimentsSnapshot> {
    const settings = !force && lastSettings ? lastSettings : await readPluginSettings(orca)
    lastSettings = settings

    if (!force && lastExperiments) {
      const isExpired = now() - lastExperiments.collectedAt >= CACHE_TTL_MS
      const isDegraded = !lastExperiments.ok || Boolean(lastExperiments.stale)
      if ((isExpired || isDegraded) && !inFlightExperiments && !disposed) {
        void collectExperiments(true).catch((err) => {
          log(`background experiments revalidate error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      return lastExperiments
    }

    if (inFlightExperiments) {
      return inFlightExperiments
    }

    let run: Promise<RsiExperimentsSnapshot> | null = null
    run = (async () => {
      try {
        const fresh = await collectRsiExperimentsSnapshot(settings, runner, now)
        let effective: RsiExperimentsSnapshot
        if (fresh.ok) {
          effective = toStrictJson(enforceExperimentsPayloadBudget(fresh, MAX_EXPERIMENTS_SNAPSHOT_BYTES))
          lastGoodExperiments = effective
          savePersistedExperimentsSnapshot(effective, experimentsCachePath)
        } else if (lastGoodExperiments) {
          effective = toStrictJson(
            enforceExperimentsPayloadBudget(
              {
                ...lastGoodExperiments,
                ok: false,
                stale: true,
                error: fresh.error,
                lastAttemptAt: fresh.lastAttemptAt,
                attemptedTargets: fresh.attemptedTargets
              },
              MAX_EXPERIMENTS_SNAPSHOT_BYTES
            )
          )
        } else {
          effective = toStrictJson(
            enforceExperimentsPayloadBudget(fresh, MAX_EXPERIMENTS_SNAPSHOT_BYTES)
          )
        }

        if (!disposed) {
          lastExperiments = effective
          broadcastExperiments(effective)
        }
        return effective
      } finally {
        if (inFlightExperiments === run) {
          inFlightExperiments = null
        }
      }
    })()

    inFlightExperiments = run
    return run
  }

  async function collect(force = false): Promise<KaggleBoardSnapshot> {
    const settings = !force && lastSettings ? lastSettings : await readPluginSettings(orca)
    lastSettings = settings
    const nextSettingsKey = settingsKey(settings)

    if (!force && lastSnapshot) {
      const isExpired = now() - lastSnapshot.collectedAt >= CACHE_TTL_MS
      const isDegraded = !lastSnapshot.ok || Boolean(lastSnapshot.stale)
      const settingsChanged = lastSettingsKey !== '' && lastSettingsKey !== nextSettingsKey

      if (lastStatusBarSig === '') {
        await updateStatusBar(lastSnapshot, settings)
      }

      if ((isExpired || isDegraded || settingsChanged) && !inFlight && !disposed) {
        void collect(true).catch((err) => {
          log(`background revalidate error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      return lastSnapshot
    }

    if (inFlight) {
      return inFlight
    }

    let run: Promise<KaggleBoardSnapshot> | null = null
    run = (async () => {
      try {
        const orcaItemsPromise = settings.enableOptimizationTracking
          ? resolveOrcaBinary()
              .then((orcaBin) =>
                collectOrcaBotItems(orcaBin, settings.orcaBotName, [], runner, 4000)
              )
              .catch(() => null)
          : Promise.resolve(null)

        const [fresh, orcaItems] = await Promise.all([
          collectKaggleSnapshot(settings, runner, now),
          orcaItemsPromise
        ])

        if (fresh.ok && settings.enableOptimizationTracking) {
          const knownSlugs = fresh.competitions.map((c) => c.slug)
          const mergedItems = orcaItems
            ? {
                ok: orcaItems.ok,
                ...(orcaItems.error ? { error: orcaItems.error } : {}),
                botName: orcaItems.botName,
                items: orcaItems.items.map((rawIt) => {
                  const it = {
                    ...rawIt,
                    status: normalizeOrcaItemStatus(rawIt.status)
                  }
                  if (it.matchedSlug && knownSlugs.includes(it.matchedSlug)) return it
                  const rematched = it.matchedSlug
                    ? matchCompetitionSlugFromText(it.matchedSlug, knownSlugs)
                    : isFrameworkTrackText(it.title)
                      ? null
                      : matchCompetitionSlugFromText(it.title, knownSlugs)
                  if (rematched) return { ...it, matchedSlug: rematched }
                  const { matchedSlug: _drop, ...rest } = it
                  return rest
                })
              }
            : null
          const mergedOptimization = {
            enabled: true,
            sampledAt: fresh.optimization?.sampledAt ?? fresh.collectedAt,
            gpuPool: fresh.optimization?.gpuPool ?? null,
            orcaItems: mergedItems,
            ledger: fresh.optimization?.ledger ?? null,
            ...(fresh.optimization?.cloudScoring
              ? { cloudScoring: fresh.optimization.cloudScoring }
              : {}),
            ...(typeof fresh.optimization?.rsiDockerAvailable === 'boolean'
              ? { rsiDockerAvailable: fresh.optimization.rsiDockerAvailable }
              : {}),
            ...(fresh.optimization?.rsiDockerError
              ? { rsiDockerError: fresh.optimization.rsiDockerError }
              : {}),
            ...(Array.isArray(fresh.optimization?.rsiDockerContainers)
              ? { rsiDockerContainers: fresh.optimization.rsiDockerContainers }
              : {})
          }
          fresh.optimization = {
            ...mergedOptimization,
            summary: computeOptimizationSummary(mergedOptimization, fresh.competitions)
          }
        }

        let effective: KaggleBoardSnapshot

        if (fresh.ok) {
          effective = toStrictJson(enforceSnapshotPayloadBudget(fresh))
          lastGoodSnapshot = effective
          savePersistedSnapshot(effective, snapshotCachePath)
        } else if (lastGoodSnapshot) {
          effective = toStrictJson(
            enforceSnapshotPayloadBudget(
              {
                ...lastGoodSnapshot,
                ok: false,
                stale: true,
                error: fresh.error,
                lastAttemptAt: fresh.lastAttemptAt,
                attemptedTargets: fresh.attemptedTargets,
                dashboardUrl: settings.dashboardUrl,
                refreshIntervalSec: settings.refreshIntervalSec,
                defaultAccountScope: settings.defaultAccountScope,
                defaultAccount: settings.defaultAccount
              },
              MAX_SNAPSHOT_BYTES
            )
          )
        } else {
          effective = toStrictJson(enforceSnapshotPayloadBudget(fresh, MAX_SNAPSHOT_BYTES))
        }

        if (!disposed) {
          lastSnapshot = effective
          lastSettingsKey = nextSettingsKey
          await updateStatusBar(effective, settings)
          broadcastSnapshot(effective)
        }
        return effective
      } finally {
        if (inFlight === run) {
          inFlight = null
        }
      }
    })()

    inFlight = run
    return run
  }

  function reschedulePolling(intervalSec: number): void {
    if (disposed || deps.disableBackgroundPolling) return
    if (intervalSec <= 0) {
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      currentPollMs = 0
      return
    }
    const nextMs = Math.max(15_000, Math.round(intervalSec * 1000))
    if (pollTimer && currentPollMs === nextMs) return
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    currentPollMs = nextMs
    pollTimer = setInterval(() => {
      if (disposed) return
      void collect(true).catch((err) => {
        log(`poll error: ${err instanceof Error ? err.message : String(err)}`)
      })
      if (lastExperiments) {
        void collectExperiments(true).catch((err) => {
          log(`experiments poll error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }, nextMs)
    const timerObj = pollTimer as unknown as { unref?: () => void }
    if (typeof timerObj?.unref === 'function') {
      timerObj.unref()
    }
  }

  orca.panels.handle('kaggle.snapshot', async (input) => {
    return collect(Boolean(input?.force))
  })

  orca.panels.handle('kaggle.experimentsSnapshot', async (input) => {
    return collectExperiments(Boolean(input?.force))
  })

  orca.panels.handle('kaggle.settings', async () => {
    const settings = await readPluginSettings(orca)
    lastSettings = settings
    return settings
  })

  orca.panels.handle('kaggle.setFilters', async (input) => {
    const mergedInput =
      input && typeof input === 'object' && input.expGroupBy === undefined
        ? { ...input, expGroupBy: activeFilters.expGroupBy }
        : input
    activeFilters = normalizeUiFilterState(mergedInput)
    savePersistedUiFilters(activeFilters, filterCachePath)
    const settings = lastSettings ?? (await readPluginSettings(orca))
    lastSettings = settings
    const statusBar = await updateStatusBar(lastSnapshot, settings)
    return {
      ok: true as const,
      filters: activeFilters,
      statusBar
    }
  })

  orca.commands.register(OPEN_COMMAND_ID, async () => {
    const orcaBin = await resolveOrcaBinary()
    const env = buildExecEnv()
    for (const pluginKey of PLUGIN_KEY_CANDIDATES) {
      try {
        const { stdout } = await runner(
          orcaBin,
          ['plugin', 'open', pluginKey, '--panel', PANEL_ID, '--json'],
          { timeout: 4000, maxBuffer: 1024 * 1024, env }
        )
        const parsed = JSON.parse(stdout || '{}') as { ok?: boolean }
        if (parsed.ok !== false) {
          void collect(false).catch(() => {})
          return 'Opened Kaggle Results Board panel.'
        }
      } catch {
        // try next key candidate
      }
    }
    return 'Open Kaggle Results Board from Orca right sidebar.'
  })

  orca.commands.register(REFRESH_COMMAND_ID, async () => {
    const snap = await collect(true)
    if (snap.ok) {
      return `Refreshed ${snap.competitions.length} Kaggle competitions via ${snap.connectedVia || 'ssh'}.`
    }
    return `Kaggle refresh failed: ${snap.error || 'unknown error'}`
  })

  const settingsSub = orca.settings.onDidChange(() => {
    if (disposed) return
    lastSettingsKey = ''
    lastSettings = null
    void readPluginSettings(orca)
      .then((s) => {
        lastSettings = s
        reschedulePolling(s.refreshIntervalSec)
        return collect(true)
      })
      .catch((err) => {
        log(`settings refresh error: ${err instanceof Error ? err.message : String(err)}`)
      })
  })

  if (!deps.disableBackgroundPolling) {
    const bootDelayMs =
      typeof deps.bootRefreshDelayMs === 'number' && Number.isFinite(deps.bootRefreshDelayMs)
        ? Math.max(0, Math.round(deps.bootRefreshDelayMs))
        : BOOT_REFRESH_DELAY_MS
    bootTimer = setTimeout(() => {
      if (disposed) return
      void readPluginSettings(orca)
        .then((s) => {
          lastSettings = s
          reschedulePolling(s.refreshIntervalSec)
          return collect(true)
        })
        .catch((err) => {
          log(`initial poll error: ${err instanceof Error ? err.message : String(err)}`)
        })
    }, bootDelayMs)
    const timerObj = bootTimer as unknown as { unref?: () => void }
    if (typeof timerObj?.unref === 'function') {
      timerObj.unref()
    }
  }

  const cleanup = () => {
    disposed = true
    if (bootTimer) {
      clearTimeout(bootTimer)
      bootTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    const sub = settingsSub as unknown as (() => void) | { dispose?: () => void } | undefined
    if (typeof sub === 'function') {
      sub()
    } else if (sub && typeof sub.dispose === 'function') {
      sub.dispose()
    }
  }

  activeCleanup = cleanup
  return cleanup
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca)
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
