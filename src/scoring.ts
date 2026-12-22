import type {
  AccountBoardResult,
  AccountCompetitionEntry,
  AccountSummaryRow,
  BaselineOutcome,
  BoardKind,
  BoardMedalCutoffs,
  BoardMode,
  CloudScoringEntry,
  CompetitionAccountView,
  CompetitionBoardPartition,
  CompetitionGpuSummary,
  CompetitionOptimizationView,
  CompetitionPhase,
  CompetitionRecord,
  CvSchemeBucket,
  CvSchemeClassification,
  DailyQuotaSource,
  DailyQuotaTone,
  DeadlineInfo,
  DeadlineUrgency,
  DefaultAccountResolution,
  DefaultAccountScope,
  EvaluatedCompetition,
  EvaluatedIterationPoint,
  ExperimentFilterState,
  ExperimentGroupBy,
  ExperimentLedgerEntry,
  ExperimentVersionGroup,
  FairRankInfo,
  FilteredBoardSummary,
  FilteredOptimizationSummary,
  FilterState,
  FocusedDailyQuotaAccount,
  GpuLeaseRecord,
  IterationPointRaw,
  IterationSummary,
  KaggleAccount,
  KaggleBoardSnapshot,
  KpiSummary,
  LiveDockerContainer,
  MedalCounts,
  MedalCutoffLine,
  MedalGapSummary,
  MedalTier,
  MedalTierGap,
  OpenSotaRecord,
  OptimizationSummarySnapshot,
  OptimizationTrackingSnapshot,
  OrcaItemStatus,
  OrcaItemSummary,
  PersonalMedalStatus,
  PhaseFilter,
  PrizeDisplay,
  ResolvedDailyQuota,
  RsiCompetition,
  RsiDockerContainer,
  RsiExperiment,
  ScoreDirection,
  SortKey,
  SotaComparison,
  SotaKpiDisplay,
  SotaStatus,
  StatusBarMode,
  StatusBarSummary,
  StrategyScoreSource,
  StrategyVersionSummary,
  TieClusterInfo,
  TriFilter,
  UiFilterState
} from './types'

export const DEFAULT_FILTERS: FilterState = {
  groupId: 'all',
  officialMedal: 'all',
  hasLeaderboard: 'all',
  phase: 'all',
  boardMode: 'auto',
  accountId: 'all',
  search: '',
  sortBy: 'official-deadline',
  onlyRunning: false
}

export const DEFAULT_UI_FILTERS: UiFilterState = {
  accountId: null,
  groupId: 'all',
  officialMedal: 'all',
  hasLeaderboard: 'all',
  phase: 'all',
  boardMode: 'auto',
  onlyRunning: false,
  search: '',
  expGroupBy: 'cv'
}

const MEDAL_PRIORITY: Record<MedalTier, number> = {
  gold: 0,
  silver: 1,
  bronze: 2
}

const SPARKLINE_BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const
const SCORE_EPS = 1e-12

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

export function isScoreBetter(
  candidate: number,
  baseline: number,
  direction: ScoreDirection
): boolean {
  if (direction === 'higher') return candidate > baseline + SCORE_EPS
  if (direction === 'lower') return candidate < baseline - SCORE_EPS
  return false
}

/**
 * Resolve the authoritative effective leaderboard score for an account on a board.
 * Whenever official `ranks.score` exists and is finite, it takes precedence over raw
 * `submissions` best scores (protecting against rescored/invalidated public submissions
 * or unselected private submissions).
 */
export function resolveEffectiveBoardScore(board: AccountBoardResult): number | null {
  if (board.rank && typeof board.rank.score === 'number' && Number.isFinite(board.rank.score)) {
    return board.rank.score
  }
  if (typeof board.bestScore === 'number' && Number.isFinite(board.bestScore)) {
    return board.bestScore
  }
  return null
}

/**
 * Resolve the primary account without hardcoding any real account name.
 * Priority:
 * 1. Explicit `overrideAccount` matching account ID, name, or teamName (case-insensitive).
 * 2. First non-test (`isTest === false`) account in workspace creation order that has activity.
 * 3. First non-test account in workspace creation order.
 * 4. First account with activity, or `accounts[0]`.
 */
export function resolvePrimaryAccount(
  accounts: readonly KaggleAccount[],
  competitions: readonly CompetitionRecord[],
  overrideAccount = ''
): KaggleAccount | null {
  if (accounts.length === 0) return null

  const query = overrideAccount.trim()
  if (query) {
    const qLower = query.toLowerCase()
    const exactId = accounts.find((a) => a.id === query)
    if (exactId) return exactId
    const byName = accounts.find((a) => a.name.trim().toLowerCase() === qLower)
    if (byName) return byName
    const byTeam = accounts.find((a) => a.teamName.trim().toLowerCase() === qLower)
    if (byTeam) return byTeam
  }

  const activeAccountIds = new Set<string>()
  for (const comp of competitions) {
    for (const [aid, entry] of Object.entries(comp.accounts)) {
      if (hasBoardParticipation(entry.public) || hasBoardParticipation(entry.private)) {
        activeAccountIds.add(aid)
      }
    }
  }

  const nonTest = accounts.filter((a) => !a.isTest)
  const firstActiveNonTest = nonTest.find((a) => activeAccountIds.has(a.id))
  if (firstActiveNonTest) return firstActiveNonTest
  if (nonTest.length > 0) return nonTest[0]

  const firstActiveAny = accounts.find((a) => activeAccountIds.has(a.id))
  if (firstActiveAny) return firstActiveAny
  return accounts[0]
}

export function resolveDefaultAccountFilter(
  snapshot: Pick<
    KaggleBoardSnapshot,
    'accounts' | 'competitions' | 'defaultAccountScope' | 'defaultAccount'
  >,
  scopeOverride?: DefaultAccountScope,
  accountOverride?: string
): DefaultAccountResolution {
  const scope: DefaultAccountScope = scopeOverride ?? snapshot.defaultAccountScope ?? 'primary'
  const override = accountOverride ?? snapshot.defaultAccount ?? ''
  const primaryAccount = resolvePrimaryAccount(snapshot.accounts, snapshot.competitions, override)

  if (scope === 'all') {
    return {
      accountFilterId: 'all',
      primaryAccount,
      scope,
      scopeLabel: '全部账号'
    }
  }

  if (scope === 'non-test') {
    const hasNonTest = snapshot.accounts.some((a) => !a.isTest)
    return {
      accountFilterId: hasNonTest ? 'non-test' : 'all',
      primaryAccount,
      scope,
      scopeLabel: hasNonTest ? '全部非测试账号' : '全部账号'
    }
  }

  if (primaryAccount) {
    return {
      accountFilterId: primaryAccount.id,
      primaryAccount,
      scope,
      scopeLabel: primaryAccount.name
    }
  }

  return {
    accountFilterId: 'all',
    primaryAccount: null,
    scope,
    scopeLabel: '全部账号'
  }
}

/**
 * Deduplicate consecutive identical snapshots (same score, rank, total, board, anomaly flag)
 * while always preserving the first record, every state change / personal best,
 * and the latest record (when timestamp differs).
 */
export function compressIterationPoints(
  rawPoints: readonly IterationPointRaw[],
  defaultBoard: BoardKind,
  direction: ScoreDirection,
  maxPoints = 24
): IterationPointRaw[] {
  const valid = rawPoints
    .filter((pt) => typeof pt.score === 'number' && Number.isFinite(pt.score) && Boolean(pt.at))
    .map((pt) => ({
      ...pt,
      rank: pt.rank ?? null,
      total: pt.total ?? null,
      board: pt.board ?? defaultBoard,
      collapsedCount: pt.collapsedCount ?? 0,
      anomalous: Boolean(pt.anomalous)
    }))
    .sort((a, b) => {
      if (a.at !== b.at) return a.at.localeCompare(b.at)
      return (a.ref || '').localeCompare(b.ref || '')
    })

  if (valid.length === 0) return []

  const deduped: IterationPointRaw[] = []
  for (let i = 0; i < valid.length; i += 1) {
    const cur = valid[i]
    if (deduped.length === 0) {
      deduped.push({ ...cur })
      continue
    }
    const prev = deduped[deduped.length - 1]
    const sameState =
      Math.abs(prev.score - cur.score) <= SCORE_EPS &&
      prev.rank === cur.rank &&
      prev.total === cur.total &&
      (prev.board ?? defaultBoard) === (cur.board ?? defaultBoard) &&
      Boolean(prev.anomalous) === Boolean(cur.anomalous)
    const isLast = i === valid.length - 1
    if (sameState) {
      if (isLast && cur.at !== prev.at) {
        deduped.push({ ...cur })
      } else {
        prev.collapsedCount = (prev.collapsedCount ?? 0) + 1 + (cur.collapsedCount ?? 0)
      }
    } else {
      deduped.push({ ...cur })
    }
  }

  if (deduped.length <= maxPoints) return deduped

  const mustKeep = new Set<number>([0, deduped.length - 1])
  let runningBest: number | null = null
  const bestIndices: number[] = []
  for (let i = 0; i < deduped.length; i += 1) {
    if (deduped[i].anomalous) continue
    if (runningBest === null) {
      runningBest = deduped[i].score
      mustKeep.add(i)
    } else if (isScoreBetter(deduped[i].score, runningBest, direction)) {
      runningBest = deduped[i].score
      bestIndices.push(i)
    }
  }

  if (mustKeep.size + bestIndices.length <= maxPoints) {
    for (const idx of bestIndices) mustKeep.add(idx)
    for (let i = deduped.length - 2; i >= 1 && mustKeep.size < maxPoints; i -= 1) {
      mustKeep.add(i)
    }
  } else {
    const budget = Math.max(0, maxPoints - mustKeep.size)
    for (const idx of bestIndices.slice(-budget)) mustKeep.add(idx)
  }

  return Array.from(mustKeep)
    .sort((a, b) => a - b)
    .map((idx) => deduped[idx])
}

/**
 * Build a direction-normalized Unicode sparkline where higher bars ALWAYS
 * indicate better performance (left = earliest, right = latest).
 */
export function buildSparkline(
  scores: readonly number[],
  direction: ScoreDirection,
  maxChars = 24
): string {
  const finite = scores.filter((v) => typeof v === 'number' && Number.isFinite(v))
  if (finite.length === 0) return ''
  if (finite.length === 1) return SPARKLINE_BLOCKS[4]

  let sampled = finite
  if (finite.length > maxChars) {
    const step = (finite.length - 1) / (maxChars - 1)
    sampled = []
    for (let i = 0; i < maxChars; i += 1) {
      const idx = Math.min(finite.length - 1, Math.round(i * step))
      sampled.push(finite[idx])
    }
  }

  const oriented = direction === 'lower' ? sampled.map((v) => -v) : sampled
  const min = Math.min(...oriented)
  const max = Math.max(...oriented)
  const span = max - min
  if (span <= SCORE_EPS) {
    return SPARKLINE_BLOCKS[3].repeat(oriented.length)
  }

  return oriented
    .map((v) => {
      const norm = (v - min) / span
      const level = Math.max(0, Math.min(7, Math.round(norm * 7)))
      return SPARKLINE_BLOCKS[level]
    })
    .join('')
}

export function computeIterationSummary(
  boardResult: AccountBoardResult | undefined,
  board: BoardKind,
  direction: ScoreDirection
): IterationSummary | null {
  if (!boardResult) return null

  const officialScore =
    boardResult.rank &&
    typeof boardResult.rank.score === 'number' &&
    Number.isFinite(boardResult.rank.score)
      ? boardResult.rank.score
      : null

  const fallbackScore = resolveEffectiveBoardScore(boardResult)
  const fallbackAt = boardResult.bestAt ?? boardResult.rank?.rankedAt ?? null

  const rawSource: IterationPointRaw[] =
    boardResult.iterations && boardResult.iterations.length > 0
      ? boardResult.iterations.map((pt) => {
          const exceedsOfficial =
            officialScore !== null &&
            direction !== null &&
            isScoreBetter(pt.score, officialScore, direction)
          const anomalous = Boolean(pt.anomalous) || exceedsOfficial
          return anomalous
            ? { ...pt, anomalous: true, rank: null, total: null, rankEstimated: false }
            : pt
        })
      : fallbackScore !== null && fallbackAt
        ? [
            {
              at: fallbackAt,
              score: fallbackScore,
              rank: boardResult.rank?.rank ?? null,
              total: boardResult.rank?.total ?? null,
              rankEstimated: false
            }
          ]
        : []

  const compressed = compressIterationPoints(rawSource, board, direction)
  if (compressed.length === 0) return null

  const points: EvaluatedIterationPoint[] = []
  let runningBest: number | null = null
  let bestPoint: EvaluatedIterationPoint | null = null
  let prevValid: EvaluatedIterationPoint | null = null
  let changeCount = 0
  let newBestCount = 0
  let anomalousCount = 0

  for (let i = 0; i < compressed.length; i += 1) {
    const raw = compressed[i]
    const isAnomalous = Boolean(raw.anomalous)
    const ptRank = raw.rank ?? null
    const ptTotal = raw.total ?? null
    const pct = computePercent(ptRank, ptTotal)

    if (isAnomalous) {
      anomalousCount += 1
      points.push({
        index: i,
        at: raw.at,
        ref: raw.ref ?? null,
        board: raw.board ?? board,
        score: raw.score,
        deltaScore: null,
        improvedFromPrev: null,
        rank: null,
        total: null,
        percent: null,
        rankEstimated: false,
        deltaRank: null,
        isNewBest: false,
        collapsedCount: raw.collapsedCount ?? 0,
        anomalous: true
      })
      continue
    }

    const deltaScore = prevValid ? raw.score - prevValid.score : null

    let improvedFromPrev: boolean | null = null
    if (
      prevValid &&
      deltaScore !== null &&
      Math.abs(deltaScore) > SCORE_EPS &&
      direction !== null
    ) {
      improvedFromPrev = isScoreBetter(raw.score, prevValid.score, direction)
    }

    const deltaRank =
      prevValid && ptRank !== null && prevValid.rank !== null ? prevValid.rank - ptRank : null

    const stateChanged =
      prevValid !== null &&
      (Math.abs(raw.score - prevValid.score) > SCORE_EPS ||
        ptRank !== prevValid.rank ||
        ptTotal !== prevValid.total ||
        (raw.board ?? board) !== prevValid.board)
    if (stateChanged) {
      changeCount += 1
    }

    let isNewBest = false
    if (runningBest === null) {
      runningBest = raw.score
    } else if (isScoreBetter(raw.score, runningBest, direction)) {
      runningBest = raw.score
      isNewBest = true
      newBestCount += 1
    }

    const evaluatedPt: EvaluatedIterationPoint = {
      index: i,
      at: raw.at,
      ref: raw.ref ?? null,
      board: raw.board ?? board,
      score: raw.score,
      deltaScore,
      improvedFromPrev,
      rank: ptRank,
      total: ptTotal,
      percent: pct,
      rankEstimated: Boolean(raw.rankEstimated),
      deltaRank,
      isNewBest,
      collapsedCount: raw.collapsedCount ?? 0,
      anomalous: false
    }

    if (bestPoint === null || isNewBest || direction === null) {
      bestPoint = evaluatedPt
    }
    prevValid = evaluatedPt
    points.push(evaluatedPt)
  }

  const validPoints = points.filter((p) => !p.anomalous)
  const effectivePoints = validPoints.length > 0 ? validPoints : points
  const first = effectivePoints[0] ?? null
  const latest = effectivePoints[effectivePoints.length - 1] ?? null
  const best = bestPoint ?? first

  const firstMs = first ? Date.parse(first.at) : Number.NaN
  const latestMs = latest ? Date.parse(latest.at) : Number.NaN
  const spanDays =
    effectivePoints.length >= 2 && Number.isFinite(firstMs) && Number.isFinite(latestMs)
      ? Math.max(0, (latestMs - firstMs) / 86_400_000)
      : null

  const deltaScoreBestFromFirst =
    effectivePoints.length >= 2 && first && best ? best.score - first.score : null
  const deltaScoreLatestFromFirst =
    effectivePoints.length >= 2 && first && latest ? latest.score - first.score : null

  const bestImproved =
    deltaScoreBestFromFirst !== null &&
    Math.abs(deltaScoreBestFromFirst) > SCORE_EPS &&
    direction &&
    first &&
    best
      ? isScoreBetter(best.score, first.score, direction)
      : null
  const latestImproved =
    deltaScoreLatestFromFirst !== null &&
    Math.abs(deltaScoreLatestFromFirst) > SCORE_EPS &&
    direction &&
    first &&
    latest
      ? isScoreBetter(latest.score, first.score, direction)
      : null

  const deltaRankBestFromFirst =
    effectivePoints.length >= 2 && first && best && first.rank !== null && best.rank !== null
      ? first.rank - best.rank
      : null
  const deltaRankLatestFromFirst =
    effectivePoints.length >= 2 && first && latest && first.rank !== null && latest.rank !== null
      ? first.rank - latest.rank
      : null
  const deltaPercentBestFromFirst =
    effectivePoints.length >= 2 &&
    first &&
    best &&
    first.percent !== null &&
    best.percent !== null
      ? best.percent - first.percent
      : null

  const totalRawScored = Math.max(
    boardResult.scoredSubmissionCount ?? 0,
    points.reduce((sum, pt) => sum + 1 + pt.collapsedCount, 0)
  )

  return {
    board,
    totalRawScored,
    pointCount: points.length,
    validPointCount: validPoints.length,
    anomalousCount,
    changeCount,
    newBestCount,
    spanDays,
    first,
    best,
    latest,
    deltaScoreBestFromFirst,
    deltaScoreLatestFromFirst,
    bestImproved,
    latestImproved,
    deltaRankBestFromFirst,
    deltaRankLatestFromFirst,
    deltaPercentBestFromFirst,
    sparkline: buildSparkline(
      effectivePoints.map((p) => p.score),
      direction
    ),
    points
  }
}

export function computeMedalGap(
  comp: CompetitionRecord,
  activeBoard: BoardKind,
  account: CompetitionAccountView | null
): MedalGapSummary | null {
  const cutoffs = comp.medalCutoffs?.[activeBoard]
  if (!cutoffs) return null
  if (!cutoffs.gold && !cutoffs.silver && !cutoffs.bronze) return null

  const official = comp.awardsMedals === true
  const currentScore = account?.bestScore ?? null
  const currentRank = account?.rank ?? null
  const currentTier: MedalTier | null = account
    ? account.medal ?? account.unofficialMedal ?? medalForRank(account.rank, account.total)
    : null

  const buildTierGap = (line: MedalCutoffLine | null): MedalTierGap | null => {
    if (!line) return null
    let achieved = false
    if (currentRank !== null) {
      achieved = currentRank <= line.rank
    } else if (currentScore !== null && comp.direction !== null) {
      achieved =
        comp.direction === 'higher'
          ? currentScore >= line.score - SCORE_EPS
          : currentScore <= line.score + SCORE_EPS
    }

    const signedScoreDelta = currentScore !== null ? line.score - currentScore : null
    const scoreMargin =
      currentScore !== null && comp.direction !== null
        ? comp.direction === 'higher'
          ? currentScore - line.score
          : line.score - currentScore
        : null
    const rankGap = currentRank !== null ? currentRank - line.rank : null

    return {
      tier: line.tier,
      cutoffRank: line.rank,
      cutoffScore: line.score,
      cutoffDisplayScore: line.displayScore,
      achieved,
      signedScoreDelta,
      scoreMargin,
      rankGap
    }
  }

  const gold = buildTierGap(cutoffs.gold)
  const silver = buildTierGap(cutoffs.silver)
  const bronze = buildTierGap(cutoffs.bronze)

  let nextTarget: MedalTierGap | null = null
  let currentLine: MedalTierGap | null = null
  if (currentTier === 'gold') {
    currentLine = gold
    nextTarget = null
  } else if (currentTier === 'silver') {
    currentLine = silver
    nextTarget = gold
  } else if (currentTier === 'bronze') {
    currentLine = bronze
    nextTarget = silver ?? gold
  } else {
    currentLine = null
    nextTarget = bronze ?? silver ?? gold
  }

  return {
    official,
    total: cutoffs.total,
    currentTier,
    gold,
    silver,
    bronze,
    nextTarget,
    currentLine
  }
}

function selectScopedEntries(
  comp: CompetitionRecord,
  accountFilterId?: string
): AccountCompetitionEntry[] {
  const all = Object.values(comp.accounts)
  if (!accountFilterId || accountFilterId === 'all') return all
  if (accountFilterId === 'non-test') return all.filter((e) => !e.isTest)
  return comp.accounts[accountFilterId] ? [comp.accounts[accountFilterId]] : []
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

  const entries = selectScopedEntries(comp, accountFilterId)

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
  const rawRank =
    active.rank && typeof active.rank.rawRank === 'number' && Number.isFinite(active.rank.rawRank)
      ? active.rank.rawRank
      : rank
  const rankMin =
    active.rank && typeof active.rank.rankMin === 'number' && Number.isFinite(active.rank.rankMin)
      ? active.rank.rankMin
      : null
  const total = active.rank ? active.rank.total : null
  const percent = computePercent(rank, total)
  const percentMin =
    active.rank &&
    typeof active.rank.percentMin === 'number' &&
    Number.isFinite(active.rank.percentMin)
      ? active.rank.percentMin
      : computePercent(rankMin, total)

  const tier = active.rank ? medalForRank(active.rank.rank, active.rank.total) : null
  const medal = comp.awardsMedals === true ? (active.medal ?? tier) : null
  const unofficialMedal = comp.awardsMedals === false ? (active.unofficialMedal ?? tier) : null

  // Authoritative effective leaderboard score: prefer ranks.score over raw submissions bestScore.
  const bestScore = resolveEffectiveBoardScore(active)
  const iteration = computeIterationSummary(active, activeBoard, comp.direction)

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
    ...(rawRank !== null && rawRank !== rank ? { rawRank } : {}),
    ...(rankMin !== null ? { rankMin } : {}),
    total,
    percent,
    ...(percentMin !== null ? { percentMin } : {}),
    rankSource: active.rank?.source ?? null,
    rankedAt: active.rank?.rankedAt ?? null,
    medal,
    unofficialMedal,
    otherBoard,
    otherRank: other.rank ? other.rank.rank : null,
    otherTotal: other.rank ? other.rank.total : null,
    otherScore: resolveEffectiveBoardScore(other),
    lastSyncAt: entry.lastSyncAt,
    iteration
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
  if (Math.abs(a - b) <= SCORE_EPS) return 0
  if (direction === 'lower') return a < b ? -1 : 1
  if (direction === 'higher') return a > b ? -1 : 1
  return 0
}

/**
 * Compare two account views within the same competition and board (returns < 0 if `a` is better than `b`).
 * Score-first among ranked accounts prevents stale smaller-team-count rank snapshots
 * from outranking a strictly better effective leaderboard score.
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
    if (direction !== null && a.bestScore !== null && b.bestScore !== null) {
      const scoreCmp = compareScores(a.bestScore, b.bestScore, direction)
      if (scoreCmp !== 0) return scoreCmp
    }
    const pctDiff = a.percent! - b.percent!
    if (Math.abs(pctDiff) > 1e-9) return pctDiff
    if (a.rank! !== b.rank!) return a.rank! - b.rank!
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

function formatShortIsoDate(iso: string | null, ts: number | null, nowMs: number): string | null {
  if (!iso || ts === null) return null
  const d = new Date(ts)
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const nowYear = new Date(nowMs).getUTCFullYear()
  const diffDays = Math.abs(ts - nowMs) / 86_400_000
  if (d.getUTCFullYear() !== nowYear && diffDays > 270) {
    return `${d.getUTCFullYear()}-${mm}-${dd}`
  }
  return `${mm}-${dd}`
}

export function computeDeadlineInfo(
  deadline: string | null,
  status: CompetitionPhase,
  nowMs: number = Date.now()
): DeadlineInfo {
  const ts = deadlineTimestamp(deadline)
  const shortDate = formatShortIsoDate(deadline, ts, nowMs)

  if (status === 'closed') {
    return {
      iso: deadline,
      timestampMs: ts,
      remainingMs: ts !== null ? ts - nowMs : null,
      label: '已截止',
      shortDate,
      urgency: 'closed'
    }
  }

  if (ts === null) {
    return {
      iso: deadline,
      timestampMs: null,
      remainingMs: null,
      label: status === 'active' ? '待定截止' : '未知截止',
      shortDate: null,
      urgency: 'unknown'
    }
  }

  const remainingMs = ts - nowMs
  if (remainingMs <= 0) {
    return {
      iso: deadline,
      timestampMs: ts,
      remainingMs,
      label: '已截止',
      shortDate,
      urgency: 'closed'
    }
  }

  if (remainingMs < 3_600_000) {
    const mins = Math.max(1, Math.ceil(remainingMs / 60_000))
    return {
      iso: deadline,
      timestampMs: ts,
      remainingMs,
      label: `剩 ${mins} 分钟`,
      shortDate,
      urgency: 'urgent'
    }
  }

  if (remainingMs < 48 * 3_600_000) {
    const hours = Math.max(1, Math.ceil(remainingMs / 3_600_000))
    return {
      iso: deadline,
      timestampMs: ts,
      remainingMs,
      label: `剩 ${hours} 小时`,
      shortDate,
      urgency: 'urgent'
    }
  }

  const days = Math.ceil(remainingMs / 86_400_000)
  const urgency: DeadlineUrgency = days <= 7 ? 'urgent' : days <= 30 ? 'soon' : 'normal'
  return {
    iso: deadline,
    timestampMs: ts,
    remainingMs,
    label: `剩 ${days} 天`,
    shortDate,
    urgency
  }
}

export function compareWithSota(
  comp: CompetitionRecord,
  activeBoard: BoardKind,
  bestScore: number | null
): SotaComparison {
  const sota = comp.openSota[activeBoard]
  if (!sota) {
    return {
      sota: null,
      status: 'none',
      delta: null,
      deltaScore: null,
      deltaText: null,
      advantageDelta: null,
      surpassed: null,
      tied: false,
      sotaScore: null,
      projectedRank: null,
      projectedTotal: null,
      projectedPercent: null,
      author: null,
      title: null,
      url: null
    }
  }

  const base = {
    sota,
    sotaScore: sota.score,
    projectedRank: sota.projectedRankMin ?? null,
    projectedTotal: sota.projectedTotal ?? null,
    projectedPercent: sota.projectedPercent ?? null,
    author: sota.author ?? null,
    title: sota.title ?? null,
    url: sota.url ?? null
  }

  if (bestScore === null || comp.direction === null) {
    return {
      ...base,
      status: 'unranked',
      delta: null,
      deltaScore: null,
      deltaText: null,
      advantageDelta: null,
      surpassed: null,
      tied: false
    }
  }

  const delta = bestScore - sota.score
  const tied = Math.abs(delta) <= SCORE_EPS
  const surpassed = tied
    ? false
    : comp.direction === 'higher'
      ? bestScore > sota.score
      : bestScore < sota.score
  const advantageDelta = comp.direction === 'higher' ? delta : -delta
  const status: SotaStatus = tied ? 'tied' : surpassed ? 'beat' : 'behind'

  return {
    ...base,
    status,
    delta,
    deltaScore: delta,
    deltaText: formatSignedDelta(delta),
    advantageDelta,
    surpassed,
    tied
  }
}

function areViewsTiedForBest(
  a: CompetitionAccountView,
  b: CompetitionAccountView,
  direction: ScoreDirection
): boolean {
  if (direction !== null && a.bestScore !== null && b.bestScore !== null) {
    return Math.abs(a.bestScore - b.bestScore) <= SCORE_EPS
  }
  if (a.rank !== null && b.rank !== null && a.total !== null && b.total !== null) {
    return a.rank === b.rank && a.total === b.total
  }
  return false
}

export function evaluateCompetition(
  comp: CompetitionRecord,
  boardMode: BoardMode,
  accountFilterId = 'all',
  nowMs: number = Date.now(),
  primaryAccountId?: string | null
): EvaluatedCompetition {
  const activeBoard = resolveActiveBoard(comp, boardMode, accountFilterId)
  const allEntries = Object.values(comp.accounts)

  const participatingAccounts = allEntries
    .filter((entry) => hasBoardParticipation(entry.public) || hasBoardParticipation(entry.private))
    .map((entry) => buildAccountView(entry, comp, activeBoard))
    .sort((a, b) => compareAccountViews(a, b, comp.direction))

  const allScoredOrRanked = participatingAccounts.filter(
    (v) => v.rank !== null || v.bestScore !== null
  )
  const overallBestAccount = allScoredOrRanked.length > 0 ? allScoredOrRanked[0] : null
  const overallBestTiedNames = overallBestAccount
    ? allScoredOrRanked
        .filter(
          (v) =>
            v.accountId !== overallBestAccount.accountId &&
            areViewsTiedForBest(v, overallBestAccount, comp.direction)
        )
        .map((v) => v.accountName)
    : []

  const scopedViews =
    accountFilterId === 'all' || !accountFilterId
      ? participatingAccounts
      : accountFilterId === 'non-test'
        ? participatingAccounts.filter((v) => !v.isTest)
        : participatingAccounts.filter((v) => v.accountId === accountFilterId)

  const candidatesForBest = scopedViews.filter((v) => v.rank !== null || v.bestScore !== null)
  const bestAccount =
    candidatesForBest.length > 0
      ? candidatesForBest[0]
      : accountFilterId && accountFilterId !== 'all' && accountFilterId !== 'non-test'
        ? scopedViews[0] ?? null
        : null

  let primaryAccount: CompetitionAccountView | null = null
  if (primaryAccountId) {
    primaryAccount =
      participatingAccounts.find((v) => v.accountId === primaryAccountId) ?? null
  } else if (accountFilterId && accountFilterId !== 'all' && accountFilterId !== 'non-test') {
    primaryAccount = bestAccount
  }

  const deadlineInfo = computeDeadlineInfo(comp.deadline, comp.status, nowMs)
  const sotaComparison = compareWithSota(comp, activeBoard, bestAccount?.bestScore ?? null)
  const primarySotaComparison = compareWithSota(
    comp,
    activeBoard,
    primaryAccount?.bestScore ?? null
  )
  const overallSotaComparison = compareWithSota(
    comp,
    activeBoard,
    overallBestAccount?.bestScore ?? null
  )
  const medalGap = computeMedalGap(comp, activeBoard, bestAccount)
  const leader = comp.leader[activeBoard] ?? null
  const pct = bestAccount?.percent ?? null

  return {
    comp,
    activeBoard,
    deadlineInfo,
    bestAccount,
    primaryAccount,
    overallBestAccount,
    overallBestTiedNames,
    participatingAccounts,
    sotaComparison,
    primarySotaComparison,
    overallSotaComparison,
    medalGap,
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

function phaseSortOrder(status: CompetitionPhase): number {
  if (status === 'active') return 0
  if (status === 'closed') return 1
  return 2
}

export function sortEvaluatedCompetitions(
  items: EvaluatedCompetition[],
  sortBy: SortKey
): EvaluatedCompetition[] {
  const sorted = [...items]
  sorted.sort((a, b) => {
    if (sortBy === 'official-deadline') {
      const aPhase = phaseSortOrder(a.comp.status)
      const bPhase = phaseSortOrder(b.comp.status)
      if (aPhase !== bPhase) return aPhase - bPhase

      const aOfficial = a.comp.awardsMedals === true ? 0 : 1
      const bOfficial = b.comp.awardsMedals === true ? 0 : 1
      if (aOfficial !== bOfficial) return aOfficial - bOfficial

      const at = deadlineTimestamp(a.comp.deadline)
      const bt = deadlineTimestamp(b.comp.deadline)
      if (at === null && bt !== null) return 1
      if (at !== null && bt === null) return -1
      if (at !== null && bt !== null && at !== bt) {
        return aPhase === 0 ? at - bt : bt - at
      }

      const ap = a.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      const bp = b.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      if (ap !== bp) return ap - bp
      return a.comp.title.localeCompare(b.comp.title)
    }

    if (sortBy === 'iterations') {
      const ac = a.bestAccount?.iteration?.changeCount ?? -1
      const bc = b.bestAccount?.iteration?.changeCount ?? -1
      if (ac !== bc) return bc - ac
      const an = a.bestAccount?.iteration?.totalRawScored ?? 0
      const bn = b.bestAccount?.iteration?.totalRawScored ?? 0
      if (an !== bn) return bn - an
      const ap = a.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      const bp = b.bestAccount?.percent ?? Number.POSITIVE_INFINITY
      if (ap !== bp) return ap - bp
      return a.comp.title.localeCompare(b.comp.title)
    }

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
        if (Math.abs(diff) > SCORE_EPS) return diff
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
      const at =
        a.bestAccount?.iteration?.latest?.at || a.bestAccount?.bestAt || a.comp.lastUpdatedAt || ''
      const bt =
        b.bestAccount?.iteration?.latest?.at || b.bestAccount?.bestAt || b.comp.lastUpdatedAt || ''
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
  filters: FilterState,
  nowMs: number = Date.now(),
  optimization?: OptimizationTrackingSnapshot | null,
  primaryAccountId?: string | null
): EvaluatedCompetition[] {
  const optIndex = optimization?.enabled ? buildOptimizationIndex(optimization, competitions) : null
  const result: EvaluatedCompetition[] = []
  for (const comp of competitions) {
    if (!matchesOrthogonalFilters(comp, filters)) continue
    const optView = optIndex ? (optIndex.get(comp.slug) ?? null) : null
    if (filters.onlyRunning && !(optView && optView.isRunning)) continue
    const evaluated = evaluateCompetition(
      comp,
      filters.boardMode,
      filters.accountId,
      nowMs,
      primaryAccountId
    )
    if (optView) {
      evaluated.optimization = optView
    }
    if (filters.accountId && filters.accountId !== 'all') {
      const entries = selectScopedEntries(comp, filters.accountId)
      const participated = entries.some((entry) =>
        filters.boardMode === 'auto'
          ? hasBoardParticipation(entry.public) || hasBoardParticipation(entry.private)
          : hasBoardParticipation(entry[filters.boardMode])
      )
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
  const primaryOfficialMedals = emptyMedalCounts()
  const primaryUnofficialMedals = emptyMedalCounts()
  const overallOfficialMedals = emptyMedalCounts()
  const overallUnofficialMedals = emptyMedalCounts()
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
  let primarySurpassedSota = 0
  let primaryWithSota = 0
  let overallSurpassedSota = 0
  let overallWithSota = 0

  for (const item of evaluated) {
    if (item.comp.status === 'active') activeCount += 1
    else if (item.comp.status === 'closed') closedCount += 1
    else unknownCount += 1

    if (item.bestAccount && (item.bestAccount.rank !== null || item.bestAccount.bestScore !== null)) {
      participatedCount += 1
      if (item.bestAccount.rank !== null) rankedCount += 1
      addMedal(officialMedals, item.bestAccount.medal)
      addMedal(unofficialMedals, item.bestAccount.unofficialMedal)
    }

    if (
      item.primaryAccount &&
      (item.primaryAccount.rank !== null || item.primaryAccount.bestScore !== null)
    ) {
      addMedal(primaryOfficialMedals, item.primaryAccount.medal)
      addMedal(primaryUnofficialMedals, item.primaryAccount.unofficialMedal)
    }

    if (
      item.overallBestAccount &&
      (item.overallBestAccount.rank !== null || item.overallBestAccount.bestScore !== null)
    ) {
      addMedal(overallOfficialMedals, item.overallBestAccount.medal)
      addMedal(overallUnofficialMedals, item.overallBestAccount.unofficialMedal)
    }

    if (item.top1) top1 += 1
    if (item.top5) top5 += 1
    if (item.top10) top10 += 1

    if (
      item.sotaComparison.status !== 'none' &&
      item.bestAccount?.bestScore !== null &&
      item.bestAccount
    ) {
      withSota += 1
      if (item.sotaComparison.status === 'beat') surpassedSota += 1
    }

    if (
      item.primarySotaComparison.status !== 'none' &&
      item.primaryAccount?.bestScore !== null &&
      item.primaryAccount
    ) {
      primaryWithSota += 1
      if (item.primarySotaComparison.status === 'beat') primarySurpassedSota += 1
    }

    if (
      item.overallSotaComparison.status !== 'none' &&
      item.overallBestAccount?.bestScore !== null &&
      item.overallBestAccount
    ) {
      overallWithSota += 1
      if (item.overallSotaComparison.status === 'beat') overallSurpassedSota += 1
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
    primaryOfficialMedals,
    primaryUnofficialMedals,
    overallOfficialMedals,
    overallUnofficialMedals,
    top1,
    top5,
    top10,
    surpassedSota,
    withSota,
    primarySurpassedSota,
    primaryWithSota,
    overallSurpassedSota,
    overallWithSota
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
      if (sotaCmp.status === 'beat') surpassedSota += 1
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

const MAX_SEARCH_LENGTH = 120
const MAX_ID_LENGTH = 128

function sanitizeFilterId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\r\n\0]/g, '').trim().slice(0, MAX_ID_LENGTH)
  return cleaned || null
}

function parseTriFilter(raw: unknown): TriFilter {
  if (raw === 'yes' || raw === 'no') return raw
  return 'all'
}

function parsePhaseFilter(raw: unknown): PhaseFilter {
  if (raw === 'active') return 'active'
  if (raw === 'closed' || raw === 'ended') return 'closed'
  return 'all'
}

function parseBoardMode(raw: unknown): BoardMode {
  if (raw === 'public' || raw === 'private') return raw
  return 'auto'
}

export function parseExperimentGroupBy(raw: unknown): ExperimentGroupBy {
  return raw === 'version' ? 'version' : 'cv'
}

export function normalizeUiFilterState(raw: unknown): UiFilterState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_UI_FILTERS }
  }
  const obj = raw as Record<string, unknown>

  let accountId: string | null = null
  if (typeof obj.accountId === 'string') {
    const clean = sanitizeFilterId(obj.accountId)
    accountId = clean || null
  } else if (obj.accountId === null) {
    accountId = null
  } else if (typeof obj.accountScope === 'string') {
    const scope = obj.accountScope.trim().toLowerCase()
    if (scope === 'all') accountId = 'all'
    else if (scope === 'non-test') accountId = 'non-test'
    else if (scope === 'single') accountId = sanitizeFilterId(obj.selectedAccount)
    else accountId = null
  }

  const rawGroup = sanitizeFilterId(obj.groupId)
  const groupId = rawGroup || 'all'
  const rawSearch =
    typeof obj.search === 'string'
      ? obj.search.replace(/[\r\n\0]/g, ' ').slice(0, MAX_SEARCH_LENGTH)
      : ''

  return {
    accountId,
    groupId,
    officialMedal: parseTriFilter(obj.officialMedal),
    hasLeaderboard: parseTriFilter(obj.hasLeaderboard),
    phase: parsePhaseFilter(obj.phase),
    boardMode: parseBoardMode(obj.boardMode),
    onlyRunning: Boolean(obj.onlyRunning),
    search: rawSearch,
    expGroupBy: parseExperimentGroupBy(obj.expGroupBy ?? obj.groupBy)
  }
}

function formatClockTimeWithSeconds(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '--:--:--'
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return '--:--:--'
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function resolveAccountScopeLabels(
  snapshot: Pick<
    KaggleBoardSnapshot,
    'accounts' | 'competitions' | 'defaultAccountScope' | 'defaultAccount'
  >,
  activeAccountId: string,
  defaultRes: DefaultAccountResolution
): { scopeShortLabel: string; scopeFullLabel: string } {
  if (activeAccountId === 'all') {
    return { scopeShortLabel: '全账号', scopeFullLabel: '全部账号' }
  }
  if (activeAccountId === 'non-test') {
    return { scopeShortLabel: '非测试', scopeFullLabel: '全部非测试账号' }
  }
  const acc = snapshot.accounts.find((a) => a.id === activeAccountId)
  const name = (acc?.name || activeAccountId).trim()
  const clipped = name.length > 14 ? `${name.slice(0, 13)}…` : name
  const isPrimary = Boolean(defaultRes.primaryAccount && defaultRes.primaryAccount.id === activeAccountId)
  return {
    scopeShortLabel: clipped || '全账号',
    scopeFullLabel: isPrimary ? `主账号 ${name}` : `单账号 ${name}`
  }
}

export function evaluateFilteredBoardSummary(
  snapshot: KaggleBoardSnapshot,
  uiFilters?: Partial<UiFilterState> | null,
  options?: {
    scopeOverride?: DefaultAccountScope
    accountOverride?: string
    nowMs?: number
  }
): FilteredBoardSummary {
  const normalized = normalizeUiFilterState(uiFilters)
  const defaultRes = resolveDefaultAccountFilter(
    snapshot,
    options?.scopeOverride,
    options?.accountOverride
  )
  let activeAccountId = normalized.accountId || defaultRes.accountFilterId
  if (
    activeAccountId !== 'all' &&
    activeAccountId !== 'non-test' &&
    !snapshot.accounts.some((a) => a.id === activeAccountId)
  ) {
    activeAccountId = defaultRes.accountFilterId
  }

  const effectiveFilters: FilterState = {
    ...DEFAULT_FILTERS,
    groupId: normalized.groupId,
    officialMedal: normalized.officialMedal,
    hasLeaderboard: normalized.hasLeaderboard,
    phase: normalized.phase,
    boardMode: normalized.boardMode,
    accountId: activeAccountId,
    search: normalized.search,
    onlyRunning: normalized.onlyRunning
  }

  const nowMs = options?.nowMs ?? Date.now()
  const primaryAccountId = defaultRes.primaryAccount?.id ?? null
  const filteredCompetitions = filterAndEvaluateCompetitions(
    snapshot.competitions,
    effectiveFilters,
    nowMs,
    snapshot.optimization,
    primaryAccountId
  )
  const totalCount = snapshot.competitions.length
  const matchedCount = filteredCompetitions.length
  const kpi = computeKpiSummary(filteredCompetitions, totalCount)

  const { scopeShortLabel, scopeFullLabel } = resolveAccountScopeLabels(
    snapshot,
    activeAccountId,
    defaultRes
  )

  const activeFilterLabels: string[] = []
  if (effectiveFilters.onlyRunning) activeFilterLabels.push('仅看在跑')
  if (effectiveFilters.groupId !== 'all') {
    const grp = snapshot.groups.find((g) => g.id === effectiveFilters.groupId)
    activeFilterLabels.push(grp ? grp.name : effectiveFilters.groupId)
  }
  if (effectiveFilters.officialMedal === 'yes') activeFilterLabels.push('官方有牌')
  else if (effectiveFilters.officialMedal === 'no') activeFilterLabels.push('无官方牌')
  if (effectiveFilters.hasLeaderboard === 'yes') activeFilterLabels.push('仅有LB')
  else if (effectiveFilters.hasLeaderboard === 'no') activeFilterLabels.push('无LB')
  if (effectiveFilters.phase === 'active') activeFilterLabels.push('进行中')
  else if (effectiveFilters.phase === 'closed') activeFilterLabels.push('已结束')
  if (effectiveFilters.boardMode === 'public') activeFilterLabels.push('Public LB')
  else if (effectiveFilters.boardMode === 'private') activeFilterLabels.push('Private LB')
  const trimmedSearch = effectiveFilters.search.trim()
  if (trimmedSearch) {
    const shortQ = trimmedSearch.length > 16 ? `${trimmedSearch.slice(0, 15)}…` : trimmedSearch
    activeFilterLabels.push(`搜:${shortQ}`)
  }

  // Optimization / GPU / Tasks / Cloud Scoring summary (global vs filtered)
  const opt = snapshot.optimization
  const optEnabled = Boolean(opt?.enabled)
  let globalActiveGpuCount = 0
  let globalGpuModelSummary: string | null = null
  let globalRunningCompCount = 0
  let globalWaitingCompCount = 0
  let filteredActiveGpuCount = 0
  let filteredGpuModelSummary: string | null = null
  let filteredRunningCompCount = 0
  let filteredWaitingCompCount = 0
  let runningTaskCount = 0
  let needsYouTaskCount = 0
  let activeWorkerCount = 0
  let cloudScoringCount = 0
  let cloudScoringCompCount = 0
  let unboundActiveCount = 0
  let filteredActiveWorkerCount = 0
  let filteredCloudScoringCount = 0
  let rsiDockerCount = 0
  let rsiDockerCompCount = 0
  let rsiDockerAvailable = false
  let filteredRsiDockerCount = 0

  if (optEnabled && opt) {
    const globalOptIndex = buildOptimizationIndex(opt, snapshot.competitions)
    for (const view of globalOptIndex.values()) {
      if (
        view.hasActiveGpu ||
        view.hasActiveRsiDocker ||
        view.hasRunningItem ||
        view.cloudScoringCount > 0
      ) {
        globalRunningCompCount += 1
      } else if (view.hasActiveItem) {
        globalWaitingCompCount += 1
      }
    }

    const optSummary = opt.summary ?? computeOptimizationSummary(opt, snapshot.competitions)
    runningTaskCount = optSummary.runningTaskCount
    needsYouTaskCount = optSummary.needsYouTaskCount
    activeWorkerCount = optSummary.activeWorkerCount
    cloudScoringCount = optSummary.cloudScoringCount
    cloudScoringCompCount = optSummary.cloudScoringCompCount
    unboundActiveCount = optSummary.unboundActiveItems.length
    rsiDockerCount = optSummary.rsiDockerCount
    rsiDockerCompCount = optSummary.rsiDockerCompCount
    rsiDockerAvailable = optSummary.rsiDockerAvailable

    if (opt.gpuPool?.ok) {
      const allLeases = [
        ...(Array.isArray(opt.gpuPool.leases) ? opt.gpuPool.leases : []),
        ...(Array.isArray(opt.gpuPool.unmatchedLeases) ? opt.gpuPool.unmatchedLeases : [])
      ]
      const globalGpuAgg = summarizeCompetitionGpus(allLeases)
      globalActiveGpuCount = Math.max(opt.gpuPool.activeLeaseCount || 0, allLeases.length)
      globalGpuModelSummary = globalGpuAgg?.modelSummary ?? null
    }

    const filteredLeases: GpuLeaseRecord[] = []
    for (const item of filteredCompetitions) {
      const view = item.optimization
      if (!view) continue
      filteredActiveWorkerCount += view.activeWorkers
      filteredCloudScoringCount += view.cloudScoringCount
      filteredRsiDockerCount += view.rsiDockerCount
      if (view.hasActiveGpu && view.gpu) {
        filteredRunningCompCount += 1
        filteredActiveGpuCount += view.gpu.count
        filteredLeases.push(...view.gpu.leases)
      } else if (view.hasActiveRsiDocker || view.hasRunningItem || view.cloudScoringCount > 0) {
        filteredRunningCompCount += 1
      } else if (view.hasActiveItem) {
        filteredWaitingCompCount += 1
      }
    }
    const filteredGpuAgg = summarizeCompetitionGpus(filteredLeases)
    filteredGpuModelSummary = filteredGpuAgg?.modelSummary ?? null
  }

  const optimizationSummary: FilteredOptimizationSummary = {
    enabled: optEnabled,
    globalActiveGpuCount,
    globalGpuModelSummary,
    globalRunningCompCount,
    globalWaitingCompCount,
    filteredActiveGpuCount,
    filteredGpuModelSummary,
    filteredRunningCompCount,
    filteredWaitingCompCount,
    runningTaskCount,
    needsYouTaskCount,
    activeWorkerCount,
    cloudScoringCount,
    cloudScoringCompCount,
    unboundActiveCount,
    filteredActiveWorkerCount,
    filteredCloudScoringCount,
    rsiDockerCount,
    rsiDockerCompCount,
    rsiDockerAvailable,
    filteredRsiDockerCount
  }

  return {
    effectiveFilters,
    filteredCompetitions,
    matchedCount,
    totalCount,
    kpi,
    scopeShortLabel,
    scopeFullLabel,
    activeFilterLabels,
    optimizationSummary
  }
}

export function buildStatusBarSummary(
  snapshot: KaggleBoardSnapshot | null,
  mode: StatusBarMode,
  scopeOverride?: DefaultAccountScope,
  accountOverride?: string,
  activeFilters?: Partial<UiFilterState> | null,
  nowMs?: number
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

  const summary = evaluateFilteredBoardSummary(snapshot, activeFilters, {
    scopeOverride,
    accountOverride,
    nowMs
  })
  const { kpi, matchedCount, totalCount, scopeShortLabel, scopeFullLabel, activeFilterLabels, optimizationSummary } =
    summary
  const om = kpi.officialMedals

  const stalePrefix = snapshot.stale ? '⚠ ' : ''
  const text = `${stalePrefix}${scopeShortLabel} · ${matchedCount}/${totalCount}场 · 🥇${om.gold} 🥈${om.silver} 🥉${om.bronze} · T10:${kpi.top10}`

  const tone: StatusBarSummary['tone'] = snapshot.stale
    ? 'warning'
    : om.gold > 0
      ? 'success'
      : om.total > 0 || kpi.top10 > 0
        ? 'accent'
        : 'neutral'

  const filterLabelText = activeFilterLabels.length > 0 ? activeFilterLabels.join(' · ') : '全部'
  const tooltipLines: string[] = [
    `视角：${scopeFullLabel}｜筛选：${filterLabelText}`,
    `比赛：命中 ${matchedCount} / 总计 ${totalCount} 场（进行中 ${kpi.activeCount} · 已结束 ${kpi.closedCount}）`,
    `奖牌：🥇${om.gold} 🥈${om.silver} 🥉${om.bronze}｜Top1% ${kpi.top1} · Top5% ${kpi.top5} · Top10% ${kpi.top10}`
  ]

  if (
    optimizationSummary.enabled &&
    (optimizationSummary.globalActiveGpuCount > 0 ||
      optimizationSummary.rsiDockerCount > 0 ||
      optimizationSummary.rsiDockerAvailable ||
      optimizationSummary.globalRunningCompCount > 0 ||
      optimizationSummary.globalWaitingCompCount > 0 ||
      optimizationSummary.runningTaskCount > 0 ||
      optimizationSummary.activeWorkerCount > 0 ||
      optimizationSummary.cloudScoringCount > 0)
  ) {
    const gpuLabel =
      optimizationSummary.globalGpuModelSummary || `${optimizationSummary.globalActiveGpuCount} GPU`
    const optParts = [gpuLabel]
    if (optimizationSummary.rsiDockerCount > 0) {
      const rawContainers = getOptimizationRsiDockerContainers(snapshot.optimization)
      const previewNames = rawContainers
        .slice(0, 2)
        .map((c) => clipCompactText(c.containerName, 22))
      const moreSuffix =
        rawContainers.length > 2 ? ` +${rawContainers.length - 2}` : ''
      const previewStr =
        previewNames.length > 0 ? ` (${previewNames.join(', ')}${moreSuffix})` : ''
      optParts.push(`RSI Docker: ${optimizationSummary.rsiDockerCount} 在跑${previewStr}`)
    } else if (optimizationSummary.rsiDockerAvailable) {
      optParts.push('RSI Docker: 0')
    }
    if (optimizationSummary.runningTaskCount > 0 || optimizationSummary.activeWorkerCount > 0) {
      const wSuffix =
        optimizationSummary.activeWorkerCount > 0
          ? `(${optimizationSummary.activeWorkerCount}W)`
          : ''
      optParts.push(`任务 ${optimizationSummary.runningTaskCount} 在跑${wSuffix}`)
    } else if (optimizationSummary.globalRunningCompCount > 0) {
      optParts.push(`${optimizationSummary.globalRunningCompCount} 场在训`)
    }
    if (optimizationSummary.cloudScoringCount > 0) {
      optParts.push(`云端 ${optimizationSummary.cloudScoringCount} 单计分`)
    }
    if (optimizationSummary.globalWaitingCompCount > 0) {
      optParts.push(`${optimizationSummary.globalWaitingCompCount} 场等待`)
    }
    let optLine = `算力与任务：${optParts.join(' · ')}`
    if (optimizationSummary.filteredActiveGpuCount !== optimizationSummary.globalActiveGpuCount) {
      const filtLabel =
        optimizationSummary.filteredGpuModelSummary || `${optimizationSummary.filteredActiveGpuCount}卡`
      optLine += `（筛选内 ${filtLabel}）`
    }
    tooltipLines.push(optLine)
  }

  const via = snapshot.connectedVia ? `SSH ${snapshot.connectedVia}` : '缓存'
  const clock = formatClockTimeWithSeconds(snapshot.collectedAt)
  if (snapshot.stale && snapshot.error) {
    tooltipLines.push(`数据源：${via}（缓存降级：${snapshot.error.slice(0, 60)}）· 更新于 ${clock}`)
  } else {
    tooltipLines.push(`数据源：${via} · 更新于 ${clock}`)
  }

  let tooltip = tooltipLines.join('\n')
  if (tooltip.length > 256) {
    // Keep core lines intact under Orca's strict 256-char statusBar tooltip schema ceiling
    tooltip = `${tooltip.slice(0, 255)}…`
  }

  return {
    visible: true,
    text,
    tone,
    tooltip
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
  if (Math.abs(value) <= SCORE_EPS) return '0'
  const sign = value > 0 ? '+' : ''
  return `${sign}${Number(value.toPrecision(4)).toString()}`
}

export function formatRankDelta(deltaRank: number | null | undefined): string {
  if (typeof deltaRank !== 'number' || !Number.isFinite(deltaRank)) return '—'
  if (deltaRank === 0) return '持平'
  return deltaRank > 0 ? `↑${deltaRank}` : `↓${Math.abs(deltaRank)}`
}

export function formatAccountShortName(
  name: string | null | undefined,
  maxLen = 6
): string {
  const raw = (name || '').trim()
  if (!raw) return ''
  if (raw.length <= maxLen) return raw
  const firstWord = raw.split(/\s+/)[0] || raw
  if (firstWord.length <= maxLen) return firstWord
  const clipped = firstWord.slice(0, Math.max(2, maxLen - 1)).replace(/[-_.]+$/, '')
  return `${clipped || firstWord.slice(0, 2)}…`
}

export function formatCompactScore(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 10000) return Math.round(value).toLocaleString('en-US')
  return Number(value.toPrecision(5)).toString()
}

export function formatCompactSignedDelta(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (Math.abs(value) <= SCORE_EPS) return '0'
  const sign = value > 0 ? '+' : ''
  if (Math.abs(value) >= 1000) return `${sign}${Math.round(value).toLocaleString('en-US')}`
  return `${sign}${Number(value.toPrecision(3)).toString()}`
}

export function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

// ===== Optimization Tracking: Dual-Track Slug Mapping & GPU Aggregation =====

export interface CompetitionAliasRule {
  slug: string
  aliases: readonly string[]
  /** When true, require all words/tokens in `requireAll` alongside any alias. */
  requireAlso?: readonly string[]
  /** When set, reject if text contains any of these tokens. */
  excludeIf?: readonly string[]
}

export const COMPETITION_ALIAS_RULES: readonly CompetitionAliasRule[] = [
  {
    slug: 'enveda-CASMI26-molecule-id-mass-spectra',
    aliases: ['enveda', 'casmi26', 'casmi-26']
  },
  {
    slug: 'santa-2026',
    aliases: ['santa-2026', 'santa', 'triwalk']
  },
  {
    slug: 'google-verifiable-quantum-circuit-compilation',
    aliases: ['quantum-circuit-compilation', 'quantum', 'dfthc', 'vqcc']
  },
  {
    slug: 'name-that-llm',
    aliases: ['name-that-llm', 'name_that_llm', 'ntl']
  },
  {
    slug: 'generalist-gaming-agent',
    aliases: ['generalist-gaming-agent', 'generalist-gaming', 'gga', 'gaming']
  },
  {
    slug: 'squares-in-squares',
    aliases: ['squares-in-squares', 'squares_in_squares', 'squares']
  },
  {
    slug: 'neurips-2026-smart-buildings',
    aliases: ['neurips-2026-smart-buildings', 'smart-buildings', 'smart_buildings', 'smartbuildings']
  },
  {
    slug: 'low-cost-motor-imagery-decoding-for-rehab-cross-subject',
    aliases: ['motor-imagery', 'motor_imagery', 'rehab'],
    requireAlso: ['cross']
  },
  {
    slug: 'low-cost-motor-imagery-decoding-for-rehab',
    aliases: ['motor-imagery', 'motor_imagery', 'rehab'],
    excludeIf: ['cross']
  },
  {
    slug: 'climx-main-track',
    aliases: ['climx-main-track', 'climx']
  },
  {
    slug: 'rogii-2-wellbore-curve-tracing',
    aliases: ['rogii-2-wellbore-curve-tracing', 'rogii', 'wellbore']
  },
  {
    slug: 'siclink-mouse-visual-reconstruction-bci-challenge',
    aliases: [
      'siclink-mouse-visual-reconstruction-bci-challenge',
      'siclink',
      'mouse-visual-reconstruction',
      'bci-challenge',
      'bci-competition'
    ]
  },
  {
    slug: 'mesogeos-plus-one',
    aliases: ['mesogeos-plus-one', 'mesogeos', 'meditwin']
  },
  {
    slug: 'novartis-breastcancer',
    aliases: ['novartis-breastcancer', 'novartis', 'breastcancer', 'breast-cancer']
  },
  {
    slug: 'one-dollar',
    aliases: ['one-dollar', 'one_dollar', 'onedollar']
  }
]

const ACTIVE_ORCA_ITEM_STATUSES = new Set(['in-progress', 'waiting', 'needs-you'])
const CLOSED_ORCA_ITEM_STATUSES = new Set(['done', 'canceled', 'cancelled'])

const ORCA_ITEM_STATUS_PRIORITY: Record<string, number> = {
  'needs-you': 0,
  'in-progress': 1,
  waiting: 2,
  planned: 3
}

/**
 * Normalize Orca bot item status strings across snake_case (CLI JSON: `in_progress`, `needs_you`)
 * and kebab-case (`in-progress`, `needs-you`) so all filters, badges, and priorities stay 1:1.
 */
export function normalizeOrcaItemStatus(status: unknown): OrcaItemStatus {
  if (typeof status !== 'string') return 'unknown'
  const normalized = status.trim().toLowerCase().replace(/_/g, '-')
  return normalized || 'unknown'
}

export function isActiveOrcaItemStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return ACTIVE_ORCA_ITEM_STATUSES.has(normalizeOrcaItemStatus(status))
}

export function isOpenOrcaItemStatus(status: string | null | undefined): boolean {
  const norm = normalizeOrcaItemStatus(status)
  return !CLOSED_ORCA_ITEM_STATUSES.has(norm)
}

export function isRunningOrcaItem(
  item: Pick<OrcaItemSummary, 'status' | 'activeWorkers'> | null | undefined
): boolean {
  if (!item) return false
  const norm = normalizeOrcaItemStatus(item.status)
  if (CLOSED_ORCA_ITEM_STATUSES.has(norm)) return false
  return norm === 'in-progress' || (typeof item.activeWorkers === 'number' && item.activeWorkers > 0)
}

export function isFrameworkTrackText(text: string | null | undefined): boolean {
  if (!text) return false
  return /\btrack\s*:\s*rsi2\b/i.test(text) || /\[\s*p\d+\s*[·•-]\s*rsi2\s*\]/i.test(text)
}

export function normalizeServerName(raw: string | null | undefined): string {
  const s = (raw || '').trim()
  if (!s || s.toLowerCase() === 'local') return 'gpu3'
  return s
}

export function compactGpuModel(raw: string | null | undefined): string {
  const s = (raw || '').trim()
  if (!s) return 'GPU'
  const dcMatch = s.match(/\b([AHLB]\d{2,3}S?|\bA\d{4}\b)/i)
  if (dcMatch) return dcMatch[1].toUpperCase()
  const rtxMatch = s.match(/\bRTX\s*(?:PRO\s*)?(\d{4}(?:\s*Ti|\s*SUPER)?)\b/i)
  if (rtxMatch) return rtxMatch[1].replace(/\s+/g, '')
  const legacyMatch = s.match(/\b(V100|T4|P100|P40|K80)\b/i)
  if (legacyMatch) return legacyMatch[1].toUpperCase()
  const cleaned = s
    .replace(/^NVIDIA\s+/i, '')
    .replace(/^GeForce\s+/i, '')
    .replace(/^Tesla\s+/i, '')
    .trim()
  return (cleaned.split(/[\s-]+/)[0] || 'GPU').slice(0, 12)
}

export function compressGpuIndices(indices: readonly number[]): string {
  const unique = Array.from(
    new Set(indices.filter((n) => Number.isInteger(n) && n >= 0))
  ).sort((a, b) => a - b)
  if (unique.length === 0) return ''

  const parts: string[] = []
  let start = unique[0]
  let end = unique[0]

  const flush = () => {
    if (end - start >= 2) {
      parts.push(`${start}-${end}`)
    } else if (end > start) {
      parts.push(`${start},${end}`)
    } else {
      parts.push(`${start}`)
    }
  }

  for (let i = 1; i < unique.length; i += 1) {
    const cur = unique[i]
    if (cur === end + 1) {
      end = cur
    } else {
      flush()
      start = cur
      end = cur
    }
  }
  flush()
  return parts.join(',')
}

export function summarizeCompetitionGpus(
  leases: readonly GpuLeaseRecord[]
): CompetitionGpuSummary | null {
  if (!leases || leases.length === 0) return null

  const sortedLeases = [...leases].sort((a, b) => {
    const sa = normalizeServerName(a.server)
    const sb = normalizeServerName(b.server)
    const cmp = sa.localeCompare(sb, undefined, { numeric: true })
    if (cmp !== 0) return cmp
    return a.gpuIndex - b.gpuIndex
  })

  const byServer = new Map<string, number[]>()
  const modelCounts = new Map<string, number>()
  let utilSum = 0
  let utilCount = 0

  for (const lease of sortedLeases) {
    const srv = normalizeServerName(lease.server)
    const arr = byServer.get(srv)
    if (arr) arr.push(lease.gpuIndex)
    else byServer.set(srv, [lease.gpuIndex])

    const model = compactGpuModel(lease.gpuModel)
    modelCounts.set(model, (modelCounts.get(model) ?? 0) + 1)

    if (typeof lease.utilPercent === 'number' && Number.isFinite(lease.utilPercent)) {
      utilSum += lease.utilPercent
      utilCount += 1
    }
  }

  const machineSpec = Array.from(byServer.entries())
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
    .map(([srv, idxs]) => `${srv}:${compressGpuIndices(idxs)}`)
    .join(' · ')

  const modelParts = Array.from(modelCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([model, count]) => `${count}×${model}`)

  return {
    count: sortedLeases.length,
    modelSummary: modelParts.join('+'),
    machineSpec,
    avgUtilPercent: utilCount > 0 ? Math.round(utilSum / utilCount) : null,
    leases: sortedLeases
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasTokenMatch(lowerText: string, alias: string): boolean {
  const token = alias.toLowerCase()
  if (!token) return false
  if (token.length <= 4) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, 'i')
    return re.test(lowerText)
  }
  const sepPattern = /[-_\s]/.test(token)
    ? token
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map(escapeRegExp)
        .join('[-_\\s]+')
    : escapeRegExp(token)
  const re = new RegExp(`(?:^|[^a-z0-9])${sepPattern}(?:$|[^a-z0-9]|\\d)`, 'i')
  return re.test(lowerText)
}

/**
 * Resolve a competition slug from free text (GPU lease task_name, ledger competition field, or item title).
 * Priority:
 * 1. Exact case-insensitive substring match against known competition slugs (longest slug first).
 * 2. Built-in alias table constrained to known competition slugs (or returning canonical slug when knownSlugs is empty).
 */
export function matchCompetitionSlugFromText(
  text: string | null | undefined,
  knownSlugs: readonly string[]
): string | null {
  const raw = (text || '').trim()
  if (!raw) return null
  const lower = raw.toLowerCase()

  const slugByLower = new Map<string, string>()
  for (const s of knownSlugs) {
    slugByLower.set(s.toLowerCase(), s)
  }

  // Exact full match first
  const exact = slugByLower.get(lower)
  if (exact) return exact

  // Longest known slug boundary-aware literal match (preserves hyphenated slug identity so
  // space-separated titles like "Low Cost Motor Imagery Decoding for Rehab (Cross Subject)"
  // fall through to COMPETITION_ALIAS_RULES with requireAlso/excludeIf disambiguation)
  const sortedSlugs = [...knownSlugs].sort((a, b) => b.length - a.length)
  for (const slug of sortedSlugs) {
    if (slug.length >= 4) {
      const slugRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(slug.toLowerCase())}(?:$|[^a-z0-9])`, 'i')
      if (slugRe.test(lower)) {
        return slug
      }
    }
  }

  // Built-in alias rules
  for (const rule of COMPETITION_ALIAS_RULES) {
    const targetSlug =
      knownSlugs.length > 0 ? slugByLower.get(rule.slug.toLowerCase()) ?? null : rule.slug
    if (!targetSlug) continue

    const matchedAlias = rule.aliases.some((alias) => hasTokenMatch(lower, alias))
    if (!matchedAlias) continue

    if (rule.requireAlso && !rule.requireAlso.every((req) => lower.includes(req.toLowerCase()))) {
      continue
    }
    if (rule.excludeIf && rule.excludeIf.some((ex) => lower.includes(ex.toLowerCase()))) {
      continue
    }
    return targetSlug
  }

  return null
}

/**
 * Resolve a competition slug for an Orca bot item.
 * Priority:
 * 1. Explicit `comp: <slug>` metadata on the first header line of `description`.
 * 2. Framework/evolution track items (`track: rsi2` / `[P* · rsi2]`) without `comp:` stay unbound.
 * 3. Fallback to `title` via slug/alias matching (never scanning full description body to avoid false binds).
 */
export function matchCompetitionSlugForItem(
  description: string | null | undefined,
  title: string | null | undefined,
  knownSlugs: readonly string[]
): string | null {
  const firstLine = (description || '').split(/\r?\n/, 1)[0] || ''
  const compMatch = firstLine.match(/\bcomp\s*:\s*([A-Za-z0-9._-]+)/i)
  if (compMatch && compMatch[1]) {
    const candidate = compMatch[1].trim()
    const resolved = matchCompetitionSlugFromText(candidate, knownSlugs)
    if (resolved) return resolved
    // If candidate isn't in knownSlugs (e.g., new competition not yet synced), return null when knownSlugs is provided
    if (knownSlugs.length === 0) return candidate
  }

  if (isFrameworkTrackText(firstLine) || isFrameworkTrackText(title)) {
    return null
  }

  return matchCompetitionSlugFromText(title, knownSlugs)
}

export function pickPrimaryOrcaItem(items: readonly OrcaItemSummary[]): OrcaItemSummary | null {
  if (!items || items.length === 0) return null
  const sorted = [...items].sort((a, b) => {
    const pa = ORCA_ITEM_STATUS_PRIORITY[normalizeOrcaItemStatus(a.status)] ?? 9
    const pb = ORCA_ITEM_STATUS_PRIORITY[normalizeOrcaItemStatus(b.status)] ?? 9
    if (pa !== pb) return pa - pb
    if (a.activeWorkers !== b.activeWorkers) return b.activeWorkers - a.activeWorkers
    return b.number - a.number
  })
  return sorted[0] ?? null
}

function clipCompactText(raw: string | null | undefined, maxLen: number): string {
  const s = (raw || '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function resolveOptimizationDockerSlug(
  c: RsiDockerContainer,
  knownSlugs: readonly string[]
): string | null {
  const rawComp = c.competition ? c.competition.trim() : ''
  if (rawComp) {
    if (knownSlugs.length > 0) {
      return (
        knownSlugs.find((s) => s.toLowerCase() === rawComp.toLowerCase()) ??
        matchCompetitionSlugFromText(rawComp, knownSlugs) ??
        rawComp
      )
    }
    return matchCompetitionSlugFromText(rawComp, []) ?? rawComp
  }
  return knownSlugs.length > 0 ? matchCompetitionSlugFromText(c.containerName, knownSlugs) : null
}

export function getOptimizationRsiDockerContainers(
  optimization: OptimizationTrackingSnapshot | null | undefined
): RsiDockerContainer[] {
  if (!optimization) return []
  if (Array.isArray(optimization.rsiDockerContainers)) {
    return optimization.rsiDockerContainers
  }
  if (optimization.rsiDocker && Array.isArray(optimization.rsiDocker.containers)) {
    return optimization.rsiDocker.containers
  }
  return []
}

export function isOptimizationRsiDockerAvailable(
  optimization: OptimizationTrackingSnapshot | null | undefined
): boolean {
  if (!optimization) return false
  if (typeof optimization.rsiDockerAvailable === 'boolean') {
    return optimization.rsiDockerAvailable
  }
  if (optimization.rsiDocker && typeof optimization.rsiDocker.available === 'boolean') {
    return optimization.rsiDocker.available
  }
  if (optimization.summary && typeof optimization.summary.rsiDockerAvailable === 'boolean') {
    return optimization.summary.rsiDockerAvailable
  }
  return getOptimizationRsiDockerContainers(optimization).length > 0
}

export function computeOptimizationSummary(
  optimization: OptimizationTrackingSnapshot | null | undefined,
  competitions?: readonly CompetitionRecord[]
): OptimizationSummarySnapshot {
  const empty: OptimizationSummarySnapshot = {
    runningTaskCount: 0,
    needsYouTaskCount: 0,
    activeWorkerCount: 0,
    cloudScoringCount: 0,
    cloudScoringCompCount: 0,
    unboundActiveItems: [],
    rsiDockerCount: 0,
    rsiDockerCompCount: 0,
    rsiDockerAvailable: false
  }
  if (!optimization || !optimization.enabled) return empty

  const knownSlugs = competitions ? competitions.map((c) => c.slug) : []
  let runningTaskCount = 0
  let needsYouTaskCount = 0
  let activeWorkerCount = 0
  const unboundRaw: OrcaItemSummary[] = []

  if (optimization.orcaItems?.items) {
    for (const item of optimization.orcaItems.items) {
      const normStatus = normalizeOrcaItemStatus(item.status)
      if (!isOpenOrcaItemStatus(normStatus)) continue
      const workers =
        typeof item.activeWorkers === 'number' && Number.isFinite(item.activeWorkers)
          ? Math.max(0, Math.round(item.activeWorkers))
          : 0
      activeWorkerCount += workers
      if (normStatus === 'in-progress' || workers > 0) {
        runningTaskCount += 1
      }
      if (normStatus === 'needs-you') {
        needsYouTaskCount += 1
      }

      const boundSlug =
        item.matchedSlug ||
        (knownSlugs.length > 0 && !isFrameworkTrackText(item.title)
          ? matchCompetitionSlugFromText(item.title, knownSlugs)
          : null)

      if (!boundSlug && (normStatus === 'in-progress' || normStatus === 'needs-you' || workers > 0)) {
        const compact: OrcaItemSummary = {
          number: item.number,
          status: normStatus,
          title: clipCompactText(item.title, 96),
          activeWorkers: workers
        }
        if (item.waitText && item.waitText.trim()) {
          compact.waitText = clipCompactText(item.waitText, 120)
        }
        unboundRaw.push(compact)
      }
    }
  }

  unboundRaw.sort((a, b) => {
    if (a.activeWorkers !== b.activeWorkers) return b.activeWorkers - a.activeWorkers
    const aProg = a.status === 'in-progress' ? 0 : a.status === 'needs-you' ? 1 : 2
    const bProg = b.status === 'in-progress' ? 0 : b.status === 'needs-you' ? 1 : 2
    if (aProg !== bProg) return aProg - bProg
    return b.number - a.number
  })

  let cloudScoringCount = 0
  let cloudScoringCompCount = 0
  if (optimization.cloudScoring?.bySlug) {
    for (const entry of Object.values(optimization.cloudScoring.bySlug)) {
      const cnt =
        entry && typeof entry.count === 'number' && Number.isFinite(entry.count)
          ? Math.max(0, Math.round(entry.count))
          : 0
      if (cnt > 0) {
        cloudScoringCount += cnt
        cloudScoringCompCount += 1
      }
    }
  }

  const dockerContainers = getOptimizationRsiDockerContainers(optimization)
  const rsiDockerAvailable = isOptimizationRsiDockerAvailable(optimization)
  const dockerCompSlugs = new Set<string>()
  for (const c of dockerContainers) {
    const slug = resolveOptimizationDockerSlug(c, knownSlugs)
    if (slug) dockerCompSlugs.add(slug)
  }

  return {
    runningTaskCount,
    needsYouTaskCount,
    activeWorkerCount,
    cloudScoringCount,
    cloudScoringCompCount,
    unboundActiveItems: unboundRaw.slice(0, 8),
    rsiDockerCount: dockerContainers.length,
    rsiDockerCompCount: dockerCompSlugs.size,
    rsiDockerAvailable
  }
}

export function buildOptimizationIndex(
  optimization: OptimizationTrackingSnapshot | null | undefined,
  competitions?: readonly CompetitionRecord[]
): Map<string, CompetitionOptimizationView> {
  const map = new Map<string, CompetitionOptimizationView>()
  if (!optimization || !optimization.enabled) return map

  const knownSlugs = competitions ? competitions.map((c) => c.slug) : []
  const leasesBySlug = new Map<string, GpuLeaseRecord[]>()
  const itemsBySlug = new Map<string, OrcaItemSummary[]>()
  const ledgerBySlug = new Map<string, ExperimentLedgerEntry[]>()
  const cloudBySlug = new Map<string, { count: number; items: CloudScoringEntry[] }>()
  const dockerBySlug = new Map<string, RsiDockerContainer[]>()

  if (optimization.gpuPool?.leases) {
    for (const lease of optimization.gpuPool.leases) {
      const slug =
        lease.matchedSlug ||
        (knownSlugs.length > 0 ? matchCompetitionSlugFromText(lease.taskName, knownSlugs) : null)
      if (!slug) continue
      const arr = leasesBySlug.get(slug)
      if (arr) arr.push(lease)
      else leasesBySlug.set(slug, [lease])
    }
  }

  if (optimization.orcaItems?.items) {
    for (const rawItem of optimization.orcaItems.items) {
      const item: OrcaItemSummary = {
        ...rawItem,
        status: normalizeOrcaItemStatus(rawItem.status)
      }
      const slug =
        item.matchedSlug ||
        (knownSlugs.length > 0 && !isFrameworkTrackText(item.title)
          ? matchCompetitionSlugFromText(item.title, knownSlugs)
          : null)
      if (!slug) continue
      const arr = itemsBySlug.get(slug)
      if (arr) arr.push(item)
      else itemsBySlug.set(slug, [item])
    }
  }

  if (optimization.ledger?.bySlug) {
    for (const [slug, entries] of Object.entries(optimization.ledger.bySlug)) {
      if (Array.isArray(entries) && entries.length > 0) {
        ledgerBySlug.set(slug, entries)
      }
    }
  }

  if (optimization.cloudScoring?.bySlug) {
    for (const [slug, entry] of Object.entries(optimization.cloudScoring.bySlug)) {
      const cnt =
        entry && typeof entry.count === 'number' && Number.isFinite(entry.count)
          ? Math.max(0, Math.round(entry.count))
          : 0
      if (cnt > 0) {
        cloudBySlug.set(slug, {
          count: cnt,
          items: Array.isArray(entry.items) ? entry.items.slice(0, 3) : []
        })
      }
    }
  }

  const allDocker = getOptimizationRsiDockerContainers(optimization)
  for (const c of allDocker) {
    const slug = resolveOptimizationDockerSlug(c, knownSlugs)
    if (!slug) continue
    const arr = dockerBySlug.get(slug)
    if (arr) arr.push(c)
    else dockerBySlug.set(slug, [c])
  }

  const allSlugs = new Set<string>([
    ...leasesBySlug.keys(),
    ...itemsBySlug.keys(),
    ...ledgerBySlug.keys(),
    ...cloudBySlug.keys(),
    ...dockerBySlug.keys()
  ])

  for (const slug of allSlugs) {
    const leases = leasesBySlug.get(slug) ?? []
    const items = itemsBySlug.get(slug) ?? []
    const ledger = ledgerBySlug.get(slug) ?? []
    const cloud = cloudBySlug.get(slug)
    const cloudScoringCount = cloud?.count ?? 0
    const cloudScoringItems = cloud?.items ?? []
    const rsiDockerContainers = dockerBySlug.get(slug) ?? []
    const rsiDockerCount = rsiDockerContainers.length
    const gpu = summarizeCompetitionGpus(leases)
    const primaryItem = pickPrimaryOrcaItem(items)
    const activeWorkers = items.reduce(
      (sum, it) =>
        sum + (typeof it.activeWorkers === 'number' && Number.isFinite(it.activeWorkers) ? Math.max(0, it.activeWorkers) : 0),
      0
    )
    const hasActiveGpu = leases.length > 0
    const hasActiveRsiDocker = rsiDockerCount > 0
    const hasActiveItem = items.some(
      (it) => isActiveOrcaItemStatus(it.status) || (it.activeWorkers || 0) > 0
    )
    const hasRunningItem = items.some((it) => isRunningOrcaItem(it))

    map.set(slug, {
      gpu,
      items,
      primaryItem,
      ledger,
      cloudScoringCount,
      cloudScoringItems,
      rsiDockerCount,
      rsiDockerContainers,
      activeWorkers,
      hasActiveGpu,
      hasActiveRsiDocker,
      hasActiveItem,
      hasRunningItem,
      isRunning:
        hasActiveGpu ||
        hasActiveRsiDocker ||
        hasActiveItem ||
        activeWorkers > 0 ||
        cloudScoringCount > 0
    })
  }

  return map
}

// ===== v0.8.3: Daily Submission Quota Resolution (1:1 mirrored in panel/app.js) =====

export function resolveFocusedDailyQuotaAccount(
  activeAccountId: string | null | undefined,
  accounts: readonly KaggleAccount[] | null | undefined,
  primaryAccount: KaggleAccount | null | undefined
): FocusedDailyQuotaAccount {
  if (
    typeof activeAccountId === 'string' &&
    activeAccountId.trim() &&
    activeAccountId !== 'all' &&
    activeAccountId !== 'non-test'
  ) {
    const id = activeAccountId.trim()
    const matched = (accounts || []).find((a) => a && a.id === id)
    if (matched) {
      return { accountId: matched.id, accountName: matched.name }
    }
    if (primaryAccount && primaryAccount.id === id) {
      return { accountId: primaryAccount.id, accountName: primaryAccount.name }
    }
    return { accountId: id, accountName: id }
  }

  if (primaryAccount && primaryAccount.id) {
    return { accountId: primaryAccount.id, accountName: primaryAccount.name }
  }
  return { accountId: null, accountName: null }
}

export function resolveCompetitionDailyQuota(
  comp: (CompetitionRecord & { isClosed?: boolean }) | null | undefined,
  accountId: string | null | undefined
): ResolvedDailyQuota | null {
  if (!comp) return null
  if (comp.status === 'closed' || comp.isClosed === true) return null
  if (comp.hasLeaderboard === false) return null
  const dq = comp.dailyQuota
  if (!dq || typeof dq.limit !== 'number' || !Number.isFinite(dq.limit) || dq.limit <= 0) {
    return null
  }
  const baseLimit = Math.floor(dq.limit)
  const resetAt = typeof dq.resetAt === 'string' && dq.resetAt.trim() ? dq.resetAt.trim() : null
  const entry =
    typeof accountId === 'string' &&
    accountId &&
    dq.accounts &&
    Object.prototype.hasOwnProperty.call(dq.accounts, accountId)
      ? dq.accounts[accountId]
      : null

  if (entry && typeof entry === 'object') {
    const effLimit =
      typeof entry.limit === 'number' && Number.isFinite(entry.limit) && entry.limit > 0
        ? Math.floor(entry.limit)
        : baseLimit
    const rawRem =
      typeof entry.remaining === 'number' && Number.isFinite(entry.remaining)
        ? Math.floor(entry.remaining)
        : effLimit
    const remaining = Math.max(0, Math.min(effLimit, rawRem))
    const rawUsed =
      typeof entry.used === 'number' && Number.isFinite(entry.used)
        ? Math.floor(entry.used)
        : Math.max(0, effLimit - remaining)
    const used = Math.max(0, rawUsed)
    const source: DailyQuotaSource =
      entry.source === 'official' || entry.source === 'official+subs' || entry.source === 'estimated'
        ? entry.source
        : 'estimated'
    const checkedAt =
      typeof entry.checkedAt === 'string' && entry.checkedAt.trim() ? entry.checkedAt.trim() : null
    return {
      remaining,
      used,
      limit: effLimit,
      source,
      checkedAt,
      resetAt
    }
  }

  return {
    remaining: baseLimit,
    used: 0,
    limit: baseLimit,
    source: 'estimated',
    checkedAt: null,
    resetAt
  }
}

export function getDailyQuotaTone(
  quota: Pick<ResolvedDailyQuota, 'remaining' | 'limit'> | null | undefined
): DailyQuotaTone {
  if (!quota || typeof quota.remaining !== 'number' || typeof quota.limit !== 'number') {
    return 'full'
  }
  if (quota.remaining <= 0) return 'empty'
  // Low warning only when remaining <= 2 AND strictly below limit (so full 1/1 or 2/2 stays calm neutral)
  if (quota.remaining <= 2 && quota.remaining < quota.limit) return 'low'
  return 'full'
}

// ===== v0.8.4: OpenSOTA KPI Denominator Alignment (1:1 mirrored in panel/app.js) =====

export function buildSotaKpiDisplay(
  kpi: Pick<
    KpiSummary,
    | 'matchedCompetitions'
    | 'surpassedSota'
    | 'withSota'
    | 'primarySurpassedSota'
    | 'primaryWithSota'
    | 'overallSurpassedSota'
    | 'overallWithSota'
    | 'top1'
    | 'top5'
    | 'top10'
  >,
  options?: {
    useOverallSota?: boolean
    isExplicitOtherSingle?: boolean
  }
): SotaKpiDisplay {
  const totalCount = Math.max(0, typeof kpi.matchedCompetitions === 'number' ? kpi.matchedCompetitions : 0)
  const rawPWith = typeof kpi.primaryWithSota === 'number' ? kpi.primaryWithSota : kpi.withSota
  const rawPBeat = typeof kpi.primarySurpassedSota === 'number' ? kpi.primarySurpassedSota : kpi.surpassedSota
  const rawOWith = typeof kpi.overallWithSota === 'number' ? kpi.overallWithSota : kpi.withSota
  const rawOBeat = typeof kpi.overallSurpassedSota === 'number' ? kpi.overallSurpassedSota : kpi.surpassedSota

  const pWith = Math.max(0, Math.min(totalCount, typeof rawPWith === 'number' ? rawPWith : 0))
  const pBeat = Math.max(0, Math.min(pWith, typeof rawPBeat === 'number' ? rawPBeat : 0))
  const oWith = Math.max(0, Math.min(totalCount, typeof rawOWith === 'number' ? rawOWith : 0))
  const oBeat = Math.max(0, Math.min(oWith, typeof rawOBeat === 'number' ? rawOBeat : 0))

  const isExplicitOtherSingle = Boolean(options?.isExplicitOtherSingle)
  const useOverallSota = Boolean(options?.useOverallSota)
  const rawWith = isExplicitOtherSingle ? kpi.withSota : useOverallSota ? oWith : pWith
  const rawBeat = isExplicitOtherSingle ? kpi.surpassedSota : useOverallSota ? oBeat : pBeat

  const comparableCount = Math.max(0, Math.min(totalCount, typeof rawWith === 'number' ? rawWith : 0))
  const beatCount = Math.max(0, Math.min(comparableCount, typeof rawBeat === 'number' ? rawBeat : 0))
  const nonComparableCount = Math.max(0, totalCount - comparableCount)

  const top1 = typeof kpi.top1 === 'number' ? kpi.top1 : 0
  const top5 = typeof kpi.top5 === 'number' ? kpi.top5 : 0
  const top10 = typeof kpi.top10 === 'number' ? kpi.top10 : 0

  const mainText = `${beatCount} / ${totalCount}`
  const subText =
    totalCount === 0
      ? `Top10% ${top10}场`
      : comparableCount < totalCount
        ? `可比 ${comparableCount} · Top10% ${top10}场`
        : `全可比 · Top10% ${top10}场`

  const tooltip =
    totalCount === 0
      ? `当前筛选共 0 场：暂无可对比比赛｜Top1%: ${top1} · Top5%: ${top5} · Top10%: ${top10}`
      : comparableCount < totalCount
        ? `共 ${totalCount} 场：${beatCount} 场超 OpenSOTA · ${comparableCount} 场可对比（其余 ${nonComparableCount} 场缺我方提交或暂无 OpenSOTA 基准）｜主 ${pBeat}/${totalCount}(可比${pWith}) · 全 ${oBeat}/${totalCount}(可比${oWith})｜Top1%: ${top1} · Top5%: ${top5} · Top10%: ${top10}`
        : `共 ${totalCount} 场：${beatCount} 场超 OpenSOTA · 全部 ${comparableCount} 场可对比｜主 ${pBeat}/${totalCount}(可比${pWith}) · 全 ${oBeat}/${totalCount}(可比${oWith})｜Top1%: ${top1} · Top5%: ${top5} · Top10%: ${top10}`

  return {
    beatCount,
    comparableCount,
    totalCount,
    nonComparableCount,
    primaryBeatCount: pBeat,
    primaryComparableCount: pWith,
    overallBeatCount: oBeat,
    overallComparableCount: oWith,
    mainText,
    subText,
    tooltip
  }
}

// ===== v1.0.0 Unified Board Scoring & Presentation Helpers =====

const KAGGLE_SLUG_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/

export const DEFAULT_EXPERIMENT_FILTERS: ExperimentFilterState = {
  competition: 'all',
  status: 'all',
  source: 'all',
  lifecycle: 'active',
  account: 'main',
  strategyVersion: 'all',
  dockerImage: 'all',
  search: '',
  viewMode: 'grouped',
  groupBy: 'cv',
  hideEmpty: true
}

export function buildKaggleCompetitionUrl(rawSlug: unknown): string | null {
  if (typeof rawSlug !== 'string') return null
  const slug = rawSlug.trim()
  if (!slug || !KAGGLE_SLUG_SAFE_RE.test(slug)) return null
  return `https://www.kaggle.com/competitions/${slug}`
}

export function formatUsdCompact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return ''
  if (amount >= 1_000_000) {
    const m = amount / 1_000_000
    const s = Number.isInteger(m) ? String(m) : m.toFixed(1).replace(/\.0$/, '')
    return `$${s}M`
  }
  if (amount >= 1_000) {
    const k = amount / 1_000
    const s = Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, '')
    return `$${s}K`
  }
  return `$${Math.round(amount)}`
}

export function normalizePrizeDisplay(comp: {
  prize?: string | null
  rewardText?: string | null
  reward_text?: string | null
  prizeUsd?: number | null
  prize_usd?: number | null
}): PrizeDisplay | null {
  const usdRaw =
    typeof comp.prizeUsd === 'number' && Number.isFinite(comp.prizeUsd)
      ? comp.prizeUsd
      : typeof comp.prize_usd === 'number' && Number.isFinite(comp.prize_usd)
        ? comp.prize_usd
        : null
  if (usdRaw !== null && usdRaw > 0) {
    return {
      kind: 'money',
      text: formatUsdCompact(usdRaw),
      usd: usdRaw
    }
  }
  const rawText = (comp.prize || comp.rewardText || comp.reward_text || '').trim()
  if (!rawText) return null
  const lower = rawText.toLowerCase()
  if (lower === 'knowledge' || lower === 'kudos' || lower === 'none' || lower === '0' || lower === '$0') {
    return null
  }
  if (lower === 'swag' || lower.includes('swag')) {
    return { kind: 'swag', text: 'Swag', usd: null }
  }
  const m = rawText.match(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*([kKmM])?/)
  if (m) {
    const base = Number(m[1].replace(/,/g, ''))
    if (Number.isFinite(base) && base > 0) {
      const unit = (m[2] || '').toLowerCase()
      const mult = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1
      const usd = base * mult
      return {
        kind: 'money',
        text: formatUsdCompact(usd),
        usd
      }
    }
  }
  return null
}

/** Nonlinear rank progress position: 0% (bottom) -> 100% (top #1). */
export function pctToBarPos(pct: number | null | undefined): number | null {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null
  const clamped = Math.max(0, Math.min(100, pct))
  return Number((100 * (1 - Math.sqrt(clamped / 100))).toFixed(1))
}

export function formatTopPctCompact(pct: number | null | undefined): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—'
  const c = Math.max(0, Math.min(100, pct))
  if (c < 1) return `${c.toFixed(2).replace(/0$/, '')}%`
  if (c < 10) return `${c.toFixed(1)}%`
  return `${c.toFixed(1).replace(/\.0$/, '')}%`
}

function formatOutcomeGapPct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0%'
  if (pct < 0.1) return `${pct.toFixed(2)}%`
  if (pct < 10) return `${pct.toFixed(1).replace(/\.0$/, '')}%`
  return `${Math.round(pct)}%`
}

function normalizeScoreDirection(
  direction: ScoreDirection | string | null | undefined
): 'higher' | 'lower' | null {
  const d = String(direction || '').trim().toLowerCase()
  if (d === 'lower' || d === 'minimize') return 'lower'
  if (d === 'higher' || d === 'maximize') return 'higher'
  return null
}

function isMinimizeDirection(direction: ScoreDirection | string | null | undefined): boolean {
  return normalizeScoreDirection(direction) === 'lower'
}

/**
 * Plain win/loss baseline outcome for Tab 1 right tile.
 * Handles unknown direction explicitly (never assumes higher-is-better) and
 * never shows a red `+` on minimize competitions.
 */
export function computeBaselineOutcome(
  score: number | null | undefined,
  baseline: number | null | undefined,
  direction: ScoreDirection | string | null | undefined,
  opts?: { pendingCount?: number }
): BaselineOutcome {
  const pendingCount = Math.max(0, Number(opts?.pendingCount || 0))
  const hasScore = typeof score === 'number' && Number.isFinite(score)
  const hasBase = typeof baseline === 'number' && Number.isFinite(baseline)

  if (!hasScore) {
    if (pendingCount > 0) {
      return { kind: 'pending', tileMain: '计分中', tileSub: `${pendingCount}单`, gapPct: null, advantageDelta: null }
    }
    return { kind: 'none', tileMain: '未出分', tileSub: '暂无提交', gapPct: null, advantageDelta: null }
  }
  if (!hasBase) {
    return { kind: 'none', tileMain: '已出分', tileSub: '无baseline', gapPct: null, advantageDelta: null }
  }

  const normDir = normalizeScoreDirection(direction)
  if (!normDir) {
    return { kind: 'none', tileMain: '已出分', tileSub: '方向未知', gapPct: null, advantageDelta: null }
  }

  const isLower = normDir === 'lower'
  const advantage = isLower ? baseline - score : score - baseline
  const absDiff = Math.abs(advantage)

  if (absDiff <= 1e-12) {
    return { kind: 'tie', tileMain: '打平', tileSub: '±0', gapPct: 0, advantageDelta: 0 }
  }

  const denom = Math.abs(baseline)
  const pct = denom > 1e-12 ? (absDiff / denom) * 100 : null
  const absDeltaText = formatCompactScore(absDiff)

  if (advantage > 0) {
    const main = pct !== null && pct >= 0.01 ? `超 +${formatOutcomeGapPct(pct)}` : `超 +${absDeltaText}`
    const sub = isLower ? `低 ${absDeltaText}` : `+${absDeltaText}`
    return { kind: 'win', tileMain: main, tileSub: sub, gapPct: pct, advantageDelta: advantage }
  }

  const isClose = pct !== null ? pct <= 3.0 : false
  const main =
    pct !== null && pct >= 0.05
      ? `差 ${formatOutcomeGapPct(pct)}`
      : `差 ${absDeltaText}`
  const sub =
    pct !== null && pct >= 0.05
      ? `差 ${absDeltaText}`
      : isLower
        ? '越低越好'
        : `差 ${absDeltaText}`
  return {
    kind: isClose ? 'close' : 'gap',
    tileMain: main,
    tileSub: sub,
    gapPct: pct,
    advantageDelta: advantage
  }
}

export function resolveFairRank(
  account: Pick<
    CompetitionAccountView,
    'rank' | 'rawRank' | 'rankMin' | 'total' | 'percent' | 'percentMin' | 'bestScore'
  > | null | undefined,
  openSota?: Pick<OpenSotaRecord, 'score' | 'projectedRankMin' | 'projectedTotal' | 'projectedPercent'> | null,
  fallbackTotal?: number | null
): FairRankInfo {
  const normRank =
    account && typeof account.rank === 'number' && Number.isFinite(account.rank) && account.rank >= 1
      ? Math.floor(account.rank)
      : null
  const rawRank =
    account && typeof account.rawRank === 'number' && Number.isFinite(account.rawRank) && account.rawRank >= 1
      ? Math.floor(account.rawRank)
      : normRank
  const total =
    (account && typeof account.total === 'number' && Number.isFinite(account.total) && account.total >= 1
      ? Math.floor(account.total)
      : null) ??
    (openSota && typeof openSota.projectedTotal === 'number' && openSota.projectedTotal >= 1
      ? Math.floor(openSota.projectedTotal)
      : null) ??
    (typeof fallbackTotal === 'number' && Number.isFinite(fallbackTotal) && fallbackTotal >= 1
      ? Math.floor(fallbackTotal)
      : null)

  let rankMin: number | null = null
  if (
    account &&
    typeof account.rankMin === 'number' &&
    Number.isFinite(account.rankMin) &&
    account.rankMin >= 1 &&
    (rawRank === null || account.rankMin <= rawRank)
  ) {
    rankMin = Math.floor(account.rankMin)
  } else if (normRank !== null && rawRank !== null && normRank < rawRank) {
    rankMin = normRank
  } else if (
    account &&
    typeof account.bestScore === 'number' &&
    Number.isFinite(account.bestScore) &&
    openSota &&
    typeof openSota.score === 'number' &&
    Number.isFinite(openSota.score) &&
    Math.abs(account.bestScore - openSota.score) <= 1e-6 &&
    typeof openSota.projectedRankMin === 'number' &&
    openSota.projectedRankMin >= 1 &&
    (rawRank === null || openSota.projectedRankMin <= rawRank)
  ) {
    rankMin = Math.floor(openSota.projectedRankMin)
  } else {
    rankMin = rawRank
  }

  const rawPercent = computePercent(rawRank, total)
  const percentMin =
    account &&
    typeof account.percentMin === 'number' &&
    Number.isFinite(account.percentMin) &&
    rankMin !== null &&
    account.rankMin === rankMin
      ? account.percentMin
      : computePercent(rankMin, total)

  const isTiedCluster = Boolean(rawRank !== null && rankMin !== null && rawRank > rankMin)
  return {
    rankMin,
    rawRank,
    total,
    percentMin,
    rawPercent,
    isTiedCluster
  }
}

/**
 * Safely resolves fair rank_min from bot:ops native fields on RsiCompetition,
 * guarding against closed-competition unselected-private mismatch (e.g. enveda 0.4 vs selected 0.364).
 */
export function resolveRsiCompetitionFairRank(
  comp: RsiCompetition,
  board: 'public' | 'private' = 'public'
): FairRankInfo {
  const total =
    (board === 'private' ? comp.private_medal_cutoffs?.total : comp.medal_cutoffs?.total) ??
    comp.team_count ??
    null
  const rawRank =
    board === 'private'
      ? (comp.main_best_private_rank ?? null)
      : (comp.main_best_public_rank ?? null)
  const nativeMin =
    board === 'private'
      ? (comp.main_best_private_rank_min ?? null)
      : (comp.main_best_public_rank_min ?? null)
  const nativePctMin =
    board === 'private'
      ? (comp.main_best_private_percent_min ?? null)
      : (comp.main_best_public_percent_min ?? null)

  // Guard: on closed private board, main_best_private_rank_min may reflect an unselected best private submission
  // while main_best_private_rank reflects the official selected submission score.
  let safeRankMin = nativeMin ?? rawRank
  let isTiedCluster = Boolean(rawRank !== null && nativeMin !== null && rawRank > nativeMin)
  if (board === 'private' && isTiedCluster) {
    const privCutoffs = comp.private_medal_cutoffs
    const mainPriv = comp.main_best_private_score ?? null
    const cutoffsTiedAtMain =
      privCutoffs &&
      mainPriv !== null &&
      [privCutoffs.gold, privCutoffs.silver, privCutoffs.bronze].filter(
        (t) => t && t.score !== null && Math.abs(t.score - mainPriv) <= 1e-6
      ).length >= 2
    const mainAcct = comp.account_bests?.find((a) => a.account_role === 'main')
    const scoreMismatch =
      mainAcct &&
      typeof mainAcct.best_private_score === 'number' &&
      mainPriv !== null &&
      Math.abs(mainAcct.best_private_score - mainPriv) > 1e-6
    // If rawRank is dramatically worse than nativeMin and cutoffs aren't tied at that score, treat as unselected mismatch rather than a tie cluster.
    if (scoreMismatch || (!cutoffsTiedAtMain && rawRank !== null && nativeMin !== null && rawRank - nativeMin > 50)) {
      isTiedCluster = false
      safeRankMin = rawRank
    }
  }

  const rawPercent = computePercent(rawRank, total)
  const percentMin =
    safeRankMin === nativeMin && nativePctMin !== null
      ? nativePctMin
      : computePercent(safeRankMin, total)

  return {
    rankMin: safeRankMin,
    rawRank,
    total,
    percentMin,
    rawPercent,
    isTiedCluster
  }
}

function scoresEqualForTie(a: number, b: number): boolean {
  const diff = Math.abs(a - b)
  if (diff <= 1e-6) return true
  return formatCompactScore(a) === formatCompactScore(b) && diff <= 5e-4 * Math.max(1, Math.abs(b))
}

export function detectTieCluster(opts: {
  isOfficialMedal: boolean
  direction: ScoreDirection | string | null | undefined
  bestScore: number | null
  fairRank: FairRankInfo
  cutoffs: BoardMedalCutoffs | null | undefined
  openSota?: OpenSotaRecord | null
}): TieClusterInfo | null {
  if (!opts.isOfficialMedal || !opts.cutoffs) return null
  const { cutoffs, bestScore, fairRank } = opts
  const isLower = isMinimizeDirection(opts.direction)
  const gScore = cutoffs.gold?.score ?? null
  const sScore = cutoffs.silver?.score ?? null
  const bScore = cutoffs.bronze?.score ?? null

  // Case 1: Multiple medal cutoffs share the exact same score (e.g. Novartis 0.71 for Gold/Silver/Bronze)
  let clusterScore: number | null = null
  let crossedBoundaryRank: number | null = null
  if (gScore !== null && sScore !== null && scoresEqualForTie(gScore, sScore)) {
    clusterScore = sScore
  } else if (sScore !== null && bScore !== null && scoresEqualForTie(sScore, bScore)) {
    clusterScore = bScore
  } else if (
    fairRank.isTiedCluster &&
    bestScore !== null &&
    fairRank.rankMin !== null &&
    fairRank.rawRank !== null
  ) {
    // Case 2: Tie cluster crosses ANY medal boundary (Gold, Silver, or Bronze)
    for (const tierLine of [cutoffs.gold, cutoffs.silver, cutoffs.bronze]) {
      if (tierLine && fairRank.rankMin <= tierLine.rank && fairRank.rawRank > tierLine.rank) {
        clusterScore = bestScore
        crossedBoundaryRank = tierLine.rank
        break
      }
    }
  }

  if (clusterScore === null) return null

  const total = fairRank.total ?? cutoffs.total ?? null
  const startRank =
    bestScore !== null && scoresEqualForTie(bestScore, clusterScore) && fairRank.rankMin !== null
      ? fairRank.rankMin
      : opts.openSota &&
          scoresEqualForTie(opts.openSota.score, clusterScore) &&
          opts.openSota.projectedRankMin !== null
        ? opts.openSota.projectedRankMin
        : cutoffs.gold && scoresEqualForTie(cutoffs.gold.score, clusterScore)
          ? cutoffs.gold.rank
          : cutoffs.silver && scoresEqualForTie(cutoffs.silver.score, clusterScore)
            ? cutoffs.silver.rank
            : cutoffs.bronze?.rank ?? null

  const endRank =
    bestScore !== null && scoresEqualForTie(bestScore, clusterScore) && fairRank.rawRank !== null
      ? Math.max(fairRank.rawRank, crossedBoundaryRank ?? cutoffs.bronze?.rank ?? fairRank.rawRank)
      : cutoffs.bronze?.rank ?? startRank

  const startPct = computePercent(startRank, total)
  const endPct = computePercent(endRank, total)
  const scoreText = formatCompactScore(clusterScore)
  const breakNeedText = isLower ? `需<${scoreText}` : `需>${scoreText}`
  const label =
    startRank !== null && endRank !== null && endRank > startRank
      ? `${scoreText} 同分扎堆 #${startRank}~#${endRank}+`
      : `${scoreText} 同分扎堆`

  return {
    score: clusterScore,
    scoreText,
    startRank,
    endRank,
    startPct,
    endPct,
    breakNeedText,
    label
  }
}

export function computePersonalMedalStatus(opts: {
  isOfficialMedal: boolean
  isClosed: boolean
  activeBoard?: BoardKind
  direction: ScoreDirection | string | null | undefined
  bestScore: number | null
  fairRank: FairRankInfo
  cutoffs: BoardMedalCutoffs | null | undefined
  tieCluster: TieClusterInfo | null
  pendingCount?: number
}): PersonalMedalStatus {
  const { isOfficialMedal, isClosed, bestScore, fairRank, cutoffs, tieCluster } = opts
  const isFinalPrivate = Boolean(isClosed && opts.activeBoard === 'private')
  const isClosedPublicFallback = Boolean(isClosed && opts.activeBoard !== 'private')
  const pendingCount = Math.max(0, Number(opts.pendingCount || 0))
  const isLower = isMinimizeDirection(opts.direction)

  if (!isOfficialMedal) {
    if (fairRank.percentMin !== null) {
      return { kind: 'no-official', text: `⚪ 无官方牌 · Top ${formatTopPctCompact(fairRank.percentMin)}` }
    }
    if (bestScore !== null) {
      return { kind: 'no-official', text: '⚪ 无官方牌 · 已出分' }
    }
    return {
      kind: 'no-official',
      text: pendingCount > 0 ? '⚪ 无官方牌 · 计分中' : '⚪ 无官方牌 · 未出分'
    }
  }

  if (bestScore === null && fairRank.rankMin === null) {
    return { kind: 'none', text: pendingCount > 0 ? '计分中' : '未出分' }
  }

  // On closed authoritative Private LB, official award strictly follows rawRank (never upgrade tied #15 into 终榜金牌).
  if (isFinalPrivate) {
    const officialRank = fairRank.rawRank ?? fairRank.rankMin
    const officialTier =
      officialRank !== null && fairRank.total !== null
        ? medalForRank(officialRank, fairRank.total)
        : null
    const tieInfo =
      fairRank.isTiedCluster && fairRank.rankMin !== null
        ? ` (并列#${fairRank.rankMin}·顺位#${officialRank})`
        : ''
    if (officialTier === 'gold') return { kind: 'gold', text: `🥇 终榜金牌${tieInfo}` }
    if (officialTier === 'silver') return { kind: 'silver', text: `🥈 终榜银牌${tieInfo}` }
    if (officialTier === 'bronze') return { kind: 'bronze', text: `🥉 终榜铜牌${tieInfo}` }
    return {
      kind: 'none',
      text: officialRank !== null ? `终榜无牌 · #${officialRank}` : '终榜无牌'
    }
  }

  // Active or public-fallback medal-crossing tie cluster (e.g. Novartis 0.71 or rankMin<=gold<rawRank)
  if (
    tieCluster &&
    bestScore !== null &&
    scoresEqualForTie(bestScore, tieCluster.score) &&
    fairRank.isTiedCluster
  ) {
    return {
      kind: 'tie',
      text: `并列#${fairRank.rankMin} · 顺位#${fairRank.rawRank} (${tieCluster.breakNeedText})`
    }
  }

  const effectiveRank = fairRank.rankMin ?? fairRank.rawRank
  const tier =
    effectiveRank !== null && fairRank.total !== null
      ? medalForRank(effectiveRank, fairRank.total)
      : null
  const tieSuffix = fairRank.isTiedCluster ? ' (并列)' : ''
  const pubPrefix = isClosedPublicFallback ? '公榜' : ''

  if (tier === 'gold') {
    return { kind: 'gold', text: `🥇 ${pubPrefix}金牌位${tieSuffix}` }
  }
  if (tier === 'silver') {
    const gScore = cutoffs?.gold?.score ?? null
    if (!isClosed && bestScore !== null && gScore !== null) {
      const gap = isLower ? bestScore - gScore : gScore - bestScore
      if (gap > 1e-9) {
        return { kind: 'silver', text: `🥈 银牌位${tieSuffix} · 距🥇差 ${formatCompactScore(gap)}` }
      }
    }
    return { kind: 'silver', text: `🥈 ${pubPrefix}银牌位${tieSuffix}` }
  }
  if (tier === 'bronze') {
    const sScore = cutoffs?.silver?.score ?? null
    if (!isClosed && bestScore !== null && sScore !== null) {
      const gap = isLower ? bestScore - sScore : sScore - bestScore
      if (gap > 1e-9) {
        return { kind: 'bronze', text: `🥉 铜牌位${tieSuffix} · 距🥈差 ${formatCompactScore(gap)}` }
      }
    }
    return { kind: 'bronze', text: `🥉 ${pubPrefix}铜牌位${tieSuffix}` }
  }

  // Unmedaled on official medal competition
  const bLine = cutoffs?.bronze ?? null
  if (!isClosed && bestScore !== null && bLine) {
    const gap = isLower ? bestScore - bLine.score : bLine.score - bestScore
    if (gap > 1e-9) {
      return { kind: 'none', text: `无牌 · 距🥉差 ${formatCompactScore(gap)}` }
    }
  }
  if (bLine && effectiveRank !== null && effectiveRank > bLine.rank) {
    return {
      kind: 'none',
      text: isClosedPublicFallback
        ? `公榜无牌 · #${effectiveRank}`
        : `无牌 · 距🥉差 ${effectiveRank - bLine.rank}名`
    }
  }
  return { kind: 'none', text: isClosedPublicFallback ? '公榜无牌' : '无牌' }
}

export function partitionCompetitionsForBoard(
  evaluated: EvaluatedCompetition[]
): CompetitionBoardPartition {
  const officialActive: EvaluatedCompetition[] = []
  const nonMedalActive: EvaluatedCompetition[] = []
  const closed: EvaluatedCompetition[] = []
  for (const item of evaluated) {
    if (item.comp.status === 'closed') {
      closed.push(item)
    } else if (item.comp.awardsMedals === true) {
      officialActive.push(item)
    } else {
      nonMedalActive.push(item)
    }
  }
  return { officialActive, nonMedalActive, closed }
}

// ===== Tab 2 (Experiments): Empty-Score Filtering & CV-Scheme Auto-Grouping =====

function escapeRegExpToken(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isLiveRunningExperiment(
  exp: Pick<RsiExperiment, 'status' | 'run_id' | 'competition'>,
  liveDockers?: LiveDockerContainer[],
  liveDockerAvailable = false
): boolean {
  const st = String(exp.status || '').trim().toLowerCase()
  if (st === 'failed' || st === 'error' || st === 'canceled' || st === 'cancelled') {
    return false
  }
  if (st === 'running') {
    if (!liveDockerAvailable) return true
    if (!liveDockers || liveDockers.length === 0) return false
  }
  if (liveDockers && liveDockers.length > 0 && exp.run_id) {
    const rid = exp.run_id.trim().toLowerCase()
    if (!rid) return false
    const tokenRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpToken(rid)}(?:[^a-z0-9]|$)`)
    for (const d of liveDockers) {
      if (d.competition && exp.competition && d.competition !== exp.competition) continue
      const cname = (d.container_name || '').trim().toLowerCase()
      if (!cname) continue
      if (cname === rid || tokenRe.test(cname)) return true
    }
  }
  return false
}

export function isEmptyScoreExperiment(
  exp: Pick<
    RsiExperiment,
    'status' | 'sota_verdict' | 'cv_score' | 'public_score' | 'private_score' | 'run_id' | 'competition'
  >,
  liveDockers?: LiveDockerContainer[],
  liveDockerAvailable = false
): boolean {
  const st = String(exp.status || '').trim().toLowerCase()
  if (st === 'running' || st === 'pending' || st === 'scoring') return false
  if (exp.sota_verdict === 'pending') return false
  if (isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)) return false
  const hasCv = typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
  const hasPub = typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)
  const hasPriv = typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)
  return !(hasCv || hasPub || hasPriv)
}

export function classifyExperimentCvScheme(
  exp: Pick<
    RsiExperiment,
    'competition' | 'cv_score' | 'cv_scheme' | 'public_score' | 'private_score' | 'title' | 'method_summary' | 'details'
  >
): CvSchemeClassification {
  const hasCv = typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
  const hasLb =
    (typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) ||
    (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score))

  if (!hasCv) {
    if (hasLb) {
      return {
        key: 'lb_only',
        badge: '仅LB/无CV',
        tone: 'none',
        groupTitle: '仅官方 LB（无 CV）',
        hint: '以 LB 为准',
        comparable: true,
        order: 80
      }
    }
    return {
      key: 'no_score',
      badge: '',
      tone: 'none',
      groupTitle: '无 CV 且无 LB 空记录',
      hint: '无分记录',
      comparable: false,
      order: 99
    }
  }

  const scheme = String(exp.cv_scheme || '').trim()
  const schemeLow = scheme.toLowerCase()
  const compLow = String(exp.competition || '').trim().toLowerCase()
  const useNarrativeFallback = !scheme || schemeLow === 'frozen_eval_metric'
  const allLow = useNarrativeFallback
    ? [
        scheme,
        exp.title || '',
        exp.method_summary || '',
        exp.details?.description || '',
        exp.details?.notes || ''
      ]
        .join(' ')
        .toLowerCase()
    : schemeLow

  if (schemeLow.includes('v4-sparse') || (useNarrativeFallback && allLow.includes('v4-sparse'))) {
    return {
      key: 'v4_sparse',
      badge: 'v4-sparse',
      tone: 'v4',
      groupTitle: 'v4-sparse-multi',
      hint: '可互比',
      comparable: true,
      order: 10
    }
  }
  if (
    schemeLow.includes('v2 frozen') ||
    /\bv2\b.*pointwise/.test(schemeLow) ||
    (compLow === 'name-that-llm' && /\bv2\b/.test(schemeLow))
  ) {
    return {
      key: 'v2_old',
      badge: 'v2旧版',
      tone: 'old',
      groupTitle: 'v2 旧版考卷',
      hint: '旧版勿混比',
      comparable: false,
      order: 55
    }
  }
  if (
    schemeLow.includes('selection 540') ||
    /\b540\b/.test(schemeLow) ||
    (compLow === 'name-that-llm' && /\b540\b/.test(allLow))
  ) {
    return {
      key: '540_old',
      badge: '540旧版',
      tone: 'old',
      groupTitle: '540 旧版考卷',
      hint: '旧版勿混比',
      comparable: false,
      order: 56
    }
  }
  if (schemeLow.includes('groupkfold')) {
    return {
      key: 'groupkfold',
      badge: 'GroupKFold',
      tone: 'old',
      groupTitle: '5-fold GroupKFold',
      hint: '旧版勿混比',
      comparable: false,
      order: 57
    }
  }
  if (schemeLow.includes('3-salt') || schemeLow.includes('3salt') || allLow.includes('3-salt') || allLow.includes('3salt')) {
    return {
      key: '3-salt',
      badge: '3-salt',
      tone: 'exact',
      groupTitle: '3-salt 官方校验',
      hint: '可互比',
      comparable: true,
      order: 10
    }
  }
  if (
    schemeLow.includes('peak_ops') ||
    schemeLow.includes('e2_q') ||
    /\be2_q\b/.test(allLow) ||
    (compLow.includes('quantum') &&
      typeof exp.cv_score === 'number' &&
      exp.cv_score > 0 &&
      exp.cv_score < 5 &&
      (schemeLow.includes('femoco') || allLow.includes('harvest') || allLow.includes('局部误差')))
  ) {
    return {
      key: 'local_err',
      badge: '局部误差',
      tone: 'old',
      groupTitle: '局部误差（非总分）',
      hint: '旧版勿混比',
      comparable: false,
      order: 60
    }
  }
  if (
    schemeLow.includes('femoco') ||
    schemeLow.includes('projected') ||
    allLow.includes('投影分') ||
    allLow.includes('stop-loss gate') ||
    (compLow.includes('quantum') && schemeLow.includes('frozen_eval_metric'))
  ) {
    return {
      key: 'projected',
      badge: '投影分',
      tone: 'proxy',
      groupTitle: '投影估算分',
      hint: '仅组内互比',
      comparable: true,
      order: 30
    }
  }
  if (
    schemeLow.includes('1000/1000') ||
    schemeLow.includes('n=1..1000') ||
    schemeLow.includes('official_1000') ||
    schemeLow.includes('verify_exact') ||
    (compLow === 'santa-2026' && (schemeLow.includes('frozen_eval_metric') || allLow.includes('exact=')))
  ) {
    return {
      key: 'exact_1000',
      badge: '全量1000',
      tone: 'exact',
      groupTitle: '全量 1000 题精确校验',
      hint: '可互比',
      comparable: true,
      order: 10
    }
  }
  if (
    schemeLow.includes('midpoint40') ||
    allLow.includes('midpoint40') ||
    allLow.includes('40题') ||
    (compLow === 'squares-in-squares' && allLow.includes('cv374'))
  ) {
    return {
      key: 'midpoint40',
      badge: '40题抽样',
      tone: 'proxy',
      groupTitle: '40 题抽样代理',
      hint: '仅组内互比',
      comparable: true,
      order: 30
    }
  }
  if (schemeLow.includes('5-scenario') || schemeLow.includes('5 scenario') || allLow.includes('5-scenario')) {
    return {
      key: '5-scenario',
      badge: '5场景',
      tone: 'exact',
      groupTitle: '5 场景训练模拟器',
      hint: '可互比',
      comparable: true,
      order: 10
    }
  }
  if (schemeLow.includes('10x30d')) {
    return {
      key: 'heldout_10x30d',
      badge: '10×30d',
      tone: 'proxy',
      groupTitle: '10×30d 留出模拟',
      hint: '仅组内互比',
      comparable: true,
      order: 25
    }
  }
  if (schemeLow.includes('v1 selection')) {
    return {
      key: 'v1_selection',
      badge: 'v1 Selection',
      tone: 'exact',
      groupTitle: 'v1 Selection',
      hint: '可互比',
      comparable: true,
      order: 15
    }
  }
  if (schemeLow.includes('official selection')) {
    return {
      key: 'official_selection',
      badge: 'official selection',
      tone: 'exact',
      groupTitle: 'official selection',
      hint: '可互比',
      comparable: true,
      order: 15
    }
  }
  if (
    schemeLow.includes('v9_selection') ||
    schemeLow.includes('v9 holdout') ||
    allLow.includes('v9_selection_holdout')
  ) {
    return {
      key: 'v9_holdout',
      badge: 'v9留出',
      tone: 'v4',
      groupTitle: 'v9 骨架留出',
      hint: '仅组内互比',
      comparable: true,
      order: 15
    }
  }
  if (schemeLow.includes('np_panel') || allLow.includes('np_panel')) {
    return {
      key: 'np_panel',
      badge: 'np_panel',
      tone: 'proxy',
      groupTitle: 'np_panel 面板验证',
      hint: '仅组内互比',
      comparable: true,
      order: 30
    }
  }
  if (schemeLow.includes('explicit_taskpack') || schemeLow.includes('taskpack')) {
    return {
      key: 'explicit_taskpack',
      badge: 'explicit_taskpack',
      tone: 'exact',
      groupTitle: 'explicit_taskpack',
      hint: '可互比',
      comparable: true,
      order: 15
    }
  }
  if (scheme) {
    if (schemeLow.includes('mesa egl')) {
      return {
        key: 'mesa_egl',
        badge: 'Mesa EGL',
        tone: 'exact',
        groupTitle: 'Mesa EGL 离线评测',
        hint: '可互比',
        comparable: true,
        order: 15
      }
    }
    if (schemeLow.includes('cross-subject')) {
      return {
        key: 'cross_subject',
        badge: '跨被试CV',
        tone: 'exact',
        groupTitle: '跨被试 CV',
        hint: '可互比',
        comparable: true,
        order: 15
      }
    }
    if (schemeLow.includes('10-fold')) {
      return {
        key: '10fold',
        badge: '10-fold',
        tone: 'exact',
        groupTitle: '10-fold CV',
        hint: '可互比',
        comparable: true,
        order: 15
      }
    }
    if (schemeLow.includes('smoke') || schemeLow.includes('reject') || schemeLow.includes('audit')) {
      return {
        key: 'smoke_audit',
        badge: '抽样/审计',
        tone: 'old',
        groupTitle: '抽样 / 审计口径',
        hint: '旧版勿混比',
        comparable: false,
        order: 65
      }
    }
    const normalizedKey = scheme
      .toLowerCase()
      .normalize('NFKC')
      .replace(/\s+/g, '_')
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .slice(0, 48)
    const shortLabel = scheme.replace(/…+$/, '').trim().slice(0, 18) || '其他口径'
    const key = `custom_${normalizedKey || 'other'}`
    return {
      key,
      badge: shortLabel,
      tone: 'proxy',
      groupTitle: shortLabel,
      hint: '仅组内互比',
      comparable: true,
      order: 40
    }
  }

  return {
    key: 'unlabeled',
    badge: '未标',
    tone: 'none',
    groupTitle: '未标口径',
    hint: '未标口径，请看 LB',
    comparable: false,
    order: 70
  }
}

export function groupExperimentsByCvScheme(experiments: RsiExperiment[]): CvSchemeBucket[] {
  const byKey = new Map<string, CvSchemeBucket>()
  for (const exp of experiments) {
    const cls = classifyExperimentCvScheme(exp)
    let bucket = byKey.get(cls.key)
    if (!bucket) {
      bucket = { ...cls, experiments: [] }
      byKey.set(cls.key, bucket)
    }
    bucket.experiments.push(exp)
  }
  const list = Array.from(byKey.values())
  list.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order
    if (a.experiments.length !== b.experiments.length) {
      return b.experiments.length - a.experiments.length
    }
    return a.key.localeCompare(b.key)
  })
  return list
}


export const STRATEGY_UNLABELED_KEY = '__unlabeled__'
export const DOCKER_UNRECORDED_KEY = '__unrecorded__'

export function strategyVersionRank(label: string | null | undefined): number {
  if (!label) return -1000
  const s = label.trim().toLowerCase()
  if (!s || s === STRATEGY_UNLABELED_KEY || s === '未标注') return -1000
  if (s === 'baseline') return 10
  const v10 = /^v(\d+)(?:\.(\d+))?(?:[·\-_\s]+(simple|classic))?$/i.exec(s)
  if (v10) {
    const maj = Number(v10[1])
    const min = v10[2] ? Number(v10[2]) : 0
    const sub = v10[3] === 'simple' ? 20 : v10[3] === 'classic' ? 10 : 5
    return maj * 10000 + min * 100 + sub
  }
  const sem = /^v(\d+)(?:\.(\d+))?/i.exec(s)
  if (sem) {
    return Number(sem[1]) * 10000 + (sem[2] ? Number(sem[2]) : 0) * 100
  }
  return 50
}

const BROAD_CV_COMPARE_KEYS = new Set(['10fold', 'projected'])

export function resolveExplicitDirection(
  comp?: Pick<RsiCompetition, 'direction'> | null,
  experiments?: readonly RsiExperiment[]
): 'maximize' | 'minimize' | null {
  const parse = (raw: unknown): 'maximize' | 'minimize' | null => {
    const s = String(raw || '').trim().toLowerCase()
    if (s === 'minimize' || s === 'lower') return 'minimize'
    if (s === 'maximize' || s === 'higher') return 'maximize'
    return null
  }
  const compDir = parse(comp?.direction)
  if (compDir) return compDir
  for (const exp of experiments || []) {
    const expDir = parse(exp.direction)
    if (expDir) return expDir
  }
  return null
}

function isBetterScore(candidate: number, current: number, direction: 'maximize' | 'minimize' | null): boolean {
  if (!direction) return false
  if (direction === 'minimize') {
    return candidate < current - SCORE_EPS
  }
  return candidate > current + SCORE_EPS
}

function formatVersionDeltaNumber(absDiff: number): string {
  if (!Number.isFinite(absDiff)) return '0'
  if (absDiff >= 100) return absDiff.toFixed(1).replace(/\.0$/, '')
  if (absDiff >= 10) return absDiff.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
  if (absDiff >= 1) return absDiff.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
  return absDiff.toFixed(4)
}

/**
 * Strict comparison identity for cross-version CV deltas & common-basis ranking.
 * Broad or custom buckets require an exact, non-truncated normalized cv_scheme string
 * so distinct protocols (e.g. `10-fold random` vs `10-fold temporal`) are NEVER subtracted.
 */
export function resolveCvComparisonKey(
  exp: RsiExperiment,
  cls: CvSchemeClassification = classifyExperimentCvScheme(exp)
): string | null {
  if (!cls.comparable || cls.key === 'lb_only' || cls.key === 'no_score') return null
  const rawScheme = typeof exp.cv_scheme === 'string' ? exp.cv_scheme.trim() : ''
  const isTruncatedScheme = rawScheme.endsWith('…') || rawScheme.endsWith('...')
  if (cls.key.startsWith('custom_') || BROAD_CV_COMPARE_KEYS.has(cls.key)) {
    if (!rawScheme || isTruncatedScheme) return null
    const fullNorm = rawScheme.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ')
    return `scheme:${cls.key}:${fullNorm}`
  }
  return `proto:${cls.key}`
}

function resolveEffectiveExperimentScore(
  exp: RsiExperiment
): { score: number; source: StrategyScoreSource; basis: string | null } | null {
  const hasCv = typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
  const hasPub = typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)
  const hasPriv = typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)
  if (hasCv) {
    const cls = classifyExperimentCvScheme(exp)
    const cmpKey = resolveCvComparisonKey(exp, cls)
    if (cls.comparable && cmpKey) {
      return { score: exp.cv_score as number, source: 'cv', basis: `cv:${cmpKey}` }
    }
    if (hasPub) return { score: exp.public_score as number, source: 'public_lb', basis: 'public_lb' }
    if (hasPriv) return { score: exp.private_score as number, source: 'private_lb', basis: 'private_lb' }
    return { score: exp.cv_score as number, source: 'cv_uncomp', basis: null }
  }
  if (hasPub) return { score: exp.public_score as number, source: 'public_lb', basis: 'public_lb' }
  if (hasPriv) return { score: exp.private_score as number, source: 'private_lb', basis: 'private_lb' }
  return null
}

export function summarizeCompetitionStrategyVersions(
  experiments: RsiExperiment[],
  comp?: Pick<RsiCompetition, 'direction'> | null,
  liveDockers?: LiveDockerContainer[],
  liveDockerAvailable = false
): StrategyVersionSummary[] {
  const dir = resolveExplicitDirection(comp, experiments)
  const buckets = new Map<
    string,
    {
      key: string
      label: string
      bestScore: number | null
      bestScoreSource: StrategyScoreSource | null
      bestScoreBasis: string | null
      count: number
      isLive: boolean
      scoresByBasis: Map<string, number>
    }
  >()

  const sourcePriority = (s: StrategyScoreSource | null): number => {
    if (s === 'cv') return 4
    if (s === 'public_lb') return 3
    if (s === 'private_lb') return 2
    if (s === 'cv_uncomp') return 1
    return 0
  }

  for (const exp of experiments) {
    const rawVer = typeof exp.strategy_version === 'string' ? exp.strategy_version.trim() : ''
    const key = rawVer || STRATEGY_UNLABELED_KEY
    const label = rawVer || '未标注'
    let entry = buckets.get(key)
    if (!entry) {
      entry = {
        key,
        label,
        bestScore: null,
        bestScoreSource: null,
        bestScoreBasis: null,
        count: 0,
        isLive: false,
        scoresByBasis: new Map()
      }
      buckets.set(key, entry)
    }
    entry.count += 1
    if (isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)) {
      entry.isLive = true
    }

    // Track per-basis best scores (comparable CV, public LB, private LB) separately
    if (typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)) {
      const cls = classifyExperimentCvScheme(exp)
      const cmpKey = resolveCvComparisonKey(exp, cls)
      if (cls.comparable && cmpKey) {
        const bKey = `cv:${cmpKey}`
        const cur = entry.scoresByBasis.get(bKey)
        if (cur === undefined || isBetterScore(exp.cv_score, cur, dir)) {
          entry.scoresByBasis.set(bKey, exp.cv_score)
        }
      }
    }
    if (typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) {
      const cur = entry.scoresByBasis.get('public_lb')
      if (cur === undefined || isBetterScore(exp.public_score, cur, dir)) {
        entry.scoresByBasis.set('public_lb', exp.public_score)
      }
    }
    if (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)) {
      const cur = entry.scoresByBasis.get('private_lb')
      if (cur === undefined || isBetterScore(exp.private_score, cur, dir)) {
        entry.scoresByBasis.set('private_lb', exp.private_score)
      }
    }

    const eff = resolveEffectiveExperimentScore(exp)
    if (eff) {
      const curPrio = sourcePriority(entry.bestScoreSource)
      const nextPrio = sourcePriority(eff.source)
      if (
        entry.bestScore === null ||
        nextPrio > curPrio ||
        (nextPrio === curPrio &&
          entry.bestScoreBasis === eff.basis &&
          isBetterScore(eff.score, entry.bestScore, dir))
      ) {
        entry.bestScore = eff.score
        entry.bestScoreSource = eff.source
        entry.bestScoreBasis = eff.basis
      }
    }
  }

  const list = Array.from(buckets.values())
  const hasAnyLabeled = list.some((item) => item.key !== STRATEGY_UNLABELED_KEY)
  const filtered = hasAnyLabeled ? list : list.filter((item) => item.key !== STRATEGY_UNLABELED_KEY)
  if (filtered.length === 0) return []

  filtered.sort((a, b) => {
    const ra = strategyVersionRank(a.label)
    const rb = strategyVersionRank(b.label)
    if (ra !== rb) return rb - ra
    return a.label.localeCompare(b.label)
  })

  // Common comparison basis selection:
  // Exclude cv_uncomp completely. Only highlight a winner when direction is known AND
  // every comparable version with a displayed score shares the SAME comparison basis.
  const comparableItems = filtered.filter((item) => item.bestScore !== null && item.bestScoreBasis !== null)
  const distinctBases = new Set(comparableItems.map((item) => item.bestScoreBasis as string))

  let commonBasis: string | null = null
  if (dir && comparableItems.length > 0) {
    if (distinctBases.size === 1) {
      commonBasis = Array.from(distinctBases)[0]
    } else {
      // Check if all comparable versions share a fallback common basis (e.g. public_lb or private_lb)
      for (const candidateBasis of ['public_lb', 'private_lb']) {
        if (comparableItems.every((item) => item.scoresByBasis.has(candidateBasis))) {
          commonBasis = candidateBasis
          break
        }
      }
    }
  }

  let overallBest: number | null = null
  if (dir && commonBasis) {
    for (const item of comparableItems) {
      const scoreOnBasis = item.scoresByBasis.get(commonBasis)
      if (scoreOnBasis === undefined) continue
      if (overallBest === null || isBetterScore(scoreOnBasis, overallBest, dir)) {
        overallBest = scoreOnBasis
      }
    }
  }

  return filtered.map((item) => {
    const scoreOnBasis = commonBasis ? item.scoresByBasis.get(commonBasis) : undefined
    return {
      key: item.key,
      label: item.label,
      bestScore: item.bestScore,
      bestScoreSource: item.bestScoreSource,
      bestScoreBasis: item.bestScoreBasis,
      count: item.count,
      isLive: item.isLive,
      isBest:
        dir !== null &&
        commonBasis !== null &&
        overallBest !== null &&
        scoreOnBasis !== undefined &&
        Math.abs(scoreOnBasis - overallBest) <= SCORE_EPS
    }
  })
}

export function groupExperimentsByVersion(
  experiments: RsiExperiment[],
  comp?: Pick<RsiCompetition, 'direction'> | null,
  liveDockers?: LiveDockerContainer[],
  liveDockerAvailable = false
): ExperimentVersionGroup[] {
  const dir = resolveExplicitDirection(comp, experiments)
  const byKey = new Map<
    string,
    {
      key: string
      strategyKey: string
      strategyLabel: string
      dockerKey: string
      dockerImage: string | null
      dockerShort: string | null
      experiments: RsiExperiment[]
      hasLive: boolean
      latestTimestamp: string | null
    }
  >()

  for (const exp of experiments) {
    const rawStrategy = typeof exp.strategy_version === 'string' ? exp.strategy_version.trim() : ''
    const strategyKey = rawStrategy || STRATEGY_UNLABELED_KEY
    const strategyLabel = rawStrategy || '未标注'
    const rawDockerImg = typeof exp.docker_image === 'string' ? exp.docker_image.trim() : ''
    const rawDockerShort = typeof exp.docker_short === 'string' ? exp.docker_short.trim() : ''
    // Use full docker_image as group identity to prevent collisions between different repos sharing a short tag
    const dockerKey = rawDockerImg || rawDockerShort || DOCKER_UNRECORDED_KEY
    const key = `${strategyKey}::${dockerKey}`

    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = {
        key,
        strategyKey,
        strategyLabel,
        dockerKey,
        dockerImage: rawDockerImg || null,
        dockerShort: rawDockerShort || null,
        experiments: [],
        hasLive: false,
        latestTimestamp: null
      }
      byKey.set(key, bucket)
    }
    bucket.experiments.push(exp)
    if (!bucket.dockerImage && rawDockerImg) bucket.dockerImage = rawDockerImg
    if (!bucket.dockerShort && rawDockerShort) bucket.dockerShort = rawDockerShort
    if (isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)) {
      bucket.hasLive = true
    }
    if (exp.timestamp && (!bucket.latestTimestamp || exp.timestamp > bucket.latestTimestamp)) {
      bucket.latestTimestamp = exp.timestamp
    }
  }

  // Step 1: Sort strictly in historical chronological/version order (independent of live-first display bubbling)
  const historyGroups = Array.from(byKey.values()).sort((a, b) => {
    const ta = a.latestTimestamp || ''
    const tb = b.latestTimestamp || ''
    if (ta !== tb) return tb.localeCompare(ta)
    const ra = strategyVersionRank(a.strategyLabel)
    const rb = strategyVersionRank(b.strategyLabel)
    if (ra !== rb) return rb - ra
    return a.key.localeCompare(b.key)
  })

  // Step 2: Enrich each group with best CV (preserving strict comparison identity) and best LB
  const enriched = historyGroups.map((g) => {
    const cvBuckets = groupExperimentsByCvScheme(g.experiments)
    let bestCvScore: number | null = null
    let bestCvKey: string | null = null
    let bestCvCompareKey: string | null = null
    let bestCvComparable = false

    const chosenBucket =
      cvBuckets.find(
        (b) => b.comparable && b.experiments.some((e) => typeof e.cv_score === 'number' && Number.isFinite(e.cv_score))
      ) ??
      cvBuckets.find((b) => b.experiments.some((e) => typeof e.cv_score === 'number' && Number.isFinite(e.cv_score))) ??
      null

    if (chosenBucket) {
      bestCvKey = chosenBucket.key
      bestCvComparable = chosenBucket.comparable
      const distinctCmpKeys = new Set<string>()
      let hasNullCmpKey = false
      for (const e of chosenBucket.experiments) {
        if (typeof e.cv_score === 'number' && Number.isFinite(e.cv_score)) {
          const ck = resolveCvComparisonKey(e, chosenBucket)
          if (ck) distinctCmpKeys.add(ck)
          else hasNullCmpKey = true
          if (bestCvScore === null || isBetterScore(e.cv_score, bestCvScore, dir)) {
            bestCvScore = e.cv_score
          }
        }
      }
      bestCvCompareKey = !hasNullCmpKey && distinctCmpKeys.size === 1 ? Array.from(distinctCmpKeys)[0] : null
    }

    let bestLbScore: number | null = null
    for (const e of g.experiments) {
      const lb =
        typeof e.public_score === 'number' && Number.isFinite(e.public_score)
          ? e.public_score
          : typeof e.private_score === 'number' && Number.isFinite(e.private_score)
            ? e.private_score
            : null
      if (lb !== null && (bestLbScore === null || isBetterScore(lb, bestLbScore, dir))) {
        bestLbScore = lb
      }
    }

    return {
      ...g,
      bestCvScore,
      bestCvKey,
      bestCvCompareKey,
      bestCvComparable,
      bestLbScore
    }
  })

  // Step 3: Compute deltas strictly against historical predecessor (idx + 1 in history order)
  const withDeltas: ExperimentVersionGroup[] = enriched.map((g, idx) => {
    if (idx === enriched.length - 1) {
      return {
        ...g,
        delta: { kind: 'baseline', text: '基线代际', diff: null, vsLabel: null }
      }
    }
    const prev = enriched[idx + 1]
    const vsLabel =
      prev.strategyLabel !== g.strategyLabel
        ? prev.strategyLabel
        : prev.dockerShort || prev.dockerImage || (prev.latestTimestamp ? prev.latestTimestamp.slice(5, 10) : '前批')

    if (
      !dir ||
      g.bestCvScore === null ||
      prev.bestCvScore === null ||
      !g.bestCvComparable ||
      !prev.bestCvComparable ||
      !g.bestCvCompareKey ||
      g.bestCvCompareKey !== prev.bestCvCompareKey
    ) {
      return {
        ...g,
        delta: { kind: 'incomparable', text: !dir ? '方向未知' : '口径不同', diff: null, vsLabel }
      }
    }

    const diff = g.bestCvScore - prev.bestCvScore
    if (Math.abs(diff) <= SCORE_EPS) {
      return {
        ...g,
        delta: { kind: 'tie', text: `= 持平 vs ${vsLabel}`, diff: 0, vsLabel }
      }
    }
    const fmt = formatVersionDeltaNumber(Math.abs(diff))
    if (dir === 'minimize') {
      if (diff < 0) {
        return {
          ...g,
          delta: { kind: 'better', text: `↓ -${fmt} vs ${vsLabel}`, diff, vsLabel }
        }
      }
      return {
        ...g,
        delta: { kind: 'worse', text: `↑ +${fmt} vs ${vsLabel}`, diff, vsLabel }
      }
    }
    if (diff > 0) {
      return {
        ...g,
        delta: { kind: 'better', text: `↑ +${fmt} vs ${vsLabel}`, diff, vsLabel }
      }
    }
    return {
      ...g,
      delta: { kind: 'worse', text: `↓ -${fmt} vs ${vsLabel}`, diff, vsLabel }
    }
  })

  // Step 4: Apply live-first display order while preserving relative historical order
  const liveFirst = withDeltas.filter((g) => g.hasLive)
  const nonLive = withDeltas.filter((g) => !g.hasLive)
  return [...liveFirst, ...nonLive]
}

export function filterExperiments(
  experiments: RsiExperiment[],
  filters: ExperimentFilterState,
  compBySlug: Map<string, RsiCompetition>,
  liveDockers?: LiveDockerContainer[],
  liveDockerAvailable = false
): { visible: RsiExperiment[]; hiddenEmptyCount: number; matchedBeforeEmptyHide: number } {
  const q = (filters.search || '').trim().toLowerCase()
  const matched: RsiExperiment[] = []

  for (const exp of experiments) {
    if (filters.competition && filters.competition !== 'all' && exp.competition !== filters.competition) {
      continue
    }
    const comp = compBySlug.get(exp.competition)
    const isExpired = Boolean(comp?.is_expired || comp?.competition_status === 'closed')
    if (filters.lifecycle === 'active' && isExpired) continue
    if (filters.lifecycle === 'expired' && !isExpired) continue

    if (filters.account && filters.account !== 'all') {
      if (filters.account === 'main') {
        const role = String(exp.account_role || '').toLowerCase()
        // Keep main-account submissions AND local unsubmitted runs (account_role='unknown'/empty); exclude test/other accounts.
        if (role && role !== 'main' && role !== 'unknown') continue
      } else if (exp.account !== filters.account) {
        continue
      }
    }

    const st = String(exp.status || '').toLowerCase()
    const isRunning = isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)
    const isPending = st === 'pending' || st === 'scoring' || exp.sota_verdict === 'pending'
    const hasLb =
      (typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) ||
      (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score))

    if (filters.status && filters.status !== 'all') {
      if (filters.status === 'running' && !isRunning) continue
      if (filters.status === 'pending' && !isPending) continue
      if (filters.status === 'submitted' && !hasLb && st !== 'submitted') continue
      if (filters.status === 'local' && (hasLb || isRunning || isPending || st === 'failed')) continue
      if (filters.status === 'failed' && st !== 'failed' && st !== 'error') continue
    }

    if (filters.source && filters.source !== 'all') {
      const src = String(exp.source_type || '').toLowerCase()
      const isAuto = src.includes('rsi') || src.includes('auto') || src.includes('harness') || src.includes('pipeline')
      if (filters.source === 'auto' && !isAuto) continue
      if (filters.source === 'manual' && isAuto) continue
    }

    if (filters.strategyVersion && filters.strategyVersion !== 'all') {
      const sv = typeof exp.strategy_version === 'string' ? exp.strategy_version.trim() : ''
      if (filters.strategyVersion === STRATEGY_UNLABELED_KEY) {
        if (sv) continue
      } else if (sv !== filters.strategyVersion) {
        continue
      }
    }

    if (filters.dockerImage && filters.dockerImage !== 'all') {
      const ds = typeof exp.docker_short === 'string' ? exp.docker_short.trim() : ''
      const di = typeof exp.docker_image === 'string' ? exp.docker_image.trim() : ''
      if (filters.dockerImage === DOCKER_UNRECORDED_KEY) {
        if (ds || di) continue
      } else {
        const isFullRefFilter = filters.dockerImage.includes(':') || filters.dockerImage.includes('/')
        if (isFullRefFilter) {
          if (di !== filters.dockerImage) continue
        } else if (ds !== filters.dockerImage && di !== filters.dockerImage) {
          continue
        }
      }
    }

    if (q) {
      const hay = [
        exp.competition,
        comp?.title || exp.competition_title || '',
        exp.title,
        exp.run_id || '',
        exp.cv_scheme || '',
        exp.strategy_version || '',
        exp.engine || '',
        exp.docker_image || '',
        exp.docker_short || '',
        exp.code_sha || '',
        exp.method_summary || '',
        exp.zh_summary?.headline || '',
        exp.zh_summary?.takeaway || '',
        exp.account || ''
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(q)) continue
    }

    matched.push(exp)
  }

  let hiddenEmptyCount = 0
  const visible: RsiExperiment[] = []
  for (const exp of matched) {
    const empty = isEmptyScoreExperiment(exp, liveDockers, liveDockerAvailable)
    if (empty) {
      if (filters.hideEmpty) {
        hiddenEmptyCount += 1
        continue
      }
    }
    visible.push(exp)
  }

  return {
    visible,
    hiddenEmptyCount,
    matchedBeforeEmptyHide: matched.length
  }
}
