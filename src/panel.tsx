import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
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
  computeAccountSummaries,
  computeKpiSummary,
  DEFAULT_FILTERS,
  filterAndEvaluateCompetitions,
  formatPercent,
  formatScore,
  formatSignedDelta
} from './scoring'
import type {
  AccountSummaryRow,
  BoardMode,
  CompetitionAccountView,
  EvaluatedCompetition,
  FilterState,
  KaggleBoardSnapshot,
  MedalTier,
  PhaseFilter,
  SortKey,
  TriFilter
} from './types'

const PAGE_STEP = 30

const snapshotAtom = atom<KaggleBoardSnapshot | null>(null)
const refreshingAtom = atom<boolean>(false)
const requestErrorAtom = atom<string | null>(null)
const expandedSlugAtom = atom<string | null>(null)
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
const accountIdAtom = atom<string>('filter.accountId', DEFAULT_FILTERS.accountId, {
  persist: 'plugin'
})
const searchAtom = atom<string>('filter.search', DEFAULT_FILTERS.search, { persist: 'plugin' })
const sortByAtom = atom<SortKey>('filter.sortBy', DEFAULT_FILTERS.sortBy, { persist: 'plugin' })
const accountsOpenAtom = atom<boolean>('ui.accountsOpen', true, { persist: 'plugin' })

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
  set(accountIdAtom, DEFAULT_FILTERS.accountId)
  set(searchAtom, DEFAULT_FILTERS.search)
  set(sortByAtom, DEFAULT_FILTERS.sortBy)
  set(visibleLimitAtom, PAGE_STEP)
}

function hasActiveFilters(filters: FilterState): boolean {
  return (
    filters.groupId !== DEFAULT_FILTERS.groupId ||
    filters.officialMedal !== DEFAULT_FILTERS.officialMedal ||
    filters.hasLeaderboard !== DEFAULT_FILTERS.hasLeaderboard ||
    filters.phase !== DEFAULT_FILTERS.phase ||
    filters.boardMode !== DEFAULT_FILTERS.boardMode ||
    filters.accountId !== DEFAULT_FILTERS.accountId ||
    filters.search.trim() !== '' ||
    filters.sortBy !== DEFAULT_FILTERS.sortBy
  )
}

function medalLabel(tier: MedalTier, official: boolean): string {
  const icon = tier === 'gold' ? '🥇' : tier === 'silver' ? '🥈' : '🥉'
  const text = tier === 'gold' ? '金牌' : tier === 'silver' ? '银牌' : '铜牌'
  return official ? `${icon} ${text}` : `${icon} 非官方${text}`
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
  { key: 'score', label: '最佳分数', align: 'end', width: 'sm' },
  { key: 'other', label: '另一榜单', width: 'sm', hideBelow: 'md' },
  { key: 'subs', label: '提交', align: 'end', width: 'xs', hideBelow: 'sm' },
  { key: 'updated', label: '更新时间', width: 'sm', hideBelow: 'md' }
]

function buildAccountDetailRows(accounts: readonly CompetitionAccountView[]): TableRow[] {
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
    const tag = acc.isTest ? ' [测试]' : ''
    return {
      key: acc.accountId,
      cells: {
        account: `${acc.accountName}${tag}`,
        rank: rankStr,
        score: formatScore(acc.bestScore),
        other: otherStr,
        subs: acc.submissionCount,
        updated: formatShortDate(acc.bestAt || acc.lastSyncAt)
      }
    }
  })
}

function renderAccountRow(row: AccountSummaryRow, selectedAccountId: string) {
  const isSelected = selectedAccountId === row.accountId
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
            set(accountIdAtom, isSelected ? 'all' : row.accountId)
            set(visibleLimitAtom, PAGE_STEP)
          }}
        >
          {isSelected ? '已筛选' : '按账号筛选'}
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

function renderCompetitionCard(item: EvaluatedCompetition, expandedSlug: string | null) {
  const { comp, activeBoard, bestAccount, participatingAccounts, sotaComparison, leader } = item
  const isExpanded = expandedSlug === comp.slug
  const boardBadgeText = activeBoard === 'private' ? 'Private LB' : 'Public LB'
  const boardBadgeTone: Tone = activeBoard === 'private' ? 'accent' : 'neutral'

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

  return (
    <Box
      key={comp.slug}
      border
      radius="md"
      background="card"
      padding="sm"
      gap="xs"
    >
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
              最佳账号：{bestAccount.accountName}
            </Text>
            {bestAccount.isTest ? <Badge tone="neutral">测试</Badge> : null}
          </Row>
        ) : null}
      </Row>

      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          {sotaSummaryText ? <Badge tone={sotaTone}>{sotaSummaryText}</Badge> : null}
          {leader ? (
            <Text size="xs" muted>
              榜一 #{1}: {leader.displayScore}
            </Text>
          ) : null}
        </Row>
        <Row gap="xs" align="center" wrap>
          {participatingAccounts.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              icon={isExpanded ? 'collapse' : 'expand'}
              onPress={() => set(expandedSlugAtom, isExpanded ? null : comp.slug)}
            >
              {isExpanded
                ? '收起明细'
                : `多账号明细 (${participatingAccounts.length})`}
            </Button>
          ) : null}
          {sotaComparison?.sota.url ? (
            <Link href={sotaComparison.sota.url}>开源 SOTA</Link>
          ) : null}
          <Link href={comp.url}>Kaggle 比赛页</Link>
        </Row>
      </Row>

      {isExpanded && participatingAccounts.length > 0 ? (
        <Box background="muted" radius="sm" padding="xs" gap="xs">
          <Text size="xs" weight="medium">
            参赛真实账号明细（当前视图：{boardBadgeText}）
          </Text>
          <Table
            label={`${comp.title} 多账号成绩明细`}
            columns={ACCOUNT_DETAIL_COLUMNS}
            rows={buildAccountDetailRows(participatingAccounts)}
            maxHeight="sm"
          />
        </Box>
      ) : null}
    </Box>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const refreshing = read(refreshingAtom)
  const requestError = read(requestErrorAtom)
  const expandedSlug = read(expandedSlugAtom)
  const visibleLimit = read(visibleLimitAtom)
  const accountsOpen = read(accountsOpenAtom)

  const filters: FilterState = {
    groupId: read(groupIdAtom),
    officialMedal: read(officialMedalAtom),
    hasLeaderboard: read(hasLeaderboardAtom),
    phase: read(phaseAtom),
    boardMode: read(boardModeAtom),
    accountId: read(accountIdAtom),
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

  // Ensure persisted groupId / accountId still exist in current snapshot.
  const validGroupId =
    filters.groupId === 'all' || groups.some((g) => g.id === filters.groupId)
      ? filters.groupId
      : 'all'
  const validAccountId =
    filters.accountId === 'all' || accounts.some((a) => a.id === filters.accountId)
      ? filters.accountId
      : 'all'
  const effectiveFilters: FilterState = {
    ...filters,
    groupId: validGroupId,
    accountId: validAccountId
  }

  const evaluated = filterAndEvaluateCompetitions(competitions, effectiveFilters)
  const kpi = computeKpiSummary(evaluated, competitions.length)
  const accountSummaries = computeAccountSummaries(competitions, accounts, effectiveFilters)

  const groupOptions = [
    { value: 'all', label: `全部比赛组 (${competitions.length})` },
    ...groups.map((g) => ({ value: g.id, label: `${g.name} (${g.slugs.length})` }))
  ]

  const accountOptions = [
    { value: 'all', label: `全部真实账号 (${accounts.length})` },
    ...accounts.map((a) => ({
      value: a.id,
      label: a.isTest ? `${a.name} [测试]` : a.name
    }))
  ]

  const visibleItems = evaluated.slice(0, visibleLimit)
  const remainingCount = Math.max(0, evaluated.length - visibleItems.length)
  const activeError = requestError || snapshot?.error || null
  const isStale = Boolean(snapshot?.stale)
  const filterDirty = hasActiveFilters(effectiveFilters)

  return (
    <Stack gap="sm">
      {/* Header + Toolbar */}
      <Row justify="between" align="center" wrap gap="xs">
        <Stack gap="none">
          <Row gap="xs" align="center" wrap>
            <Heading level={2}>Kaggle 成绩看板</Heading>
            {snapshot?.connectedVia ? (
              <Badge tone={isStale ? 'warning' : 'success'}>
                {isStale ? `缓存降级 · ${snapshot.connectedVia}` : `SSH · ${snapshot.connectedVia}`}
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

      {/* Top KPI Cards */}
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

      {/* Per-Account Real Summary */}
      {accountSummaries.length > 0 ? (
        <Collapsible
          title={`真实账号最佳成绩概览 (${accountSummaries.length} 个账号)`}
          description={
            effectiveFilters.accountId !== 'all'
              ? `当前已按账号筛选`
              : '点击「按账号筛选」快速过滤下方比赛'
          }
          open={accountsOpen}
          onChange={(open) => set(accountsOpenAtom, open)}
        >
          <Stack gap="xs">
            {accountSummaries.map((row) => renderAccountRow(row, effectiveFilters.accountId))}
          </Stack>
        </Collapsible>
      ) : null}

      <Separator />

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
              set(accountIdAtom, val)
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
              { value: 'score', label: '排序：最佳分数' },
              { value: 'deadline', label: '排序：截止时间' },
              { value: 'recent', label: '排序：最近活跃' }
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
              一键重置筛选
            </Button>
          </Row>
        ) : null}
      </Stack>

      <Separator />

      {/* Competition Cards */}
      {visibleItems.length === 0 ? (
        <EmptyState
          icon="filter"
          title="当前筛选条件下暂无匹配比赛"
          description="可尝试放宽比赛组、官方有牌、赛制、阶段或账号筛选条件。"
        >
          {filterDirty ? (
            <Button size="xs" variant="outline" onPress={resetAllFilters}>
              重置全部筛选
            </Button>
          ) : null}
        </EmptyState>
      ) : (
        <Stack gap="xs">
          {visibleItems.map((item) => renderCompetitionCard(item, expandedSlug))}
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
