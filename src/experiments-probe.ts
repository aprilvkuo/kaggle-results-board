import { createRequire } from 'node:module'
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
  CampaignBranchBucket,
  CampaignBranchItem,
  CampaignHealth,
  CampaignRecentEval,
  CampaignTokens,
  CampaignTree,
  LiveDockerContainer,
  PluginSettings,
  RsiCompetition,
  RsiCompetitionAccountBest,
  RsiCompetitionZhSummary,
  RsiExperiment,
  RsiExperimentDetails,
  RsiExperimentRuntimeMeta,
  RsiExperimentsSnapshot,
  RsiExperimentsSources,
  RsiExperimentZhSummary,
  RsiMedalCutoffsBoard,
  RsiMedalCutoffTier
} from './types'

export const DEFAULT_RSI_API_URL = 'http://127.0.0.1:8000/api/rsi-experiments'
const _nodeRequire = createRequire(import.meta.url)
const _panelPararsiShared = _nodeRequire('../panel/app.js') as {
  PARARSI_TREE_URL: string
  safeHttpsUrl: (raw: unknown) => string | null
}
export const PARARSI_TREE_URL = _panelPararsiShared.PARARSI_TREE_URL
export const safeHttpsUrl = _panelPararsiShared.safeHttpsUrl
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
  const dirRaw = String(r.direction || '').trim().toLowerCase()
  const direction =
    dirRaw === 'minimize' || dirRaw === 'lower'
      ? 'minimize'
      : dirRaw === 'maximize' || dirRaw === 'higher'
        ? 'maximize'
        : ''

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

function nonNegInt(raw: unknown): number | null {
  const n = finiteNum(raw)
  if (n === null || n < 0) return null
  return Math.floor(n)
}

function normalizeCampaignHealth(raw: unknown): CampaignHealth | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  if (s === 'green' || s === 'yellow' || s === 'red') return s
  return null
}

function normalizeCampaignBranchItem(raw: unknown): CampaignBranchItem | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = cleanStr(r.id, 64)
  if (!id) return null
  const state = (cleanStr(r.state, 24) || 'unknown').toLowerCase()
  const out: CampaignBranchItem = { id, state }
  const turns = nonNegInt(r.turns)
  if (turns !== null) out.turns = turns
  const score = finiteNum(r.score)
  if (score !== null) out.score = score
  else if (r.score === null) out.score = null
  return out
}

function normalizeCampaignBranchBucket(raw: unknown, preserveAll = false): CampaignBranchBucket | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const bucket: CampaignBranchBucket = {
    running: nonNegInt(r.running) ?? 0,
    ok: nonNegInt(r.ok) ?? 0,
    fail: nonNegInt(r.fail) ?? 0,
    pruned: nonNegInt(r.pruned) ?? 0,
    max_turns: nonNegInt(r.max_turns) ?? 0,
    total: nonNegInt(r.total) ?? 0
  }
  if (Array.isArray(r.branches)) {
    const branches: CampaignBranchItem[] = []
    for (const item of r.branches) {
      const b = normalizeCampaignBranchItem(item)
      if (b) branches.push(b)
      if (!preserveAll && branches.length >= 48) break
    }
    bucket.branches = branches
  }
  return bucket
}

function normalizeCampaignRecentEvals(raw: unknown, preserveAll = false): CampaignRecentEval[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: CampaignRecentEval[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const eval_id = cleanStr(r.eval_id, 64)
    if (!eval_id) continue
    const score = finiteNum(r.score)
    const status = cleanStr(r.status, 24) || 'UNKNOWN'
    const rec: CampaignRecentEval = {
      eval_id,
      score: score !== null ? score : null,
      status
    }
    const ts = cleanStr(r.ts, 40)
    if (ts) rec.ts = ts
    out.push(rec)
    if (!preserveAll && out.length >= 32) break
  }
  return out
}

export function normalizeCampaignTree(raw: unknown, preserveAll = false): CampaignTree | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: CampaignTree = {}
  const sessionId = cleanStr(r.session_id, 64)
  if (sessionId) out.session_id = sessionId
  const legStartedAt = cleanStr(r.leg_started_at, 40)
  if (legStartedAt) out.leg_started_at = legStartedAt
  const legAttribution = cleanStr(r.leg_attribution, 32)
  if (legAttribution) out.leg_attribution = legAttribution
  const orchModel = cleanStr(r.orchestrator_model, 64)
  if (orchModel) out.orchestrator_model = orchModel
  const thinking = cleanStr(r.thinking_level, 24)
  if (thinking) out.thinking_level = thinking
  const orchDisplay = cleanStr(r.orchestrator_display, 80)
  if (orchDisplay) out.orchestrator_display = orchDisplay
  const flagship = normalizeCampaignBranchBucket(r.flagship, preserveAll)
  if (flagship) out.flagship = flagship
  const free = normalizeCampaignBranchBucket(r.free, preserveAll)
  if (free) out.free = free
  const legacyFiltered = nonNegInt(r.legacy_branches_filtered)
  if (legacyFiltered !== null) out.legacy_branches_filtered = legacyFiltered
  const recentEvals = normalizeCampaignRecentEvals(r.recent_evals, preserveAll)
  if (recentEvals !== undefined) out.recent_evals = recentEvals
  return Object.keys(out).length > 0 ? out : null
}

export function normalizeCampaignTokens(raw: unknown): CampaignTokens | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: CampaignTokens = {}
  const setInt = (key: keyof CampaignTokens, val: unknown) => {
    const n = nonNegInt(val)
    if (n !== null) (out as Record<string, unknown>)[key] = n
  }
  const setPct = (key: keyof CampaignTokens, val: unknown) => {
    const n = finiteNum(val)
    if (n !== null && n >= 0 && n <= 100) (out as Record<string, unknown>)[key] = n
  }
  setInt('paid_tokens', r.paid_tokens)
  setInt('free_tokens', r.free_tokens)
  setInt('total_tokens', r.total_tokens)
  setPct('free_share_pct', r.free_share_pct)
  setInt('paid_calls', r.paid_calls)
  setInt('free_calls', r.free_calls)
  setInt('total_calls', r.total_calls)
  setInt('leg_paid_tokens', r.leg_paid_tokens)
  setInt('leg_free_tokens', r.leg_free_tokens)
  setPct('leg_free_share_pct', r.leg_free_share_pct)
  setInt('leg_paid_calls', r.leg_paid_calls)
  setInt('leg_free_calls', r.leg_free_calls)
  if (typeof r.accounting_incomplete === 'boolean') {
    out.accounting_incomplete = r.accounting_incomplete
  }
  const src = cleanStr(r.source, 48)
  if (src) out.source = src
  return Object.keys(out).length > 0 ? out : null
}

export function normalizeRsiSources(raw: unknown): RsiExperimentsSources | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: RsiExperimentsSources = {}
  if (typeof r.docker_probe_available === 'boolean') {
    out.docker_probe_available = r.docker_probe_available
  }
  if (typeof r.docker_inventory_complete === 'boolean') {
    out.docker_inventory_complete = r.docker_inventory_complete
  }
  const scanned = nonNegInt(r.campaign_v1_scanned)
  if (scanned !== null) out.campaign_v1_scanned = scanned
  if (typeof r.truncated_by_byte_budget === 'boolean') {
    out.truncated_by_byte_budget = r.truncated_by_byte_budget
  }
  return Object.keys(out).length > 0 ? out : null
}


const SHORT_GIT_SHA_RE = /^[0-9a-f]{7,12}$/i
const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i

export function sanitizeCodeSha(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^@/, '')
  if (!trimmed) return null
  if (/[\s_:]/.test(trimmed) || /sha256/i.test(trimmed)) return null
  if (SHORT_GIT_SHA_RE.test(trimmed)) return trimmed.toLowerCase()
  if (FULL_GIT_SHA_RE.test(trimmed)) return trimmed.slice(0, 7).toLowerCase()
  return null
}

const SNAPSHOT_SHA_RE = /^[0-9a-f]{7,40}$/i

export function sanitizeSnapshotSha(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^@/, '')
  if (!trimmed) return null
  if (/[\s_:]/.test(trimmed) || /sha256/i.test(trimmed)) return null
  if (SNAPSHOT_SHA_RE.test(trimmed)) return trimmed.toLowerCase()
  return cleanStr(trimmed, 48)
}

function isTruncatedToken(value: string): boolean {
  return value.endsWith('…') || value.endsWith('...')
}

const NON_IMAGE_PREFIXES = new Set([
  'gpu',
  'cpu',
  'cuda',
  'cudnn',
  'rocm',
  'nccl',
  'ram',
  'vram',
  'mem',
  'memory',
  'disk',
  'nvme',
  'pcie',
  'driver',
  'fp16',
  'bf16',
  'int8',
  'int4',
  'http',
  'https',
  'ssh',
  'tcp',
  'udp',
  'port',
  'host',
  'node',
  'slot'
])

function looksLikeDockerImageRef(raw: string): boolean {
  const s = raw.trim()
  if (s.length < 3 || s.length > 160) return false
  if (/\s/.test(s)) return false
  if (/^https?:\/\//i.test(s)) return false
  if (!s.includes(':') && !s.includes('/')) return false

  const withoutDigest = s.replace(/@sha256:[0-9a-f]+$/i, '')
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  const hasTag = lastColon > lastSlash
  const repo = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : ''

  if (!repo) return false
  // OCI/Docker repository names are strictly lowercase (rejects CUDA:12.4, A100:80GB, etc.)
  if (/[A-Z]/.test(repo)) return false
  if (!hasTag && !repo.includes('/')) return false

  const repoSegments = repo.split('/')
  for (let i = 0; i < repoSegments.length; i += 1) {
    const seg = repoSegments[i]
    if (!seg) return false
    // Registry host (first segment when containing '.' or ':' port) vs repo path segment
    if (i === 0 && repoSegments.length > 1 && (seg.includes('.') || seg.includes(':'))) {
      if (!/^[a-z0-9][a-z0-9.-]*(?::\d{1,5})?$/.test(seg)) return false
    } else if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(seg)) {
      return false
    }
  }

  if (repoSegments.length === 1 && NON_IMAGE_PREFIXES.has(repoSegments[0])) {
    return false
  }
  if (hasTag) {
    if (!tag || !/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:…|\.\.\.)?$/.test(tag)) return false
  }
  return true
}

function escapeRegExpToken(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function formatDockerShortTag(dockerImage: unknown): string | null {
  const cleaned = cleanStr(dockerImage, 160)
  if (!cleaned) return null
  const withoutDigest = cleaned.replace(/@sha256:[0-9a-f]+$/i, '').trim()
  if (!withoutDigest) return null

  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  const hasTag = lastColon > lastSlash
  const repoPart = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest
  const repoBase = repoPart.slice(repoPart.lastIndexOf('/') + 1).trim()
  const rawTag = hasTag ? withoutDigest.slice(lastColon + 1).trim() : ''

  if (!rawTag) {
    const base = (repoBase || withoutDigest).replace(/-…$/, '…')
    return base.length > 24 ? `${base.slice(0, 23)}…` : base
  }

  // Case A: v10.0.0-py313-pi110 -> v10.0-pi110 (preserve non-zero patch)
  const pyPiMatch = /^v(\d+)\.(\d+)(?:\.(\d+))?-py\d+-(pi\d+)$/i.exec(rawTag)
  if (pyPiMatch) {
    const [, maj, min, patch, pi] = pyPiMatch
    const ver = patch && patch !== '0' ? `v${maj}.${min}.${patch}` : `v${maj}.${min}`
    return `${ver}-${pi.toLowerCase()}`
  }

  // Case B: v10.0.0-pi110 -> v10.0-pi110
  const piMatch = /^v(\d+)\.(\d+)(?:\.(\d+))?-(pi\d+)$/i.exec(rawTag)
  if (piMatch) {
    const [, maj, min, patch, pi] = piMatch
    const ver = patch && patch !== '0' ? `v${maj}.${min}.${patch}` : `v${maj}.${min}`
    return `${ver}-${pi.toLowerCase()}`
  }

  // Case C: trailing version in rsi-auto tags (e.g. v7-llm-nlp-vision-pi-v9.5.2 -> v9.5.2)
  const trailingVer = /(?:^|[-_])(v\d+\.\d+(?:\.\d+)?(?:…|\.\.\.)?)$/i.exec(rawTag)
  if (trailingVer) {
    return trailingVer[1].replace(/\.\.\.$/, '…').toLowerCase()
  }

  // Case D: v10.0.0-py313 -> v10.0-py313
  const pyOnlyMatch = /^v(\d+)\.(\d+)(?:\.(\d+))?-(py\d+)$/i.exec(rawTag)
  if (pyOnlyMatch) {
    const [, maj, min, patch, py] = pyOnlyMatch
    const ver = patch && patch !== '0' ? `v${maj}.${min}.${patch}` : `v${maj}.${min}`
    return `${ver}-${py.toLowerCase()}`
  }

  // Case E: generic image -> strip registry/repo prefix, keep core tag
  const normalizedTag = rawTag.replace(/\.\.\.$/, '…').replace(/-…$/, '…')
  if (normalizedTag.toLowerCase() === 'latest' && repoBase) {
    const combined = `${repoBase}:latest`
    return combined.length > 24 ? `${combined.slice(0, 23)}…` : combined
  }
  return normalizedTag.length > 24 ? `${normalizedTag.slice(0, 23)}…` : normalizedTag
}

function extractDockerImageFromHardware(hardware: unknown): string | null {
  if (typeof hardware !== 'string' || !hardware.trim()) return null
  let bestTruncated: string | null = null
  for (const m of hardware.matchAll(/\(([^()\s]+)\)/g)) {
    const token = cleanStr(m[1], 128)
    if (!token || !looksLikeDockerImageRef(token)) continue
    if (!isTruncatedToken(token)) return token
    if (!bestTruncated || token.length > bestTruncated.length) bestTruncated = token
  }
  const truncated = /\(([^()\s]+(?:…|\.\.\.))\s*$/.exec(hardware)
  if (truncated) {
    const token = cleanStr(truncated[1], 128)
    if (token && looksLikeDockerImageRef(token)) {
      if (!bestTruncated || token.length > bestTruncated.length) bestTruncated = token
    }
  }
  return bestTruncated
}

function extractDockerImageFromMethodSummary(summary: unknown): string | null {
  if (typeof summary !== 'string' || !summary.trim()) return null
  const m = /(?:^|[\s·,;])image=([^\s·,;)]+)/i.exec(summary)
  if (m && looksLikeDockerImageRef(m[1])) {
    return cleanStr(m[1], 128)
  }
  return null
}

function extractDockerImageFromLiveContainers(
  runId: string | null,
  competition: string | null,
  liveDockerContainers?: readonly LiveDockerContainer[]
): string | null {
  if (!runId || !Array.isArray(liveDockerContainers) || liveDockerContainers.length === 0) {
    return null
  }
  const rid = runId.trim().toLowerCase()
  if (!rid) return null

  const exactImages = new Set<string>()
  const decoratedImages = new Set<string>()
  const knownDecoratedNames = new Set([`rsi-${rid}`, `kaggle-${rid}`, `auto-${rid}`, `${rid}-container`])

  for (const d of liveDockerContainers) {
    if (!d || !d.image) continue
    if (d.competition && competition && d.competition !== competition) continue
    const cname = String(d.container_name || '').trim().toLowerCase()
    if (!cname) continue
    const img = cleanStr(d.image, 128)
    if (!img || !looksLikeDockerImageRef(img)) continue
    if (cname === rid) {
      exactImages.add(img)
    } else if (knownDecoratedNames.has(cname)) {
      decoratedImages.add(img)
    }
  }

  if (exactImages.size === 1) return Array.from(exactImages)[0]
  if (exactImages.size > 1) return null
  if (decoratedImages.size === 1) return Array.from(decoratedImages)[0]
  return null
}

function extractVersionFamilyFromText(text: string | null | undefined): string | null {
  if (!text) return null
  const s = text.trim()
  if (!s) return null
  if (/(?:^|[-_:.])v10(?:\.\d+(?:\.\d+)?)?(?:[-_.]|$)/i.test(s)) return 'v10'
  if (/(?:^|[-_:.])v9(?:\.5(?:\.\d+)?|5\d?)(?:[-_.]|$)/i.test(s)) return 'v9.5'
  if (/(?:^|[-_:.])v9(?:\.4(?:\.\d+)?|4\d?)(?:[-_.]|$)/i.test(s)) return 'v9.4'
  if (/(?:^|[-_:.])v9(?:\.2(?:\.\d+)?|2\d?)(?:[-_.]|$)/i.test(s)) return 'v9.2'
  const v9Other = /(?:^|[-_:.])v9\.(\d+)(?:\.\d+)?(?:[-_.]|$)/i.exec(s)
  if (v9Other) return `v9.${v9Other[1]}`
  if (/(?:^|[-_:.])v9(?:00)?(?:[-_.]|$)/i.test(s)) return 'v9.0'
  if (/(?:^|[-_:.])v8(?:\.6(?:\.\d+)?|6\d?)(?:[-_.]|$)/i.test(s)) return 'v8.6'
  const v8Other = /(?:^|[-_:.])v8\.(\d+)(?:\.\d+)?(?:[-_.]|$)/i.exec(s)
  if (v8Other) return `v8.${v8Other[1]}`
  const genericSemver = /(?:^|[-_:.])v(\d+)\.(\d+)(?:\.\d+)?(?:[-_.]|$)/i.exec(s)
  if (genericSemver) {
    const maj = Number(genericSemver[1])
    if (Number.isFinite(maj) && maj >= 7) {
      return `v${maj}.${genericSemver[2]}`
    }
  }
  return null
}

function inferEngineFromRunId(runId: string | null): string | null {
  if (!runId) return null
  if (/(?:^|[-_])simple(?:[-_]|$)/i.test(runId)) return 'simple'
  if (/(?:^|[-_])classic(?:[-_]|$)/i.test(runId)) return 'classic'
  return null
}

function parseEngineFlavor(rawEngine: string | null): 'simple' | 'classic' | null {
  if (!rawEngine) return null
  const low = rawEngine.trim().toLowerCase()
  if (!low) return null
  const isSimple = low === 'simple' || /(?:^|[-_·\s])simple(?:[-_·\s]|$)/i.test(low)
  const isClassic = low === 'classic' || /(?:^|[-_·\s])classic(?:[-_·\s]|$)/i.test(low)
  if (isSimple && !isClassic) return 'simple'
  if (isClassic && !isSimple) return 'classic'
  return null
}

function resolveStrategyVersionFallback(
  rawEngine: string | null,
  runId: string | null,
  dockerImage: string | null
): string | null {
  // Structured engine takes strict precedence; only inspect run_id engine tokens when structured engine is absent/unrecognized.
  const structuredFlavor = parseEngineFlavor(rawEngine)
  const runIdSimple = Boolean(runId && /(?:^|[-_])simple(?:[-_]|$)/i.test(runId))
  const runIdClassic = Boolean(runId && /(?:^|[-_])classic(?:[-_]|$)/i.test(runId))
  const hasSimple = structuredFlavor ? structuredFlavor === 'simple' : runIdSimple && !runIdClassic
  const hasClassic = structuredFlavor ? structuredFlavor === 'classic' : runIdClassic && !runIdSimple

  const dockerTag = dockerImage
    ? (() => {
        const lastSlash = dockerImage.lastIndexOf('/')
        const lastColon = dockerImage.lastIndexOf(':')
        return lastColon > lastSlash ? dockerImage.slice(lastColon + 1) : dockerImage
      })()
    : null

  const ver = extractVersionFamilyFromText(runId) ?? extractVersionFamilyFromText(dockerTag)

  if (ver === 'v10') {
    if (hasSimple) return 'v10·simple'
    if (hasClassic) return 'v10·classic'
    return 'v10'
  }
  if (ver) return ver
  if (hasSimple) return 'v10·simple'
  if (hasClassic) return 'v10·classic'
  if (runId && /(?:^|[-_])(baseline|opensota)(?:[-_]|$)/i.test(runId)) return 'baseline'
  return null
}

export function resolveExperimentRuntimeMeta(
  raw: unknown,
  liveDockerContainers?: readonly LiveDockerContainer[],
  canonicalCompetition?: string | null
): RsiExperimentRuntimeMeta {
  if (!raw || typeof raw !== 'object') {
    return {
      strategy_version: null,
      engine: null,
      docker_image: null,
      docker_short: null,
      code_sha: null
    }
  }
  const r = raw as Record<string, unknown>
  const detailsObj =
    r.details && typeof r.details === 'object' ? (r.details as Record<string, unknown>) : null
  const runId = cleanStr(r.run_id, 96)
  const competition = canonicalCompetition ?? cleanStr(r.competition, 128)

  // 1. docker_image: structured top-level first, then ordered fallback (preferring non-truncated over truncated)
  let dockerImage = cleanStr(r.docker_image, 128)
  if (dockerImage && !looksLikeDockerImageRef(dockerImage)) {
    dockerImage = null
  }
  if (!dockerImage) {
    const candidates = [
      extractDockerImageFromHardware(detailsObj?.hardware),
      extractDockerImageFromMethodSummary(r.method_summary),
      extractDockerImageFromLiveContainers(runId, competition, liveDockerContainers)
    ].filter((c): c is string => Boolean(c))

    const complete = candidates.find((c) => !isTruncatedToken(c))
    if (complete) {
      dockerImage = complete
    } else if (candidates.length > 0) {
      dockerImage = candidates.reduce((best, cur) => (cur.length > best.length ? cur : best), candidates[0])
    }
  }
  const dockerShort = formatDockerShortTag(dockerImage)

  // 2. engine & strategy_version: structured top-level first, conservative fallback otherwise
  const rawEngine = cleanStr(r.engine, 32)
  const engine = rawEngine ?? inferEngineFromRunId(runId)
  const strategyVersion =
    cleanStr(r.strategy_version, 32) ?? resolveStrategyVersionFallback(rawEngine, runId, dockerImage)

  // 3. code_sha: strict 7-12 hex or 40-char git SHA (truncated to 7), rejecting 64-char sha256 & artifact hashes
  const codeSha =
    sanitizeCodeSha(r.code_sha) ??
    sanitizeCodeSha(r.snapshot_sha) ??
    sanitizeCodeSha(detailsObj?.commit_id) ??
    sanitizeCodeSha(r.commit_id)

  return {
    strategy_version: strategyVersion,
    engine,
    docker_image: dockerImage,
    docker_short: dockerShort,
    code_sha: codeSha
  }
}

export function normalizeRsiExperiment(
  raw: unknown,
  index: number,
  compBySlug?: Map<string, RsiCompetition>,
  knownSlugs?: readonly string[],
  liveDockerContainers?: readonly LiveDockerContainer[]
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
  const runtimeMeta = resolveExperimentRuntimeMeta(r, liveDockerContainers, competition)
  if (runtimeMeta.strategy_version) exp.strategy_version = runtimeMeta.strategy_version
  if (runtimeMeta.engine) exp.engine = runtimeMeta.engine
  if (runtimeMeta.docker_image) exp.docker_image = runtimeMeta.docker_image
  if (runtimeMeta.docker_short) exp.docker_short = runtimeMeta.docker_short
  if (runtimeMeta.code_sha) exp.code_sha = runtimeMeta.code_sha
  const brainModel = cleanStr(r.brain_model, 48)
  if (brainModel) exp.brain_model = brainModel
  const workerModel = cleanStr(r.worker_model, 48)
  if (workerModel) exp.worker_model = workerModel
  if (r.is_opensota_derived === true) exp.is_opensota_derived = true

  const zh = normalizeExperimentZhSummary(r.zh_summary)
  if (zh) exp.zh_summary = zh
  const details = normalizeExperimentDetails(r.details)
  if (details) exp.details = details

  // Stage 1 campaign_v1 fields (100% backward compatible; omitted when absent on legacy records)
  const isCampaignV1 = exp.engine === 'campaign_v1'
  const isRunningCampaign = isCampaignV1 && status === 'running'
  if (isCampaignV1 && runId && !exp.run_id) exp.run_id = runId
  const compSlug = cleanStr(r.competition_slug, 128)
  if (compSlug) exp.competition_slug = compSlug
  else if (isCampaignV1) exp.competition_slug = competition
  const bestScore = finiteNum(r.best_score)
  if (bestScore !== null) exp.best_score = bestScore
  const baselineScore = finiteNum(r.baseline_score)
  if (baselineScore !== null) exp.baseline_score = baselineScore
  const bestCkpt = cleanStr(r.best_checkpoint_id, 64)
  if (bestCkpt) exp.best_checkpoint_id = bestCkpt
  const nEvals = nonNegInt(r.n_evals)
  if (nEvals !== null) exp.n_evals = nEvals
  const nPromoted = nonNegInt(r.n_promoted)
  if (nPromoted !== null) exp.n_promoted = nPromoted
  const startedAt = cleanStr(r.started_at, 40)
  if (startedAt) exp.started_at = startedAt
  const updatedAt = cleanStr(r.updated_at, 40)
  if (updatedAt) exp.updated_at = updatedAt
  const uptimeS = finiteNum(r.uptime_s)
  if (uptimeS !== null && uptimeS >= 0) exp.uptime_s = uptimeS
  const remainingS = finiteNum(r.remaining_s)
  if (remainingS !== null && remainingS >= 0) exp.remaining_s = remainingS
  const snapshotSha = sanitizeSnapshotSha(r.snapshot_sha)
  if (snapshotSha) exp.snapshot_sha = snapshotSha
  const gpuLabel = cleanStr(r.gpu_label, 48)
  if (gpuLabel) exp.gpu_label = gpuLabel
  const campaignTree = normalizeCampaignTree(r.campaign_tree, isRunningCampaign)
  if (campaignTree) exp.campaign_tree = campaignTree
  const campaignTokens = normalizeCampaignTokens(r.campaign_tokens)
  if (campaignTokens) exp.campaign_tokens = campaignTokens
  const health = normalizeCampaignHealth(r.health)
  if (health) exp.health = health
  if (Array.isArray(r.alerts)) {
    const alerts = cleanStrArray(r.alerts, isRunningCampaign ? Number.MAX_SAFE_INTEGER : 16, 96) ?? []
    if (alerts.length > 0 || isCampaignV1) exp.alerts = alerts
  }
  if (isCampaignV1) {
    if (!exp.direction) {
      const dir = cleanStr(r.direction, 16)
      if (dir) exp.direction = dir
    }
    const rawMetric = cleanStr(r.metric, 64)
    if (rawMetric && (!compMeta || !compMeta.metric || compMeta.metric !== rawMetric)) {
      exp.metric = rawMetric
    }
    const rawCompTitle = cleanStr(r.competition_title, 120)
    if (rawCompTitle && (!compMeta || !compMeta.title || compMeta.title !== rawCompTitle)) {
      exp.competition_title = rawCompTitle
    }
  }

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
  const image = cleanStr(r.image ?? r.imageTag, 128)
  if (image) out.image = image
  const stage = cleanStr(r.stage, 32)
  if (stage) out.stage = stage
  if (typeof r.round === 'number' && Number.isFinite(r.round)) {
    out.round = Math.floor(r.round)
  } else if (typeof r.round === 'string') {
    const cleanRound = cleanStr(r.round, 24)
    if (cleanRound) out.round = cleanRound
  }
  const runId = cleanStr(r.run_id, 96)
  if (runId) out.run_id = runId
  const brain = cleanStr(r.brain_model, 40)
  if (brain) out.brain_model = brain
  const worker = cleanStr(r.worker_model, 40)
  if (worker) out.worker_model = worker
  const startedAt = cleanStr(r.started_at, 40)
  if (startedAt) out.started_at = startedAt
  const engine = cleanStr(r.engine, 32)
  if (engine) out.engine = engine
  const snapshotSha = sanitizeSnapshotSha(r.snapshot_sha)
  if (snapshotSha) out.snapshot_sha = snapshotSha
  const gpuSlot = cleanStr(r.gpu_slot, 32)
  if (gpuSlot) out.gpu_slot = gpuSlot
  const gpuUuid = cleanStr(r.gpu_uuid, 64)
  if (gpuUuid) out.gpu_uuid = gpuUuid
  const gpuLabel = cleanStr(r.gpu_label, 48)
  if (gpuLabel) out.gpu_label = gpuLabel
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

export function isRunningCampaignV1(exp: RsiExperiment): boolean {
  return exp.engine === 'campaign_v1' && (exp.status || '').toLowerCase() === 'running'
}

function slimHistoricalCampaignV1(exp: RsiExperiment, dropTreeCompletely = false): RsiExperiment {
  if (exp.engine !== 'campaign_v1' || isRunningCampaignV1(exp)) return exp
  if (!exp.campaign_tree) return exp
  if (dropTreeCompletely) {
    const { campaign_tree: _ct, ...rest } = exp
    return rest
  }
  const ct = exp.campaign_tree
  const slimBucket = (b: CampaignBranchBucket | null | undefined): CampaignBranchBucket | undefined => {
    if (!b) return undefined
    const { branches: _br, ...counts } = b
    return counts
  }
  const nextTree: CampaignTree = {}
  if (ct.session_id) nextTree.session_id = ct.session_id
  if (ct.leg_started_at) nextTree.leg_started_at = ct.leg_started_at
  if (ct.leg_attribution) nextTree.leg_attribution = ct.leg_attribution
  if (ct.orchestrator_model) nextTree.orchestrator_model = ct.orchestrator_model
  if (ct.thinking_level) nextTree.thinking_level = ct.thinking_level
  if (ct.orchestrator_display) nextTree.orchestrator_display = ct.orchestrator_display
  const sf = slimBucket(ct.flagship)
  if (sf) nextTree.flagship = sf
  const sfr = slimBucket(ct.free)
  if (sfr) nextTree.free = sfr
  if (typeof ct.legacy_branches_filtered === 'number') {
    nextTree.legacy_branches_filtered = ct.legacy_branches_filtered
  }
  // Drop verbose recent_evals[] and branches[] on non-running historical campaign_v1
  return {
    ...exp,
    campaign_tree: Object.keys(nextTree).length > 0 ? nextTree : null
  }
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

  const markDockerIncompleteIfTrimmed = (
    sources: RsiExperimentsSources | undefined,
    wasTrimmed: boolean
  ): RsiExperimentsSources | undefined => {
    if (!wasTrimmed) return sources
    if (!sources) return { docker_inventory_complete: false }
    return { ...sources, docker_inventory_complete: false }
  }

  const boundMeta = (snap: RsiExperimentsSnapshot): RsiExperimentsSnapshot => {
    const rawDockers = Array.isArray(snap.liveDockerContainers) ? snap.liveDockerContainers : []
    const normalizedDockers = rawDockers
      .map((d) => normalizeLiveDockerContainer(d))
      .filter((d): d is LiveDockerContainer => Boolean(d))
    const cappedDockers = normalizedDockers.length > 24 ? normalizedDockers.slice(0, 24) : normalizedDockers
    const dockerTrimmed = cappedDockers.length < normalizedDockers.length
    const baseSources = normalizeRsiSources(snap.sources) ?? undefined
    const sources = markDockerIncompleteIfTrimmed(baseSources, dockerTrimmed)
    const out: RsiExperimentsSnapshot = {
      ...snap,
      connectedVia: snap.connectedVia ? cleanStr(snap.connectedVia, 64) : null,
      generatedAt: snap.generatedAt ? cleanStr(snap.generatedAt, 40) : null,
      error: snap.error ? cleanStr(snap.error, 512) : null,
      attemptedTargets: Array.isArray(snap.attemptedTargets)
        ? snap.attemptedTargets.slice(0, 8).map((t) => cleanStr(t, 64) || 'ssh')
        : [],
      accounts: Array.isArray(snap.accounts)
        ? snap.accounts.slice(0, 32).map((a) => cleanStr(a, 48) || '').filter(Boolean)
        : [],
      liveDockerContainers: cappedDockers
    }
    if (sources) out.sources = sources
    else delete out.sources
    return out
  }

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

  // Stage 0 (campaign_v1 priority guard): slim verbose branches[] & recent_evals[] on NON-RUNNING
  // historical campaign_v1 runs FIRST while keeping compact counts, token totals, and ALL running
  // campaign_v1 records 100% untouched.
  const stage0Exps = boundedBase.experiments.map((e) => slimHistoricalCampaignV1(e, false))
  current = finalize({ ...boundedBase, experiments: stage0Exps }, true)
  if (current.budget.bytes <= maxBytes) return current

  // Stage 1: trim verbose details text on non-running-campaign experiments while keeping
  // zh_summary, running campaign_v1 full payloads, & all experiments intact
  const stage1Exps = stage0Exps.map((e) => {
    if (isRunningCampaignV1(e)) return e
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

  // Stage 2: drop English details & tags on non-running-campaign experiments while keeping
  // zh_summary + running campaign_v1 full payloads + all experiments
  const stage2Exps = stage1Exps.map((e) => {
    if (isRunningCampaignV1(e)) return e
    const { details: _d, optimization_tags: _t, method_summary: _m, ...rest } = e
    return rest
  })
  current = finalize({ ...boundedBase, experiments: stage2Exps }, true)
  if (current.budget.bytes <= maxBytes) return current

  // Stage 3: compact zh_summary to headline + takeaway on non-running-campaign experiments
  const stage3Exps = stage2Exps.map((e) => {
    if (isRunningCampaignV1(e)) return e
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

  // Stage 4: binary-search slice experiments (NEVER dropping running campaign_v1 when they fit,
  // preserving priority + round-robin newest per competition)
  const protectedLiveCampaigns: RsiExperiment[] = []
  const otherPriority: RsiExperiment[] = []
  const others: RsiExperiment[] = []
  for (const exp of stage3Exps) {
    if (isRunningCampaignV1(exp)) protectedLiveCampaigns.push(exp)
    else if (isPriorityExperiment(exp)) otherPriority.push(exp)
    else others.push(exp)
  }
  protectedLiveCampaigns.sort(sortExperimentsDesc)
  otherPriority.sort(sortExperimentsDesc)
  const ordered = [...protectedLiveCampaigns, ...otherPriority, ...interleaveByCompetition(others)]

  // Check if protected running campaigns fit on boundedBase; if not, proceed directly to Stage 5 slimComps
  const protectedCheck =
    protectedLiveCampaigns.length > 0
      ? finalize({ ...boundedBase, experiments: protectedLiveCampaigns }, true)
      : null
  const protectedFitBase = !protectedCheck || protectedCheck.budget.bytes <= maxBytes

  if (protectedFitBase) {
    let lo = protectedLiveCampaigns.length
    let hi = ordered.length
    let best: RsiExperimentsSnapshot | null = protectedCheck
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
    if (best && best.budget.bytes <= maxBytes && (best.experiments.length > 0 || ordered.length === 0)) {
      return best
    }
  }

  // Stage 5 (fail-closed ceiling): progressively strip competition metadata & Docker containers,
  // reserving space for ALL protected running campaign_v1 records FIRST before adding non-protected rows.
  const slimComps = boundedBase.competitions.map((c) => {
    const { zh_summary: _z, account_bests: _a, medal_cutoffs: _m, private_medal_cutoffs: _pm, ...rest } = c
    return rest
  })
  const dockerSlice8 = boundedBase.liveDockerContainers.slice(0, 8)
  const dockerTrimmed8 = dockerSlice8.length < boundedBase.liveDockerContainers.length
  const dockerTrimmed0 = boundedBase.liveDockerContainers.length > 0

  const stage5Bases: RsiExperimentsSnapshot[] = [
    {
      ...boundedBase,
      competitions: slimComps,
      liveDockerContainers: dockerSlice8,
      ...(markDockerIncompleteIfTrimmed(boundedBase.sources ?? undefined, dockerTrimmed8)
        ? { sources: markDockerIncompleteIfTrimmed(boundedBase.sources ?? undefined, dockerTrimmed8) }
        : {}),
      experiments: []
    },
    {
      ...boundedBase,
      competitions: [],
      liveDockerContainers: dockerSlice8,
      ...(markDockerIncompleteIfTrimmed(boundedBase.sources ?? undefined, dockerTrimmed8)
        ? { sources: markDockerIncompleteIfTrimmed(boundedBase.sources ?? undefined, dockerTrimmed8) }
        : {}),
      experiments: []
    },
    {
      ...boundedBase,
      competitions: [],
      liveDockerContainers: [],
      ...(markDockerIncompleteIfTrimmed(boundedBase.sources ?? undefined, dockerTrimmed0)
        ? { sources: markDockerIncompleteIfTrimmed(boundedBase.sources ?? undefined, dockerTrimmed0) }
        : {}),
      experiments: []
    }
  ]

  // Pass A: find the richest Stage 5 base where ALL protected running campaigns fit intact
  for (const baseCand of stage5Bases) {
    const protCand =
      protectedLiveCampaigns.length > 0
        ? finalize({ ...baseCand, experiments: protectedLiveCampaigns }, true)
        : finalize(baseCand, true)
    if (protCand.budget.bytes <= maxBytes) {
      let slo = protectedLiveCampaigns.length
      let shi = ordered.length
      let slimBest: RsiExperimentsSnapshot = protCand
      while (slo <= shi) {
        const smid = Math.floor((slo + shi) / 2)
        const slice = ordered.slice(0, smid).sort(sortExperimentsDesc)
        const cand = finalize({ ...baseCand, experiments: slice }, true)
        if (cand.budget.bytes <= maxBytes) {
          slimBest = cand
          slo = smid + 1
        } else {
          shi = smid - 1
        }
      }
      return slimBest
    }
  }

  // Pass B (protected-only overflow): if protected running campaigns alone exceed maxBytes,
  // keep as many complete running campaigns as fit under the barest base without dropping metadata bounds.
  if (protectedLiveCampaigns.length > 0) {
    const bareBase = stage5Bases[stage5Bases.length - 1]
    const bareEmpty = finalize(bareBase, true)
    if (bareEmpty.budget.bytes <= maxBytes) {
      let plo = 1
      let phi = protectedLiveCampaigns.length
      let protBest: RsiExperimentsSnapshot | null = null
      while (plo <= phi) {
        const pmid = Math.floor((plo + phi) / 2)
        const slice = protectedLiveCampaigns.slice(0, pmid)
        const cand = finalize({ ...bareBase, experiments: slice }, true)
        if (cand.budget.bytes <= maxBytes) {
          protBest = cand
          plo = pmid + 1
        } else {
          phi = pmid - 1
        }
      }
      if (protBest) return protBest
    }
  }

  // Absolute fail-closed fallback (strictly <= maxBytes, bounded metadata)
  const fallbackBase: RsiExperimentsSnapshot = {
    ok: false,
    stale: false,
    error: `Experiments snapshot exceeded strict IPC budget (${maxBytes} bytes).`,
    collectedAt: boundedBase.collectedAt,
    lastAttemptAt: boundedBase.lastAttemptAt,
    durationMs: boundedBase.durationMs,
    connectedVia: boundedBase.connectedVia ? cleanStr(boundedBase.connectedVia, 32) : null,
    attemptedTargets: boundedBase.attemptedTargets.slice(0, 2).map((t) => cleanStr(t, 32) || 'ssh'),
    generatedAt: boundedBase.generatedAt ? cleanStr(boundedBase.generatedAt, 32) : null,
    liveDockerAvailable: false,
    liveDockerContainers: [],
    competitions: [],
    experiments: [],
    accounts: [],
    budget: boundedBase.budget
  }
  const fallbackFull = finalize(fallbackBase, true)
  if (fallbackFull.budget.bytes <= maxBytes) return fallbackFull
  return finalize(
    {
      ...fallbackBase,
      error: 'Budget exceeded',
      connectedVia: null,
      attemptedTargets: [],
      generatedAt: null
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
  const rawDockers = Array.isArray(obj.live_docker_containers) ? obj.live_docker_containers : []
  const liveDockerContainers: LiveDockerContainer[] = []
  for (const rd of rawDockers) {
    const d = normalizeLiveDockerContainer(rd, knownSlugs)
    if (d) liveDockerContainers.push(d)
  }

  const rawExps = Array.isArray(obj.experiments) ? obj.experiments : []
  const experiments: RsiExperiment[] = []
  for (let i = 0; i < rawExps.length; i += 1) {
    const e = normalizeRsiExperiment(rawExps[i], i, compBySlug, knownSlugs, liveDockerContainers)
    if (e) experiments.push(e)
  }
  experiments.sort(sortExperimentsDesc)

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

  const sources = normalizeRsiSources(obj.sources)
  const liveDockerAvailable =
    sources && typeof sources.docker_probe_available === 'boolean'
      ? sources.docker_probe_available
      : Array.isArray(obj.live_docker_containers)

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
    ...(sources ? { sources } : {}),
    liveDockerAvailable,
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
