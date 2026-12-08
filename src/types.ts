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
  overallBestAccount: CompetitionAccountView | null
  overallBestTiedNames: string[]
  participatingAccounts: CompetitionAccountView[]
  sotaComparison: SotaComparison
  medalGap: MedalGapSummary | null
  leader: LeaderboardLeader | null
  top1: boolean
  top5: boolean
  top10: boolean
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
  top1: number
  top5: number
  top10: number
  surpassedSota: number
  withSota: number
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

export interface StatusBarSummary {
  visible: boolean
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}
