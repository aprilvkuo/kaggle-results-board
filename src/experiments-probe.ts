import {
  buildExecEnv,
  buildSshArgs,
  defaultExecRunner,
  ensureSharedSshControlDir,
  parseSshRoutes,
  resolveSshConnectTimeoutSec,
  summarizeExecError,
  type CommandExecFn
} from './probe'
import { matchCompetitionSlugFromText } from './scoring'
import type {
  LiveDockerContainer,
  PluginSettings,
  RsiCompetition,
  RsiCompetitionAccountBest,
  RsiCompetitionZhSummary,
  RsiExperiment,
  RsiExperimentDetails,
  RsiExperimentsSnapshot,
  RsiExperimentZhSummary,
  RsiMedalCutoffsBoard,
  RsiMedalCutoffTier
} from './types'

export const DEFAULT_RSI_API_URL = 'http://127.0.0.1:8000/api/rsi-experiments'
export const DEFAULT_RSI_COMPACT_SHM_PATH = '/dev/shm/kaggle-dashboard/rsi-experiments-compact.json'
export const DEFAULT_RSI_EXPERIMENT_LIMIT = 150
/** Target <= 156 KiB (strictly < 180 KiB Orca IPC ceiling). */
export const MAX_EXPERIMENTS_SNAPSHOT_BYTES = 156 * 1024
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024

function finiteNum(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim())
    if (Number.isFinite(n)) return n
  }
  return null
}

function cleanStr(raw: unknown, maxLen = 256): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.replace(/\s+/g, ' ').trim()
  if (!s) return null
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function cleanStrArray(raw: unknown, maxItems = 6, maxLen = 64): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    const s = cleanStr(item, maxLen)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= maxItems) break
  }
  return out.length > 0 ? out : undefined
}

export function buildRemoteRsiProbeScript(
  apiUrl: string = DEFAULT_RSI_API_URL,
  limit: number = DEFAULT_RSI_EXPERIMENT_LIMIT,
  timeoutSec = 15,
  shmPath: string = DEFAULT_RSI_COMPACT_SHM_PATH
): string {
  const safeLimit = Math.max(20, Math.min(250, Math.floor(limit || DEFAULT_RSI_EXPERIMENT_LIMIT)))
  const safeTimeout = Math.max(5, Math.min(35, Math.floor(timeoutSec || 15)))
  const cfg = JSON.stringify({
    apiUrl,
    limit: safeLimit,
    timeoutSec: safeTimeout,
    shmPath
  })

  return [
    'import json, os, sys, time, urllib.error, urllib.request',
    `CFG = json.loads(${JSON.stringify(cfg)})`,
    'def load_payload():',
    '    base = CFG["apiUrl"].rstrip("/")',
    '    sep = "&" if "?" in base else "?"',
    '    urls = [f"{base}{sep}limit={CFG[\'limit\']}&compact=true", f"{base}{sep}limit={CFG[\'limit\']}"]',
    '    deadline = time.monotonic() + max(4.0, float(CFG["timeoutSec"]))',
    '    last_err = None',
    '    for idx, u in enumerate(urls):',
    '        rem = deadline - time.monotonic()',
    '        if rem <= 1.2:',
    '            break',
    '        per_req = min(rem * 0.55 if idx == 0 else rem - 0.8, 12.0)',
    '        per_req = max(1.5, per_req)',
    '        try:',
    '            req = urllib.request.Request(u, headers={"Accept": "application/json", "User-Agent": "orca-kaggle-rsi-board/1.0"})',
    '            with urllib.request.urlopen(req, timeout=per_req) as resp:',
    '                raw = resp.read().decode("utf-8", errors="replace")',
    '                data = json.loads(raw)',
    '                if isinstance(data, dict) and isinstance(data.get("experiments"), list):',
    '                    return data',
    '        except Exception as exc:',
    '            last_err = exc',
    '    shm = CFG.get("shmPath") or ""',
    '    if shm and os.path.isfile(shm):',
    '        try:',
    '            age = max(0.0, time.time() - os.path.getmtime(shm))',
    '            if age <= 3600:',
    '                with open(shm, "r", encoding="utf-8", errors="replace") as fh:',
    '                    data = json.load(fh)',
    '                if isinstance(data, dict) and isinstance(data.get("experiments"), list):',
    '                    data["_shm_fallback_age_sec"] = int(age)',
    '                    return data',
    '        except Exception as exc:',
    '            last_err = exc',
    '    raise RuntimeError(f"RSI experiments endpoint unavailable: {last_err}")',
    'try:',
    '    data = load_payload()',
    '    sys.stdout.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")))',
    '    sys.stdout.flush()',
    'except Exception as exc:',
    '    sys.stderr.write(f"RSI_PROBE_ERROR: {exc}\\n")',
    '    sys.exit(2)',
    ''
  ].join('\n')
}

function normalizeMedalCutoffTier(raw: unknown): RsiMedalCutoffTier | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const rank = finiteNum(r.rank)
  const score = finiteNum(r.score)
  if (rank === null || rank < 1) return null
  const total = finiteNum(r.total)
  const percent =
    finiteNum(r.percent) ?? (total !== null && total > 0 ? Number(((rank / total) * 100).toFixed(2)) : null)
  const out: RsiMedalCutoffTier = { rank: Math.floor(rank), score }
  if (total !== null && total > 0) out.total = Math.floor(total)
  if (percent !== null) out.percent = percent
  return out
}

function normalizeMedalCutoffsBoard(raw: unknown): RsiMedalCutoffsBoard | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const gold = normalizeMedalCutoffTier(r.gold)
  const silver = normalizeMedalCutoffTier(r.silver)
  const bronze = normalizeMedalCutoffTier(r.bronze)
  if (!gold && !silver && !bronze) return null
  const total = finiteNum(r.total) ?? gold?.total ?? silver?.total ?? bronze?.total ?? null
  const out: RsiMedalCutoffsBoard = {}
  if (total !== null && total > 0) out.total = Math.floor(total)
  if (gold) out.gold = gold
  if (silver) out.silver = silver
  if (bronze) out.bronze = bronze
  return out
}

function normalizeCompetitionZhSummary(raw: unknown): RsiCompetitionZhSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const overview = cleanStr(r.overview, 220)
  const next_focus = cleanStr(r.next_focus, 140)
  const key_routes = cleanStrArray(r.key_routes, 4, 80)
  const generated_at = cleanStr(r.generated_at, 40)
  if (!overview && !next_focus && !key_routes) return null
  const out: RsiCompetitionZhSummary = {}
  if (overview) out.overview = overview
  if (key_routes) out.key_routes = key_routes
  if (next_focus) out.next_focus = next_focus
  if (generated_at) out.generated_at = generated_at
  return out
}

function normalizeAccountBests(raw: unknown): RsiCompetitionAccountBest[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: RsiCompetitionAccountBest[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const account = cleanStr(r.account, 64)
    if (!account) continue
    const rec: RsiCompetitionAccountBest = {
      account,
      account_role: cleanStr(r.account_role, 16) || 'other'
    }
    const label = cleanStr(r.account_label, 24)
    if (label) rec.account_label = label
    const pubScore = finiteNum(r.best_public_score)
    if (pubScore !== null) rec.best_public_score = pubScore
    const privScore = finiteNum(r.best_private_score)
    if (privScore !== null) rec.best_private_score = privScore
    const cvScore = finiteNum(r.best_cv_score)
    if (cvScore !== null) rec.best_cv_score = cvScore
    const pubRank = finiteNum(r.public_rank)
    if (pubRank !== null && pubRank >= 1) rec.public_rank = Math.floor(pubRank)
    const privRank = finiteNum(r.private_rank)
    if (privRank !== null && privRank >= 1) rec.private_rank = Math.floor(privRank)
    const subCnt = finiteNum(r.submitted_count)
    if (subCnt !== null && subCnt > 0) rec.submitted_count = Math.floor(subCnt)
    const totCnt = finiteNum(r.total_count)
    if (totCnt !== null && totCnt > 0) rec.total_count = Math.floor(totCnt)
    out.push(rec)
  }
  return out.length > 0 ? out : undefined
}

export function normalizeRsiCompetition(raw: unknown): RsiCompetition | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const slug = cleanStr(r.slug, 128)
  if (!slug) return null
  const dirRaw = String(r.direction || '').toLowerCase()
  const direction = dirRaw === 'minimize' || dirRaw === 'lower' ? 'minimize' : 'maximize'

  const mcRaw = r.medal_cutoffs && typeof r.medal_cutoffs === 'object' ? (r.medal_cutoffs as Record<string, unknown>) : null
  const pubCutoffs = mcRaw
    ? normalizeMedalCutoffsBoard(mcRaw.public ?? mcRaw)
    : null
  const privCutoffs =
    (mcRaw && mcRaw.private ? normalizeMedalCutoffsBoard(mcRaw.private) : null) ??
    normalizeMedalCutoffsBoard(r.private_medal_cutoffs)

  const comp: RsiCompetition = {
    slug,
    title: cleanStr(r.title, 120) || slug,
    direction,
    count: Math.max(0, Math.floor(finiteNum(r.count) ?? 0))
  }

  const metric = cleanStr(r.metric, 80)
  if (metric) comp.metric = metric
  const prize = cleanStr(r.prize, 48)
  if (prize) comp.prize = prize
  const rewardText = cleanStr(r.reward_text, 48)
  if (rewardText) comp.reward_text = rewardText
  const prizeUsd = finiteNum(r.prize_usd)
  if (prizeUsd !== null && prizeUsd >= 0) comp.prize_usd = prizeUsd

  const osScore = finiteNum(r.open_sota_score)
  if (osScore !== null) comp.open_sota_score = osScore
  const osRank = finiteNum(r.open_sota_projected_rank)
  if (osRank !== null && osRank >= 1) comp.open_sota_projected_rank = Math.floor(osRank)
  const osPct = finiteNum(r.open_sota_projected_percent)
  if (osPct !== null && osPct >= 0) comp.open_sota_projected_percent = osPct

  if (pubCutoffs) comp.medal_cutoffs = pubCutoffs
  if (privCutoffs) comp.private_medal_cutoffs = privCutoffs

  const mainBest = finiteNum(r.main_best_score)
  if (mainBest !== null) comp.main_best_score = mainBest
  const mainPubRk = finiteNum(r.main_best_public_rank)
  if (mainPubRk !== null && mainPubRk >= 1) comp.main_best_public_rank = Math.floor(mainPubRk)
  const mainPubRkMin = finiteNum(r.main_best_public_rank_min)
  if (mainPubRkMin !== null && mainPubRkMin >= 1) {
    comp.main_best_public_rank_min = Math.floor(mainPubRkMin)
  }
  const mainPubPctMin = finiteNum(r.main_best_public_percent_min)
  if (mainPubPctMin !== null && mainPubPctMin >= 0) {
    comp.main_best_public_percent_min = mainPubPctMin
  }

  const mainPriv = finiteNum(r.main_best_private_score)
  if (mainPriv !== null) comp.main_best_private_score = mainPriv
  const mainPrivRk = finiteNum(r.main_best_private_rank)
  if (mainPrivRk !== null && mainPrivRk >= 1) comp.main_best_private_rank = Math.floor(mainPrivRk)
  const mainPrivRkMin = finiteNum(r.main_best_private_rank_min)
  if (mainPrivRkMin !== null && mainPrivRkMin >= 1) {
    comp.main_best_private_rank_min = Math.floor(mainPrivRkMin)
  }
  const mainPrivPctMin = finiteNum(r.main_best_private_percent_min)
  if (mainPrivPctMin !== null && mainPrivPctMin >= 0) {
    comp.main_best_private_percent_min = mainPrivPctMin
  }

  const allOwn = finiteNum(r.all_own_best_score)
  if (allOwn !== null) comp.all_own_best_score = allOwn
  const allOwnAcct = cleanStr(r.all_own_best_account, 48)
  if (allOwnAcct) comp.all_own_best_account = allOwnAcct
  const allOwnPriv = finiteNum(r.all_own_best_private_score)
  if (allOwnPriv !== null) comp.all_own_best_private_score = allOwnPriv
  const allOwnPrivAcct = cleanStr(r.all_own_best_private_account, 48)
  if (allOwnPrivAcct) comp.all_own_best_private_account = allOwnPrivAcct
  const allOwnPrivRk = finiteNum(r.all_own_best_private_rank)
  if (allOwnPrivRk !== null && allOwnPrivRk >= 1) {
    comp.all_own_best_private_rank = Math.floor(allOwnPrivRk)
  }

  const deadline = cleanStr(r.deadline, 40)
  if (deadline) comp.deadline = deadline
  const status = cleanStr(r.competition_status, 24)
  if (status) comp.competition_status = status
  if (typeof r.is_expired === 'boolean') comp.is_expired = r.is_expired
  const teamCount = finiteNum(r.team_count)
  if (teamCount !== null && teamCount > 0) comp.team_count = Math.floor(teamCount)
  if (typeof r.awards_medals === 'boolean') comp.awards_medals = r.awards_medals
  if (r.has_private_lb === true) comp.has_private_lb = true

  const subCnt = finiteNum(r.submitted_count)
  if (subCnt !== null && subCnt > 0) comp.submitted_count = Math.floor(subCnt)
  const pendCnt = finiteNum(r.pending_count)
  if (pendCnt !== null && pendCnt > 0) comp.pending_count = Math.floor(pendCnt)
  const runDock = finiteNum(r.running_docker_count)
  if (runDock !== null && runDock > 0) comp.running_docker_count = Math.floor(runDock)
  const runDockNames = cleanStrArray(r.running_docker_names, 8, 64)
  if (runDockNames) comp.running_docker_names = runDockNames

  const ab = normalizeAccountBests(r.account_bests)
  if (ab) comp.account_bests = ab
  const zh = normalizeCompetitionZhSummary(r.zh_summary)
  if (zh) comp.zh_summary = zh

  return comp
}

function normalizeExperimentZhSummary(raw: unknown): RsiExperimentZhSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const headline = cleanStr(r.headline, 120)
  const takeaway = cleanStr(r.takeaway, 180)
  const strategy_summary = cleanStr(r.strategy_summary, 200)
  const key_changes = cleanStrArray(r.key_changes, 4, 90)
  const risk_or_next = cleanStr(r.risk_or_next, 140)
  if (!headline && !takeaway && !strategy_summary && !key_changes && !risk_or_next) return null
  const out: RsiExperimentZhSummary = {}
  if (headline) out.headline = headline
  if (takeaway) out.takeaway = takeaway
  if (strategy_summary) out.strategy_summary = strategy_summary
  if (key_changes) out.key_changes = key_changes
  if (risk_or_next) out.risk_or_next = risk_or_next
  return out
}

function normalizeExperimentDetails(raw: unknown): RsiExperimentDetails | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const description = cleanStr(r.description, 220)
  const notes = cleanStr(r.notes, 220)
  const hypothesis = cleanStr(r.hypothesis, 180)
  let ensemble_weights: Record<string, number> | undefined
  if (r.ensemble_weights && typeof r.ensemble_weights === 'object' && !Array.isArray(r.ensemble_weights)) {
    const entries = Object.entries(r.ensemble_weights as Record<string, unknown>)
      .map(([k, v]) => [cleanStr(k, 40), finiteNum(v)] as const)
      .filter((pair): pair is [string, number] => Boolean(pair[0] && pair[1] !== null))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
    if (entries.length > 0) {
      ensemble_weights = Object.fromEntries(entries)
    }
  }
  if (!description && !notes && !hypothesis && !ensemble_weights) return null
  const out: RsiExperimentDetails = {}
  if (description) out.description = description
  if (notes) out.notes = notes
  if (hypothesis) out.hypothesis = hypothesis
  if (ensemble_weights) out.ensemble_weights = ensemble_weights
  return out
}

export function normalizeRsiExperiment(
  raw: unknown,
  index: number,
  compBySlug?: Map<string, RsiCompetition>,
  knownSlugs?: readonly string[]
): RsiExperiment | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const rawComp = cleanStr(r.competition, 128)
  if (!rawComp) return null
  const slugs = knownSlugs ?? (compBySlug ? Array.from(compBySlug.keys()) : [])
  const competition =
    (compBySlug?.has(rawComp) ? rawComp : null) ??
    (slugs.length > 0
      ? slugs.find((s) => s.toLowerCase() === rawComp.toLowerCase()) ??
        matchCompetitionSlugFromText(rawComp, slugs)
      : matchCompetitionSlugFromText(rawComp, [])) ??
    rawComp
  const id = cleanStr(r.id, 128) || `${competition}:${index}`
  const title = cleanStr(r.title, 140) || cleanStr(r.run_id, 96) || id
  const status = (cleanStr(r.status, 32) || 'unknown').toLowerCase()

  const exp: RsiExperiment = {
    id,
    competition,
    title,
    status
  }

  const runId = cleanStr(r.run_id, 96)
  if (runId && runId !== id) exp.run_id = runId

  // Omit fields already available on compBySlug to keep JSON compact (< 156 KiB)
  const compMeta = compBySlug?.get(competition)
  if (!compMeta) {
    const compTitle = cleanStr(r.competition_title, 120)
    if (compTitle) exp.competition_title = compTitle
    const dir = cleanStr(r.direction, 16)
    if (dir) exp.direction = dir
    const metric = cleanStr(r.metric, 64)
    if (metric) exp.metric = metric
    const osScore = finiteNum(r.open_sota_score)
    if (osScore !== null) exp.open_sota_score = osScore
    const totTeams = finiteNum(r.total_teams)
    if (totTeams !== null && totTeams > 0) exp.total_teams = Math.floor(totTeams)
  }

  const verdict = cleanStr(r.sota_verdict, 24)
  if (verdict) exp.sota_verdict = verdict
  const sourceType = cleanStr(r.source_type, 32)
  if (sourceType) exp.source_type = sourceType
  const account = cleanStr(r.account, 48)
  if (account) exp.account = account
  const accountRole = cleanStr(r.account_role, 16)
  if (accountRole) exp.account_role = accountRole
  const cvScore = finiteNum(r.cv_score)
  if (cvScore !== null) exp.cv_score = cvScore
  const cvScheme = cleanStr(r.cv_scheme, 96)
  if (cvScheme) exp.cv_scheme = cvScheme
  const pubScore = finiteNum(r.public_score)
  if (pubScore !== null) exp.public_score = pubScore
  const privScore = finiteNum(r.private_score)
  if (privScore !== null) exp.private_score = privScore
  const pubRank = finiteNum(r.public_rank ?? r.rank)
  if (pubRank !== null && pubRank >= 1) exp.public_rank = Math.floor(pubRank)
  const privRank = finiteNum(r.private_rank)
  if (privRank !== null && privRank >= 1) exp.private_rank = Math.floor(privRank)
  const deltaOs = finiteNum(r.delta_open_sota)
  if (deltaOs !== null) exp.delta_open_sota = deltaOs
  const ts = cleanStr(r.timestamp, 40)
  if (ts) exp.timestamp = ts
  const methodSummary = cleanStr(r.method_summary, 180)
  if (methodSummary) exp.method_summary = methodSummary
  const modelFamilies = cleanStrArray(r.model_families, 6, 36)
  if (modelFamilies) exp.model_families = modelFamilies
  const optTags = cleanStrArray(r.optimization_tags, 6, 36)
  if (optTags) exp.optimization_tags = optTags
  const subRef = cleanStr(r.submission_ref, 48)
  if (subRef) exp.submission_ref = subRef
  const brainModel = cleanStr(r.brain_model, 48)
  if (brainModel) exp.brain_model = brainModel
  const workerModel = cleanStr(r.worker_model, 48)
  if (workerModel) exp.worker_model = workerModel
  if (r.is_opensota_derived === true) exp.is_opensota_derived = true

  const zh = normalizeExperimentZhSummary(r.zh_summary)
  if (zh) exp.zh_summary = zh
  const details = normalizeExperimentDetails(r.details)
  if (details) exp.details = details

  return exp
}

export function normalizeLiveDockerContainer(
  raw: unknown,
  knownSlugs?: readonly string[]
): LiveDockerContainer | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const container_name = cleanStr(r.container_name ?? r.containerName ?? r.name, 80)
  if (!container_name) return null
  const out: LiveDockerContainer = { container_name }
  const rawComp = cleanStr(r.competition ?? r.slug, 128)
  const slugs = knownSlugs ?? []
  let comp: string | null = null
  if (rawComp) {
    comp =
      (slugs.length > 0
        ? slugs.find((s) => s.toLowerCase() === rawComp.toLowerCase()) ??
          matchCompetitionSlugFromText(rawComp, slugs)
        : matchCompetitionSlugFromText(rawComp, [])) ?? rawComp
  } else if (slugs.length > 0) {
    comp = matchCompetitionSlugFromText(container_name, slugs)
  } else {
    comp = matchCompetitionSlugFromText(container_name, [])
  }
  if (comp) out.competition = comp
  const status = cleanStr(r.status ?? r.statusText, 48)
  if (status) out.status = status
  const image = cleanStr(r.image ?? r.imageTag, 64)
  if (image) out.image = image
  const stage = cleanStr(r.stage, 32)
  if (stage) out.stage = stage
  if (typeof r.round === 'number' && Number.isFinite(r.round)) {
    out.round = Math.floor(r.round)
  } else if (typeof r.round === 'string') {
    const cleanRound = cleanStr(r.round, 24)
    if (cleanRound) out.round = cleanRound
  }
  const brain = cleanStr(r.brain_model, 40)
  if (brain) out.brain_model = brain
  const worker = cleanStr(r.worker_model, 40)
  if (worker) out.worker_model = worker
  return out
}

export function measureExperimentsSnapshotBytes(snapshot: RsiExperimentsSnapshot): number {
  return Buffer.byteLength(JSON.stringify(snapshot), 'utf8')
}

function sortExperimentsDesc(a: RsiExperiment, b: RsiExperiment): number {
  const ta = a.timestamp || ''
  const tb = b.timestamp || ''
  if (ta !== tb) return tb.localeCompare(ta)
  return b.id.localeCompare(a.id)
}

function isPriorityExperiment(exp: RsiExperiment): boolean {
  const st = (exp.status || '').toLowerCase()
  return st === 'running' || st === 'pending' || st === 'scoring' || exp.sota_verdict === 'pending'
}

function interleaveByCompetition(rows: RsiExperiment[]): RsiExperiment[] {
  const buckets = new Map<string, RsiExperiment[]>()
  for (const exp of rows) {
    const list = buckets.get(exp.competition)
    if (list) list.push(exp)
    else buckets.set(exp.competition, [exp])
  }
  const queues = Array.from(buckets.values()).map((list) => [...list].sort(sortExperimentsDesc))
  queues.sort((a, b) => sortExperimentsDesc(a[0], b[0]))
  const out: RsiExperiment[] = []
  let idx = 0
  let added = true
  while (added) {
    added = false
    for (const q of queues) {
      if (idx < q.length) {
        out.push(q[idx])
        added = true
      }
    }
    idx += 1
  }
  return out
}

/**
 * Guarantees Tab 2 experiments snapshot stays strictly below maxBytes
 * (default 156 KiB, well under Orca's 180 KiB / 216 KiB IPC boundary).
 */
export function enforceExperimentsPayloadBudget(
  snapshot: RsiExperimentsSnapshot,
  maxBytes: number = MAX_EXPERIMENTS_SNAPSHOT_BYTES
): RsiExperimentsSnapshot {
  const prevTotal =
    snapshot.budget && typeof snapshot.budget.totalCount === 'number' && Number.isFinite(snapshot.budget.totalCount)
      ? snapshot.budget.totalCount
      : 0
  const totalCount = Math.max(prevTotal, snapshot.experiments.length)
  const prevTruncated = Boolean(snapshot.budget && snapshot.budget.truncated)

  const boundMeta = (snap: RsiExperimentsSnapshot): RsiExperimentsSnapshot => ({
    ...snap,
    error: snap.error ? cleanStr(snap.error, 512) : null,
    attemptedTargets: Array.isArray(snap.attemptedTargets)
      ? snap.attemptedTargets.slice(0, 8).map((t) => cleanStr(t, 64) || 'ssh')
      : [],
    accounts: Array.isArray(snap.accounts)
      ? snap.accounts.slice(0, 32).map((a) => cleanStr(a, 48) || '').filter(Boolean)
      : [],
    liveDockerContainers: Array.isArray(snap.liveDockerContainers)
      ? snap.liveDockerContainers
          .slice(0, 24)
          .map((d) => normalizeLiveDockerContainer(d))
          .filter((d): d is LiveDockerContainer => Boolean(d))
      : []
  })

  const boundedBase = boundMeta(snapshot)

  const finalize = (candidate: RsiExperimentsSnapshot, truncated: boolean): RsiExperimentsSnapshot => {
    const out: RsiExperimentsSnapshot = {
      ...candidate,
      budget: {
        bytes: 0,
        maxBytes,
        truncated: prevTruncated || truncated,
        returnedCount: candidate.experiments.length,
        totalCount
      }
    }
    out.budget.bytes = measureExperimentsSnapshotBytes(out)
    out.budget.bytes = measureExperimentsSnapshotBytes(out)
    return out
  }

  let current = finalize(boundedBase, false)
  if (current.budget.bytes <= maxBytes) return current

  // Stage 1: trim verbose details text while keeping zh_summary & all experiments intact
  const stage1Exps = boundedBase.experiments.map((e) => {
    const next: RsiExperiment = { ...e }
    if (next.details) {
      const d: RsiExperimentDetails = {}
      if (next.details.description) d.description = cleanStr(next.details.description, 100)
      if (next.details.notes) d.notes = cleanStr(next.details.notes, 90)
      if (next.details.ensemble_weights) {
        d.ensemble_weights = Object.fromEntries(Object.entries(next.details.ensemble_weights).slice(0, 4))
      }
      if (Object.keys(d).length > 0) next.details = d
      else delete next.details
    }
    if (next.method_summary) next.method_summary = cleanStr(next.method_summary, 110)
    if (next.optimization_tags && next.optimization_tags.length > 4) {
      next.optimization_tags = next.optimization_tags.slice(0, 4)
    }
    return next
  })
  current = finalize({ ...boundedBase, experiments: stage1Exps }, true)
  if (current.budget.bytes <= maxBytes) return current

  // Stage 2: drop English details & tags while keeping zh_summary + all experiments
  const stage2Exps = stage1Exps.map((e) => {
    const { details: _d, optimization_tags: _t, method_summary: _m, ...rest } = e
    return rest
  })
  current = finalize({ ...boundedBase, experiments: stage2Exps }, true)
  if (current.budget.bytes <= maxBytes) return current

  // Stage 3: compact zh_summary to headline + takeaway on experiments
  const stage3Exps = stage2Exps.map((e) => {
    if (!e.zh_summary) return e
    const zh: RsiExperimentZhSummary = {}
    if (e.zh_summary.headline) zh.headline = cleanStr(e.zh_summary.headline, 80)
    if (e.zh_summary.takeaway) zh.takeaway = cleanStr(e.zh_summary.takeaway, 110)
    if (Object.keys(zh).length === 0) {
      const { zh_summary: _z, ...rest } = e
      return rest
    }
    return { ...e, zh_summary: zh }
  })
  current = finalize({ ...boundedBase, experiments: stage3Exps }, true)
  if (current.budget.bytes <= maxBytes) return current

  // Stage 4: binary-search slice experiments (preserving priority + round-robin newest per competition)
  const priority: RsiExperiment[] = []
  const others: RsiExperiment[] = []
  for (const exp of stage3Exps) {
    if (isPriorityExperiment(exp)) priority.push(exp)
    else others.push(exp)
  }
  priority.sort(sortExperimentsDesc)
  const ordered = [...priority, ...interleaveByCompetition(others)]

  let lo = 0
  let hi = ordered.length
  let best: RsiExperimentsSnapshot | null = null
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const slice = ordered.slice(0, mid).sort(sortExperimentsDesc)
    const cand = finalize({ ...boundedBase, experiments: slice }, true)
    if (cand.budget.bytes <= maxBytes) {
      best = cand
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best && best.budget.bytes <= maxBytes) return best

  // Stage 5 (fail-closed ceiling): strip heavy competition metadata & Docker containers if still oversized
  const slimComps = boundedBase.competitions.map((c) => {
    const { zh_summary: _z, account_bests: _a, medal_cutoffs: _m, private_medal_cutoffs: _pm, ...rest } = c
    return rest
  })
  const slimBase: RsiExperimentsSnapshot = {
    ...boundedBase,
    competitions: slimComps,
    liveDockerContainers: boundedBase.liveDockerContainers.slice(0, 8),
    experiments: []
  }
  const slimCand = finalize(slimBase, true)
  if (slimCand.budget.bytes <= maxBytes) return slimCand

  // Absolute fail-closed fallback (strictly <= maxBytes)
  return finalize(
    {
      ok: false,
      stale: false,
      error: `Experiments snapshot exceeded strict IPC budget (${maxBytes} bytes).`,
      collectedAt: boundedBase.collectedAt,
      lastAttemptAt: boundedBase.lastAttemptAt,
      durationMs: boundedBase.durationMs,
      connectedVia: boundedBase.connectedVia,
      attemptedTargets: boundedBase.attemptedTargets.slice(0, 4),
      generatedAt: boundedBase.generatedAt,
      liveDockerAvailable: false,
      liveDockerContainers: [],
      competitions: [],
      experiments: [],
      accounts: [],
      budget: boundedBase.budget
    },
    true
  )
}

export function normalizeRsiExperimentsPayload(
  rawPayload: unknown,
  meta: {
    collectedAt: number
    lastAttemptAt: number
    durationMs: number
    connectedVia: string | null
    attemptedTargets: string[]
  },
  maxBytes: number = MAX_EXPERIMENTS_SNAPSHOT_BYTES
): RsiExperimentsSnapshot {
  const obj = rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : {}
  const rawComps = Array.isArray(obj.competitions) ? obj.competitions : []
  const competitions: RsiCompetition[] = []
  const compBySlug = new Map<string, RsiCompetition>()
  for (const rc of rawComps) {
    const c = normalizeRsiCompetition(rc)
    if (c) {
      competitions.push(c)
      compBySlug.set(c.slug, c)
    }
  }

  const knownSlugs = competitions.map((c) => c.slug)
  const rawExps = Array.isArray(obj.experiments) ? obj.experiments : []
  const experiments: RsiExperiment[] = []
  for (let i = 0; i < rawExps.length; i += 1) {
    const e = normalizeRsiExperiment(rawExps[i], i, compBySlug, knownSlugs)
    if (e) experiments.push(e)
  }
  experiments.sort(sortExperimentsDesc)

  const rawDockers = Array.isArray(obj.live_docker_containers) ? obj.live_docker_containers : []
  const liveDockerContainers: LiveDockerContainer[] = []
  for (const rd of rawDockers) {
    const d = normalizeLiveDockerContainer(rd, knownSlugs)
    if (d) liveDockerContainers.push(d)
  }

  const acctSet = new Set<string>()
  if (Array.isArray(obj.accounts)) {
    for (const a of obj.accounts) {
      const s = cleanStr(a, 48)
      if (s) acctSet.add(s)
    }
  }
  for (const e of experiments) {
    if (e.account) acctSet.add(e.account)
  }

  const shmAgeSec = finiteNum(obj._shm_fallback_age_sec)
  const isStaleShm = shmAgeSec !== null && shmAgeSec > 300

  const snapshot: RsiExperimentsSnapshot = {
    ok: true,
    stale: isStaleShm,
    error: isStaleShm ? `使用本地缓存兜底 (${Math.round(shmAgeSec / 60)} 分钟前)` : null,
    collectedAt: meta.collectedAt,
    lastAttemptAt: meta.lastAttemptAt,
    durationMs: meta.durationMs,
    connectedVia: meta.connectedVia,
    attemptedTargets: meta.attemptedTargets,
    generatedAt: cleanStr(obj.generated_at, 40),
    liveDockerAvailable: Array.isArray(obj.live_docker_containers),
    liveDockerContainers,
    competitions,
    experiments,
    accounts: Array.from(acctSet),
    budget: {
      bytes: 0,
      maxBytes,
      truncated: false,
      returnedCount: experiments.length,
      totalCount: experiments.length
    }
  }
  return enforceExperimentsPayloadBudget(snapshot, maxBytes)
}

export async function collectRsiExperimentsSnapshot(
  settings: PluginSettings,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now,
  opts?: {
    apiUrl?: string
    limit?: number
    maxBytes?: number
  }
): Promise<RsiExperimentsSnapshot> {
  const startedAt = now()
  const routes = parseSshRoutes(settings.sshHosts)
  const attemptedTargets: string[] = []
  const errors: string[] = []
  const maxBytes = opts?.maxBytes ?? MAX_EXPERIMENTS_SNAPSHOT_BYTES

  if (routes.length === 0) {
    return enforceExperimentsPayloadBudget(
      {
        ok: false,
        stale: false,
        error: 'No valid SSH hosts configured for RSI experiments probe.',
        collectedAt: startedAt,
        lastAttemptAt: startedAt,
        durationMs: 0,
        connectedVia: null,
        attemptedTargets,
        generatedAt: null,
        liveDockerAvailable: false,
        liveDockerContainers: [],
        competitions: [],
        experiments: [],
        accounts: [],
        budget: { bytes: 0, maxBytes, truncated: false, returnedCount: 0, totalCount: 0 }
      },
      maxBytes
    )
  }

  const httpTimeoutSec = Math.max(8, Math.min(25, settings.sshTimeoutSec || 12))
  const script = buildRemoteRsiProbeScript(
    opts?.apiUrl ?? DEFAULT_RSI_API_URL,
    opts?.limit ?? DEFAULT_RSI_EXPERIMENT_LIMIT,
    httpTimeoutSec
  )
  const env = buildExecEnv()
  const controlDir = ensureSharedSshControlDir()

  for (let i = 0; i < routes.length; i += 1) {
    const route = routes[i]
    attemptedTargets.push(route.display)
    const connectTimeoutSec = resolveSshConnectTimeoutSec(settings.sshTimeoutSec, i > 0)
    const sshArgs = buildSshArgs(route, connectTimeoutSec, { controlDir })
    const processTimeoutMs = Math.max(20_000, (httpTimeoutSec + connectTimeoutSec + 6) * 1000)

    try {
      const { stdout } = await runner('ssh', sshArgs, {
        timeout: processTimeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env,
        input: script
      })
      const parsed: unknown = JSON.parse(stdout)
      const finishedAt = now()
      return normalizeRsiExperimentsPayload(
        parsed,
        {
          collectedAt: finishedAt,
          lastAttemptAt: finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          connectedVia: route.display,
          attemptedTargets
        },
        maxBytes
      )
    } catch (err) {
      errors.push(`${route.display}: ${summarizeExecError(err)}`)
    }
  }

  const finishedAt = now()
  return enforceExperimentsPayloadBudget(
    {
      ok: false,
      stale: false,
      error: errors.join(' | ') || 'Failed to fetch RSI experiments snapshot over SSH.',
      collectedAt: finishedAt,
      lastAttemptAt: finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      connectedVia: null,
      attemptedTargets,
      generatedAt: null,
      liveDockerAvailable: false,
      liveDockerContainers: [],
      competitions: [],
      experiments: [],
      accounts: [],
      budget: { bytes: 0, maxBytes, truncated: false, returnedCount: 0, totalCount: 0 }
    },
    maxBytes
  )
}
