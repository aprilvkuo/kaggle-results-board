import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  Input,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Table,
  Text,
  Toolbar,
  update,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type Tone
} from 'orca'
import './protocol'
import {
  compareScores,
  computeAccountSummaries,
  computeKpiSummary,
  DEFAULT_FILTERS,
  filterAndEvaluateCompetitions,
  formatPercent,
  formatRankDelta,
  formatScore,
  formatSignedDelta,
  resolveDefaultAccountFilter
} from './scoring'
import type {
  AccountSummaryRow,
  BoardMode,
  CompetitionAccountView,
  EvaluatedCompetition,
  EvaluatedIterationPoint,
  FilterState,
  IterationSummary,
  KaggleAccount,
  KaggleBoardSnapshot,
  MedalGapSummary,
  MedalTier,
  MedalTierGap,
  PhaseFilter,
  ScoreDirection,
  SortKey,
  TriFilter
} from './types'

const PAGE_STEP = 30
const SCORE_EPS = 1e-12

const snapshotAtom = atom<KaggleBoardSnapshot | null>(null)
const refreshingAtom = atom<boolean>(false)
const requestErrorAtom = atom<string | null>(null)
const expandedIterationSlugAtom = atom<string | null>(null)
const iterationOnlyNewBestAtom = atom<boolean>(false)
const expandedAccountsSlugAtom = atom<string | null>(null)
const visibleLimitAtom = atom<number>(PAGE_STEP)

const groupIdAtom = atom<string>('filter.groupId', DEFAULT_FILTERS.groupId, { persist: 'plugin' })
const officialMedalAtom = atom<TriFilter>('filter.officialMedal', DEFAULT_FILTERS.officialMedal, {
  persist: 'plugin'
})
const hasLeaderboardAtom = atom<TriFilter>(
  'filter.hasLeaderboard',
  DEFAULT_FILTERS.hasLeaderboard,
  { persist: 'plugin' }
)
const phaseAtom = atom<PhaseFilter>('filter.phase', DEFAULT_FILTERS.phase, { persist: 'plugin' })
const boardModeAtom = atom<BoardMode>('filter.boardMode', DEFAULT_FILTERS.boardMode, {
  persist: 'plugin'
})
/** `'default'` follows plugin setting `defaultAccountScope` / `defaultAccount` (primary non-test by default). */
const accountScopeAtom = atom<string>('filter.accountScope', 'default', { persist: 'plugin' })
const searchAtom = atom<string>('filter.search', DEFAULT_FILTERS.search, { persist: 'plugin' })
const sortByAtom = atom<SortKey>('filter.sortBy', DEFAULT_FILTERS.sortBy, { persist: 'plugin' })
/** Default collapsed so first screen focuses directly on primary account KPIs + competitions + iterations. */
const accountsOpenAtom = atom<boolean>('ui.accountsOverviewOpen', false, { persist: 'plugin' })

async function loadSnapshot(force = false): Promise<void> {
  if (read(refreshingAtom)) return
  set(refreshingAtom, true)
  set(requestErrorAtom, null)
  try {
    const data = await plugin.request('kaggle.snapshot', { force })
    set(snapshotAtom, data)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    set(requestErrorAtom, msg || '拉取 Kaggle 成绩快照失败')
  } finally {
    set(refreshingAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('kaggle.updated', (payload) => {
      set(snapshotAtom, payload)
      set(requestErrorAtom, null)
    })
  )
  void loadSnapshot(false)
}

function resetAllFilters(): void {
  set(groupIdAtom, DEFAULT_FILTERS.groupId)
  set(officialMedalAtom, DEFAULT_FILTERS.officialMedal)
  set(hasLeaderboardAtom, DEFAULT_FILTERS.hasLeaderboard)
  set(phaseAtom, DEFAULT_FILTERS.phase)
  set(boardModeAtom, DEFAULT_FILTERS.boardMode)
  set(accountScopeAtom, 'default')
  set(searchAtom, DEFAULT_FILTERS.search)
  set(sortByAtom, DEFAULT_FILTERS.sortBy)
  set(visibleLimitAtom, PAGE_STEP)
}

function hasActiveFilters(filters: FilterState, defaultAccountFilterId: string): boolean {
  return (
    filters.groupId !== DEFAULT_FILTERS.groupId ||
    filters.officialMedal !== DEFAULT_FILTERS.officialMedal ||
    filters.hasLeaderboard !== DEFAULT_FILTERS.hasLeaderboard ||
    filters.phase !== DEFAULT_FILTERS.phase ||
    filters.boardMode !== DEFAULT_FILTERS.boardMode ||
    filters.accountId !== defaultAccountFilterId ||
    filters.search.trim() !== '' ||
    filters.sortBy !== DEFAULT_FILTERS.sortBy
  )
}

function medalLabel(tier: MedalTier, official: boolean): string {
  const icon = tier === 'gold' ? '🥇' : tier === 'silver' ? '🥈' : '🥉'
  const text = tier === 'gold' ? '金牌' : tier === 'silver' ? '银牌' : '铜牌'
  return official ? `${icon} ${text}` : `${icon} 非官方${text}`
}

function tierShortZh(tier: MedalTier): string {
  if (tier === 'gold') return '金'
  if (tier === 'silver') return '银'
  return '铜'
}

function medalTone(tier: MedalTier, official: boolean): Tone {
  if (!official) return 'neutral'
  if (tier === 'gold') return 'warning'
  if (tier === 'silver') return 'accent'
  return 'success'
}

function formatShortDate(iso: string | null): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(0, 10)
  const d = new Date(ms)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day} ${hh}:${mm}`
}

function formatMonthDay(iso: string | null): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(5, 10)
  const d = new Date(ms)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${m}-${day}`
}

function formatMonthDayTime(iso: string | null): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso.slice(5, 16)
  const d = new Date(ms)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${m}-${day} ${hh}:${mm}`
}

function formatDeadlineBadge(deadline: string | null, status: string): string {
  if (!deadline) return status === 'closed' ? '已结束' : '进行中'
  const ms = Date.parse(deadline)
  if (!Number.isFinite(ms)) return status === 'closed' ? '已结束' : '进行中'
  const d = new Date(ms)
  const label = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return status === 'closed' ? `已结束 · ${label}` : `截止 ${label}`
}

function formatRefreshInterval(sec: number): string {
  if (sec <= 0) return '自动刷新已关闭'
  if (sec >= 60 && sec % 60 === 0) return `静默刷新 ${sec / 60}m`
  return `静默刷新 ${sec}s`
}

const ACCOUNT_DETAIL_COLUMNS: readonly TableColumn[] = [
  { key: 'account', label: '真实账号', width: 'md', minWidth: 'sm' },
  { key: 'rank', label: '排名 / 百分位', width: 'md', minWidth: 'sm' },
  { key: 'score', label: '有效分数', align: 'end', width: 'sm' },
  { key: 'iter', label: '迭代', align: 'end', width: 'xs', hideBelow: 'sm' },
  { key: 'other', label: '另一榜单', width: 'sm', hideBelow: 'md' },
  { key: 'updated', label: '更新时间', width: 'sm', hideBelow: 'md' }
]

const ITERATION_COLUMNS: readonly TableColumn[] = [
  { key: 'time', label: '时间', width: 'sm', minWidth: 'xs' },
  { key: 'score', label: '分数', align: 'end', width: 'sm' },
  { key: 'deltaScore', label: 'Δ分数', align: 'end', width: 'sm' },
  { key: 'rank', label: '排名 / 百分位', width: 'md', minWidth: 'sm' },
  { key: 'deltaRank', label: '位次', align: 'end', width: 'xs', hideBelow: 'sm' },
  { key: 'tag', label: '标识', width: 'sm' }
]

function buildAccountDetailRows(
  accounts: readonly CompetitionAccountView[],
  primaryAccountId: string | null
): TableRow[] {
  return accounts.map((acc) => {
    const medalPrefix = acc.medal
      ? acc.medal === 'gold'
        ? '🥇 '
        : acc.medal === 'silver'
          ? '🥈 '
          : '🥉 '
      : acc.unofficialMedal
        ? acc.unofficialMedal === 'gold'
          ? '○🥇 '
          : acc.unofficialMedal === 'silver'
            ? '○🥈 '
            : '○🥉 '
        : ''
    const rankStr =
      acc.rank !== null && acc.total !== null
        ? `${medalPrefix}#${acc.rank}/${acc.total} (${formatPercent(acc.percent)})`
        : acc.bestScore !== null
          ? '已提交（无排名）'
          : `${acc.submissionCount} 次提交`
    const otherStr =
      acc.otherRank !== null && acc.otherTotal !== null
        ? `${acc.otherBoard === 'private' ? 'Priv' : 'Pub'} #${acc.otherRank}/${acc.otherTotal}`
        : acc.otherScore !== null
          ? `${acc.otherBoard === 'private' ? 'Priv' : 'Pub'} ${formatScore(acc.otherScore)}`
          : '—'
    const tag =
      acc.accountId === primaryAccountId ? ' [主账号]' : acc.isTest ? ' [测试]' : ''
    const iterStr =
      acc.iteration && acc.iteration.pointCount > 1
        ? `${acc.iteration.changeCount}变/${acc.iteration.newBestCount}★`
        : `${acc.submissionCount}次`
    return {
      key: acc.accountId,
      cells: {
        account: `${acc.accountName}${tag}`,
        rank: rankStr,
        score: formatScore(acc.bestScore),
        iter: iterStr,
        other: otherStr,
        updated: formatShortDate(acc.bestAt || acc.lastSyncAt)
      }
    }
  })
}

function buildIterationTableRows(
  points: readonly EvaluatedIterationPoint[],
  firstValidIndex: number,
  lastValidIndex: number
): TableRow[] {
  return points.map((pt) => {
    const deltaScoreText = pt.anomalous
      ? '—'
      : pt.index === firstValidIndex
        ? '起始'
        : pt.deltaScore !== null
          ? Math.abs(pt.deltaScore) <= SCORE_EPS
            ? '0'
            : `${formatSignedDelta(pt.deltaScore)}${pt.improvedFromPrev === true ? ' ↑' : pt.improvedFromPrev === false ? ' ↓' : ''}`
          : '—'

    const estPrefix = pt.rankEstimated ? '~' : ''
    const rankText = pt.anomalous
      ? '未计入榜单'
      : pt.rank !== null && pt.total !== null
        ? `${estPrefix}#${pt.rank}/${pt.total} (${formatPercent(pt.percent)})`
        : '—'

    const deltaRankText =
      pt.anomalous || pt.index === firstValidIndex ? '—' : formatRankDelta(pt.deltaRank)

    const tags: string[] = []
    if (pt.anomalous) {
      tags.push(pt.board === 'private' ? '未入选私榜' : '非有效榜分')
    } else {
      if (pt.isNewBest) tags.push('★ 新高')
      if (pt.index === firstValidIndex) tags.push('起始')
      if (pt.index === lastValidIndex && lastValidIndex !== firstValidIndex) tags.push('最新')
    }
    tags.push(pt.board === 'private' ? 'Priv' : 'Pub')
    if (pt.collapsedCount > 0) tags.push(`×${pt.collapsedCount + 1}`)

    return {
      key: `${pt.index}-${pt.at}-${pt.ref || ''}`,
      cells: {
        time: formatMonthDayTime(pt.at),
        score: formatScore(pt.score),
        deltaScore: deltaScoreText,
        rank: rankText,
        deltaRank: deltaRankText,
        tag: tags.join(' · ')
      }
    }
  })
}

function formatTierGapDistance(gap: MedalTierGap): string {
  const parts: string[] = []
  if (gap.signedScoreDelta !== null) {
    parts.push(
      Math.abs(gap.signedScoreDelta) <= SCORE_EPS ? '0分' : formatSignedDelta(gap.signedScoreDelta)
    )
  }
  if (gap.rankGap !== null && gap.rankGap > 0) {
    parts.push(`${gap.rankGap}名`)
  }
  return parts.length > 0 ? parts.join(' / ') : '已达标'
}

function formatTierLeadMargin(gap: MedalTierGap, direction: ScoreDirection): string {
  const parts: string[] = []
  if (gap.scoreMargin !== null && Math.abs(gap.scoreMargin) > SCORE_EPS) {
    const absStr = formatScore(Math.abs(gap.scoreMargin))
    parts.push(direction === 'lower' ? `优 ${absStr}` : `+${absStr}`)
  }
  if (gap.rankGap !== null && gap.rankGap <= 0) {
    parts.push(`领先${Math.abs(gap.rankGap)}名`)
  }
  return parts.length > 0 ? parts.join(' / ') : '压线'
}

function renderMedalCutoffStrip(
  compHasLeaderboard: boolean | null,
  medalGap: MedalGapSummary | null,
  direction: ScoreDirection
) {
  if (compHasLeaderboard === false || !medalGap) return null

  const lineParts: string[] = []
  if (medalGap.gold) lineParts.push(`🥇#${medalGap.gold.cutoffRank}(${medalGap.gold.cutoffDisplayScore})`)
  if (medalGap.silver)
    lineParts.push(`🥈#${medalGap.silver.cutoffRank}(${medalGap.silver.cutoffDisplayScore})`)
  if (medalGap.bronze)
    lineParts.push(`🥉#${medalGap.bronze.cutoffRank}(${medalGap.bronze.cutoffDisplayScore})`)
  if (lineParts.length === 0) return null

  const linePrefix = medalGap.official ? '奖牌线' : '等值牌线'

  let gapText: string | null = null
  let gapTone: Tone = 'neutral'
  if (medalGap.currentTier === 'gold' && medalGap.currentLine) {
    gapText = `已在金区 (${formatTierLeadMargin(medalGap.currentLine, direction)})`
    gapTone = 'success'
  } else if (medalGap.currentTier && medalGap.nextTarget) {
    const curZh = tierShortZh(medalGap.currentTier)
    const nextZh = tierShortZh(medalGap.nextTarget.tier)
    const bufferPart =
      medalGap.currentLine &&
      medalGap.currentLine.rankGap !== null &&
      medalGap.currentLine.rankGap <= 0
        ? ` · 稳${curZh}线${Math.abs(medalGap.currentLine.rankGap)}名`
        : ''
    gapText = `距${nextZh} ${formatTierGapDistance(medalGap.nextTarget)}${bufferPart}`
    gapTone = 'accent'
  } else if (medalGap.nextTarget) {
    const nextZh = tierShortZh(medalGap.nextTarget.tier)
    const goldExtra =
      medalGap.nextTarget.tier !== 'gold' &&
      medalGap.gold &&
      medalGap.gold.signedScoreDelta !== null
        ? ` · 距金 ${formatSignedDelta(medalGap.gold.signedScoreDelta)}`
        : ''
    gapText = `距${nextZh} ${formatTierGapDistance(medalGap.nextTarget)}${goldExtra}`
    gapTone = 'warning'
  }

  return (
    <Row gap="xs" align="center" wrap>
      <Text size="xs" muted>
        {`${linePrefix} ${lineParts.join(' ')}`}
      </Text>
      {gapText ? <Badge tone={gapTone}>{gapText}</Badge> : null}
    </Row>
  )
}

function renderOverallBestComparison(
  singleAccountMode: boolean,
  bestAccount: CompetitionAccountView | null,
  overallBest: CompetitionAccountView | null,
  overallBestTiedNames: readonly string[],
  direction: ScoreDirection
) {
  if (!singleAccountMode || !overallBest) return null

  const isSameAsOverall =
    bestAccount !== null &&
    (bestAccount.accountId === overallBest.accountId ||
      (direction !== null &&
        bestAccount.bestScore !== null &&
        overallBest.bestScore !== null &&
        compareScores(bestAccount.bestScore, overallBest.bestScore, direction) === 0))

  if (isSameAsOverall && bestAccount) {
    const otherTied = [
      ...(overallBest.accountId !== bestAccount.accountId ? [overallBest.accountName] : []),
      ...overallBestTiedNames.filter((n) => n !== bestAccount.accountName)
    ]
    const tiedSuffix = otherTied.length > 0 ? `（与 ${otherTied.join('、')} 同分并列）` : ''
    return (
      <Row gap="xs" align="center" wrap>
        <Text size="xs" tone="success" weight="medium">
          {`✓ 当前已是全账号最好${tiedSuffix}`}
        </Text>
      </Row>
    )
  }

  const obRankStr =
    overallBest.rank !== null && overallBest.total !== null
      ? `#${overallBest.rank}/${overallBest.total}, Top ${formatPercent(overallBest.percent)}`
      : '已提交'
  const obScoreStr = overallBest.bestScore !== null ? formatScore(overallBest.bestScore) : '—'

  let leadPart = ''
  if (
    bestAccount &&
    bestAccount.bestScore !== null &&
    overallBest.bestScore !== null &&
    direction !== null
  ) {
    const diff = overallBest.bestScore - bestAccount.bestScore
    if (Math.abs(diff) > SCORE_EPS) {
      leadPart = ` · 领先当前 ${formatSignedDelta(diff)}`
    }
  }

  const testTag = overallBest.isTest ? ' [测试]' : ''
  return (
    <Row gap="xs" align="center" wrap>
      <Badge tone="accent">全账号最好</Badge>
      <Text size="xs" weight="medium">
        {`${overallBest.accountName}${testTag} · ${obScoreStr} (${obRankStr})${leadPart}`}
      </Text>
    </Row>
  )
}

function renderIterationFrontStrip(
  compHasLeaderboard: boolean | null,
  iteration: IterationSummary | null,
  direction: ScoreDirection
) {
  if (compHasLeaderboard === false) {
    return (
      <Box background="muted" radius="sm" padding="xs" gap="none">
        <Text size="xs" muted>
          无 LB 论文赛 · 暂无分数迭代
        </Text>
      </Box>
    )
  }

  if (!iteration || !iteration.first) {
    return (
      <Box background="muted" radius="sm" padding="xs" gap="none">
        <Text size="xs" muted>
          暂无分数迭代记录
        </Text>
      </Box>
    )
  }

  if (iteration.validPointCount <= 1 && iteration.pointCount === 1) {
    return (
      <Box background="muted" radius="sm" padding="xs" gap="none">
        <Row gap="xs" align="center" wrap>
          <Code>{iteration.sparkline}</Code>
          <Text size="xs" muted>
            仅 1 条记录（{formatMonthDay(iteration.first.at)} · 分数{' '}
            {formatScore(iteration.first.score)}）
          </Text>
        </Row>
      </Box>
    )
  }

  const first = iteration.first
  const best = iteration.best ?? first
  const latest = iteration.latest ?? best
  const deltaBest = iteration.deltaScoreBestFromFirst
  const improvedArrow =
    iteration.bestImproved === true
      ? '↑'
      : iteration.bestImproved === false
        ? '↓'
        : direction === 'lower' && deltaBest !== null && deltaBest < -SCORE_EPS
          ? '↑'
          : ''
  const scoreTone: Tone =
    iteration.bestImproved === true
      ? 'success'
      : iteration.bestImproved === false
        ? 'danger'
        : 'neutral'

  const deltaScorePart =
    deltaBest !== null && Math.abs(deltaBest) > SCORE_EPS
      ? ` (${formatSignedDelta(deltaBest)}${improvedArrow ? ` ${improvedArrow}` : ''})`
      : ' (持平)'

  const latestDiffersFromBest = Math.abs(latest.score - best.score) > SCORE_EPS

  const firstRankStr =
    first.rank !== null ? `${first.rankEstimated ? '~' : ''}#${first.rank}` : null
  const bestRankStr = best.rank !== null ? `${best.rankEstimated ? '~' : ''}#${best.rank}` : null
  const rankPart =
    firstRankStr && bestRankStr
      ? `${firstRankStr} → ${bestRankStr} (${formatRankDelta(iteration.deltaRankBestFromFirst)})`
      : null

  const dateSpan = `${formatMonthDay(first.at)} → ${formatMonthDay(latest.at)}`
  const newBestPart = iteration.newBestCount > 0 ? ` · ${iteration.newBestCount} ★新高` : ''
  const anomalyNote =
    iteration.anomalousCount > 0 ? ` · 含${iteration.anomalousCount}条非榜分` : ''

  return (
    <Box background="muted" radius="sm" padding="xs" gap="none">
      <Row gap="xs" align="center" wrap>
        <Code>{iteration.sparkline}</Code>
        <Text size="xs" weight="medium" tone={scoreTone}>
          {`${formatScore(first.score)} → ${formatScore(best.score)}${deltaScorePart}`}
        </Text>
        {latestDiffersFromBest ? (
          <Text size="xs" muted>
            {`· 最新 ${formatScore(latest.score)}`}
          </Text>
        ) : null}
        {rankPart ? (
          <Text size="xs" muted>
            {`· ${rankPart}`}
          </Text>
        ) : null}
        <Text size="xs" muted>
          {`· ${iteration.changeCount} 次变化${newBestPart} · ${dateSpan}${anomalyNote}`}
        </Text>
      </Row>
    </Box>
  )
}

function renderAccountRow(
  row: AccountSummaryRow,
  selectedAccountId: string,
  primaryAccountId: string | null
) {
  const isSelected = selectedAccountId === row.accountId
  const isPrimary = primaryAccountId === row.accountId
  const bestText =
    row.bestRank !== null && row.bestTotal !== null
      ? `#${row.bestRank}/${row.bestTotal} (${formatPercent(row.bestPercent)})`
      : row.participated > 0
        ? '暂无排名'
        : '未参赛'

  return (
    <Box
      key={row.accountId}
      border={isSelected ? 'accent' : true}
      radius="sm"
      background={isSelected ? 'accent' : 'card'}
      padding="xs"
      gap="xs"
    >
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold" size="sm">
            {row.accountName}
          </Text>
          {isPrimary ? <Badge tone="accent">主账号</Badge> : null}
          {row.isTest ? <Badge tone="neutral">测试</Badge> : null}
          <Badge tone="neutral">{row.participated} 场</Badge>
          {row.officialMedals.total > 0 ? (
            <Badge tone="warning">
              {`🥇${row.officialMedals.gold} 🥈${row.officialMedals.silver} 🥉${row.officialMedals.bronze}`}
            </Badge>
          ) : row.unofficialMedals.total > 0 ? (
            <Badge tone="neutral">
              非官 🥇{row.unofficialMedals.gold} 🥈{row.unofficialMedals.silver} 🥉
              {row.unofficialMedals.bronze}
            </Badge>
          ) : null}
        </Row>
        <Button
          size="xs"
          variant={isSelected ? 'solid' : 'outline'}
          tone={isSelected ? 'accent' : 'neutral'}
          onPress={() => {
            set(accountScopeAtom, isSelected ? 'all' : row.accountId)
            set(visibleLimitAtom, PAGE_STEP)
          }}
        >
          {isSelected ? '已聚焦' : '切换至此账号'}
        </Button>
      </Row>
      <Row gap="sm" align="center" wrap>
        <Text size="xs" muted>
          最佳：{bestText}
        </Text>
        <Text size="xs" muted>
          Top1/5/10%：{row.top1} / {row.top5} / {row.top10}
        </Text>
        {row.averagePercent !== null ? (
          <Text size="xs" muted>
            均百分位：{formatPercent(row.averagePercent)}
          </Text>
        ) : null}
        {row.surpassedSota > 0 ? (
          <Text size="xs" tone="success">
            超 SOTA {row.surpassedSota} 场
          </Text>
        ) : null}
      </Row>
    </Box>
  )
}

function renderCompetitionCard(
  item: EvaluatedCompetition,
  expandedIterSlug: string | null,
  iterationOnlyNewBest: boolean,
  expandedAccountsSlug: string | null,
  singleAccountMode: boolean,
  primaryAccountId: string | null
) {
  const {
    comp,
    activeBoard,
    bestAccount,
    overallBestAccount,
    overallBestTiedNames,
    participatingAccounts,
    sotaComparison,
    medalGap,
    leader
  } = item
  const isIterExpanded = expandedIterSlug === comp.slug
  const isAccountsExpanded = expandedAccountsSlug === comp.slug
  const boardBadgeText = activeBoard === 'private' ? 'Private LB' : 'Public LB'
  const boardBadgeTone: Tone = activeBoard === 'private' ? 'accent' : 'neutral'
  const iteration = bestAccount?.iteration ?? null

  let sotaSummaryText: string | null = null
  let sotaTone: Tone = 'neutral'
  if (sotaComparison) {
    const s = sotaComparison.sota
    const sotaScoreStr = formatScore(s.score)
    const projStr =
      s.projectedPercent !== null ? ` (~${formatPercent(s.projectedPercent)})` : ''
    if (sotaComparison.tied) {
      sotaSummaryText = `持平开源 SOTA ${sotaScoreStr}${projStr}`
      sotaTone = 'accent'
    } else if (sotaComparison.surpassed === true) {
      sotaSummaryText = `超 SOTA ${formatSignedDelta(sotaComparison.delta)} (开源 ${sotaScoreStr}${projStr})`
      sotaTone = 'success'
    } else if (sotaComparison.surpassed === false) {
      sotaSummaryText = `距 SOTA ${formatSignedDelta(sotaComparison.delta)} (开源 ${sotaScoreStr}${projStr})`
      sotaTone = 'warning'
    } else {
      sotaSummaryText = `开源 SOTA ${sotaScoreStr}${projStr}`
      sotaTone = 'neutral'
    }
  }

  const firstValidIndex = iteration?.first?.index ?? 0
  const lastValidIndex = iteration?.latest?.index ?? 0
  const ladderPoints = iteration
    ? iteration.points.filter((pt) => !pt.anomalous && (pt.index === firstValidIndex || pt.isNewBest))
    : []
  const shownIterPoints =
    iteration && iterationOnlyNewBest ? ladderPoints : iteration ? iteration.points : []
  const hasEstimatedRanks = shownIterPoints.some((pt) => pt.rankEstimated)
  const hasAnomalousPoints = shownIterPoints.some((pt) => pt.anomalous)

  return (
    <Box key={comp.slug} border radius="md" background="card" padding="sm" gap="xs">
      <Row justify="between" align="start" wrap gap="xs">
        <Stack gap="none">
          <Text weight="semibold" size="sm">
            {comp.title}
          </Text>
          <Text size="xs" muted>
            {comp.slug}
            {comp.metric ? ` · ${comp.metric}` : ''}
            {comp.direction === 'higher' ? ' (↑)' : comp.direction === 'lower' ? ' (↓)' : ''}
          </Text>
        </Stack>
        <Row gap="xs" wrap>
          <Badge tone={comp.status === 'active' ? 'success' : 'neutral'}>
            {formatDeadlineBadge(comp.deadline, comp.status)}
          </Badge>
          {comp.awardsMedals === true ? (
            <Badge tone="warning">官方有牌</Badge>
          ) : comp.awardsMedals === false ? (
            <Badge tone="neutral">非官方牌</Badge>
          ) : null}
          {comp.hasLeaderboard === false ? <Badge tone="danger">无LB/论文赛</Badge> : null}
          {comp.groupNames.map((gName) => (
            <Badge key={gName} tone="accent">
              {gName}
            </Badge>
          ))}
        </Row>
      </Row>

      {/* Focused Account Headline Result */}
      <Row gap="xs" align="center" wrap>
        <Badge tone={boardBadgeTone}>{boardBadgeText}</Badge>
        {bestAccount?.medal ? (
          <Badge tone={medalTone(bestAccount.medal, true)}>
            {medalLabel(bestAccount.medal, true)}
          </Badge>
        ) : bestAccount?.unofficialMedal ? (
          <Badge tone={medalTone(bestAccount.unofficialMedal, false)}>
            {medalLabel(bestAccount.unofficialMedal, false)}
          </Badge>
        ) : null}

        {bestAccount ? (
          bestAccount.rank !== null && bestAccount.total !== null ? (
            <Text size="sm" weight="semibold">
              #{bestAccount.rank} / {bestAccount.total} · Top {formatPercent(bestAccount.percent)}
            </Text>
          ) : (
            <Text size="sm" weight="medium">
              暂无官方排名
            </Text>
          )
        ) : (
          <Text size="xs" muted>
            当前筛选账号尚无成绩记录
          </Text>
        )}

        {bestAccount?.bestScore !== null && bestAccount?.bestScore !== undefined ? (
          <Text size="xs" muted>
            分数 {formatScore(bestAccount.bestScore)}
          </Text>
        ) : null}

        {bestAccount ? (
          <Row gap="xs" align="center">
            <Text size="xs" tone="accent" weight="medium">
              {singleAccountMode
                ? `账号：${bestAccount.accountName}`
                : `最佳账号：${bestAccount.accountName}`}
            </Text>
            {bestAccount.isTest ? <Badge tone="neutral">测试</Badge> : null}
          </Row>
        ) : null}
      </Row>

      {/* Single-Account Focus: All-Accounts Best Comparison */}
      {renderOverallBestComparison(
        singleAccountMode,
        bestAccount,
        overallBestAccount,
        overallBestTiedNames,
        comp.direction
      )}

      {/* Gold / Silver / Bronze Medal Cutoffs & Current Distance */}
      {renderMedalCutoffStrip(comp.hasLeaderboard, medalGap, comp.direction)}

      {/* Time-Series Iteration Summary Strip on Card Front */}
      {renderIterationFrontStrip(comp.hasLeaderboard, iteration, comp.direction)}

      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          {sotaSummaryText ? <Badge tone={sotaTone}>{sotaSummaryText}</Badge> : null}
          {leader ? (
            <Text size="xs" muted>
              榜一 #1: {leader.displayScore}
            </Text>
          ) : null}
        </Row>
        <Row gap="xs" align="center" wrap>
          {iteration && iteration.pointCount > 0 ? (
            <Button
              size="xs"
              variant={isIterExpanded ? 'solid' : 'ghost'}
              tone={isIterExpanded ? 'accent' : 'neutral'}
              icon={isIterExpanded ? 'collapse' : 'activity'}
              onPress={() => {
                set(expandedIterationSlugAtom, isIterExpanded ? null : comp.slug)
                if (!isIterExpanded) set(iterationOnlyNewBestAtom, false)
              }}
            >
              {isIterExpanded
                ? '收起轨迹'
                : `时间迭代轨迹 (${iteration.pointCount})`}
            </Button>
          ) : null}
          {participatingAccounts.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              icon={isAccountsExpanded ? 'collapse' : 'expand'}
              onPress={() =>
                set(expandedAccountsSlugAtom, isAccountsExpanded ? null : comp.slug)
              }
            >
              {isAccountsExpanded
                ? '收起对比'
                : `全部账号对比 (${participatingAccounts.length})`}
            </Button>
          ) : null}
          {sotaComparison?.sota.url ? (
            <Link href={sotaComparison.sota.url}>开源 SOTA</Link>
          ) : null}
          <Link href={comp.url}>Kaggle 比赛页</Link>
        </Row>
      </Row>

      {/* Expandable Drawer 1: Time-Series Iteration Trajectory */}
      {isIterExpanded && iteration && bestAccount ? (
        <Box background="muted" radius="sm" padding="xs" gap="xs">
          <Row justify="between" align="center" wrap gap="xs">
            <Text size="xs" weight="semibold">
              {`时间迭代轨迹（${bestAccount.accountName} · ${boardBadgeText} · 共 ${iteration.totalRawScored} 次计分提交）`}
            </Text>
            <Row gap="xs" align="center">
              <Button
                size="xs"
                variant={!iterationOnlyNewBest ? 'solid' : 'outline'}
                tone={!iterationOnlyNewBest ? 'accent' : 'neutral'}
                onPress={() => set(iterationOnlyNewBestAtom, false)}
              >
                {`全部节点 (${iteration.pointCount})`}
              </Button>
              <Button
                size="xs"
                variant={iterationOnlyNewBest ? 'solid' : 'outline'}
                tone={iterationOnlyNewBest ? 'accent' : 'neutral'}
                onPress={() => set(iterationOnlyNewBestAtom, true)}
              >
                {`仅看新高递进 ★ (${ladderPoints.length})`}
              </Button>
            </Row>
          </Row>
          <Table
            label={`${comp.title} 时间迭代轨迹`}
            columns={ITERATION_COLUMNS}
            rows={buildIterationTableRows(shownIterPoints, firstValidIndex, lastValidIndex)}
            maxHeight="sm"
          />
          {hasEstimatedRanks || hasAnomalousPoints ? (
            <Text size="xs" muted>
              {[
                hasEstimatedRanks
                  ? '带 ~ 的历史排名按完整排行榜快照估算，正式排名以 Kaggle 官方榜单为准'
                  : null,
                hasAnomalousPoints
                  ? '标为「非有效榜分 / 未入选私榜」的历史提交超出当前有效榜单分，不计入有效新高与奖牌距离'
                  : null
              ]
                .filter(Boolean)
                .join('；')}
              。
            </Text>
          ) : null}
        </Box>
      ) : null}

      {/* Expandable Drawer 2: Multi-Account Comparison */}
      {isAccountsExpanded && participatingAccounts.length > 0 ? (
        <Box background="muted" radius="sm" padding="xs" gap="xs">
          <Text size="xs" weight="medium">
            全部参赛账号对比（当前视图：{boardBadgeText}）
          </Text>
          <Table
            label={`${comp.title} 全部账号对比`}
            columns={ACCOUNT_DETAIL_COLUMNS}
            rows={buildAccountDetailRows(participatingAccounts, primaryAccountId)}
            maxHeight="sm"
          />
        </Box>
      ) : null}
    </Box>
  )
}

function describeActivePerspective(
  effectiveAccountId: string,
  accounts: readonly KaggleAccount[],
  primaryAccount: KaggleAccount | null
): { label: string; tone: Tone; singleAccountMode: boolean } {
  if (effectiveAccountId === 'all') {
    return { label: '当前视角：全部账号', tone: 'neutral', singleAccountMode: false }
  }
  if (effectiveAccountId === 'non-test') {
    return { label: '当前视角：全部非测试账号', tone: 'neutral', singleAccountMode: false }
  }
  const found = accounts.find((a) => a.id === effectiveAccountId)
  if (found && primaryAccount && found.id === primaryAccount.id) {
    return {
      label: `当前视角：主账号 ${found.name}`,
      tone: 'accent',
      singleAccountMode: true
    }
  }
  if (found) {
    return {
      label: `当前视角：账号 ${found.name}${found.isTest ? ' [测试]' : ''}`,
      tone: 'accent',
      singleAccountMode: true
    }
  }
  return { label: '当前视角：全部账号', tone: 'neutral', singleAccountMode: false }
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const refreshing = read(refreshingAtom)
  const requestError = read(requestErrorAtom)
  const expandedIterSlug = read(expandedIterationSlugAtom)
  const iterationOnlyNewBest = read(iterationOnlyNewBestAtom)
  const expandedAccountsSlug = read(expandedAccountsSlugAtom)
  const visibleLimit = read(visibleLimitAtom)
  const accountsOpen = read(accountsOpenAtom)

  const rawFilters = {
    groupId: read(groupIdAtom),
    officialMedal: read(officialMedalAtom),
    hasLeaderboard: read(hasLeaderboardAtom),
    phase: read(phaseAtom),
    boardMode: read(boardModeAtom),
    accountScope: read(accountScopeAtom),
    search: read(searchAtom),
    sortBy: read(sortByAtom)
  }

  if (!snapshot && !requestError) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>Kaggle 成绩看板</Heading>
          <Spinner label="正在通过 SSH 只读同步 Kaggle 成绩…" />
        </Row>
        <Text size="xs" muted>
          正在只读查询远端 dashboard.db（mode=ro + PRAGMA query_only=ON），请稍候…
        </Text>
      </Stack>
    )
  }

  const dashboardUrl = snapshot?.dashboardUrl || 'https://kaggle.egguo.com'
  const groups = snapshot?.groups ?? []
  const accounts = snapshot?.accounts ?? []
  const competitions = snapshot?.competitions ?? []

  const defaultResolution = resolveDefaultAccountFilter({
    accounts,
    competitions,
    defaultAccountScope: snapshot?.defaultAccountScope ?? 'primary',
    defaultAccount: snapshot?.defaultAccount ?? ''
  })
  const primaryAccount = defaultResolution.primaryAccount
  const primaryAccountId = primaryAccount?.id ?? null

  const validGroupId =
    rawFilters.groupId === 'all' || groups.some((g) => g.id === rawFilters.groupId)
      ? rawFilters.groupId
      : 'all'

  let validAccountId: string
  if (rawFilters.accountScope === 'default') {
    validAccountId = defaultResolution.accountFilterId
  } else if (rawFilters.accountScope === 'all') {
    validAccountId = 'all'
  } else if (rawFilters.accountScope === 'non-test') {
    validAccountId = accounts.some((a) => !a.isTest) ? 'non-test' : 'all'
  } else if (accounts.some((a) => a.id === rawFilters.accountScope)) {
    validAccountId = rawFilters.accountScope
  } else {
    validAccountId = defaultResolution.accountFilterId
  }

  const effectiveFilters: FilterState = {
    groupId: validGroupId,
    officialMedal: rawFilters.officialMedal,
    hasLeaderboard: rawFilters.hasLeaderboard,
    phase: rawFilters.phase,
    boardMode: rawFilters.boardMode,
    accountId: validAccountId,
    search: rawFilters.search,
    sortBy: rawFilters.sortBy
  }

  const perspective = describeActivePerspective(validAccountId, accounts, primaryAccount)
  const isViewingPrimary = Boolean(primaryAccountId && validAccountId === primaryAccountId)

  const evaluated = filterAndEvaluateCompetitions(competitions, effectiveFilters)
  const kpi = computeKpiSummary(evaluated, competitions.length)
  const accountSummaries = computeAccountSummaries(competitions, accounts, effectiveFilters)

  const groupOptions = [
    { value: 'all', label: `全部比赛组 (${competitions.length})` },
    ...groups.map((g) => ({ value: g.id, label: `${g.name} (${g.slugs.length})` }))
  ]

  const nonTestCount = accounts.filter((a) => !a.isTest).length
  const hasTestAccounts = accounts.some((a) => a.isTest)
  const accountOptions = [
    { value: 'all', label: `全部真实账号 (${accounts.length})` },
    ...(nonTestCount > 0 && hasTestAccounts
      ? [{ value: 'non-test', label: `仅非测试账号 (${nonTestCount})` }]
      : []),
    ...accounts.map((a) => ({
      value: a.id,
      label:
        a.id === primaryAccountId
          ? `${a.name} [主账号]`
          : a.isTest
            ? `${a.name} [测试]`
            : a.name
    }))
  ]

  const quick4pdGroup = groups.find((g) => /4pd/i.test(g.name)) ?? groups[0] ?? null
  const visibleItems = evaluated.slice(0, visibleLimit)
  const remainingCount = Math.max(0, evaluated.length - visibleItems.length)
  const activeError = requestError || snapshot?.error || null
  const isStale = Boolean(snapshot?.stale)
  const filterDirty = hasActiveFilters(effectiveFilters, defaultResolution.accountFilterId)

  return (
    <Stack gap="sm">
      {/* Header + Toolbar */}
      <Row justify="between" align="center" wrap gap="xs">
        <Stack gap="none">
          <Row gap="xs" align="center" wrap>
            <Heading level={2}>Kaggle 成绩看板</Heading>
            {snapshot?.connectedVia ? (
              <Badge tone={isStale ? 'warning' : 'success'}>
                {isStale
                  ? `缓存降级 · ${snapshot.connectedVia}`
                  : `SSH · ${snapshot.connectedVia}`}
              </Badge>
            ) : snapshot && !snapshot.ok ? (
              <Badge tone="danger">离线</Badge>
            ) : null}
          </Row>
          <Row gap="xs" align="center" wrap>
            {snapshot?.collectedAt ? (
              <Text size="xs" muted>
                同步于 <RelativeTime at={snapshot.collectedAt} format="short" muted />
              </Text>
            ) : null}
            <Text size="xs" muted>
              · {formatRefreshInterval(snapshot?.refreshIntervalSec ?? 300)}
            </Text>
            {snapshot?.dbLastRefreshAt ? (
              <Text size="xs" muted>
                · DB {formatShortDate(snapshot.dbLastRefreshAt)}
              </Text>
            ) : null}
          </Row>
        </Stack>

        <Toolbar label="看板操作" gap="xs">
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={refreshing}
            onPress={() => void loadSnapshot(true)}
          >
            {refreshing ? '刷新中…' : '手动刷新'}
          </Button>
          <Link href={dashboardUrl}>kaggle.egguo.com</Link>
        </Toolbar>
      </Row>

      {/* Active Account Perspective Banner */}
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={perspective.tone}>{perspective.label}</Badge>
          <Text size="xs" muted>
            {`命中 ${kpi.matchedCompetitions} 场 · 已排名 ${kpi.rankedCount} 场`}
          </Text>
        </Row>
        {primaryAccount ? (
          <Row gap="xs" align="center">
            {isViewingPrimary ? (
              <Button
                size="xs"
                variant="outline"
                onPress={() => {
                  set(accountScopeAtom, 'all')
                  set(visibleLimitAtom, PAGE_STEP)
                }}
              >
                切换全部账号
              </Button>
            ) : (
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                onPress={() => {
                  set(accountScopeAtom, primaryAccount.id)
                  set(visibleLimitAtom, PAGE_STEP)
                }}
              >
                {`仅看主账号 (${primaryAccount.name})`}
              </Button>
            )}
          </Row>
        ) : null}
      </Row>

      {/* Error / Stale degraded callout */}
      {activeError ? (
        <Callout
          tone={isStale ? 'warning' : 'danger'}
          title={isStale ? 'SSH 同步失败，已保留上次有效缓存视图' : '远端只读同步失败'}
          icon={isStale ? 'warning' : 'error'}
        >
          <Stack gap="xs">
            <Text size="xs">{activeError}</Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="outline"
                icon="refresh"
                disabled={refreshing}
                onPress={() => void loadSnapshot(true)}
              >
                重试连接
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {/* Top KPI Cards (scoped to active account perspective) */}
      <Grid columns={3} gap="xs">
        <Box border radius="md" background="card" padding="sm" gap="none">
          <Text size="xs" muted>
            官方奖牌 (金/银/铜)
          </Text>
          <Text size="md" weight="semibold">
            {`🥇${kpi.officialMedals.gold} 🥈${kpi.officialMedals.silver} 🥉${kpi.officialMedals.bronze}`}
          </Text>
          <Text size="xs" muted>
            {kpi.unofficialMedals.total > 0
              ? `非官方等值 ${kpi.unofficialMedals.total} 枚`
              : `官方总计 ${kpi.officialMedals.total} 枚`}
          </Text>
        </Box>

        <Box border radius="md" background="card" padding="sm" gap="none">
          <Text size="xs" muted>
            Top 百分位分布
          </Text>
          <Text size="md" weight="semibold">
            {`1%: ${kpi.top1} · 5%: ${kpi.top5} · 10%: ${kpi.top10}`}
          </Text>
          <Text size="xs" muted>
            已排名 {kpi.rankedCount} 场
            {kpi.withSota > 0 ? ` · 超SOTA ${kpi.surpassedSota}/${kpi.withSota}` : ''}
          </Text>
        </Box>

        <Box border radius="md" background="card" padding="sm" gap="none">
          <Text size="xs" muted>
            命中场次 / 赛程
          </Text>
          <Text size="md" weight="semibold">
            {kpi.matchedCompetitions} / {kpi.totalCompetitions} 场
          </Text>
          <Text size="xs" muted>
            进行中 {kpi.activeCount} · 已结束 {kpi.closedCount}
          </Text>
        </Box>
      </Grid>

      {/* Compact Quick-Filter Chips */}
      <Row gap="xs" align="center" wrap>
        {primaryAccount ? (
          <Button
            size="xs"
            variant={isViewingPrimary ? 'solid' : 'outline'}
            tone={isViewingPrimary ? 'accent' : 'neutral'}
            onPress={() => {
              set(accountScopeAtom, isViewingPrimary ? 'all' : primaryAccount.id)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          >
            仅主账号
          </Button>
        ) : null}
        {quick4pdGroup ? (
          <Button
            size="xs"
            variant={effectiveFilters.groupId === quick4pdGroup.id ? 'solid' : 'outline'}
            tone={effectiveFilters.groupId === quick4pdGroup.id ? 'accent' : 'neutral'}
            onPress={() => {
              set(
                groupIdAtom,
                effectiveFilters.groupId === quick4pdGroup.id ? 'all' : quick4pdGroup.id
              )
              set(visibleLimitAtom, PAGE_STEP)
            }}
          >
            {/4pd/i.test(quick4pdGroup.name) ? '4PD 榜单' : quick4pdGroup.name}
          </Button>
        ) : null}
        <Button
          size="xs"
          variant={effectiveFilters.officialMedal === 'yes' ? 'solid' : 'outline'}
          tone={effectiveFilters.officialMedal === 'yes' ? 'accent' : 'neutral'}
          onPress={() => {
            set(officialMedalAtom, effectiveFilters.officialMedal === 'yes' ? 'all' : 'yes')
            set(visibleLimitAtom, PAGE_STEP)
          }}
        >
          官方有牌
        </Button>
        <Button
          size="xs"
          variant={effectiveFilters.hasLeaderboard === 'yes' ? 'solid' : 'outline'}
          tone={effectiveFilters.hasLeaderboard === 'yes' ? 'accent' : 'neutral'}
          onPress={() => {
            set(hasLeaderboardAtom, effectiveFilters.hasLeaderboard === 'yes' ? 'all' : 'yes')
            set(visibleLimitAtom, PAGE_STEP)
          }}
        >
          仅有 LB
        </Button>
        <Button
          size="xs"
          variant={effectiveFilters.phase === 'active' ? 'solid' : 'outline'}
          tone={effectiveFilters.phase === 'active' ? 'accent' : 'neutral'}
          onPress={() => {
            set(phaseAtom, effectiveFilters.phase === 'active' ? 'all' : 'active')
            set(visibleLimitAtom, PAGE_STEP)
          }}
        >
          进行中
        </Button>
      </Row>

      {/* 4D Orthogonal Filters + Account + Board + Sort + Search */}
      <Stack gap="xs">
        <Grid columns={2} gap="xs">
          <Select
            label="比赛组"
            value={effectiveFilters.groupId}
            options={groupOptions}
            onChange={(val) => {
              set(groupIdAtom, val)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          />
          <Select
            label="官方有牌"
            value={effectiveFilters.officialMedal}
            options={[
              { value: 'all', label: '全部奖牌类型' },
              { value: 'yes', label: '仅官方有牌' },
              { value: 'no', label: '仅非官方有牌' }
            ]}
            onChange={(val) => {
              set(officialMedalAtom, val as TriFilter)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          />
          <Select
            label="榜单赛制"
            value={effectiveFilters.hasLeaderboard}
            options={[
              { value: 'all', label: '全部赛制' },
              { value: 'yes', label: '仅有 LB' },
              { value: 'no', label: '无 LB / 论文赛' }
            ]}
            onChange={(val) => {
              set(hasLeaderboardAtom, val as TriFilter)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          />
          <Select
            label="赛程阶段"
            value={effectiveFilters.phase}
            options={[
              { value: 'all', label: '全部阶段' },
              { value: 'active', label: '进行中' },
              { value: 'closed', label: '已结束' }
            ]}
            onChange={(val) => {
              set(phaseAtom, val as PhaseFilter)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          />
          <Select
            label="真实账号"
            value={effectiveFilters.accountId}
            options={accountOptions}
            onChange={(val) => {
              set(accountScopeAtom, val)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          />
          <Select
            label="榜单视角"
            value={effectiveFilters.boardMode}
            options={[
              { value: 'auto', label: '智能优先 (私榜优先/公榜兜底)' },
              { value: 'public', label: '仅公榜 (Public LB)' },
              { value: 'private', label: '仅私榜 (Private LB)' }
            ]}
            onChange={(val) => set(boardModeAtom, val as BoardMode)}
          />
        </Grid>

        <Grid columns={2} gap="xs">
          <Input
            label="搜索比赛或账号"
            labelHidden
            type="search"
            value={effectiveFilters.search}
            placeholder="搜索赛名 / slug / 账号 / 指标…"
            onChange={(val) => {
              set(searchAtom, val)
              set(visibleLimitAtom, PAGE_STEP)
            }}
          />
          <Select
            label="排序方式"
            labelHidden
            value={effectiveFilters.sortBy}
            options={[
              { value: 'percent', label: '排序：最佳百分位' },
              { value: 'rank', label: '排序：最佳排名' },
              { value: 'medal', label: '排序：奖牌等级' },
              { value: 'iterations', label: '排序：迭代变化次数' },
              { value: 'recent', label: '排序：最近迭代活跃' },
              { value: 'score', label: '排序：最佳分数' },
              { value: 'deadline', label: '排序：截止时间' }
            ]}
            onChange={(val) => set(sortByAtom, val as SortKey)}
          />
        </Grid>

        {filterDirty ? (
          <Row justify="between" align="center" wrap gap="xs">
            <Text size="xs" muted>
              已筛选命中 {evaluated.length} / {competitions.length} 场比赛
            </Text>
            <Button size="xs" variant="ghost" icon="close" onPress={resetAllFilters}>
              恢复默认视图
            </Button>
          </Row>
        ) : null}
      </Stack>

      {/* Per-Account Real Summary — Default Collapsed */}
      {accountSummaries.length > 0 ? (
        <Collapsible
          title={`真实账号最佳成绩概览 (${accountSummaries.length} 个账号)`}
          description={
            perspective.singleAccountMode
              ? `${perspective.label} · 展开可切换或对比其他账号`
              : '点击展开查看全部真实账号成绩并一键切换'
          }
          open={accountsOpen}
          onChange={(open) => set(accountsOpenAtom, open)}
        >
          <Stack gap="xs">
            {accountSummaries.map((row) =>
              renderAccountRow(row, effectiveFilters.accountId, primaryAccountId)
            )}
          </Stack>
        </Collapsible>
      ) : null}

      <Separator />

      {/* Competition Cards with Overall Best, Medal Cutoffs/Distance & Time Iterations */}
      {visibleItems.length === 0 ? (
        <EmptyState
          icon="filter"
          title="当前筛选条件下暂无匹配比赛"
          description="可尝试放宽比赛组、官方有牌、赛制、阶段或切换全部账号查看。"
        >
          <Row gap="xs" wrap>
            {perspective.singleAccountMode ? (
              <Button
                size="xs"
                variant="outline"
                onPress={() => {
                  set(accountScopeAtom, 'all')
                  set(visibleLimitAtom, PAGE_STEP)
                }}
              >
                切换全部账号
              </Button>
            ) : null}
            {filterDirty ? (
              <Button size="xs" variant="outline" onPress={resetAllFilters}>
                恢复默认视图
              </Button>
            ) : null}
          </Row>
        </EmptyState>
      ) : (
        <Stack gap="xs">
          {visibleItems.map((item) =>
            renderCompetitionCard(
              item,
              expandedIterSlug,
              iterationOnlyNewBest,
              expandedAccountsSlug,
              perspective.singleAccountMode,
              primaryAccountId
            )
          )}
          {remainingCount > 0 ? (
            <Row justify="center">
              <Button
                size="xs"
                variant="outline"
                onPress={() => update(visibleLimitAtom, (n) => n + PAGE_STEP)}
              >
                展开更多比赛（剩余 {remainingCount} 场）
              </Button>
            </Row>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}
