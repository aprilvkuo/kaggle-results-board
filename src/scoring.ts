import type {
  AccountBoardResult,
  AccountCompetitionEntry,
  AccountSummaryRow,
  BoardKind,
  BoardMode,
  CompetitionAccountView,
  CompetitionRecord,
  EvaluatedCompetition,
  FilterState,
  KaggleAccount,
  KaggleBoardSnapshot,
  KpiSummary,
  MedalCounts,
  MedalTier,
  ScoreDirection,
  SortKey,
  SotaComparison,
  StatusBarMode,
  StatusBarSummary
} from './types'

export const DEFAULT_FILTERS: FilterState = {
  groupId: 'all',
  officialMedal: 'all',
  hasLeaderboard: 'all',
  phase: 'all',
  boardMode: 'auto',
  accountId: 'all',
  search: '',
  sortBy: 'percent'
}

const MEDAL_PRIORITY: Record<MedalTier, number> = {
  gold: 0,
  silver: 1,
  bronze: 2
}

export function emptyMedalCounts(): MedalCounts {
  return { gold: 0, silver: 0, bronze: 0, total: 0 }
}

export function addMedal(counts: MedalCounts, tier: MedalTier | null | undefined): void {
  if (!tier) return
  counts[tier] += 1
  counts.total += 1
}

/**
 * Exact integer-floor Kaggle Competition Progression medal cutoffs.
 * Mirrors kaggle_dashboard/backend/medals.py 1:1.
 */
export function medalThresholds(
  total: number
): { gold: number; silver: number; bronze: number } | null {
  if (!Number.isInteger(total) || total < 1) return null
  if (total < 100) {
    return {
      gold: Math.floor(total / 10),
      silver: Math.floor(total / 5),
      bronze: Math.floor((total * 2) / 5)
    }
  }
  if (total < 250) {
    return {
      gold: 10,
      silver: Math.floor(total / 5),
      bronze: Math.floor((total * 2) / 5)
    }
  }
  if (total < 1000) {
    return {
      gold: 10 + Math.floor(total / 500),
      silver: 50,
      bronze: 100
    }
  }
  return {
    gold: 10 + Math.floor(total / 500),
    silver: Math.floor(total / 20),
    bronze: Math.floor(total / 10)
  }
}

export function medalForRank(
  rank: number | null | undefined,
  total: number | null | undefined
): MedalTier | null {
  if (
    typeof rank !== 'number' ||
    typeof total !== 'number' ||
    !Number.isInteger(rank) ||
    !Number.isInteger(total) ||
    rank < 1 ||
    total < 1 ||
    rank > total
  ) {
    return null
  }
  const t = medalThresholds(total)
  if (!t) return null
  if (rank <= t.gold) return 'gold'
  if (rank <= t.silver) return 'silver'
  if (rank <= t.bronze) return 'bronze'
  return null
}

export function computePercent(
  rank: number | null | undefined,
  total: number | null | undefined
): number | null {
  if (
    typeof rank !== 'number' ||
    typeof total !== 'number' ||
    !Number.isFinite(rank) ||
    !Number.isFinite(total) ||
    rank <= 0 ||
    total <= 0 ||
    rank > total
  ) {
    return null
  }
  return (rank / total) * 100
}

function hasBoardParticipation(board: AccountBoardResult | undefined): boolean {
  if (!board) return false
  return board.rank !== null || board.bestScore !== null || board.submissionCount > 0
}

function hasBoardResult(board: AccountBoardResult | undefined): boolean {
  if (!board) return false
  return board.rank !== null || board.bestScore !== null
}

/**
 * Determine which board (public vs private) is active for a competition under `boardMode`.
 * - `public` / `private`: strictly that board.
 * - `auto`: for closed competitions, prefer `private` whenever a valid final private rank exists
 *   (or a private score exists with no public rank); otherwise fall back to `public`.
 */
export function resolveActiveBoard(
  comp: CompetitionRecord,
  boardMode: BoardMode,
  accountFilterId?: string
): BoardKind {
  if (boardMode === 'public') return 'public'
  if (boardMode === 'private') return 'private'

  if (comp.status !== 'closed') return 'public'

  const entries: AccountCompetitionEntry[] =
    accountFilterId && accountFilterId !== 'all'
      ? comp.accounts[accountFilterId]
        ? [comp.accounts[accountFilterId]]
        : []
      : Object.values(comp.accounts)

  const hasPrivateRank = entries.some((entry) => entry.private.rank !== null)
  if (hasPrivateRank) return 'private'

  const hasPublicRank = entries.some((entry) => entry.public.rank !== null)
  const hasPrivateScore = entries.some((entry) => entry.private.bestScore !== null)
  if (!hasPublicRank && hasPrivateScore) return 'private'

  return 'public'
}

export function buildAccountView(
  entry: AccountCompetitionEntry,
  comp: CompetitionRecord,
  activeBoard: BoardKind
): CompetitionAccountView {
  const otherBoard: BoardKind = activeBoard === 'private' ? 'public' : 'private'
  const active = entry[activeBoard]
  const other = entry[otherBoard]
  const rank = active.rank ? active.rank.rank : null
  const total = active.rank ? active.rank.total : null
  const percent = computePercent(rank, total)

  const tier = active.rank ? medalForRank(active.rank.rank, active.rank.total) : null
  const medal = comp.awardsMedals === true ? (active.medal ?? tier) : null
  const unofficialMedal = comp.awardsMedals === false ? (active.unofficialMedal ?? tier) : null

  const bestScore =
    active.bestScore !== null
      ? active.bestScore
      : active.rank && typeof active.rank.score === 'number'
        ? active.rank.score
        : null

  return {
    accountId: entry.accountId,
    accountName: entry.accountName,
    teamName: entry.teamName,
    isTest: entry.isTest,
    activeBoard,
    bestScore,
    bestAt: active.bestAt,
    submissionCount: active.submissionCount,
    rank,
    total,
    percent,
    rankSource: active.rank?.source ?? null,
    rankedAt: active.rank?.rankedAt ?? null,
    medal,
    unofficialMedal,
    otherBoard,
    otherRank: other.rank ? other.rank.rank : null,
    otherTotal: other.rank ? other.rank.total : null,
    otherScore: other.bestScore ?? (other.rank ? other.rank.score : null),
    lastSyncAt: entry.lastSyncAt
  }
}

export function compareScores(
  a: number | null,
  b: number | null,
  direction: ScoreDirection
): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (Math.abs(a - b) <= 1e-12) return 0
  if (direction === 'lower') return a < b ? -1 : 1
  if (direction === 'higher') return a > b ? -1 : 1
  return 0
}

/**
 * Compare two account views within the same competition (returns < 0 if `a` is better than `b`).
 */
export function compareAccountViews(
  a: CompetitionAccountView,
  b: CompetitionAccountView,
  direction: ScoreDirection
): number {
  const aRanked = a.percent !== null && a.rank !== null
  const bRanked = b.percent !== null && b.rank !== null
  if (aRanked !== bRanked) return aRanked ? -1 : 1

  if (aRanked && bRanked) {
    const pctDiff = a.percent! - b.percent!
    if (Math.abs(pctDiff) > 1e-9) return pctDiff
    if (a.rank! !== b.rank!) return a.rank! - b.rank!
    const scoreCmp = compareScores(a.bestScore, b.bestScore, direction)
    if (scoreCmp !== 0) return scoreCmp
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1
    return a.accountName.localeCompare(b.accountName)
  }

  const aScored = a.bestScore !== null
  const bScored = b.bestScore !== null
  if (aScored !== bScored) return aScored ? -1 : 1

  if (aScored && bScored) {
    const scoreCmp = compareScores(a.bestScore, b.bestScore, direction)
    if (scoreCmp !== 0) return scoreCmp
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1
    const aTime = a.bestAt || ''
    const bTime = b.bestAt || ''
    if (aTime !== bTime) return bTime.localeCompare(aTime)
  }

  if (a.submissionCount !== b.submissionCount) return b.submissionCount - a.submissionCount
  if (a.isTest !== b.isTest) return a.isTest ? 1 : -1
  return a.accountName.localeCompare(b.accountName)
}

export function compareWithSota(
  comp: CompetitionRecord,
  activeBoard: BoardKind,
  bestScore: number | null
): SotaComparison | null {
  const sota = comp.openSota[activeBoard]
  if (!sota) return null
  if (bestScore === null || comp.direction === null) {
    return { sota, delta: null, surpassed: null, tied: false }
  }
  const delta = bestScore - sota.score
  const tied = Math.abs(delta) <= 1e-12
  const surpassed = tied
    ? false
    : comp.direction === 'higher'
      ? bestScore > sota.score
      : bestScore < sota.score
  return { sota, delta, surpassed, tied }
}

export function evaluateCompetition(
  comp: CompetitionRecord,
  boardMode: BoardMode,
  accountFilterId = 'all'
): EvaluatedCompetition {
  const activeBoard = resolveActiveBoard(comp, boardMode, accountFilterId)
  const allEntries = Object.values(comp.accounts)

  const participatingAccounts = allEntries
    .filter((entry) => hasBoardParticipation(entry.public) || hasBoardParticipation(entry.private))
    .map((entry) => buildAccountView(entry, comp, activeBoard))
    .sort((a, b) => compareAccountViews(a, b, comp.direction))

  const candidatesForBest =
    accountFilterId && accountFilterId !== 'all'
      ? participatingAccounts.filter(
          (v) => v.accountId === accountFilterId && (v.rank !== null || v.bestScore !== null)
        )
      : participatingAccounts.filter((v) => v.rank !== null || v.bestScore !== null)

  const bestAccount = candidatesForBest.length > 0 ? candidatesForBest[0] : null
  const sotaComparison = compareWithSota(comp, activeBoard, bestAccount?.bestScore ?? null)
  const leader = comp.leader[activeBoard] ?? null
  const pct = bestAccount?.percent ?? null

  return {
    comp,
    activeBoard,
    bestAccount,
    participatingAccounts,
    sotaComparison,
    leader,
    top1: pct !== null && pct <= 1,
    top5: pct !== null && pct <= 5,
    top10: pct !== null && pct <= 10
  }
}

export function matchesOrthogonalFilters(
  comp: CompetitionRecord,
  filters: Pick<FilterState, 'groupId' | 'officialMedal' | 'hasLeaderboard' | 'phase' | 'search'>
): boolean {
  if (filters.groupId && filters.groupId !== 'all') {
    if (!comp.groupIds.includes(filters.groupId)) return false
  }
  if (filters.officialMedal === 'yes' && comp.awardsMedals !== true) return false
  if (filters.officialMedal === 'no' && comp.awardsMedals !== false) return false

  if (filters.hasLeaderboard === 'yes' && comp.hasLeaderboard !== true) return false
  if (filters.hasLeaderboard === 'no' && comp.hasLeaderboard !== false) return false

  if (filters.phase === 'active' && comp.status !== 'active') return false
  if (filters.phase === 'closed' && comp.status !== 'closed') return false

  const query = filters.search.trim().toLowerCase()
  if (query) {
    const haystackParts: string[] = [
      comp.title,
      comp.slug,
      comp.metric || '',
      ...comp.groupNames
    ]
    for (const acc of Object.values(comp.accounts)) {
      if (hasBoardParticipation(acc.public) || hasBoardParticipation(acc.private)) {
        haystackParts.push(acc.accountName, acc.teamName)
      }
    }
    const haystack = haystackParts.join(' ').toLowerCase()
    if (!haystack.includes(query)) return false
  }

  return true
}

function medalSortRank(item: EvaluatedCompetition): number {
  const best = item.bestAccount
  if (!best) return 99
  if (best.medal) return MEDAL_PRIORITY[best.medal]
  if (best.unofficialMedal) return 10 + MEDAL_PRIORITY[best.unofficialMedal]
  if (best.percent !== null) return 20
  if (best.bestScore !== null) return 30
  return 99
}

function deadlineTimestamp(iso: string | null): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

export function sortEvaluatedCompetitions(
  items: EvaluatedCompetition[],
  sortBy: SortKey
): EvaluatedCompetition[] {
  const sorted = [...items]
  sorted.sort((a, b) => {
    if (sortBy === 'rank') {
      const ar = a.bestAccount?.rank ?? Number.POSITIVE_INFINITY
      const br = b.bestAccount?.rank ?? Number.POSITIVE_INFINITY
      if (ar !== br) return ar - br
      const ap = a.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      const bp = b.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      if (ap !== bp) return ap - bp
      return a.comp.title.localeCompare(b.comp.title)
    }

    if (sortBy === 'medal') {
      const am = medalSortRank(a)
      const bm = medalSortRank(b)
      if (am !== bm) return am - bm
      const ap = a.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      const bp = b.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      if (ap !== bp) return ap - bp
      return a.comp.title.localeCompare(b.comp.title)
    }

    if (sortBy === 'score') {
      const aHas = a.bestAccount?.bestScore !== null && a.bestAccount?.bestScore !== undefined
      const bHas = b.bestAccount?.bestScore !== null && b.bestAccount?.bestScore !== undefined
      if (aHas !== bHas) return aHas ? -1 : 1
      if (aHas && bHas) {
        const diff = b.bestAccount!.bestScore! - a.bestAccount!.bestScore!
        if (Math.abs(diff) > 1e-12) return diff
      }
      const ap = a.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      const bp = b.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      if (ap !== bp) return ap - bp
      return a.comp.title.localeCompare(b.comp.title)
    }

    if (sortBy === 'deadline') {
      const aActive = a.comp.status === 'active'
      const bActive = b.comp.status === 'active'
      if (aActive !== bActive) return aActive ? -1 : 1
      const at = deadlineTimestamp(a.comp.deadline)
      const bt = deadlineTimestamp(b.comp.deadline)
      if (at === null && bt !== null) return 1
      if (at !== null && bt === null) return -1
      if (at !== null && bt !== null && at !== bt) {
        return aActive ? at - bt : bt - at
      }
      return a.comp.title.localeCompare(b.comp.title)
    }

    if (sortBy === 'recent') {
      const at = a.bestAccount?.bestAt || a.comp.lastUpdatedAt || ''
      const bt = b.bestAccount?.bestAt || b.comp.lastUpdatedAt || ''
      if (at !== bt) return bt.localeCompare(at)
      return a.comp.title.localeCompare(b.comp.title)
    }

    // Default: 'percent'
    const ap = a.bestAccount?.percent ?? Number.POSITIVE_INFINITY
    const bp = b.bestAccount?.percent ?? Number.POSITIVE_INFINITY
    if (ap !== bp) return ap - bp
    const ar = a.bestAccount?.rank ?? Number.POSITIVE_INFINITY
    const br = b.bestAccount?.rank ?? Number.POSITIVE_INFINITY
    if (ar !== br) return ar - br
    const aHas = a.bestAccount?.bestScore !== null && a.bestAccount?.bestScore !== undefined
    const bHas = b.bestAccount?.bestScore !== null && b.bestAccount?.bestScore !== undefined
    if (aHas !== bHas) return aHas ? -1 : 1
    return a.comp.title.localeCompare(b.comp.title)
  })
  return sorted
}

export function filterAndEvaluateCompetitions(
  competitions: readonly CompetitionRecord[],
  filters: FilterState
): EvaluatedCompetition[] {
  const result: EvaluatedCompetition[] = []
  for (const comp of competitions) {
    if (!matchesOrthogonalFilters(comp, filters)) continue
    const evaluated = evaluateCompetition(comp, filters.boardMode, filters.accountId)
    if (filters.accountId && filters.accountId !== 'all') {
      const entry = comp.accounts[filters.accountId]
      if (!entry) continue
      const participated =
        filters.boardMode === 'auto'
          ? hasBoardParticipation(entry.public) || hasBoardParticipation(entry.private)
          : hasBoardParticipation(entry[filters.boardMode])
      if (!participated) continue
    }
    result.push(evaluated)
  }
  return sortEvaluatedCompetitions(result, filters.sortBy)
}

export function computeKpiSummary(
  evaluated: readonly EvaluatedCompetition[],
  totalCompetitions: number
): KpiSummary {
  const officialMedals = emptyMedalCounts()
  const unofficialMedals = emptyMedalCounts()
  let activeCount = 0
  let closedCount = 0
  let unknownCount = 0
  let participatedCount = 0
  let rankedCount = 0
  let top1 = 0
  let top5 = 0
  let top10 = 0
  let surpassedSota = 0
  let withSota = 0

  for (const item of evaluated) {
    if (item.comp.status === 'active') activeCount += 1
    else if (item.comp.status === 'closed') closedCount += 1
    else unknownCount += 1

    if (item.bestAccount) {
      participatedCount += 1
      if (item.bestAccount.rank !== null) rankedCount += 1
      addMedal(officialMedals, item.bestAccount.medal)
      addMedal(unofficialMedals, item.bestAccount.unofficialMedal)
    }

    if (item.top1) top1 += 1
    if (item.top5) top5 += 1
    if (item.top10) top10 += 1

    if (item.sotaComparison && item.bestAccount?.bestScore !== null) {
      withSota += 1
      if (item.sotaComparison.surpassed) surpassedSota += 1
    }
  }

  return {
    totalCompetitions,
    matchedCompetitions: evaluated.length,
    activeCount,
    closedCount,
    unknownCount,
    participatedCount,
    rankedCount,
    officialMedals,
    unofficialMedals,
    top1,
    top5,
    top10,
    surpassedSota,
    withSota
  }
}

export function computeAccountSummaries(
  competitions: readonly CompetitionRecord[],
  accounts: readonly KaggleAccount[],
  filters: Pick<
    FilterState,
    'groupId' | 'officialMedal' | 'hasLeaderboard' | 'phase' | 'boardMode' | 'search'
  >
): AccountSummaryRow[] {
  const scoped = competitions.filter((comp) => matchesOrthogonalFilters(comp, filters))
  const rows: AccountSummaryRow[] = []

  for (const account of accounts) {
    const officialMedals = emptyMedalCounts()
    const unofficialMedals = emptyMedalCounts()
    let participated = 0
    let ranked = 0
    let top1 = 0
    let top5 = 0
    let top10 = 0
    let bestRank: number | null = null
    let bestTotal: number | null = null
    let bestPercent: number | null = null
    let bestCompTitle: string | null = null
    let percentSum = 0
    let surpassedSota = 0

    for (const comp of scoped) {
      const entry = comp.accounts[account.id]
      if (!entry) continue
      const activeBoard = resolveActiveBoard(comp, filters.boardMode, account.id)
      const boardRes = entry[activeBoard]
      if (!hasBoardResult(boardRes)) continue

      const view = buildAccountView(entry, comp, activeBoard)
      participated += 1

      if (view.rank !== null && view.total !== null && view.percent !== null) {
        ranked += 1
        percentSum += view.percent
        addMedal(officialMedals, view.medal)
        addMedal(unofficialMedals, view.unofficialMedal)
        if (view.percent <= 1) top1 += 1
        if (view.percent <= 5) top5 += 1
        if (view.percent <= 10) top10 += 1

        if (
          bestPercent === null ||
          view.percent < bestPercent - 1e-9 ||
          (Math.abs(view.percent - bestPercent) <= 1e-9 &&
            (bestRank === null || view.rank < bestRank))
        ) {
          bestPercent = view.percent
          bestRank = view.rank
          bestTotal = view.total
          bestCompTitle = comp.title
        }
      }

      const sotaCmp = compareWithSota(comp, activeBoard, view.bestScore)
      if (sotaCmp?.surpassed) surpassedSota += 1
    }

    rows.push({
      accountId: account.id,
      accountName: account.name,
      teamName: account.teamName,
      isTest: account.isTest,
      participated,
      ranked,
      officialMedals,
      unofficialMedals,
      top1,
      top5,
      top10,
      bestRank,
      bestTotal,
      bestPercent,
      bestCompTitle,
      averagePercent: ranked > 0 ? percentSum / ranked : null,
      surpassedSota
    })
  }

  rows.sort((a, b) => {
    if (a.officialMedals.total !== b.officialMedals.total) {
      return b.officialMedals.total - a.officialMedals.total
    }
    if (a.officialMedals.gold !== b.officialMedals.gold) {
      return b.officialMedals.gold - a.officialMedals.gold
    }
    if (a.officialMedals.silver !== b.officialMedals.silver) {
      return b.officialMedals.silver - a.officialMedals.silver
    }
    if (a.officialMedals.bronze !== b.officialMedals.bronze) {
      return b.officialMedals.bronze - a.officialMedals.bronze
    }
    if (a.top10 !== b.top10) return b.top10 - a.top10
    const ap = a.bestPercent ?? Number.POSITIVE_INFINITY
    const bp = b.bestPercent ?? Number.POSITIVE_INFINITY
    if (ap !== bp) return ap - bp
    if (a.participated !== b.participated) return b.participated - a.participated
    return a.accountName.localeCompare(b.accountName)
  })

  return rows
}

export function buildStatusBarSummary(
  snapshot: KaggleBoardSnapshot | null,
  mode: StatusBarMode
): StatusBarSummary {
  if (mode === 'off') {
    return { visible: false, text: '', tone: 'neutral', tooltip: '' }
  }

  if (!snapshot) {
    return {
      visible: mode === 'summary',
      text: 'Kaggle…',
      tone: 'neutral',
      tooltip: 'Kaggle 成绩看板：正在通过 SSH 只读同步成绩…'
    }
  }

  if (!snapshot.ok && !snapshot.stale) {
    return {
      visible: true,
      text: 'Kaggle 离线',
      tone: 'danger',
      tooltip: `Kaggle 成绩看板采集失败：${snapshot.error || '未知错误'}`.slice(0, 240)
    }
  }

  if (mode === 'errors-only') {
    if (!snapshot.error) {
      return { visible: false, text: '', tone: 'neutral', tooltip: '' }
    }
    return {
      visible: true,
      text: snapshot.stale ? 'Kaggle 缓存降级' : 'Kaggle 异常',
      tone: snapshot.stale ? 'warning' : 'danger',
      tooltip: `Kaggle 成绩看板：${snapshot.error}`.slice(0, 240)
    }
  }

  const evaluated = filterAndEvaluateCompetitions(snapshot.competitions, DEFAULT_FILTERS)
  const kpi = computeKpiSummary(evaluated, snapshot.competitions.length)
  const om = kpi.officialMedals
  const um = kpi.unofficialMedals

  const prefix = snapshot.stale ? '⚠ ' : ''
  const medalPart =
    om.total > 0
      ? `🥇${om.gold} 🥈${om.silver} 🥉${om.bronze}`
      : um.total > 0
        ? `🥇${om.gold} 非官${um.total}`
        : `🥇0`

  const topPart = kpi.top10 > 0 ? ` · T10:${kpi.top10}` : ` · ${kpi.participatedCount}场`
  const text = `${prefix}${medalPart}${topPart}`

  const tone: StatusBarSummary['tone'] = snapshot.stale
    ? 'warning'
    : om.gold > 0
      ? 'success'
      : om.total > 0 || kpi.top10 > 0
        ? 'accent'
        : 'neutral'

  const tooltipLines = [
    `Kaggle 成绩看板 (${snapshot.connectedVia || '缓存'})`,
    `官方奖牌：金 ${om.gold} / 银 ${om.silver} / 铜 ${om.bronze}`,
    `非官方等值奖牌：金 ${um.gold} / 银 ${um.silver} / 铜 ${um.bronze}`,
    `Top 分布：Top 1% ${kpi.top1} · Top 5% ${kpi.top5} · Top 10% ${kpi.top10}`,
    `跟踪比赛：${kpi.totalCompetitions} 场（进行中 ${kpi.activeCount} / 已结束 ${kpi.closedCount}）`
  ]
  if (snapshot.stale && snapshot.error) {
    tooltipLines.push(`最近同步异常（展示缓存）：${snapshot.error}`)
  }

  return {
    visible: true,
    text,
    tone,
    tooltip: tooltipLines.join('\n').slice(0, 240)
  }
}

export function formatScore(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return Number(value.toPrecision(6)).toString()
}

export function formatPercent(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value < 1) return `${value.toFixed(2)}%`
  if (value < 10) return `${value.toFixed(1)}%`
  return `${Math.round(value)}%`
}

export function formatSignedDelta(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const sign = value > 0 ? '+' : ''
  return `${sign}${Number(value.toPrecision(4)).toString()}`
}

export function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}
