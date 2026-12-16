export type MedalTier = 'gold' | 'silver' | 'bronze'
export type BoardKind = 'public' | 'private'
export type BoardMode = 'auto' | 'public' | 'private'
export type CompetitionPhase = 'active' | 'closed' | 'unknown'
export type TriFilter = 'all' | 'yes' | 'no'
export type PhaseFilter = 'all' | 'active' | 'closed'
export type SortKey =
  | 'official-deadline'
  | 'percent'
  | 'rank'
  | 'medal'
  | 'score'
  | 'deadline'
  | 'recent'
  | 'iterations'
export type StatusBarMode = 'summary' | 'errors-only' | 'off'
export type DefaultAccountScope = 'primary' | 'non-test' | 'all'
export type ScoreDirection = 'higher' | 'lower' | null
export type DeadlineUrgency = 'urgent' | 'soon' | 'normal' | 'closed' | 'unknown'
export type SotaStatus = 'beat' | 'tied' | 'behind' | 'unranked' | 'none'

export interface PluginSettings {
  sshHosts: string
  dbPath: string
  dashboardUrl: string
  refreshIntervalSec: number
  sshTimeoutSec: number
  statusBarMode: StatusBarMode
  dbUsername: string
  defaultAccountScope: DefaultAccountScope
  defaultAccount: string
  enableOptimizationTracking: boolean
  gpuPoolOwner: string
  gpuPoolApiUrl: string
  orcaBotName: string
  experimentLedgerPath: string
}

export type OrcaItemStatus =
  | 'in-progress'
  | 'waiting'
  | 'needs-you'
  | 'planned'
  | 'done'
  | 'canceled'
  | string

export interface GpuLeaseRecord {
  server: string
  gpuIndex: number
  gpuModel?: string
  utilPercent?: number | null
  memUsedMb?: number | null
  memTotalMb?: number | null
  tempC?: number | null
  powerW?: number | null
  taskName: string
  leaseId?: string
  ttlRemainingSec?: number | null
  createdAt?: string | null
  matchedSlug?: string | null
}

export interface OrcaItemSummary {
  number: number
  status: OrcaItemStatus
  title: string
  waitText?: string | null
  waitAt?: number | null
  activeWorkers: number
  matchedSlug?: string | null
}

export interface ExperimentLedgerEntry {
  ts: string
  status: string
  hardware?: string | null
  summary: string
  cvScore?: number | null
  baselineScore?: number | null
  matchedSlug?: string | null
}

export interface CloudScoringEntry {
  accountName: string
  submittedAt: string
}

export interface CompetitionCloudScoring {
  count: number
  items?: CloudScoringEntry[]
}

export interface RsiDockerContainer {
  containerName: string
  imageTag: string
  statusText: string
  competition: string | null
  stage?: string | null
  round?: number | string | null
}

export interface OptimizationSummarySnapshot {
  runningTaskCount: number
  needsYouTaskCount: number
  activeWorkerCount: number
  cloudScoringCount: number
  cloudScoringCompCount: number
  unboundActiveItems: OrcaItemSummary[]
  rsiDockerCount: number
  rsiDockerCompCount: number
  rsiDockerAvailable: boolean
}

export interface CompetitionGpuSummary {
  count: number
  modelSummary: string
  machineSpec: string
  avgUtilPercent: number | null
  leases: GpuLeaseRecord[]
}

export interface CompetitionOptimizationView {
  gpu: CompetitionGpuSummary | null
  items: OrcaItemSummary[]
  primaryItem: OrcaItemSummary | null
  ledger: ExperimentLedgerEntry[]
  cloudScoringCount: number
  cloudScoringItems: CloudScoringEntry[]
  rsiDockerCount: number
  rsiDockerContainers: RsiDockerContainer[]
  activeWorkers: number
  hasActiveGpu: boolean
  hasActiveRsiDocker: boolean
  hasActiveItem: boolean
  hasRunningItem: boolean
  isRunning: boolean
}

export interface OptimizationTrackingSnapshot {
  enabled: boolean
  sampledAt: number
  gpuPool: {
    ok: boolean
    error?: string | null
    sampledAt?: number | null
    ownerFilter?: string
    activeLeaseCount: number
    leases: GpuLeaseRecord[]
    unmatchedLeases: GpuLeaseRecord[]
  } | null
  orcaItems: {
    ok: boolean
    error?: string | null
    botName: string
    items: OrcaItemSummary[]
  } | null
  ledger: {
    ok: boolean
    error?: string | null
    bySlug: Record<string, ExperimentLedgerEntry[]>
  } | null
  cloudScoring?: {
    ok: boolean
    error?: string | null
    bySlug: Record<string, CompetitionCloudScoring>
  } | null
  rsiDockerAvailable?: boolean
  rsiDockerError?: string | null
  rsiDockerContainers?: RsiDockerContainer[]
  rsiDocker?: {
    available: boolean
    error?: string | null
    containers: RsiDockerContainer[]
  } | null
  summary?: OptimizationSummarySnapshot | null
}

export interface SshRoute {
  jumpHost?: string
  target: string
  display: string
}

export interface KaggleAccount {
  id: string
  name: string
  teamName: string
  isTest: boolean
  createdAt?: string | null
}

export interface CompetitionGroup {
  id: string
  name: string
  slugs: string[]
}

export interface RankRecord {
  rank: number
  total: number
  score: number | null
  rankedAt: string | null
  source: string | null
}

export interface IterationPointRaw {
  at: string
  ref?: string | null
  board?: BoardKind
  score: number
  rank?: number | null
  total?: number | null
  rankEstimated?: boolean
  collapsedCount?: number
  /** True when a historical submission exceeds the official leaderboard score (rescored/invalidated on public or unselected on private). */
  anomalous?: boolean
}

export interface AccountBoardResult {
  bestScore: number | null
  bestAt: string | null
  submissionCount: number
  rank: RankRecord | null
  medal: MedalTier | null
  unofficialMedal: MedalTier | null
  iterations?: IterationPointRaw[]
  scoredSubmissionCount?: number
}

export interface AccountCompetitionEntry {
  accountId: string
  accountName: string
  teamName: string
  isTest: boolean
  public: AccountBoardResult
  private: AccountBoardResult
  lastSyncAt: string | null
  syncError: string | null
}

export interface OpenSotaRecord {
  board: BoardKind
  score: number
  title: string
  url: string | null
  author: string | null
  source: string
  discoveredAt: string | null
  projectedRankMin: number | null
  projectedTotal: number | null
  projectedPercent: number | null
}

export interface LeaderboardLeader {
  board: BoardKind
  score: number
  displayScore: string
  capturedAt: string | null
  total: number | null
}

export interface MedalCutoffLine {
  tier: MedalTier
  rank: number
  score: number
  displayScore: string
}

export interface BoardMedalCutoffs {
  board: BoardKind
  total: number
  capturedAt: string | null
  gold: MedalCutoffLine | null
  silver: MedalCutoffLine | null
  bronze: MedalCutoffLine | null
}

/**
 * v0.8.2: compact round / leaderboard-reset metadata mirrored from kaggle_dashboard
 * (`round_label`, `leaderboard_reset_at`, `reset_note`, `reset_evidence_url`).
 * Omitted entirely on competitions without any round/reset information.
 */
export interface CompetitionRoundInfo {
  roundLabel?: string | null
  leaderboardResetAt?: string | null
  resetNote?: string | null
  resetEvidenceUrl?: string | null
}

export type DailyQuotaSource = 'official' | 'official+subs' | 'estimated'

export type DailyQuotaTone = 'full' | 'low' | 'empty'

/**
 * v0.8.3: compact per-account daily submission quota record (sparse: stored only when
 * the account has today's UTC submissions or a same-UTC-day official `account_quota_checks` row).
 */
export interface AccountDailyQuotaEntry {
  remaining: number
  used: number
  /** Included only when this account's official limit differs from the competition default limit */
  limit?: number
  source: DailyQuotaSource
  checkedAt?: string | null
}

/**
 * v0.8.3: compact sparse daily submission quota attached to active leaderboard competitions.
 * Omitted on closed, non-leaderboard, submission-disabled, or unknown-limit competitions.
 */
export interface CompetitionDailyQuota {
  limit: number
  /** Next Kaggle UTC daily reset ISO timestamp (`YYYY-MM-DDT00:00:00Z`) */
  resetAt: string
  accounts?: Record<string, AccountDailyQuotaEntry>
}

export interface ResolvedDailyQuota {
  remaining: number
  used: number
  limit: number
  source: DailyQuotaSource
  checkedAt: string | null
  resetAt: string | null
}

export interface FocusedDailyQuotaAccount {
  accountId: string | null
  accountName: string | null
}

export interface CompetitionRecord {
  slug: string
  title: string
  url: string
  metric: string | null
  direction: ScoreDirection
  deadline: string | null
  teamCount: number | null
  status: CompetitionPhase
  awardsMedals: boolean | null
  hasLeaderboard: boolean | null
  groupIds: string[]
  groupNames: string[]
  accounts: Record<string, AccountCompetitionEntry>
  openSota: {
    public: OpenSotaRecord | null
    private: OpenSotaRecord | null
  }
  leader: {
    public: LeaderboardLeader | null
    private: LeaderboardLeader | null
  }
  medalCutoffs?: {
    public: BoardMedalCutoffs | null
    private: BoardMedalCutoffs | null
  }
  lastUpdatedAt: string | null
  roundInfo?: CompetitionRoundInfo | null
  dailyQuota?: CompetitionDailyQuota | null
}

export interface KaggleBoardSnapshot {
  ok: boolean
  stale: boolean
  error: string | null
  collectedAt: number
  lastAttemptAt: number
  durationMs: number
  connectedVia: string | null
  attemptedTargets: string[]
  dashboardUrl: string
  refreshIntervalSec: number
  dbLastRefreshAt: string | null
  workspaceUser: string | null
  privateAvailable: boolean
  defaultAccountScope?: DefaultAccountScope
  defaultAccount?: string
  accounts: KaggleAccount[]
  groups: CompetitionGroup[]
  competitions: CompetitionRecord[]
  optimization?: OptimizationTrackingSnapshot | null
}

export interface FilterState {
  groupId: string
  officialMedal: TriFilter
  hasLeaderboard: TriFilter
  phase: PhaseFilter
  boardMode: BoardMode
  accountId: string
  search: string
  sortBy: SortKey
  onlyRunning?: boolean
}

export interface UiFilterState {
  accountId: string | null
  groupId: string
  officialMedal: TriFilter
  hasLeaderboard: TriFilter
  phase: PhaseFilter
  boardMode: BoardMode
  onlyRunning: boolean
  search: string
}

export interface FilteredOptimizationSummary {
  enabled: boolean
  globalActiveGpuCount: number
  globalGpuModelSummary: string | null
  globalRunningCompCount: number
  globalWaitingCompCount: number
  filteredActiveGpuCount: number
  filteredGpuModelSummary: string | null
  filteredRunningCompCount: number
  filteredWaitingCompCount: number
  runningTaskCount: number
  needsYouTaskCount: number
  activeWorkerCount: number
  cloudScoringCount: number
  cloudScoringCompCount: number
  unboundActiveCount: number
  filteredActiveWorkerCount: number
  filteredCloudScoringCount: number
  rsiDockerCount: number
  rsiDockerCompCount: number
  rsiDockerAvailable: boolean
  filteredRsiDockerCount: number
}

export interface FilteredBoardSummary {
  effectiveFilters: FilterState
  filteredCompetitions: EvaluatedCompetition[]
  matchedCount: number
  totalCount: number
  kpi: KpiSummary
  scopeShortLabel: string
  scopeFullLabel: string
  activeFilterLabels: string[]
  optimizationSummary: FilteredOptimizationSummary
}

export interface DeadlineInfo {
  iso: string | null
  timestampMs: number | null
  remainingMs: number | null
  label: string
  shortDate: string | null
  urgency: DeadlineUrgency
}

export interface SotaComparison {
  sota: OpenSotaRecord | null
  status: SotaStatus
  /** Arithmetic difference: myScore - sotaScore */
  delta: number | null
  /** Explicit alias for delta (myScore - sotaScore) */
  deltaScore: number | null
  /** Signed formatted difference text (e.g. "+0.00297" / "-0.016") */
  deltaText: string | null
  /** Direction-aligned advantage (> 0 means ahead of SOTA, < 0 means behind SOTA) */
  advantageDelta: number | null
  surpassed: boolean | null
  tied: boolean
  sotaScore: number | null
  projectedRank: number | null
  projectedTotal: number | null
  projectedPercent: number | null
  author: string | null
  title: string | null
  url: string | null
}

export interface MedalTierGap {
  tier: MedalTier
  cutoffRank: number
  cutoffScore: number
  cutoffDisplayScore: string
  achieved: boolean
  /** Arithmetic change needed to reach cutoff: cutoffScore - currentScore. */
  signedScoreDelta: number | null
  /** Direction-aligned margin: positive = ahead of cutoff, negative = behind cutoff. */
  scoreMargin: number | null
  /** currentRank - cutoffRank: positive = ranks behind, <= 0 = ranks ahead/at cutoff. */
  rankGap: number | null
}

export interface MedalGapSummary {
  official: boolean
  total: number
  currentTier: MedalTier | null
  gold: MedalTierGap | null
  silver: MedalTierGap | null
  bronze: MedalTierGap | null
  nextTarget: MedalTierGap | null
  currentLine: MedalTierGap | null
}

export interface EvaluatedIterationPoint {
  index: number
  at: string
  ref: string | null
  board: BoardKind
  score: number
  deltaScore: number | null
  improvedFromPrev: boolean | null
  rank: number | null
  total: number | null
  percent: number | null
  rankEstimated: boolean
  /** Positive means rank improved (moved toward #1, e.g. #890 -> #134 => +756). */
  deltaRank: number | null
  isNewBest: boolean
  collapsedCount: number
  anomalous: boolean
}

export interface IterationSummary {
  board: BoardKind
  totalRawScored: number
  pointCount: number
  validPointCount: number
  anomalousCount: number
  changeCount: number
  newBestCount: number
  spanDays: number | null
  first: EvaluatedIterationPoint | null
  best: EvaluatedIterationPoint | null
  latest: EvaluatedIterationPoint | null
  deltaScoreBestFromFirst: number | null
  deltaScoreLatestFromFirst: number | null
  bestImproved: boolean | null
  latestImproved: boolean | null
  deltaRankBestFromFirst: number | null
  deltaRankLatestFromFirst: number | null
  deltaPercentBestFromFirst: number | null
  sparkline: string
  points: EvaluatedIterationPoint[]
}

export interface CompetitionAccountView {
  accountId: string
  accountName: string
  teamName: string
  isTest: boolean
  activeBoard: BoardKind
  bestScore: number | null
  bestAt: string | null
  submissionCount: number
  rank: number | null
  total: number | null
  percent: number | null
  rankSource: string | null
  rankedAt: string | null
  medal: MedalTier | null
  unofficialMedal: MedalTier | null
  otherBoard: BoardKind
  otherRank: number | null
  otherTotal: number | null
  otherScore: number | null
  lastSyncAt: string | null
  iteration: IterationSummary | null
}

export interface EvaluatedCompetition {
  comp: CompetitionRecord
  activeBoard: BoardKind
  deadlineInfo: DeadlineInfo
  bestAccount: CompetitionAccountView | null
  primaryAccount: CompetitionAccountView | null
  overallBestAccount: CompetitionAccountView | null
  overallBestTiedNames: string[]
  participatingAccounts: CompetitionAccountView[]
  sotaComparison: SotaComparison
  primarySotaComparison: SotaComparison
  overallSotaComparison: SotaComparison
  medalGap: MedalGapSummary | null
  leader: LeaderboardLeader | null
  top1: boolean
  top5: boolean
  top10: boolean
  optimization?: CompetitionOptimizationView | null
}

export interface MedalCounts {
  gold: number
  silver: number
  bronze: number
  total: number
}

export interface KpiSummary {
  totalCompetitions: number
  matchedCompetitions: number
  activeCount: number
  closedCount: number
  unknownCount: number
  participatedCount: number
  rankedCount: number
  officialMedals: MedalCounts
  unofficialMedals: MedalCounts
  primaryOfficialMedals: MedalCounts
  primaryUnofficialMedals: MedalCounts
  overallOfficialMedals: MedalCounts
  overallUnofficialMedals: MedalCounts
  top1: number
  top5: number
  top10: number
  surpassedSota: number
  withSota: number
  primarySurpassedSota: number
  primaryWithSota: number
  overallSurpassedSota: number
  overallWithSota: number
}

export interface AccountSummaryRow {
  accountId: string
  accountName: string
  teamName: string
  isTest: boolean
  participated: number
  ranked: number
  officialMedals: MedalCounts
  unofficialMedals: MedalCounts
  top1: number
  top5: number
  top10: number
  bestRank: number | null
  bestTotal: number | null
  bestPercent: number | null
  bestCompTitle: string | null
  averagePercent: number | null
  surpassedSota: number
}

export interface DefaultAccountResolution {
  accountFilterId: string
  primaryAccount: KaggleAccount | null
  scope: DefaultAccountScope
  scopeLabel: string
}

export interface SotaKpiDisplay {
  beatCount: number
  comparableCount: number
  totalCount: number
  nonComparableCount: number
  primaryBeatCount: number
  primaryComparableCount: number
  overallBeatCount: number
  overallComparableCount: number
  mainText: string
  subText: string
  tooltip: string
}

export interface StatusBarSummary {
  visible: boolean
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}
