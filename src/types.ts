export type MedalTier = 'gold' | 'silver' | 'bronze'
export type BoardKind = 'public' | 'private'
export type BoardMode = 'auto' | 'public' | 'private'
export type CompetitionPhase = 'active' | 'closed' | 'unknown'
export type TriFilter = 'all' | 'yes' | 'no'
export type PhaseFilter = 'all' | 'active' | 'closed'
export type SortKey = 'percent' | 'rank' | 'medal' | 'score' | 'deadline' | 'recent'
export type StatusBarMode = 'summary' | 'errors-only' | 'off'
export type ScoreDirection = 'higher' | 'lower' | null

export interface PluginSettings {
  sshHosts: string
  dbPath: string
  dashboardUrl: string
  refreshIntervalSec: number
  sshTimeoutSec: number
  statusBarMode: StatusBarMode
  dbUsername: string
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

export interface AccountBoardResult {
  bestScore: number | null
  bestAt: string | null
  submissionCount: number
  rank: RankRecord | null
  medal: MedalTier | null
  unofficialMedal: MedalTier | null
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

export interface SotaComparison {
  sota: OpenSotaRecord
  delta: number | null
  surpassed: boolean | null
  tied: boolean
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
}

export interface EvaluatedCompetition {
  comp: CompetitionRecord
  activeBoard: BoardKind
  bestAccount: CompetitionAccountView | null
  participatingAccounts: CompetitionAccountView[]
  sotaComparison: SotaComparison | null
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

export interface StatusBarSummary {
  visible: boolean
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}
