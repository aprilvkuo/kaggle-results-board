;(function () {
  'use strict'

  const REQUEST_TIMEOUT_MS = 20000
  const FILTER_SYNC_DEBOUNCE_MS = 200
  const CARD_FLASH_DURATION_MS = 1600
  const PREFS_STORAGE_KEY = 'krb_ui_prefs_v4'
  const LEGACY_V3_PREFS_KEY = 'krb_ui_prefs_v3'
  const ACTIVE_TAB_STORAGE_KEY = 'krb_active_tab_v1'
  const EXP_FILTERS_STORAGE_KEY = 'krb_exp_filters_v1'
  const SNAPSHOT_CACHE_STORAGE_KEY = 'krb_snapshot_cache_v1'
  const EXPERIMENTS_CACHE_STORAGE_KEY = 'krb_experiments_cache_v1'
  const SNAPSHOT_CACHE_MAX_CHARS = 280000
  const SCORE_EPS = 1e-12
  const KAGGLE_SLUG_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/
  const PARARSI_TREE_URL = 'https://tree-gpu.egguo.com'
  const PARARSI_TREE_LABEL = '↗ 全屏实验树'
  const PARARSI_TREE_TOOLTIP = '在 ParaRSI 实验树全屏查看分支、代码 Diff、深度研究报告与 6 项健康门禁'

  const STRATEGY_UNLABELED_KEY = '__unlabeled__'
  const DOCKER_UNRECORDED_KEY = '__unrecorded__'

  const DEFAULT_EXP_FILTERS = {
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

  const MEDAL_PRIORITY = { gold: 0, silver: 1, bronze: 2 }
  const MEDAL_EMOJI = { gold: '🥇', silver: '🥈', bronze: '🥉' }
  const MEDAL_LABEL = { gold: '金牌', silver: '银牌', bronze: '铜牌' }
  const MEDAL_SHORT = { gold: '金', silver: '银', bronze: '铜' }

  const SORT_OPTIONS = [
    { value: 'official-deadline', label: '官方奖牌 · 临近截止' },
    { value: 'percent', label: '百分位优先' },
    { value: 'rank', label: '绝对排名优先' },
    { value: 'medal', label: '奖牌等级优先' },
    { value: 'iterations', label: '迭代活跃优先' },
    { value: 'deadline', label: '截止时间优先' },
    { value: 'score', label: '分数降序' },
    { value: 'recent', label: '最近更新优先' }
  ]

  const VALID_SORTS = new Set(SORT_OPTIONS.map((o) => o.value))

  const DEFAULT_PREFS = {
    sortBy: 'official-deadline',
    groupId: 'all',
    officialMedal: 'all',
    hasLeaderboard: 'all',
    phase: 'all',
    boardMode: 'auto',
    accountId: null, // null => follow snapshot defaultAccountScope/defaultAccount
    onlyRunning: false,
    overviewTableOpen: true,
    advancedOpen: false,
    accountsOpen: false
  }

  function escapeHtml(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function safeHttpUrl(raw) {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!/^https?:\/\/[^\s<>"']+$/i.test(trimmed)) return null
    return trimmed
  }

  function isValidHostname(host) {
    if (!host || typeof host !== 'string') return false
    if (/^\[[0-9a-f:.]+\]$/i.test(host)) return true
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      return host.split('.').every((part) => {
        const n = Number(part)
        return n >= 0 && n <= 255 && String(n) === part
      })
    }
    if (host.length > 253 || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      return false
    }
    const labels = host.split('.')
    for (const label of labels) {
      if (label.length < 1 || label.length > 63) return false
      if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)) return false
      if (label.toLowerCase().startsWith('xn--') && label.length <= 4) return false
    }
    return true
  }

  function safeHttpsUrl(raw) {
    if (typeof raw !== 'string') return null
    // Reject control chars, tabs, newlines, and CR anywhere BEFORE trimming.
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null
    const trimmed = raw.replace(/^ +| +$/g, '')
    if (!trimmed || /[\s<>"'`\\]/.test(trimmed)) return null
    const authMatch = /^https:\/\/([^/?#]+)/i.exec(trimmed)
    if (!authMatch) return null
    const authority = authMatch[1]
    if (!authority || authority.includes('@') || authority.startsWith(':')) return null
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:') return null
      if (!parsed.hostname || parsed.username || parsed.password) return null
      if (!isValidHostname(parsed.hostname)) return null
      return trimmed
    } catch {
      return null
    }
  }

  function renderPararsiTreeButton(variant) {
    const safeUrl = safeHttpsUrl(PARARSI_TREE_URL)
    if (!safeUrl) return ''
    const cls = variant === 'drawer' ? 'krb-camp-tree-btn is-drawer' : 'krb-camp-tree-btn is-hero'
    return `<button type="button" class="${cls}" data-open-url="${escapeHtml(safeUrl)}" data-url-scheme="https" title="${escapeHtml(PARARSI_TREE_TOOLTIP)}" aria-label="${escapeHtml(PARARSI_TREE_TOOLTIP)}">${escapeHtml(PARARSI_TREE_LABEL)}</button>`
  }

  function buildKaggleCompetitionUrl(rawSlug) {
    if (typeof rawSlug !== 'string') return null
    const slug = rawSlug.trim()
    if (!slug || !KAGGLE_SLUG_SAFE_RE.test(slug)) return null
    return `https://www.kaggle.com/competitions/${slug}`
  }

  function loadActiveTab(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return 'results'
    try {
      const raw = store.getItem(ACTIVE_TAB_STORAGE_KEY)
      return raw === 'experiments' ? 'experiments' : 'results'
    } catch {
      return 'results'
    }
  }

  function saveActiveTab(tab, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return
    try {
      store.setItem(ACTIVE_TAB_STORAGE_KEY, tab === 'experiments' ? 'experiments' : 'results')
    } catch {
      // ignore storage errors
    }
  }

  function normalizeExpFilters(raw) {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_EXP_FILTERS }
    const lifecycle =
      raw.lifecycle === 'active' || raw.lifecycle === 'expired' || raw.lifecycle === 'all'
        ? raw.lifecycle
        : DEFAULT_EXP_FILTERS.lifecycle
    const viewMode = raw.viewMode === 'timeline' ? 'timeline' : 'grouped'
    const groupBy = raw.groupBy === 'version' ? 'version' : 'cv'
    return {
      competition: typeof raw.competition === 'string' && raw.competition ? raw.competition : 'all',
      status: typeof raw.status === 'string' && raw.status ? raw.status : 'all',
      source: typeof raw.source === 'string' && raw.source ? raw.source : 'all',
      lifecycle,
      account: typeof raw.account === 'string' && raw.account ? raw.account : 'main',
      strategyVersion:
        typeof raw.strategyVersion === 'string' && raw.strategyVersion ? raw.strategyVersion : 'all',
      dockerImage:
        typeof raw.dockerImage === 'string' && raw.dockerImage ? raw.dockerImage : 'all',
      search: typeof raw.search === 'string' ? raw.search.slice(0, 128) : '',
      viewMode,
      groupBy,
      hideEmpty: raw.hideEmpty === undefined ? true : Boolean(raw.hideEmpty)
    }
  }

  function hasStoredExpGroupBy(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return false
    try {
      const raw = store.getItem(EXP_FILTERS_STORAGE_KEY)
      if (!raw) return false
      const parsed = JSON.parse(raw)
      return Boolean(parsed && typeof parsed === 'object' && (parsed.groupBy === 'cv' || parsed.groupBy === 'version'))
    } catch {
      return false
    }
  }

  function loadExpFilters(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return { ...DEFAULT_EXP_FILTERS }
    try {
      const raw = store.getItem(EXP_FILTERS_STORAGE_KEY)
      if (!raw) return { ...DEFAULT_EXP_FILTERS }
      return normalizeExpFilters(JSON.parse(raw))
    } catch {
      return { ...DEFAULT_EXP_FILTERS }
    }
  }

  function saveExpFilters(filters, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return
    try {
      store.setItem(EXP_FILTERS_STORAGE_KEY, JSON.stringify(normalizeExpFilters(filters)))
    } catch {
      // ignore storage errors
    }
  }

  function isUsableExperimentsSnapshot(raw) {
    if (!raw || typeof raw !== 'object') return false
    if (typeof raw.collectedAt !== 'number' || !Number.isFinite(raw.collectedAt)) return false
    if (!Array.isArray(raw.competitions) || !Array.isArray(raw.experiments)) return false
    return raw.ok === true || raw.experiments.length > 0 || raw.competitions.length > 0
  }

  function loadCachedExperimentsSnapshot(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return null
    try {
      const raw = store.getItem(EXPERIMENTS_CACHE_STORAGE_KEY)
      if (!raw || raw.length > SNAPSHOT_CACHE_MAX_CHARS) return null
      const parsed = JSON.parse(raw)
      return isUsableExperimentsSnapshot(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  function saveCachedExperimentsSnapshot(snapshot, storage) {
    if (!isUsableExperimentsSnapshot(snapshot)) return false
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return false
    try {
      const serialized = JSON.stringify(snapshot)
      if (serialized.length > SNAPSHOT_CACHE_MAX_CHARS) return false
      store.setItem(EXPERIMENTS_CACHE_STORAGE_KEY, serialized)
      return true
    } catch {
      return false
    }
  }

  // v0.8.2: round / leaderboard-reset badge (1:1 with kaggle_dashboard RoundResetUI.roundBadgeLabel)
  function shortMonthDay(iso) {
    if (typeof iso !== 'string' || !iso.trim()) return null
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim())
    if (match) return `${match[2]}-${match[3]}`
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return null
    const d = new Date(ms)
    return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  }

  function roundBadgeLabel(info) {
    if (!info || typeof info !== 'object') return null
    const label = typeof info.roundLabel === 'string' ? info.roundLabel.trim() : ''
    const md = shortMonthDay(info.leaderboardResetAt)
    if (label && md) return `${label} · ${md} 清榜`
    if (label) return label
    if (md) return `${md} 清榜`
    return null
  }

  function formatResetTimeUtc(iso) {
    if (typeof iso !== 'string' || !iso.trim()) return null
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return iso.trim()
    return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
  }

  function buildRoundTooltip(info, link) {
    if (!info || typeof info !== 'object') return ''
    const parts = []
    if (typeof info.roundLabel === 'string' && info.roundLabel.trim()) {
      parts.push(`当前轮次：${info.roundLabel.trim()}`)
    }
    const resetText = formatResetTimeUtc(info.leaderboardResetAt)
    if (resetText) parts.push(`清榜时间：${resetText}`)
    if (typeof info.resetNote === 'string' && info.resetNote.trim()) {
      parts.push(`说明：${info.resetNote.trim()}`)
    }
    parts.push('清榜前旧分与旧提交已排除出 Open SOTA、迭代曲线与提交数')
    if (link) parts.push('点击查看官方公告')
    return parts.join('\n')
  }

  function renderRoundBadge(comp, variant) {
    const info = comp && comp.roundInfo
    const text = roundBadgeLabel(info)
    if (!text) return ''
    const link = safeHttpUrl(info.resetEvidenceUrl)
    const cls = `krb-round-badge${variant === 'detail' ? ' is-detail' : ''}${link ? ' is-link' : ''}`
    const tip = escapeHtml(buildRoundTooltip(info, link))
    const linkAttrs = link ? ` data-open-url="${escapeHtml(link)}" role="link"` : ''
    return `<span class="${cls}" title="${tip}" aria-label="${tip}"${linkAttrs}>${escapeHtml(text)}</span>`
  }

  // v0.8.3: daily submission quota resolution & rendering (1:1 mirror of src/scoring.ts)
  function resolveFocusedDailyQuotaAccount(activeAccountId, accounts, primaryAccountObj) {
    if (
      typeof activeAccountId === 'string' &&
      activeAccountId.trim() &&
      activeAccountId !== 'all' &&
      activeAccountId !== 'non-test'
    ) {
      const id = activeAccountId.trim()
      const matched = Array.isArray(accounts) ? accounts.find((a) => a && a.id === id) : null
      if (matched) return { accountId: matched.id, accountName: matched.name }
      if (primaryAccountObj && primaryAccountObj.id === id) {
        return { accountId: primaryAccountObj.id, accountName: primaryAccountObj.name }
      }
      return { accountId: id, accountName: id }
    }
    if (primaryAccountObj && primaryAccountObj.id) {
      return { accountId: primaryAccountObj.id, accountName: primaryAccountObj.name }
    }
    return { accountId: null, accountName: null }
  }

  function resolveCompetitionDailyQuota(comp, accountId) {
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
      const source =
        entry.source === 'official' || entry.source === 'official+subs' || entry.source === 'estimated'
          ? entry.source
          : 'estimated'
      const checkedAt =
        typeof entry.checkedAt === 'string' && entry.checkedAt.trim() ? entry.checkedAt.trim() : null
      return { remaining, used, limit: effLimit, source, checkedAt, resetAt }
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

  function getDailyQuotaTone(quota) {
    if (!quota || typeof quota.remaining !== 'number' || typeof quota.limit !== 'number') {
      return 'full'
    }
    if (quota.remaining <= 0) return 'empty'
    if (quota.remaining <= 2 && quota.remaining < quota.limit) return 'low'
    return 'full'
  }

  function dailyQuotaSourceLabel(source) {
    if (source === 'official') return '官方实测'
    if (source === 'official+subs') return '官方实测+今日提交'
    return '今日提交估算'
  }

  function formatQuotaCheckedTimeUtc(iso) {
    if (typeof iso !== 'string' || !iso.trim()) return null
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return null
    const s = new Date(ms).toISOString()
    return `${s.slice(11, 16)} UTC`
  }

  function buildDailyQuotaTooltip(quota, accountName) {
    if (!quota) return ''
    const accPrefix = accountName ? `${accountName} ` : ''
    const srcLabel = dailyQuotaSourceLabel(quota.source)
    const checkedShort = formatQuotaCheckedTimeUtc(quota.checkedAt)
    const srcText = checkedShort ? `${srcLabel} @ ${checkedShort}` : srcLabel
    return `${accPrefix}今日剩余 ${quota.remaining}/${quota.limit} 次（已用 ${quota.used} 次 · 来源：${srcText} · UTC 00:00 / 北京时间 08:00 重置）`
  }

  function renderDailyQuotaBadge(comp, accountId, accountName, variant) {
    const quota = resolveCompetitionDailyQuota(comp, accountId)
    if (!quota) return ''
    const tone = getDailyQuotaTone(quota)
    const tip = escapeHtml(buildDailyQuotaTooltip(quota, accountName))
    const cls = `krb-quota-badge is-${tone}${variant === 'detail' ? ' is-detail' : ''}`
    return `<span class="${cls} mono" title="${tip}" aria-label="${tip}">余 ${quota.remaining}/${quota.limit}</span>`
  }

  function renderDetailDailyQuotaBar(comp, accountId, accountName) {
    const quota = resolveCompetitionDailyQuota(comp, accountId)
    if (!quota) return ''
    const tone = getDailyQuotaTone(quota)
    const tip = escapeHtml(buildDailyQuotaTooltip(quota, accountName))
    const srcLabel = dailyQuotaSourceLabel(quota.source)
    const accTag = accountName ? ` · ${formatAccountShortName(accountName, 14)}` : ''
    return `
      <div class="krb-detail-quota mono" title="${tip}">
        <span class="krb-detail-quota-head">
          <span class="krb-detail-quota-label">今日提交${escapeHtml(accTag)}</span>
          <span class="krb-quota-badge is-detail is-${tone}">余 ${quota.remaining}/${quota.limit}</span>
        </span>
        <span class="krb-detail-quota-sub">已用 ${quota.used} · ${escapeHtml(srcLabel)} · 08:00 重置</span>
      </div>
    `
  }

  function loadPrefs(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return { ...DEFAULT_PREFS }
    try {
      let raw = store.getItem(PREFS_STORAGE_KEY)
      let migratedFromV3 = false
      if (!raw) {
        raw = store.getItem(LEGACY_V3_PREFS_KEY)
        migratedFromV3 = Boolean(raw)
      }
      if (!raw) return { ...DEFAULT_PREFS }
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PREFS }
      return {
        sortBy: VALID_SORTS.has(parsed.sortBy) ? parsed.sortBy : DEFAULT_PREFS.sortBy,
        groupId: typeof parsed.groupId === 'string' ? parsed.groupId : 'all',
        officialMedal:
          parsed.officialMedal === 'yes' || parsed.officialMedal === 'no'
            ? parsed.officialMedal
            : 'all',
        hasLeaderboard:
          parsed.hasLeaderboard === 'yes' || parsed.hasLeaderboard === 'no'
            ? parsed.hasLeaderboard
            : 'all',
        phase:
          parsed.phase === 'active' || parsed.phase === 'closed' ? parsed.phase : 'all',
        boardMode:
          parsed.boardMode === 'public' || parsed.boardMode === 'private'
            ? parsed.boardMode
            : 'auto',
        accountId: typeof parsed.accountId === 'string' && parsed.accountId ? parsed.accountId : null,
        onlyRunning: migratedFromV3 ? false : Boolean(parsed.onlyRunning),
        overviewTableOpen:
          parsed.overviewTableOpen === undefined ? true : Boolean(parsed.overviewTableOpen),
        advancedOpen: Boolean(parsed.advancedOpen),
        accountsOpen: Boolean(parsed.accountsOpen)
      }
    } catch {
      return { ...DEFAULT_PREFS }
    }
  }

  function savePrefs(prefs, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return
    try {
      store.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs))
    } catch {
      // ignore storage quota/sandbox errors
    }
  }

  function isUsableCachedSnapshot(raw) {
    if (!raw || typeof raw !== 'object') return false
    if (typeof raw.collectedAt !== 'number' || !Number.isFinite(raw.collectedAt)) return false
    if (!Array.isArray(raw.competitions) || !Array.isArray(raw.accounts) || !Array.isArray(raw.groups)) {
      return false
    }
    return raw.ok === true || raw.competitions.length > 0
  }

  function loadCachedSnapshot(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return null
    try {
      const raw = store.getItem(SNAPSHOT_CACHE_STORAGE_KEY)
      if (!raw || raw.length > SNAPSHOT_CACHE_MAX_CHARS) return null
      const parsed = JSON.parse(raw)
      return isUsableCachedSnapshot(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  function saveCachedSnapshot(snapshot, storage) {
    if (!isUsableCachedSnapshot(snapshot)) return false
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null)
    if (!store) return false
    try {
      const serialized = JSON.stringify(snapshot)
      if (serialized.length > SNAPSHOT_CACHE_MAX_CHARS) return false
      store.setItem(SNAPSHOT_CACHE_STORAGE_KEY, serialized)
      return true
    } catch {
      return false
    }
  }

  // ===== Scoring & Evaluation (1:1 parity with src/scoring.ts) =====

  function emptyMedalCounts() {
    return { gold: 0, silver: 0, bronze: 0, total: 0 }
  }

  function addMedal(counts, tier) {
    if (!tier || !counts[tier] && counts[tier] !== 0) return
    counts[tier] += 1
    counts.total += 1
  }

  function medalThresholds(total) {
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

  function medalForRank(rank, total) {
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

  function computePercent(rank, total) {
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

  function hasBoardParticipation(board) {
    if (!board) return false
    return board.rank !== null || board.bestScore !== null || (board.submissionCount || 0) > 0
  }

  function hasBoardResult(board) {
    if (!board) return false
    return board.rank !== null || board.bestScore !== null
  }

  function resolveEffectiveBoardScore(board) {
    if (!board) return null
    if (board.rank && typeof board.rank.score === 'number' && Number.isFinite(board.rank.score)) {
      return board.rank.score
    }
    if (typeof board.bestScore === 'number' && Number.isFinite(board.bestScore)) {
      return board.bestScore
    }
    return null
  }

  function isScoreBetter(a, b, direction) {
    if (direction === 'lower') return a < b - SCORE_EPS
    if (direction === 'higher') return a > b + SCORE_EPS
    return a > b + SCORE_EPS
  }

  function formatScore(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    return Number(value.toPrecision(6)).toString()
  }

  function formatPercent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (value < 1) return `${value.toFixed(2)}%`
    if (value < 10) return `${value.toFixed(1)}%`
    return `${Math.round(value)}%`
  }

  function formatSignedDelta(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (Math.abs(value) <= SCORE_EPS) return '0'
    const sign = value > 0 ? '+' : ''
    return `${sign}${Number(value.toPrecision(4)).toString()}`
  }

  function formatAbsDelta(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    return Number(Math.abs(value).toPrecision(4)).toString()
  }

  function formatAccountShortName(name, maxLen) {
    const limit = typeof maxLen === 'number' && maxLen >= 3 ? maxLen : 6
    const raw = String(name || '').trim()
    if (!raw) return ''
    if (raw.length <= limit) return raw
    const firstWord = raw.split(/\s+/)[0] || raw
    if (firstWord.length <= limit) return firstWord
    const clipped = firstWord.slice(0, Math.max(2, limit - 1)).replace(/[-_.]+$/, '')
    return `${clipped || firstWord.slice(0, 2)}…`
  }

  function formatCompactScore(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (Math.abs(value) >= 10000) return Math.round(value).toLocaleString('en-US')
    return Number(value.toPrecision(5)).toString()
  }

  function formatCompactSignedDelta(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    if (Math.abs(value) <= SCORE_EPS) return '0'
    const sign = value > 0 ? '+' : ''
    if (Math.abs(value) >= 1000) return `${sign}${Math.round(value).toLocaleString('en-US')}`
    return `${sign}${Number(value.toPrecision(3)).toString()}`
  }

  function formatRankDelta(deltaRank) {
    if (typeof deltaRank !== 'number' || !Number.isFinite(deltaRank)) return '—'
    if (deltaRank === 0) return '持平'
    return deltaRank > 0 ? `↑${deltaRank}` : `↓${Math.abs(deltaRank)}`
  }

  function formatShortDate(iso) {
    if (!iso || typeof iso !== 'string') return '—'
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return iso.slice(5, 10) || '—'
    const d = new Date(ms)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    return `${mm}-${dd}`
  }

  function formatDateTimeShort(iso) {
    if (!iso || typeof iso !== 'string') return '—'
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return iso.slice(5, 16) || '—'
    const d = new Date(ms)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    return `${mm}-${dd} ${hh}:${mi}`
  }

  function formatClockTime(ms) {
    if (!ms || !Number.isFinite(ms)) return '--:--'
    const d = new Date(ms)
    const pad = (n) => String(n).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  function formatInt(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
    return n.toLocaleString('en-US')
  }

  function deadlineTimestamp(iso) {
    if (!iso) return null
    const ms = Date.parse(iso)
    return Number.isFinite(ms) ? ms : null
  }

  function formatShortIsoDate(iso, ts, nowMs) {
    if (!iso || ts === null) return null
    const d = new Date(ts)
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(d.getUTCDate()).padStart(2, '0')
    const nowYear = new Date(nowMs).getUTCFullYear()
    const diffDays = Math.abs(ts - nowMs) / 86400000
    if (d.getUTCFullYear() !== nowYear && diffDays > 270) {
      return `${d.getUTCFullYear()}-${mm}-${dd}`
    }
    return `${mm}-${dd}`
  }

  function computeDeadlineInfo(deadline, status, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now()
    const ts = deadlineTimestamp(deadline)
    const shortDate = formatShortIsoDate(deadline, ts, now)

    if (status === 'closed') {
      return {
        iso: deadline || null,
        timestampMs: ts,
        remainingMs: ts !== null ? ts - now : null,
        label: '已截止',
        shortDate,
        urgency: 'closed'
      }
    }

    if (ts === null) {
      return {
        iso: deadline || null,
        timestampMs: null,
        remainingMs: null,
        label: status === 'active' ? '待定截止' : '未知截止',
        shortDate: null,
        urgency: 'unknown'
      }
    }

    const remainingMs = ts - now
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

    if (remainingMs < 3600000) {
      const mins = Math.max(1, Math.ceil(remainingMs / 60000))
      return {
        iso: deadline,
        timestampMs: ts,
        remainingMs,
        label: `剩 ${mins} 分钟`,
        shortDate,
        urgency: 'urgent'
      }
    }

    if (remainingMs < 48 * 3600000) {
      const hours = Math.max(1, Math.ceil(remainingMs / 3600000))
      return {
        iso: deadline,
        timestampMs: ts,
        remainingMs,
        label: `剩 ${hours} 小时`,
        shortDate,
        urgency: 'urgent'
      }
    }

    const days = Math.ceil(remainingMs / 86400000)
    const urgency = days <= 7 ? 'urgent' : days <= 30 ? 'soon' : 'normal'
    return {
      iso: deadline,
      timestampMs: ts,
      remainingMs,
      label: `剩 ${days} 天`,
      shortDate,
      urgency
    }
  }

  function resolvePrimaryAccount(accounts, competitions, override) {
    if (!Array.isArray(accounts) || accounts.length === 0) return null
    const q = (override || '').trim()
    if (q) {
      const qLower = q.toLowerCase()
      const byId = accounts.find((a) => a.id === q || a.id.toLowerCase() === qLower)
      if (byId) return byId
      const byName = accounts.find((a) => (a.name || '').trim().toLowerCase() === qLower)
      if (byName) return byName
      const byTeam = accounts.find((a) => (a.teamName || '').trim().toLowerCase() === qLower)
      if (byTeam) return byTeam
    }

    const activeIds = new Set()
    for (const comp of competitions || []) {
      const accMap = comp.accounts || {}
      for (const aid of Object.keys(accMap)) {
        const entry = accMap[aid]
        if (hasBoardParticipation(entry.public) || hasBoardParticipation(entry.private)) {
          activeIds.add(aid)
        }
      }
    }

    const nonTest = accounts.filter((a) => !a.isTest)
    const firstActiveNonTest = nonTest.find((a) => activeIds.has(a.id))
    if (firstActiveNonTest) return firstActiveNonTest
    if (nonTest.length > 0) return nonTest[0]

    const firstActiveAny = accounts.find((a) => activeIds.has(a.id))
    if (firstActiveAny) return firstActiveAny
    return accounts[0]
  }

  function resolveDefaultAccountFilter(snapshot) {
    const scope = (snapshot && snapshot.defaultAccountScope) || 'primary'
    const override = (snapshot && snapshot.defaultAccount) || ''
    const accounts = (snapshot && snapshot.accounts) || []
    const competitions = (snapshot && snapshot.competitions) || []
    const primaryAccount = resolvePrimaryAccount(accounts, competitions, override)

    if (scope === 'all') {
      return { accountFilterId: 'all', primaryAccount, scope, scopeLabel: '全部账号' }
    }
    if (scope === 'non-test') {
      const hasNonTest = accounts.some((a) => !a.isTest)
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
    return { accountFilterId: 'all', primaryAccount: null, scope, scopeLabel: '全部账号' }
  }

  function compressIterationPoints(rawPoints, defaultBoard, direction, maxPoints) {
    const limit = maxPoints || 24
    const valid = (rawPoints || [])
      .filter((pt) => typeof pt.score === 'number' && Number.isFinite(pt.score) && Boolean(pt.at))
      .map((pt) => ({
        ...pt,
        rank: pt.rank != null ? pt.rank : null,
        total: pt.total != null ? pt.total : null,
        board: pt.board || defaultBoard,
        collapsedCount: pt.collapsedCount || 0,
        anomalous: Boolean(pt.anomalous)
      }))
      .sort((a, b) => {
        if (a.at !== b.at) return a.at.localeCompare(b.at)
        return (a.ref || '').localeCompare(b.ref || '')
      })

    if (valid.length === 0) return []

    const deduped = []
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
        (prev.board || defaultBoard) === (cur.board || defaultBoard) &&
        Boolean(prev.anomalous) === Boolean(cur.anomalous)
      const isLast = i === valid.length - 1
      if (sameState) {
        if (isLast && cur.at !== prev.at) {
          deduped.push({ ...cur })
        } else {
          prev.collapsedCount = (prev.collapsedCount || 0) + 1 + (cur.collapsedCount || 0)
        }
      } else {
        deduped.push({ ...cur })
      }
    }

    if (deduped.length <= limit) return deduped

    const mustKeep = new Set([0, deduped.length - 1])
    let runningBest = null
    const bestIndices = []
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

    if (mustKeep.size + bestIndices.length <= limit) {
      for (const idx of bestIndices) mustKeep.add(idx)
      for (let i = deduped.length - 2; i >= 1 && mustKeep.size < limit; i -= 1) {
        mustKeep.add(i)
      }
    } else {
      const budget = Math.max(0, limit - mustKeep.size)
      for (const idx of bestIndices.slice(-budget)) mustKeep.add(idx)
    }

    return Array.from(mustKeep)
      .sort((a, b) => a - b)
      .map((idx) => deduped[idx])
  }

  function computeIterationSummary(boardResult, board, direction) {
    if (!boardResult) return null

    const officialScore =
      boardResult.rank &&
      typeof boardResult.rank.score === 'number' &&
      Number.isFinite(boardResult.rank.score)
        ? boardResult.rank.score
        : null

    const fallbackScore = resolveEffectiveBoardScore(boardResult)
    const fallbackAt = boardResult.bestAt || (boardResult.rank && boardResult.rank.rankedAt) || null

    const rawSource =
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
                rank: (boardResult.rank && boardResult.rank.rank) || null,
                total: (boardResult.rank && boardResult.rank.total) || null,
                rankEstimated: false
              }
            ]
          : []

    const compressed = compressIterationPoints(rawSource, board, direction, 24)
    if (compressed.length === 0) return null

    const points = []
    let runningBest = null
    let bestPoint = null
    let prevValid = null
    let changeCount = 0
    let newBestCount = 0
    let anomalousCount = 0

    for (let i = 0; i < compressed.length; i += 1) {
      const raw = compressed[i]
      const isAnomalous = Boolean(raw.anomalous)
      const ptRank = raw.rank != null ? raw.rank : null
      const ptTotal = raw.total != null ? raw.total : null
      const pct = computePercent(ptRank, ptTotal)

      if (isAnomalous) {
        anomalousCount += 1
        points.push({
          index: i,
          at: raw.at,
          ref: raw.ref || null,
          board: raw.board || board,
          score: raw.score,
          deltaScore: null,
          improvedFromPrev: null,
          rank: null,
          total: null,
          percent: null,
          rankEstimated: false,
          deltaRank: null,
          isNewBest: false,
          collapsedCount: raw.collapsedCount || 0,
          anomalous: true
        })
        continue
      }

      const deltaScore = prevValid ? raw.score - prevValid.score : null
      let improvedFromPrev = null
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
          (raw.board || board) !== prevValid.board)
      if (stateChanged) changeCount += 1

      let isNewBest = false
      if (runningBest === null) {
        runningBest = raw.score
      } else if (isScoreBetter(raw.score, runningBest, direction)) {
        runningBest = raw.score
        isNewBest = true
        newBestCount += 1
      }

      const evaluatedPt = {
        index: i,
        at: raw.at,
        ref: raw.ref || null,
        board: raw.board || board,
        score: raw.score,
        deltaScore,
        improvedFromPrev,
        rank: ptRank,
        total: ptTotal,
        percent: pct,
        rankEstimated: Boolean(raw.rankEstimated),
        deltaRank,
        isNewBest,
        collapsedCount: raw.collapsedCount || 0,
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
    const first = effectivePoints[0] || null
    const latest = effectivePoints[effectivePoints.length - 1] || null
    const best = bestPoint || first

    const deltaScoreBestFromFirst =
      effectivePoints.length >= 2 && first && best ? best.score - first.score : null
    const deltaRankBestFromFirst =
      effectivePoints.length >= 2 && first && best && first.rank !== null && best.rank !== null
        ? first.rank - best.rank
        : null

    const totalRawScored = Math.max(
      boardResult.scoredSubmissionCount || 0,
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
      first,
      best,
      latest,
      deltaScoreBestFromFirst,
      deltaRankBestFromFirst,
      points,
      validPoints
    }
  }

  function computeMedalGap(comp, activeBoard, account) {
    const cutoffs = comp.medalCutoffs && comp.medalCutoffs[activeBoard]
    if (!cutoffs) return null
    if (!cutoffs.gold && !cutoffs.silver && !cutoffs.bronze) return null

    const official = comp.awardsMedals === true
    const currentScore = account ? account.bestScore : null
    const currentRank = account ? account.rank : null
    const currentTier = account
      ? account.medal || account.unofficialMedal || medalForRank(account.rank, account.total)
      : null

    const buildTierGap = (line) => {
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

    let nextTarget = null
    let currentLine = null
    if (currentTier === 'gold') {
      currentLine = gold
    } else if (currentTier === 'silver') {
      currentLine = silver
      nextTarget = gold
    } else if (currentTier === 'bronze') {
      currentLine = bronze
      nextTarget = silver || gold
    } else {
      nextTarget = bronze || silver || gold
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

  function selectScopedEntries(comp, accountFilterId) {
    const all = Object.values(comp.accounts || {})
    if (!accountFilterId || accountFilterId === 'all') return all
    if (accountFilterId === 'non-test') return all.filter((e) => !e.isTest)
    return comp.accounts && comp.accounts[accountFilterId] ? [comp.accounts[accountFilterId]] : []
  }

  function resolveActiveBoard(comp, boardMode, accountFilterId) {
    if (boardMode === 'public') return 'public'
    if (boardMode === 'private') return 'private'
    if (comp.status !== 'closed') return 'public'

    const entries = selectScopedEntries(comp, accountFilterId)
    if (entries.some((e) => e.private && e.private.rank !== null)) return 'private'
    const hasPublicRank = entries.some((e) => e.public && e.public.rank !== null)
    const hasPrivateScore = entries.some((e) => e.private && e.private.bestScore !== null)
    if (!hasPublicRank && hasPrivateScore) return 'private'
    return 'public'
  }

  function buildAccountView(entry, comp, activeBoard) {
    const otherBoard = activeBoard === 'private' ? 'public' : 'private'
    const active = entry[activeBoard] || {
      bestScore: null,
      bestAt: null,
      submissionCount: 0,
      rank: null,
      medal: null,
      unofficialMedal: null
    }
    const other = entry[otherBoard] || {
      bestScore: null,
      rank: null
    }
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
    const medal = comp.awardsMedals === true ? active.medal || tier : null
    const unofficialMedal = comp.awardsMedals === false ? active.unofficialMedal || tier : null
    const bestScore = resolveEffectiveBoardScore(active)
    const iteration = computeIterationSummary(active, activeBoard, comp.direction)

    return {
      accountId: entry.accountId,
      accountName: entry.accountName,
      teamName: entry.teamName,
      isTest: Boolean(entry.isTest),
      activeBoard,
      bestScore,
      bestAt: active.bestAt,
      submissionCount: active.submissionCount || 0,
      rank,
      rawRank,
      rankMin,
      total,
      percent,
      percentMin,
      rankSource: (active.rank && active.rank.source) || null,
      rankedAt: (active.rank && active.rank.rankedAt) || null,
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

  function compareScores(a, b, direction) {
    if (a === null && b === null) return 0
    if (a === null) return 1
    if (b === null) return -1
    if (Math.abs(a - b) <= SCORE_EPS) return 0
    if (direction === 'lower') return a - b
    return b - a
  }

  function compareAccountViews(a, b, direction) {
    const aHas = a.rank !== null || a.bestScore !== null
    const bHas = b.rank !== null || b.bestScore !== null
    if (aHas !== bHas) return aHas ? -1 : 1
    if (!aHas) return (a.accountName || '').localeCompare(b.accountName || '')

    if (direction !== null && a.bestScore !== null && b.bestScore !== null) {
      const sc = compareScores(a.bestScore, b.bestScore, direction)
      if (sc !== 0) return sc
    }

    if (a.rank !== null && b.rank !== null && a.rank !== b.rank) return a.rank - b.rank
    if (a.rank !== null && b.rank === null) return -1
    if (a.rank === null && b.rank !== null) return 1
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1
    return (a.accountName || '').localeCompare(b.accountName || '')
  }

  function areViewsTiedForBest(a, b, direction) {
    if (direction !== null && a.bestScore !== null && b.bestScore !== null) {
      return Math.abs(a.bestScore - b.bestScore) <= SCORE_EPS
    }
    if (a.rank !== null && b.rank !== null && a.total !== null && b.total !== null) {
      return a.rank === b.rank && a.total === b.total
    }
    return false
  }

  function compareWithSota(comp, activeBoard, bestScore) {
    const sota = comp.openSota ? comp.openSota[activeBoard] : null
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
      projectedRank: sota.projectedRankMin != null ? sota.projectedRankMin : null,
      projectedTotal: sota.projectedTotal != null ? sota.projectedTotal : null,
      projectedPercent: sota.projectedPercent != null ? sota.projectedPercent : null,
      author: sota.author || null,
      title: sota.title || null,
      url: sota.url || null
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
    const status = tied ? 'tied' : surpassed ? 'beat' : 'behind'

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

  function evaluateCompetition(comp, boardMode, accountFilterId, nowMs, primaryAccountId) {
    const activeBoard = resolveActiveBoard(comp, boardMode, accountFilterId)
    const allEntries = Object.values(comp.accounts || {})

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
      !accountFilterId || accountFilterId === 'all'
        ? participatingAccounts
        : accountFilterId === 'non-test'
          ? participatingAccounts.filter((v) => !v.isTest)
          : participatingAccounts.filter((v) => v.accountId === accountFilterId)

    const candidates = scopedViews.filter((v) => v.rank !== null || v.bestScore !== null)
    const bestAccount =
      candidates.length > 0
        ? candidates[0]
        : accountFilterId && accountFilterId !== 'all' && accountFilterId !== 'non-test'
          ? scopedViews[0] || null
          : null

    let primaryAccount = null
    if (primaryAccountId) {
      primaryAccount =
        participatingAccounts.find((v) => v.accountId === primaryAccountId) || null
    } else if (accountFilterId && accountFilterId !== 'all' && accountFilterId !== 'non-test') {
      primaryAccount = bestAccount
    }

    const deadlineInfo = computeDeadlineInfo(comp.deadline, comp.status, nowMs)
    const sotaComparison = compareWithSota(comp, activeBoard, bestAccount ? bestAccount.bestScore : null)
    const primarySotaComparison = compareWithSota(
      comp,
      activeBoard,
      primaryAccount ? primaryAccount.bestScore : null
    )
    const overallSotaComparison = compareWithSota(
      comp,
      activeBoard,
      overallBestAccount ? overallBestAccount.bestScore : null
    )
    const medalGap = computeMedalGap(comp, activeBoard, bestAccount)
    const leader = comp.leader ? comp.leader[activeBoard] || null : null
    const pct = bestAccount ? bestAccount.percent : null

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

  function matchesOrthogonalFilters(comp, filters) {
    if (filters.groupId && filters.groupId !== 'all') {
      if (!Array.isArray(comp.groupIds) || !comp.groupIds.includes(filters.groupId)) return false
    }
    if (filters.officialMedal === 'yes' && comp.awardsMedals !== true) return false
    if (filters.officialMedal === 'no' && comp.awardsMedals !== false) return false
    if (filters.hasLeaderboard === 'yes' && comp.hasLeaderboard !== true) return false
    if (filters.hasLeaderboard === 'no' && comp.hasLeaderboard !== false) return false
    if (filters.phase === 'active' && comp.status !== 'active') return false
    if (filters.phase === 'closed' && comp.status !== 'closed') return false

    const query = (filters.search || '').trim().toLowerCase()
    if (query) {
      const parts = [comp.title || '', comp.slug || '', comp.metric || '', ...(comp.groupNames || [])]
      for (const acc of Object.values(comp.accounts || {})) {
        if (hasBoardParticipation(acc.public) || hasBoardParticipation(acc.private)) {
          parts.push(acc.accountName || '', acc.teamName || '')
        }
      }
      if (!parts.join(' ').toLowerCase().includes(query)) return false
    }
    return true
  }

  function phaseSortOrder(status) {
    if (status === 'active') return 0
    if (status === 'closed') return 1
    return 2
  }

  function medalSortRank(item) {
    const best = item.bestAccount
    if (!best) return 99
    if (best.medal) return MEDAL_PRIORITY[best.medal]
    if (best.unofficialMedal) return 10 + MEDAL_PRIORITY[best.unofficialMedal]
    if (best.percent !== null) return 20
    if (best.bestScore !== null) return 30
    return 99
  }

  function sortEvaluatedCompetitions(items, sortBy) {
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

        const ap = (a.bestAccount && a.bestAccount.percent != null) ? a.bestAccount.percent : Infinity
        const bp = (b.bestAccount && b.bestAccount.percent != null) ? b.bestAccount.percent : Infinity
        if (ap !== bp) return ap - bp
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      if (sortBy === 'iterations') {
        const ac = (a.bestAccount && a.bestAccount.iteration) ? a.bestAccount.iteration.changeCount : -1
        const bc = (b.bestAccount && b.bestAccount.iteration) ? b.bestAccount.iteration.changeCount : -1
        if (ac !== bc) return bc - ac
        const an = (a.bestAccount && a.bestAccount.iteration) ? a.bestAccount.iteration.totalRawScored : 0
        const bn = (b.bestAccount && b.bestAccount.iteration) ? b.bestAccount.iteration.totalRawScored : 0
        if (an !== bn) return bn - an
        const ap = (a.bestAccount && a.bestAccount.percent != null) ? a.bestAccount.percent : Infinity
        const bp = (b.bestAccount && b.bestAccount.percent != null) ? b.bestAccount.percent : Infinity
        if (ap !== bp) return ap - bp
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      if (sortBy === 'rank') {
        const ar = (a.bestAccount && a.bestAccount.rank != null) ? a.bestAccount.rank : Infinity
        const br = (b.bestAccount && b.bestAccount.rank != null) ? b.bestAccount.rank : Infinity
        if (ar !== br) return ar - br
        const ap = (a.bestAccount && a.bestAccount.percent != null) ? a.bestAccount.percent : Infinity
        const bp = (b.bestAccount && b.bestAccount.percent != null) ? b.bestAccount.percent : Infinity
        if (ap !== bp) return ap - bp
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      if (sortBy === 'medal') {
        const am = medalSortRank(a)
        const bm = medalSortRank(b)
        if (am !== bm) return am - bm
        const ap = (a.bestAccount && a.bestAccount.percent != null) ? a.bestAccount.percent : Infinity
        const bp = (b.bestAccount && b.bestAccount.percent != null) ? b.bestAccount.percent : Infinity
        if (ap !== bp) return ap - bp
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      if (sortBy === 'score') {
        const aHas = a.bestAccount && a.bestAccount.bestScore !== null
        const bHas = b.bestAccount && b.bestAccount.bestScore !== null
        if (aHas !== bHas) return aHas ? -1 : 1
        if (aHas && bHas) {
          const diff = b.bestAccount.bestScore - a.bestAccount.bestScore
          if (Math.abs(diff) > SCORE_EPS) return diff
        }
        const ap = (a.bestAccount && a.bestAccount.percent != null) ? a.bestAccount.percent : Infinity
        const bp = (b.bestAccount && b.bestAccount.percent != null) ? b.bestAccount.percent : Infinity
        if (ap !== bp) return ap - bp
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      if (sortBy === 'deadline') {
        const aActive = a.comp.status === 'active'
        const bActive = b.comp.status === 'active'
        if (aActive !== bActive) return aActive ? -1 : 1
        const at = deadlineTimestamp(a.comp.deadline)
        const bt = deadlineTimestamp(b.comp.deadline)
        if (at === null && bt !== null) return 1
        if (at !== null && bt === null) return -1
        if (at !== null && bt !== null && at !== bt) return aActive ? at - bt : bt - at
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      if (sortBy === 'recent') {
        const at =
          (a.bestAccount && a.bestAccount.iteration && a.bestAccount.iteration.latest && a.bestAccount.iteration.latest.at) ||
          (a.bestAccount && a.bestAccount.bestAt) ||
          a.comp.lastUpdatedAt ||
          ''
        const bt =
          (b.bestAccount && b.bestAccount.iteration && b.bestAccount.iteration.latest && b.bestAccount.iteration.latest.at) ||
          (b.bestAccount && b.bestAccount.bestAt) ||
          b.comp.lastUpdatedAt ||
          ''
        if (at !== bt) return bt.localeCompare(at)
        return (a.comp.title || '').localeCompare(b.comp.title || '')
      }

      // percent
      const ap = (a.bestAccount && a.bestAccount.percent != null) ? a.bestAccount.percent : Infinity
      const bp = (b.bestAccount && b.bestAccount.percent != null) ? b.bestAccount.percent : Infinity
      if (ap !== bp) return ap - bp
      const ar = (a.bestAccount && a.bestAccount.rank != null) ? a.bestAccount.rank : Infinity
      const br = (b.bestAccount && b.bestAccount.rank != null) ? b.bestAccount.rank : Infinity
      if (ar !== br) return ar - br
      const aHas = a.bestAccount && a.bestAccount.bestScore !== null
      const bHas = b.bestAccount && b.bestAccount.bestScore !== null
      if (aHas !== bHas) return aHas ? -1 : 1
      return (a.comp.title || '').localeCompare(b.comp.title || '')
    })
    return sorted
  }

  // ===== Optimization Tracking Helpers (1:1 parity with src/scoring.ts) =====

  const ACTIVE_ORCA_ITEM_STATUSES = new Set(['in-progress', 'waiting', 'needs-you'])
  const CLOSED_ORCA_ITEM_STATUSES = new Set(['done', 'canceled', 'cancelled'])
  const ORCA_ITEM_STATUS_PRIORITY = { 'needs-you': 0, 'in-progress': 1, waiting: 2, planned: 3 }

  function normalizeOrcaItemStatus(status) {
    if (typeof status !== 'string') return 'unknown'
    const normalized = status.trim().toLowerCase().replace(/_/g, '-')
    return normalized || 'unknown'
  }

  function isActiveOrcaItemStatus(status) {
    if (!status) return false
    return ACTIVE_ORCA_ITEM_STATUSES.has(normalizeOrcaItemStatus(status))
  }

  function isOpenOrcaItemStatus(status) {
    return !CLOSED_ORCA_ITEM_STATUSES.has(normalizeOrcaItemStatus(status))
  }

  function isRunningOrcaItem(item) {
    if (!item) return false
    const norm = normalizeOrcaItemStatus(item.status)
    if (CLOSED_ORCA_ITEM_STATUSES.has(norm)) return false
    return norm === 'in-progress' || (typeof item.activeWorkers === 'number' && item.activeWorkers > 0)
  }

  function clipCompactText(raw, maxLen) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim()
    if (s.length <= maxLen) return s
    return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
  }

  function normalizeServerName(raw) {
    const s = String(raw || '').trim()
    if (!s || s.toLowerCase() === 'local') return 'gpu3'
    return s
  }

  function compactGpuModel(raw) {
    const s = String(raw || '').trim()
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

  function compressGpuIndices(indices) {
    const unique = Array.from(
      new Set((indices || []).filter((n) => Number.isInteger(n) && n >= 0))
    ).sort((a, b) => a - b)
    if (unique.length === 0) return ''
    const parts = []
    let start = unique[0]
    let end = unique[0]
    function flush() {
      if (end - start >= 2) parts.push(`${start}-${end}`)
      else if (end > start) parts.push(`${start},${end}`)
      else parts.push(`${start}`)
    }
    for (let i = 1; i < unique.length; i += 1) {
      const cur = unique[i]
      if (cur === end + 1) end = cur
      else {
        flush()
        start = cur
        end = cur
      }
    }
    flush()
    return parts.join(',')
  }

  function summarizeCompetitionGpus(leases) {
    if (!leases || leases.length === 0) return null
    const sortedLeases = [...leases].sort((a, b) => {
      const sa = normalizeServerName(a.server)
      const sb = normalizeServerName(b.server)
      const cmp = sa.localeCompare(sb, undefined, { numeric: true })
      if (cmp !== 0) return cmp
      return (a.gpuIndex || 0) - (b.gpuIndex || 0)
    })
    const byServer = new Map()
    const modelCounts = new Map()
    let utilSum = 0
    let utilCount = 0
    for (const lease of sortedLeases) {
      const srv = normalizeServerName(lease.server)
      if (!byServer.has(srv)) byServer.set(srv, [])
      byServer.get(srv).push(lease.gpuIndex)
      const model = compactGpuModel(lease.gpuModel)
      modelCounts.set(model, (modelCounts.get(model) || 0) + 1)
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

  function pickPrimaryOrcaItem(items) {
    if (!items || items.length === 0) return null
    const sorted = [...items].sort((a, b) => {
      const pa = ORCA_ITEM_STATUS_PRIORITY[normalizeOrcaItemStatus(a.status)]
      const pb = ORCA_ITEM_STATUS_PRIORITY[normalizeOrcaItemStatus(b.status)]
      const ra = pa !== undefined ? pa : 9
      const rb = pb !== undefined ? pb : 9
      if (ra !== rb) return ra - rb
      if ((a.activeWorkers || 0) !== (b.activeWorkers || 0)) {
        return (b.activeWorkers || 0) - (a.activeWorkers || 0)
      }
      return (b.number || 0) - (a.number || 0)
    })
    return sorted[0] || null
  }

  function getOptimizationRsiDockerContainers(optimization) {
    if (!optimization) return []
    if (Array.isArray(optimization.rsiDockerContainers)) {
      return optimization.rsiDockerContainers
    }
    if (optimization.rsiDocker && Array.isArray(optimization.rsiDocker.containers)) {
      return optimization.rsiDocker.containers
    }
    return []
  }

  function isOptimizationRsiDockerAvailable(optimization) {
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

  function getOptimizationRsiDockerError(optimization) {
    if (!optimization) return null
    if (typeof optimization.rsiDockerError === 'string' && optimization.rsiDockerError.trim()) {
      return optimization.rsiDockerError.trim()
    }
    if (optimization.rsiDocker && typeof optimization.rsiDocker.error === 'string' && optimization.rsiDocker.error.trim()) {
      return optimization.rsiDocker.error.trim()
    }
    return null
  }

  function formatDockerStatusCompact(statusText) {
    const raw = String(statusText || '').trim()
    if (!raw) return 'Up'
    const cleaned = raw.replace(/\s*\((?:healthy|unhealthy|health:\s*starting)\)/gi, '').trim()
    const compact = cleaned
      .replace(/Less than a second/gi, '<1s')
      .replace(/About a minute/gi, '~1m')
      .replace(/About an hour/gi, '~1h')
      .replace(/(\d+)\s*seconds?/gi, '$1s')
      .replace(/(\d+)\s*minutes?/gi, '$1m')
      .replace(/(\d+)\s*hours?/gi, '$1h')
      .replace(/(\d+)\s*days?/gi, '$1d')
      .replace(/(\d+)\s*weeks?/gi, '$1w')
      .replace(/(\d+)\s*months?/gi, '$1mo')
      .replace(/\ba second\b/gi, '1s')
      .replace(/\ba minute\b/gi, '1m')
      .replace(/\ban hour\b/gi, '1h')
      .replace(/\ba day\b/gi, '1d')
      .replace(/\s+/g, ' ')
      .trim()
    return clipCompactText(compact || raw, 20)
  }

  function computeOptimizationSummary(optimization) {
    const empty = {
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
    const dockerContainers = getOptimizationRsiDockerContainers(optimization)
    const dockerAvail = isOptimizationRsiDockerAvailable(optimization)
    const dockerCompSet = new Set()
    for (const c of dockerContainers) {
      if (c && typeof c.competition === 'string' && c.competition.trim()) {
        dockerCompSet.add(c.competition.trim())
      }
    }
    if (optimization.summary && typeof optimization.summary === 'object') {
      const s = optimization.summary
      return {
        runningTaskCount: Number.isFinite(s.runningTaskCount) ? s.runningTaskCount : 0,
        needsYouTaskCount: Number.isFinite(s.needsYouTaskCount) ? s.needsYouTaskCount : 0,
        activeWorkerCount: Number.isFinite(s.activeWorkerCount) ? s.activeWorkerCount : 0,
        cloudScoringCount: Number.isFinite(s.cloudScoringCount) ? s.cloudScoringCount : 0,
        cloudScoringCompCount: Number.isFinite(s.cloudScoringCompCount) ? s.cloudScoringCompCount : 0,
        unboundActiveItems: Array.isArray(s.unboundActiveItems)
          ? s.unboundActiveItems.map((it) => ({
              ...it,
              status: normalizeOrcaItemStatus(it.status),
              activeWorkers: Number.isFinite(it.activeWorkers) ? Math.max(0, Math.round(it.activeWorkers)) : 0
            }))
          : [],
        rsiDockerCount: Number.isFinite(s.rsiDockerCount) ? s.rsiDockerCount : dockerContainers.length,
        rsiDockerCompCount: Number.isFinite(s.rsiDockerCompCount) ? s.rsiDockerCompCount : dockerCompSet.size,
        rsiDockerAvailable:
          typeof s.rsiDockerAvailable === 'boolean' ? s.rsiDockerAvailable : dockerAvail
      }
    }

    let runningTaskCount = 0
    let needsYouTaskCount = 0
    let activeWorkerCount = 0
    const unboundRaw = []

    if (optimization.orcaItems && Array.isArray(optimization.orcaItems.items)) {
      for (const item of optimization.orcaItems.items) {
        if (!item) continue
        const normStatus = normalizeOrcaItemStatus(item.status)
        if (!isOpenOrcaItemStatus(normStatus)) continue
        const workers =
          typeof item.activeWorkers === 'number' && Number.isFinite(item.activeWorkers)
            ? Math.max(0, Math.round(item.activeWorkers))
            : 0
        activeWorkerCount += workers
        if (normStatus === 'in-progress' || workers > 0) runningTaskCount += 1
        if (normStatus === 'needs-you') needsYouTaskCount += 1
        if (!item.matchedSlug && (normStatus === 'in-progress' || normStatus === 'needs-you' || workers > 0)) {
          const compact = {
            number: item.number,
            status: normStatus,
            title: clipCompactText(item.title, 96),
            activeWorkers: workers
          }
          if (item.waitText && String(item.waitText).trim()) {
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
      return (b.number || 0) - (a.number || 0)
    })

    let cloudScoringCount = 0
    let cloudScoringCompCount = 0
    if (optimization.cloudScoring && optimization.cloudScoring.bySlug) {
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

    return {
      runningTaskCount,
      needsYouTaskCount,
      activeWorkerCount,
      cloudScoringCount,
      cloudScoringCompCount,
      unboundActiveItems: unboundRaw.slice(0, 8),
      rsiDockerCount: dockerContainers.length,
      rsiDockerCompCount: dockerCompSet.size,
      rsiDockerAvailable: dockerAvail
    }
  }

  function buildOptimizationIndex(optimization) {
    const map = new Map()
    if (!optimization || !optimization.enabled) return map

    const leasesBySlug = new Map()
    const itemsBySlug = new Map()
    const ledgerBySlug = new Map()
    const cloudBySlug = new Map()
    const dockerBySlug = new Map()

    if (optimization.gpuPool && Array.isArray(optimization.gpuPool.leases)) {
      for (const lease of optimization.gpuPool.leases) {
        if (!lease || !lease.matchedSlug) continue
        if (!leasesBySlug.has(lease.matchedSlug)) leasesBySlug.set(lease.matchedSlug, [])
        leasesBySlug.get(lease.matchedSlug).push(lease)
      }
    }
    if (optimization.orcaItems && Array.isArray(optimization.orcaItems.items)) {
      for (const rawItem of optimization.orcaItems.items) {
        if (!rawItem || !rawItem.matchedSlug) continue
        const item = { ...rawItem, status: normalizeOrcaItemStatus(rawItem.status) }
        if (!itemsBySlug.has(item.matchedSlug)) itemsBySlug.set(item.matchedSlug, [])
        itemsBySlug.get(item.matchedSlug).push(item)
      }
    }
    if (optimization.ledger && optimization.ledger.bySlug) {
      for (const [slug, entries] of Object.entries(optimization.ledger.bySlug)) {
        if (Array.isArray(entries) && entries.length > 0) {
          ledgerBySlug.set(slug, entries)
        }
      }
    }
    if (optimization.cloudScoring && optimization.cloudScoring.bySlug) {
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
      if (!c || typeof c.competition !== 'string' || !c.competition.trim()) continue
      const slug = c.competition.trim()
      if (!dockerBySlug.has(slug)) dockerBySlug.set(slug, [])
      dockerBySlug.get(slug).push(c)
    }

    const allSlugs = new Set([
      ...leasesBySlug.keys(),
      ...itemsBySlug.keys(),
      ...ledgerBySlug.keys(),
      ...cloudBySlug.keys(),
      ...dockerBySlug.keys()
    ])
    for (const slug of allSlugs) {
      const leases = leasesBySlug.get(slug) || []
      const items = itemsBySlug.get(slug) || []
      const ledger = ledgerBySlug.get(slug) || []
      const cloud = cloudBySlug.get(slug)
      const cloudScoringCount = cloud ? cloud.count : 0
      const cloudScoringItems = cloud ? cloud.items : []
      const rsiDockerContainers = dockerBySlug.get(slug) || []
      const rsiDockerCount = rsiDockerContainers.length
      const gpu = summarizeCompetitionGpus(leases)
      const primaryItem = pickPrimaryOrcaItem(items)
      const activeWorkers = items.reduce(
        (sum, it) =>
          sum +
          (typeof it.activeWorkers === 'number' && Number.isFinite(it.activeWorkers)
            ? Math.max(0, it.activeWorkers)
            : 0),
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

  function formatVramPair(usedMb, totalMb) {
    if (typeof usedMb !== 'number' || !Number.isFinite(usedMb)) return '—'
    const uGb = usedMb / 1024
    const uStr = uGb >= 10 ? uGb.toFixed(0) : uGb.toFixed(1)
    if (typeof totalMb === 'number' && Number.isFinite(totalMb) && totalMb > 0) {
      const tGb = Math.round(totalMb / 1024)
      return `${uStr}/${tGb}G`
    }
    return `${uStr}G`
  }

  function formatTtlShort(ttlSec) {
    if (typeof ttlSec !== 'number' || !Number.isFinite(ttlSec)) return '—'
    if (ttlSec <= 0) return '0m'
    if (ttlSec < 3600) return `${Math.max(1, Math.round(ttlSec / 60))}m`
    const hrs = ttlSec / 3600
    return hrs >= 10 ? `${Math.round(hrs)}h` : `${hrs.toFixed(1)}h`
  }

  function formatItemStatusBadge(status) {
    const st = normalizeOrcaItemStatus(status)
    if (st === 'in-progress') return { icon: '▶', label: 'In progress', cls: 'is-item-active' }
    if (st === 'needs-you') return { icon: '🟠', label: 'Needs you', cls: 'is-item-needs' }
    if (st === 'waiting') return { icon: '⏸', label: 'Waiting', cls: 'is-item-wait' }
    if (st === 'planned') return { icon: '📋', label: 'Planned', cls: 'is-item-plan' }
    return { icon: '•', label: status || 'Item', cls: '' }
  }

  function formatLedgerStatusClass(status) {
    const st = String(status || '').toLowerCase()
    if (st.includes('fixed') || st.includes('completed') && !st.includes('no_beat')) return 'is-beat'
    if (st.includes('stop') || st.includes('fail') || st.includes('error')) return 'is-behind'
    if (st.includes('run')) return 'is-official'
    return ''
  }

  function filterAndEvaluateCompetitions(competitions, filters, nowMs, optimization, primaryAccountId) {
    const optIndex = optimization && optimization.enabled ? buildOptimizationIndex(optimization) : null
    const result = []
    for (const comp of competitions || []) {
      if (!matchesOrthogonalFilters(comp, filters)) continue
      const optView = optIndex ? optIndex.get(comp.slug) || null : null
      if (filters.onlyRunning && !(optView && optView.isRunning)) continue
      const evaluated = evaluateCompetition(
        comp,
        filters.boardMode,
        filters.accountId,
        nowMs,
        primaryAccountId
      )
      if (optView) evaluated.optimization = optView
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

  function computeKpiSummary(evaluated, totalCompetitions) {
    const officialMedals = emptyMedalCounts()
    const unofficialMedals = emptyMedalCounts()
    const primaryOfficialMedals = emptyMedalCounts()
    const primaryUnofficialMedals = emptyMedalCounts()
    const overallOfficialMedals = emptyMedalCounts()
    const overallUnofficialMedals = emptyMedalCounts()
    let activeCount = 0
    let closedCount = 0
    let participatedCount = 0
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

      if (item.bestAccount && (item.bestAccount.rank !== null || item.bestAccount.bestScore !== null)) {
        participatedCount += 1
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
        item.sotaComparison &&
        item.sotaComparison.status !== 'none' &&
        item.bestAccount &&
        item.bestAccount.bestScore !== null
      ) {
        withSota += 1
        if (item.sotaComparison.status === 'beat') surpassedSota += 1
      }

      if (
        item.primarySotaComparison &&
        item.primarySotaComparison.status !== 'none' &&
        item.primaryAccount &&
        item.primaryAccount.bestScore !== null
      ) {
        primaryWithSota += 1
        if (item.primarySotaComparison.status === 'beat') primarySurpassedSota += 1
      }

      if (
        item.overallSotaComparison &&
        item.overallSotaComparison.status !== 'none' &&
        item.overallBestAccount &&
        item.overallBestAccount.bestScore !== null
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
      participatedCount,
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

  function computeAccountSummaries(competitions, accounts, filters) {
    const scoped = (competitions || []).filter((comp) => matchesOrthogonalFilters(comp, filters))
    const rows = []

    for (const account of accounts || []) {
      const officialMedals = emptyMedalCounts()
      const unofficialMedals = emptyMedalCounts()
      let participated = 0
      let ranked = 0
      let top1 = 0
      let top5 = 0
      let top10 = 0
      let bestPercent = null
      let surpassedSota = 0

      for (const comp of scoped) {
        const entry = comp.accounts && comp.accounts[account.id]
        if (!entry) continue
        const activeBoard = resolveActiveBoard(comp, filters.boardMode, account.id)
        const boardRes = entry[activeBoard]
        if (!hasBoardResult(boardRes)) continue

        const view = buildAccountView(entry, comp, activeBoard)
        participated += 1

        if (view.rank !== null && view.total !== null && view.percent !== null) {
          ranked += 1
          addMedal(officialMedals, view.medal)
          addMedal(unofficialMedals, view.unofficialMedal)
          if (view.percent <= 1) top1 += 1
          if (view.percent <= 5) top5 += 1
          if (view.percent <= 10) top10 += 1
          if (bestPercent === null || view.percent < bestPercent) bestPercent = view.percent
        }
        const sotaCmp = compareWithSota(comp, activeBoard, view.bestScore)
        if (sotaCmp.status === 'beat') surpassedSota += 1
      }

      rows.push({
        accountId: account.id,
        accountName: account.name,
        isTest: Boolean(account.isTest),
        participated,
        ranked,
        officialMedals,
        unofficialMedals,
        top1,
        top5,
        top10,
        bestPercent,
        surpassedSota
      })
    }

    rows.sort((a, b) => {
      if (a.isTest !== b.isTest) return a.isTest ? 1 : -1
      if (a.officialMedals.gold !== b.officialMedals.gold)
        return b.officialMedals.gold - a.officialMedals.gold
      if (a.officialMedals.total !== b.officialMedals.total)
        return b.officialMedals.total - a.officialMedals.total
      if (a.top10 !== b.top10) return b.top10 - a.top10
      if (a.participated !== b.participated) return b.participated - a.participated
      return (a.accountName || '').localeCompare(b.accountName || '')
    })

    return rows
  }

  // ===== Native Inline SVG Iteration Chart =====

  function buildIterationSvgChart(item, gradIdx) {
    const bestAcc = item.bestAccount
    const iter = bestAcc && bestAcc.iteration
    if (!iter || !iter.validPoints || iter.validPoints.length < 2) return null

    const pts = iter.validPoints
    const dir = item.comp.direction
    const orient = (score) => (dir === 'lower' ? -score : score)

    const orientedScores = pts.map((p) => orient(p.score))
    let dataMin = Math.min(...orientedScores)
    let dataMax = Math.max(...orientedScores)
    const dataSpan = dataMax - dataMin

    const refLines = []
    const sotaScore =
      item.sotaComparison && typeof item.sotaComparison.sotaScore === 'number'
        ? item.sotaComparison.sotaScore
        : null
    if (sotaScore !== null) {
      const oSota = orient(sotaScore)
      const margin = dataSpan > SCORE_EPS ? dataSpan * 2.2 : Math.max(Math.abs(dataMax) * 0.15, 0.05)
      if (oSota >= dataMin - margin && oSota <= dataMax + margin) {
        refLines.push({
          oriented: oSota,
          label: `SOTA ${formatScore(sotaScore)}`,
          color: 'var(--krb-chart-sota, #10b981)'
        })
      }
    }

    const targetGap = item.medalGap && item.medalGap.nextTarget
    if (targetGap && typeof targetGap.cutoffScore === 'number') {
      const oCut = orient(targetGap.cutoffScore)
      const margin = dataSpan > SCORE_EPS ? dataSpan * 2.2 : Math.max(Math.abs(dataMax) * 0.15, 0.05)
      if (oCut >= dataMin - margin && oCut <= dataMax + margin) {
        refLines.push({
          oriented: oCut,
          label: `${MEDAL_EMOJI[targetGap.tier] || ''}${MEDAL_SHORT[targetGap.tier] || ''} ${targetGap.cutoffDisplayScore}`,
          color:
            targetGap.tier === 'gold'
              ? 'var(--krb-chart-gold, #eab308)'
              : targetGap.tier === 'silver'
                ? 'var(--krb-chart-silver, #94a3b8)'
                : 'var(--krb-chart-bronze, #d97706)'
        })
      }
    }

    let yMin = dataMin
    let yMax = dataMax
    for (const r of refLines) {
      if (r.oriented < yMin) yMin = r.oriented
      if (r.oriented > yMax) yMax = r.oriented
    }

    const span = yMax - yMin
    const padSpan = span > SCORE_EPS ? span * 0.14 : 1
    const domMin = span > SCORE_EPS ? yMin - padSpan : yMin - 0.5
    const domMax = span > SCORE_EPS ? yMax + padSpan : yMax + 0.5

    const W = 376
    const H = 72
    const padL = 8
    const padR = 8
    const padT = 24
    const padB = 6
    const plotW = W - padL - padR
    const plotH = H - padT - padB

    const mapX = (i) => padL + (pts.length === 1 ? plotW / 2 : (i / (pts.length - 1)) * plotW)
    const mapY = (oVal) => {
      const norm = (oVal - domMin) / (domMax - domMin)
      return padT + (1 - Math.max(0, Math.min(1, norm))) * plotH
    }

    const coords = pts.map((pt, i) => ({
      x: Number(mapX(i).toFixed(1)),
      y: Number(mapY(orientedScores[i]).toFixed(1)),
      pt,
      isFirst: i === 0,
      isLast: i === pts.length - 1
    }))

    const linePts = coords.map((c) => `${c.x},${c.y}`).join(' ')
    const areaPath =
      `M ${coords[0].x},${H - padB} ` +
      coords.map((c) => `L ${c.x},${c.y}`).join(' ') +
      ` L ${coords[coords.length - 1].x},${H - padB} Z`

    const gradId = `krb-g-${gradIdx}`
    const strokeColor =
      item.sotaComparison && item.sotaComparison.status === 'beat'
        ? 'var(--krb-chart-beat, #10b981)'
        : 'var(--krb-chart-line, #3b82f6)'

    const hasNearbyPoint = (isRight, yCandidate) =>
      coords.some((c) => {
        const inZone = isRight ? c.x >= W * 0.52 : c.x <= W * 0.48
        return inZone && Math.abs(c.y - yCandidate) < 10
      })

    const refSvg = refLines
      .map((r, idx) => {
        const ry = Number(mapY(r.oriented).toFixed(1))
        const isRight = idx === 0
        const anchorX = isRight ? W - padR : padL + 2
        const textAnchor = isRight ? 'end' : 'start'
        let labelY
        if (ry <= padT + 8) {
          // Reserved top clearance band [0..20], cleanly above topmost dot (padT=24)
          labelY = 11.5
        } else {
          const aboveY = Number(Math.max(11.5, ry - 5.5).toFixed(1))
          const belowY = Number(Math.min(H - 2, ry + 10).toFixed(1))
          labelY = hasNearbyPoint(isRight, aboveY - 3) && !hasNearbyPoint(isRight, belowY - 3)
            ? belowY
            : aboveY
        }
        return (
          `<line class="krb-svg-ref-line" x1="${padL}" y1="${ry}" x2="${W - padR}" y2="${ry}" stroke="${r.color}" stroke-width="1" stroke-dasharray="3 2.5" stroke-opacity="0.72" />` +
          `<text class="krb-svg-ref-label" x="${anchorX}" y="${labelY}" text-anchor="${textAnchor}" fill="${r.color}" font-size="9" font-weight="600" font-family="SF Mono, ui-monospace, Menlo, monospace">${escapeHtml(r.label)}</text>`
        )
      })
      .join('')

    const dotsSvg = coords
      .map((c) => {
        if (c.pt.isNewBest) {
          return `<circle class="krb-svg-dot-best" cx="${c.x}" cy="${c.y}" r="3.0" fill="var(--krb-chart-best, #eab308)" stroke="var(--krb-chart-bg, var(--krb-surface, #fff))" stroke-width="1.2"><title>${escapeHtml(`★ 新高 ${formatScore(c.pt.score)} (${formatDateTimeShort(c.pt.at)})`)}</title></circle>`
        }
        if (c.isLast) {
          return (
            `<circle class="krb-svg-dot-halo" cx="${c.x}" cy="${c.y}" r="4.6" fill="${strokeColor}" fill-opacity="0.2" />` +
            `<circle class="krb-svg-dot-last" cx="${c.x}" cy="${c.y}" r="2.6" fill="${strokeColor}" stroke="var(--krb-chart-bg, var(--krb-surface, #fff))" stroke-width="1.1"><title>${escapeHtml(`最新 ${formatScore(c.pt.score)} (${formatDateTimeShort(c.pt.at)})`)}</title></circle>`
          )
        }
        if (c.isFirst) {
          return `<circle class="krb-svg-dot-first" cx="${c.x}" cy="${c.y}" r="2.3" fill="var(--krb-chart-bg, var(--krb-surface, #fff))" stroke="${strokeColor}" stroke-width="1.35"><title>${escapeHtml(`首次 ${formatScore(c.pt.score)} (${formatDateTimeShort(c.pt.at)})`)}</title></circle>`
        }
        return `<circle class="krb-svg-dot-mid" cx="${c.x}" cy="${c.y}" r="1.6" fill="${strokeColor}" fill-opacity="0.68"><title>${escapeHtml(`${formatScore(c.pt.score)} (${formatDateTimeShort(c.pt.at)})`)}</title></circle>`
      })
      .join('')

    const svg =
      `<svg class="krb-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="分数迭代趋势图">` +
      `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.22" />` +
      `<stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.0" />` +
      `</linearGradient></defs>` +
      refSvg +
      `<path class="krb-svg-area" d="${areaPath}" fill="url(#${gradId})" />` +
      `<polyline points="${linePts}" class="krb-svg-line" fill="none" stroke="${strokeColor}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />` +
      dotsSvg +
      `</svg>`

    return { svg, refCount: refLines.length, pointCount: pts.length }
  }

  // ===== Render Helpers =====

  function detect4pdGroup(groups) {
    if (!Array.isArray(groups)) return null
    return groups.find((g) => /4pd/i.test(g.name || '')) || null
  }

  function cardAccentClass(item) {
    const best = item.bestAccount
    const tier = best ? best.medal || best.unofficialMedal : null
    if (tier === 'gold') return 'accent-gold'
    if (tier === 'silver') return 'accent-silver'
    if (tier === 'bronze') return 'accent-bronze'
    if (item.comp.awardsMedals === true) return 'accent-official'
    return 'accent-neutral'
  }

  function hasNonDefaultFilterDrawerState(uiState, defaultRes, activeAccountId) {
    if (!uiState) return false
    if (uiState.search && String(uiState.search).trim() !== '') return true
    if (uiState.groupId && uiState.groupId !== 'all') return true
    if (uiState.officialMedal && uiState.officialMedal !== 'all') return true
    if (uiState.hasLeaderboard && uiState.hasLeaderboard !== 'all') return true
    if (uiState.boardMode && uiState.boardMode !== 'auto') return true
    if (uiState.phase === 'closed') return true
    if (uiState.sortBy && uiState.sortBy !== 'official-deadline') return true
    const defId = defaultRes && defaultRes.accountFilterId ? defaultRes.accountFilterId : 'all'
    if (uiState.accountId && activeAccountId && activeAccountId !== defId) return true
    return false
  }

  // ===== v1.0.0 Unified Board Helpers (1:1 parity with src/scoring.ts) =====

  function formatUsdCompact(amount) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return ''
    if (amount >= 1000000) {
      const m = amount / 1000000
      const s = Number.isInteger(m) ? String(m) : m.toFixed(1).replace(/\.0$/, '')
      return `$${s}M`
    }
    if (amount >= 1000) {
      const k = amount / 1000
      const s = Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, '')
      return `$${s}K`
    }
    return `$${Math.round(amount)}`
  }

  function normalizePrizeDisplay(comp) {
    if (!comp || typeof comp !== 'object') return null
    const usdRaw =
      typeof comp.prizeUsd === 'number' && Number.isFinite(comp.prizeUsd)
        ? comp.prizeUsd
        : typeof comp.prize_usd === 'number' && Number.isFinite(comp.prize_usd)
          ? comp.prize_usd
          : null
    if (usdRaw !== null && usdRaw > 0) {
      return { kind: 'money', text: formatUsdCompact(usdRaw), usd: usdRaw }
    }
    const rawText = String(comp.prize || comp.rewardText || comp.reward_text || '').trim()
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
        const mult = unit === 'm' ? 1000000 : unit === 'k' ? 1000 : 1
        const usd = base * mult
        return { kind: 'money', text: formatUsdCompact(usd), usd }
      }
    }
    return null
  }

  function pctToBarPos(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return null
    const c = Math.max(0, Math.min(100, pct))
    return Number((100 * (1 - Math.sqrt(c / 100))).toFixed(1))
  }

  function formatTopPctCompact(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—'
    const c = Math.max(0, Math.min(100, pct))
    if (c < 1) return `${c.toFixed(2).replace(/0$/, '')}%`
    if (c < 10) return `${c.toFixed(1)}%`
    return `${c.toFixed(1).replace(/\.0$/, '')}%`
  }

  function formatOutcomeGapPct(pct) {
    if (!Number.isFinite(pct) || pct <= 0) return '0%'
    if (pct < 0.1) return `${pct.toFixed(2)}%`
    if (pct < 10) return `${pct.toFixed(1).replace(/\.0$/, '')}%`
    return `${Math.round(pct)}%`
  }

  function normalizeScoreDirection(direction) {
    const d = String(direction || '').trim().toLowerCase()
    if (d === 'lower' || d === 'minimize') return 'lower'
    if (d === 'higher' || d === 'maximize') return 'higher'
    return null
  }

  function isMinimizeDirection(direction) {
    return normalizeScoreDirection(direction) === 'lower'
  }

  function computeBaselineOutcome(score, baseline, direction, opts) {
    const pendingCount = Math.max(0, Number((opts && opts.pendingCount) || 0))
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
    if (absDiff <= SCORE_EPS) {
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
    const main = pct !== null && pct >= 0.05 ? `差 ${formatOutcomeGapPct(pct)}` : `差 ${absDeltaText}`
    const sub = pct !== null && pct >= 0.05 ? `差 ${absDeltaText}` : isLower ? '越低越好' : `差 ${absDeltaText}`
    return {
      kind: isClose ? 'close' : 'gap',
      tileMain: main,
      tileSub: sub,
      gapPct: pct,
      advantageDelta: advantage
    }
  }

  function resolveFairRank(account, openSota, fallbackTotal) {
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
    let rankMin = null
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
    return { rankMin, rawRank, total, percentMin, rawPercent, isTiedCluster }
  }

  function scoresEqualForTie(a, b) {
    const diff = Math.abs(a - b)
    if (diff <= 1e-6) return true
    return formatCompactScore(a) === formatCompactScore(b) && diff <= 5e-4 * Math.max(1, Math.abs(b))
  }

  function detectTieCluster(opts) {
    if (!opts || !opts.isOfficialMedal || !opts.cutoffs) return null
    const { cutoffs, bestScore, fairRank } = opts
    const isLower = isMinimizeDirection(opts.direction)
    const gScore = cutoffs.gold && typeof cutoffs.gold.score === 'number' ? cutoffs.gold.score : null
    const sScore = cutoffs.silver && typeof cutoffs.silver.score === 'number' ? cutoffs.silver.score : null
    const bScore = cutoffs.bronze && typeof cutoffs.bronze.score === 'number' ? cutoffs.bronze.score : null
    let clusterScore = null
    let crossedBoundaryRank = null
    if (gScore !== null && sScore !== null && scoresEqualForTie(gScore, sScore)) {
      clusterScore = sScore
    } else if (sScore !== null && bScore !== null && scoresEqualForTie(sScore, bScore)) {
      clusterScore = bScore
    } else if (
      fairRank &&
      fairRank.isTiedCluster &&
      bestScore !== null &&
      fairRank.rankMin !== null &&
      fairRank.rawRank !== null
    ) {
      for (const tierLine of [cutoffs.gold, cutoffs.silver, cutoffs.bronze]) {
        if (tierLine && fairRank.rankMin <= tierLine.rank && fairRank.rawRank > tierLine.rank) {
          clusterScore = bestScore
          crossedBoundaryRank = tierLine.rank
          break
        }
      }
    }
    if (clusterScore === null) return null
    const total = (fairRank && fairRank.total) || cutoffs.total || null
    const startRank =
      bestScore !== null && scoresEqualForTie(bestScore, clusterScore) && fairRank && fairRank.rankMin !== null
        ? fairRank.rankMin
        : opts.openSota &&
            scoresEqualForTie(opts.openSota.score, clusterScore) &&
            opts.openSota.projectedRankMin != null
          ? opts.openSota.projectedRankMin
          : cutoffs.gold && scoresEqualForTie(cutoffs.gold.score, clusterScore)
            ? cutoffs.gold.rank
            : cutoffs.silver && scoresEqualForTie(cutoffs.silver.score, clusterScore)
              ? cutoffs.silver.rank
              : cutoffs.bronze
                ? cutoffs.bronze.rank
                : null
    const endRank =
      bestScore !== null && scoresEqualForTie(bestScore, clusterScore) && fairRank && fairRank.rawRank !== null
        ? Math.max(fairRank.rawRank, crossedBoundaryRank || (cutoffs.bronze && cutoffs.bronze.rank) || fairRank.rawRank)
        : (cutoffs.bronze && cutoffs.bronze.rank) || startRank
    const startPct = computePercent(startRank, total)
    const endPct = computePercent(endRank, total)
    const scoreText = formatCompactScore(clusterScore)
    const breakNeedText = isLower ? `需<${scoreText}` : `需>${scoreText}`
    const label =
      startRank !== null && endRank !== null && endRank > startRank
        ? `${scoreText} 同分扎堆 #${startRank}~#${endRank}+`
        : `${scoreText} 同分扎堆`
    return { score: clusterScore, scoreText, startRank, endRank, startPct, endPct, breakNeedText, label }
  }

  function computePersonalMedalStatus(opts) {
    const { isOfficialMedal, isClosed, activeBoard, bestScore, fairRank, cutoffs, tieCluster } = opts
    const isFinalPrivate = Boolean(isClosed && activeBoard === 'private')
    const isClosedPublicFallback = Boolean(isClosed && activeBoard !== 'private')
    const pendingCount = Math.max(0, Number(opts.pendingCount || 0))
    const isLower = isMinimizeDirection(opts.direction)
    if (!isOfficialMedal) {
      if (fairRank && fairRank.percentMin !== null) {
        return { kind: 'no-official', text: `⚪ 无官方牌 · Top ${formatTopPctCompact(fairRank.percentMin)}` }
      }
      if (bestScore !== null) return { kind: 'no-official', text: '⚪ 无官方牌 · 已出分' }
      return { kind: 'no-official', text: pendingCount > 0 ? '⚪ 无官方牌 · 计分中' : '⚪ 无官方牌 · 未出分' }
    }
    if (bestScore === null && (!fairRank || fairRank.rankMin === null)) {
      return { kind: 'none', text: pendingCount > 0 ? '计分中' : '未出分' }
    }
    if (isFinalPrivate) {
      const officialRank = (fairRank && (fairRank.rawRank ?? fairRank.rankMin)) || null
      const officialTier =
        officialRank !== null && fairRank && fairRank.total !== null
          ? medalForRank(officialRank, fairRank.total)
          : null
      const tieInfo =
        fairRank && fairRank.isTiedCluster && fairRank.rankMin !== null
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
    if (
      tieCluster &&
      bestScore !== null &&
      scoresEqualForTie(bestScore, tieCluster.score) &&
      fairRank &&
      fairRank.isTiedCluster
    ) {
      return {
        kind: 'tie',
        text: `并列#${fairRank.rankMin} · 顺位#${fairRank.rawRank} (${tieCluster.breakNeedText})`
      }
    }
    const effectiveRank = (fairRank && (fairRank.rankMin ?? fairRank.rawRank)) || null
    const tier =
      effectiveRank !== null && fairRank && fairRank.total !== null
        ? medalForRank(effectiveRank, fairRank.total)
        : null
    const tieSuffix = fairRank && fairRank.isTiedCluster ? ' (并列)' : ''
    const pubPrefix = isClosedPublicFallback ? '公榜' : ''
    if (tier === 'gold') return { kind: 'gold', text: `🥇 ${pubPrefix}金牌位${tieSuffix}` }
    if (tier === 'silver') {
      const gScore = cutoffs && cutoffs.gold ? cutoffs.gold.score : null
      if (!isClosed && bestScore !== null && gScore !== null) {
        const gap = isLower ? bestScore - gScore : gScore - bestScore
        if (gap > 1e-9) return { kind: 'silver', text: `🥈 银牌位${tieSuffix} · 距🥇差 ${formatCompactScore(gap)}` }
      }
      return { kind: 'silver', text: `🥈 ${pubPrefix}银牌位${tieSuffix}` }
    }
    if (tier === 'bronze') {
      const sScore = cutoffs && cutoffs.silver ? cutoffs.silver.score : null
      if (!isClosed && bestScore !== null && sScore !== null) {
        const gap = isLower ? bestScore - sScore : sScore - bestScore
        if (gap > 1e-9) return { kind: 'bronze', text: `🥉 铜牌位${tieSuffix} · 距🥈差 ${formatCompactScore(gap)}` }
      }
      return { kind: 'bronze', text: `🥉 ${pubPrefix}铜牌位${tieSuffix}` }
    }
    const bLine = cutoffs && cutoffs.bronze ? cutoffs.bronze : null
    if (!isClosed && bestScore !== null && bLine) {
      const gap = isLower ? bestScore - bLine.score : bLine.score - bestScore
      if (gap > 1e-9) return { kind: 'none', text: `无牌 · 距🥉差 ${formatCompactScore(gap)}` }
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

  function partitionCompetitionsForBoard(evaluated) {
    const officialActive = []
    const nonMedalActive = []
    const closed = []
    for (const item of evaluated || []) {
      if (item.comp.status === 'closed') closed.push(item)
      else if (item.comp.awardsMedals === true) officialActive.push(item)
      else nonMedalActive.push(item)
    }
    return { officialActive, nonMedalActive, closed }
  }

  function escapeRegExpToken(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable) {
    const st = String((exp && exp.status) || '').trim().toLowerCase()
    if (st === 'failed' || st === 'error' || st === 'canceled' || st === 'cancelled') return false
    if (st === 'running') {
      if (!liveDockerAvailable) return true
      if (!Array.isArray(liveDockers) || liveDockers.length === 0) return false
    }
    if (Array.isArray(liveDockers) && liveDockers.length > 0 && exp && exp.run_id) {
      const rid = String(exp.run_id).trim().toLowerCase()
      if (!rid) return false
      const tokenRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExpToken(rid)}(?:[^a-z0-9]|$)`)
      for (const d of liveDockers) {
        if (d && d.competition && exp.competition && d.competition !== exp.competition) continue
        const drid = String((d && d.run_id) || '').trim().toLowerCase()
        if (drid && drid === rid) return true
        const cname = String((d && d.container_name) || '').trim().toLowerCase()
        if (!cname) continue
        if (cname === rid || tokenRe.test(cname)) return true
      }
    }
    return false
  }

  function isRunningCampaignV1Exp(exp) {
    return Boolean(exp && exp.engine === 'campaign_v1' && String(exp.status || '').trim().toLowerCase() === 'running')
  }

  function isEmptyScoreExperiment(exp, liveDockers, liveDockerAvailable) {
    if (!exp) return true
    const st = String(exp.status || '').trim().toLowerCase()
    if (st === 'running' || st === 'pending' || st === 'scoring') return false
    if (exp.sota_verdict === 'pending') return false
    if (isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)) return false
    const hasCv = typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
    const hasBest = typeof exp.best_score === 'number' && Number.isFinite(exp.best_score)
    const hasPub = typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)
    const hasPriv = typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)
    return !(hasCv || hasBest || hasPub || hasPriv)
  }

  function classifyExperimentCvScheme(exp) {
    const hasCv = exp && typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
    const hasLb =
      exp &&
      ((typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) ||
        (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)))
    if (!hasCv) {
      if (exp && exp.engine === 'campaign_v1' && typeof exp.best_score === 'number' && Number.isFinite(exp.best_score)) {
        return { key: 'campaign_v1_best', badge: 'campaign_v1', tone: 'proxy', groupTitle: 'campaign_v1 评测分', hint: '仅组内互比', comparable: true, order: 20 }
      }
      if (hasLb) {
        return { key: 'lb_only', badge: '仅LB/无CV', tone: 'none', groupTitle: '仅官方 LB（无 CV）', hint: '以 LB 为准', comparable: true, order: 80 }
      }
      return { key: 'no_score', badge: '', tone: 'none', groupTitle: '无 CV 且无 LB 空记录', hint: '无分记录', comparable: false, order: 99 }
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
          (exp.details && exp.details.description) || '',
          (exp.details && exp.details.notes) || ''
        ]
          .join(' ')
          .toLowerCase()
      : schemeLow
    if (schemeLow.includes('v4-sparse') || (useNarrativeFallback && allLow.includes('v4-sparse'))) {
      return { key: 'v4_sparse', badge: 'v4-sparse', tone: 'v4', groupTitle: 'v4-sparse-multi', hint: '可互比', comparable: true, order: 10 }
    }
    if (schemeLow.includes('v2 frozen') || /\bv2\b.*pointwise/.test(schemeLow) || (compLow === 'name-that-llm' && /\bv2\b/.test(schemeLow))) {
      return { key: 'v2_old', badge: 'v2旧版', tone: 'old', groupTitle: 'v2 旧版考卷', hint: '旧版勿混比', comparable: false, order: 55 }
    }
    if (schemeLow.includes('selection 540') || /\b540\b/.test(schemeLow) || (compLow === 'name-that-llm' && /\b540\b/.test(allLow))) {
      return { key: '540_old', badge: '540旧版', tone: 'old', groupTitle: '540 旧版考卷', hint: '旧版勿混比', comparable: false, order: 56 }
    }
    if (schemeLow.includes('groupkfold')) {
      return { key: 'groupkfold', badge: 'GroupKFold', tone: 'old', groupTitle: '5-fold GroupKFold', hint: '旧版勿混比', comparable: false, order: 57 }
    }
    if (schemeLow.includes('3-salt') || schemeLow.includes('3salt') || allLow.includes('3-salt') || allLow.includes('3salt')) {
      return { key: '3-salt', badge: '3-salt', tone: 'exact', groupTitle: '3-salt 官方校验', hint: '可互比', comparable: true, order: 10 }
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
      return { key: 'local_err', badge: '局部误差', tone: 'old', groupTitle: '局部误差（非总分）', hint: '旧版勿混比', comparable: false, order: 60 }
    }
    if (
      schemeLow.includes('femoco') ||
      schemeLow.includes('projected') ||
      allLow.includes('投影分') ||
      allLow.includes('stop-loss gate') ||
      (compLow.includes('quantum') && schemeLow.includes('frozen_eval_metric'))
    ) {
      return { key: 'projected', badge: '投影分', tone: 'proxy', groupTitle: '投影估算分', hint: '仅组内互比', comparable: true, order: 30 }
    }
    if (
      schemeLow.includes('1000/1000') ||
      schemeLow.includes('n=1..1000') ||
      schemeLow.includes('official_1000') ||
      schemeLow.includes('verify_exact') ||
      (compLow === 'santa-2026' && (schemeLow.includes('frozen_eval_metric') || allLow.includes('exact=')))
    ) {
      return { key: 'exact_1000', badge: '全量1000', tone: 'exact', groupTitle: '全量 1000 题精确校验', hint: '可互比', comparable: true, order: 10 }
    }
    if (
      schemeLow.includes('midpoint40') ||
      allLow.includes('midpoint40') ||
      allLow.includes('40题') ||
      (compLow === 'squares-in-squares' && allLow.includes('cv374'))
    ) {
      return { key: 'midpoint40', badge: '40题抽样', tone: 'proxy', groupTitle: '40 题抽样代理', hint: '仅组内互比', comparable: true, order: 30 }
    }
    if (schemeLow.includes('5-scenario') || schemeLow.includes('5 scenario') || allLow.includes('5-scenario')) {
      return { key: '5-scenario', badge: '5场景', tone: 'exact', groupTitle: '5 场景训练模拟器', hint: '可互比', comparable: true, order: 10 }
    }
    if (schemeLow.includes('10x30d')) {
      return { key: 'heldout_10x30d', badge: '10×30d', tone: 'proxy', groupTitle: '10×30d 留出模拟', hint: '仅组内互比', comparable: true, order: 25 }
    }
    if (schemeLow.includes('v1 selection')) {
      return { key: 'v1_selection', badge: 'v1 Selection', tone: 'exact', groupTitle: 'v1 Selection', hint: '可互比', comparable: true, order: 15 }
    }
    if (schemeLow.includes('official selection')) {
      return { key: 'official_selection', badge: 'official selection', tone: 'exact', groupTitle: 'official selection', hint: '可互比', comparable: true, order: 15 }
    }
    if (schemeLow.includes('v9_selection') || schemeLow.includes('v9 holdout') || allLow.includes('v9_selection_holdout')) {
      return { key: 'v9_holdout', badge: 'v9留出', tone: 'v4', groupTitle: 'v9 骨架留出', hint: '仅组内互比', comparable: true, order: 15 }
    }
    if (schemeLow.includes('np_panel') || allLow.includes('np_panel')) {
      return { key: 'np_panel', badge: 'np_panel', tone: 'proxy', groupTitle: 'np_panel 面板验证', hint: '仅组内互比', comparable: true, order: 30 }
    }
    if (schemeLow.includes('explicit_taskpack') || schemeLow.includes('taskpack')) {
      return { key: 'explicit_taskpack', badge: 'explicit_taskpack', tone: 'exact', groupTitle: 'explicit_taskpack', hint: '可互比', comparable: true, order: 15 }
    }
    if (scheme) {
      if (schemeLow.includes('mesa egl')) return { key: 'mesa_egl', badge: 'Mesa EGL', tone: 'exact', groupTitle: 'Mesa EGL 离线评测', hint: '可互比', comparable: true, order: 15 }
      if (schemeLow.includes('cross-subject')) return { key: 'cross_subject', badge: '跨被试CV', tone: 'exact', groupTitle: '跨被试 CV', hint: '可互比', comparable: true, order: 15 }
      if (schemeLow.includes('10-fold')) return { key: '10fold', badge: '10-fold', tone: 'exact', groupTitle: '10-fold CV', hint: '可互比', comparable: true, order: 15 }
      if (schemeLow.includes('smoke') || schemeLow.includes('reject') || schemeLow.includes('audit')) {
        return { key: 'smoke_audit', badge: '抽样/审计', tone: 'old', groupTitle: '抽样 / 审计口径', hint: '旧版勿混比', comparable: false, order: 65 }
      }
      const normalizedKey = scheme
        .toLowerCase()
        .normalize('NFKC')
        .replace(/\s+/g, '_')
        .replace(/[^\p{L}\p{N}_-]+/gu, '')
        .slice(0, 48)
      const shortLabel = scheme.replace(/…+$/, '').trim().slice(0, 18) || '其他口径'
      const key = `custom_${normalizedKey || 'other'}`
      return { key, badge: shortLabel, tone: 'proxy', groupTitle: shortLabel, hint: '仅组内互比', comparable: true, order: 40 }
    }
    return { key: 'unlabeled', badge: '未标', tone: 'none', groupTitle: '未标口径', hint: '未标口径，请看 LB', comparable: false, order: 70 }
  }

  function groupExperimentsByCvScheme(experiments) {
    const byKey = new Map()
    for (const exp of experiments || []) {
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
      if (a.experiments.length !== b.experiments.length) return b.experiments.length - a.experiments.length
      return a.key.localeCompare(b.key)
    })
    return list
  }


  function formatDockerShortTag(dockerImage) {
    if (typeof dockerImage !== 'string') return null
    const cleaned = dockerImage.replace(/\s+/g, ' ').trim()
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
    const pyPi = /^v(\d+)\.(\d+)(?:\.(\d+))?-py\d+-(pi\d+)$/i.exec(rawTag)
    if (pyPi) {
      const ver = pyPi[3] && pyPi[3] !== '0' ? `v${pyPi[1]}.${pyPi[2]}.${pyPi[3]}` : `v${pyPi[1]}.${pyPi[2]}`
      return `${ver}-${pyPi[4].toLowerCase()}`
    }
    const pi = /^v(\d+)\.(\d+)(?:\.(\d+))?-(pi\d+)$/i.exec(rawTag)
    if (pi) {
      const ver = pi[3] && pi[3] !== '0' ? `v${pi[1]}.${pi[2]}.${pi[3]}` : `v${pi[1]}.${pi[2]}`
      return `${ver}-${pi[4].toLowerCase()}`
    }
    const trailing = /(?:^|[-_])(v\d+\.\d+(?:\.\d+)?(?:…|\.\.\.)?)$/i.exec(rawTag)
    if (trailing) {
      return trailing[1].replace(/\.\.\.$/, '…').toLowerCase()
    }
    const pyOnly = /^v(\d+)\.(\d+)(?:\.(\d+))?-(py\d+)$/i.exec(rawTag)
    if (pyOnly) {
      const ver = pyOnly[3] && pyOnly[3] !== '0' ? `v${pyOnly[1]}.${pyOnly[2]}.${pyOnly[3]}` : `v${pyOnly[1]}.${pyOnly[2]}`
      return `${ver}-${pyOnly[4].toLowerCase()}`
    }
    const normalizedTag = rawTag.replace(/\.\.\.$/, '…').replace(/-…$/, '…')
    if (normalizedTag.toLowerCase() === 'latest' && repoBase) {
      const combined = `${repoBase}:latest`
      return combined.length > 24 ? `${combined.slice(0, 23)}…` : combined
    }
    return normalizedTag.length > 24 ? `${normalizedTag.slice(0, 23)}…` : normalizedTag
  }

  function getExpStrategyVersion(exp) {
    if (!exp || typeof exp.strategy_version !== 'string') return null
    const s = exp.strategy_version.trim()
    return s || null
  }

  function getExpDockerImage(exp) {
    if (!exp || typeof exp.docker_image !== 'string') return null
    const s = exp.docker_image.trim()
    return s || null
  }

  function getExpDockerShort(exp) {
    if (!exp) return null
    if (typeof exp.docker_short === 'string' && exp.docker_short.trim()) {
      return exp.docker_short.trim()
    }
    return formatDockerShortTag(getExpDockerImage(exp))
  }

  function strategyVersionRank(label) {
    if (!label) return -1000
    const s = String(label).trim().toLowerCase()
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

  function resolveExplicitExpDirection(comp, experiments) {
    const parse = (raw) => {
      const s = String(raw || '').trim().toLowerCase()
      if (s === 'minimize' || s === 'lower') return 'minimize'
      if (s === 'maximize' || s === 'higher') return 'maximize'
      return null
    }
    const compDir = parse(comp && comp.direction)
    if (compDir) return compDir
    for (const exp of experiments || []) {
      const expDir = parse(exp && exp.direction)
      if (expDir) return expDir
    }
    return null
  }

  function isBetterExpScore(candidate, current, direction) {
    if (!direction) return false
    if (direction === 'minimize') {
      return candidate < current - SCORE_EPS
    }
    return candidate > current + SCORE_EPS
  }

  function formatVersionDeltaNumber(absDiff) {
    if (!Number.isFinite(absDiff)) return '0'
    if (absDiff >= 100) return absDiff.toFixed(1).replace(/\.0$/, '')
    if (absDiff >= 10) return absDiff.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
    if (absDiff >= 1) return absDiff.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
    return absDiff.toFixed(4)
  }

  function resolveCvComparisonKey(exp, cls) {
    const c = cls || classifyExperimentCvScheme(exp)
    if (!c.comparable || c.key === 'lb_only' || c.key === 'no_score') return null
    const rawScheme = exp && typeof exp.cv_scheme === 'string' ? exp.cv_scheme.trim() : ''
    const isTruncatedScheme = rawScheme.endsWith('…') || rawScheme.endsWith('...')
    if (c.key.startsWith('custom_') || BROAD_CV_COMPARE_KEYS.has(c.key)) {
      if (!rawScheme || isTruncatedScheme) return null
      const fullNorm = rawScheme.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ')
      return `scheme:${c.key}:${fullNorm}`
    }
    return `proto:${c.key}`
  }

  function resolveEffectiveExperimentScore(exp) {
    const hasCv = exp && typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
    const hasPub = exp && typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)
    const hasPriv = exp && typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)
    if (hasCv) {
      const cls = classifyExperimentCvScheme(exp)
      const cmpKey = resolveCvComparisonKey(exp, cls)
      if (cls.comparable && cmpKey) return { score: exp.cv_score, source: 'cv', basis: `cv:${cmpKey}` }
      if (hasPub) return { score: exp.public_score, source: 'public_lb', basis: 'public_lb' }
      if (hasPriv) return { score: exp.private_score, source: 'private_lb', basis: 'private_lb' }
      return { score: exp.cv_score, source: 'cv_uncomp', basis: null }
    }
    if (hasPub) return { score: exp.public_score, source: 'public_lb', basis: 'public_lb' }
    if (hasPriv) return { score: exp.private_score, source: 'private_lb', basis: 'private_lb' }
    return null
  }

  function summarizeCompetitionStrategyVersions(experiments, comp, liveDockers, liveDockerAvailable) {
    const dir = resolveExplicitExpDirection(comp, experiments)
    const buckets = new Map()
    const sourcePriority = (s) => {
      if (s === 'cv') return 4
      if (s === 'public_lb') return 3
      if (s === 'private_lb') return 2
      if (s === 'cv_uncomp') return 1
      return 0
    }
    for (const exp of experiments || []) {
      const rawVer = getExpStrategyVersion(exp)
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
      if (typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)) {
        const cls = classifyExperimentCvScheme(exp)
        const cmpKey = resolveCvComparisonKey(exp, cls)
        if (cls.comparable && cmpKey) {
          const bKey = `cv:${cmpKey}`
          const cur = entry.scoresByBasis.get(bKey)
          if (cur === undefined || isBetterExpScore(exp.cv_score, cur, dir)) {
            entry.scoresByBasis.set(bKey, exp.cv_score)
          }
        }
      }
      if (typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) {
        const cur = entry.scoresByBasis.get('public_lb')
        if (cur === undefined || isBetterExpScore(exp.public_score, cur, dir)) {
          entry.scoresByBasis.set('public_lb', exp.public_score)
        }
      }
      if (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)) {
        const cur = entry.scoresByBasis.get('private_lb')
        if (cur === undefined || isBetterExpScore(exp.private_score, cur, dir)) {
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
            isBetterExpScore(eff.score, entry.bestScore, dir))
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

    const comparableItems = filtered.filter((item) => item.bestScore !== null && item.bestScoreBasis !== null)
    const distinctBases = new Set(comparableItems.map((item) => item.bestScoreBasis))
    let commonBasis = null
    if (dir && comparableItems.length > 0) {
      if (distinctBases.size === 1) {
        commonBasis = Array.from(distinctBases)[0]
      } else {
        for (const candidateBasis of ['public_lb', 'private_lb']) {
          if (comparableItems.every((item) => item.scoresByBasis.has(candidateBasis))) {
            commonBasis = candidateBasis
            break
          }
        }
      }
    }

    let overallBest = null
    if (dir && commonBasis) {
      for (const item of comparableItems) {
        const scoreOnBasis = item.scoresByBasis.get(commonBasis)
        if (scoreOnBasis === undefined) continue
        if (overallBest === null || isBetterExpScore(scoreOnBasis, overallBest, dir)) {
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

  function groupExperimentsByVersion(experiments, comp, liveDockers, liveDockerAvailable) {
    const dir = resolveExplicitExpDirection(comp, experiments)
    const byKey = new Map()
    for (const exp of experiments || []) {
      const rawStrategy = getExpStrategyVersion(exp)
      const strategyKey = rawStrategy || STRATEGY_UNLABELED_KEY
      const strategyLabel = rawStrategy || '未标注'
      const rawDockerImg = getExpDockerImage(exp)
      const rawDockerShort = getExpDockerShort(exp)
      // Full docker_image is group identity to prevent collisions between distinct repos sharing a short tag
      const dockerKey = rawDockerImg || rawDockerShort || DOCKER_UNRECORDED_KEY
      const key = `${strategyKey}::${dockerKey}`
      let bucket = byKey.get(key)
      if (!bucket) {
        bucket = {
          key,
          strategyKey,
          strategyLabel,
          dockerKey,
          dockerImage: rawDockerImg,
          dockerShort: rawDockerShort,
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

    // Step 1: Historical chronological/version ordering (independent of live-first display bubbling)
    const historyGroups = Array.from(byKey.values()).sort((a, b) => {
      const ta = a.latestTimestamp || ''
      const tb = b.latestTimestamp || ''
      if (ta !== tb) return tb.localeCompare(ta)
      const ra = strategyVersionRank(a.strategyLabel)
      const rb = strategyVersionRank(b.strategyLabel)
      if (ra !== rb) return rb - ra
      return a.key.localeCompare(b.key)
    })

    // Step 2: Enrich each group with best CV + strict comparison identity + best LB
    const enriched = historyGroups.map((g) => {
      const cvBuckets = groupExperimentsByCvScheme(g.experiments)
      let bestCvScore = null
      let bestCvKey = null
      let bestCvCompareKey = null
      let bestCvComparable = false
      const chosenBucket =
        cvBuckets.find(
          (b) => b.comparable && b.experiments.some((e) => typeof e.cv_score === 'number' && Number.isFinite(e.cv_score))
        ) ||
        cvBuckets.find((b) => b.experiments.some((e) => typeof e.cv_score === 'number' && Number.isFinite(e.cv_score))) ||
        null
      if (chosenBucket) {
        bestCvKey = chosenBucket.key
        bestCvComparable = chosenBucket.comparable
        const distinctCmpKeys = new Set()
        let hasNullCmpKey = false
        for (const e of chosenBucket.experiments) {
          if (typeof e.cv_score === 'number' && Number.isFinite(e.cv_score)) {
            const ck = resolveCvComparisonKey(e, chosenBucket)
            if (ck) distinctCmpKeys.add(ck)
            else hasNullCmpKey = true
            if (bestCvScore === null || isBetterExpScore(e.cv_score, bestCvScore, dir)) {
              bestCvScore = e.cv_score
            }
          }
        }
        bestCvCompareKey = !hasNullCmpKey && distinctCmpKeys.size === 1 ? Array.from(distinctCmpKeys)[0] : null
      }
      let bestLbScore = null
      for (const e of g.experiments) {
        const lb =
          typeof e.public_score === 'number' && Number.isFinite(e.public_score)
            ? e.public_score
            : typeof e.private_score === 'number' && Number.isFinite(e.private_score)
              ? e.private_score
              : null
        if (lb !== null && (bestLbScore === null || isBetterExpScore(lb, bestLbScore, dir))) {
          bestLbScore = lb
        }
      }
      return { ...g, bestCvScore, bestCvKey, bestCvCompareKey, bestCvComparable, bestLbScore }
    })

    // Step 3: Compute deltas strictly against historical predecessor
    const withDeltas = enriched.map((g, idx) => {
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
          return { ...g, delta: { kind: 'better', text: `↓ -${fmt} vs ${vsLabel}`, diff, vsLabel } }
        }
        return { ...g, delta: { kind: 'worse', text: `↑ +${fmt} vs ${vsLabel}`, diff, vsLabel } }
      }
      if (diff > 0) {
        return { ...g, delta: { kind: 'better', text: `↑ +${fmt} vs ${vsLabel}`, diff, vsLabel } }
      }
      return { ...g, delta: { kind: 'worse', text: `↓ -${fmt} vs ${vsLabel}`, diff, vsLabel } }
    })

    // Step 4: Live-first display ordering preserving relative historical order
    const liveFirst = withDeltas.filter((g) => g.hasLive)
    const nonLive = withDeltas.filter((g) => !g.hasLive)
    return [...liveFirst, ...nonLive]
  }

  function filterExperiments(experiments, filters, compBySlug, liveDockers, liveDockerAvailable) {
    const f = normalizeExpFilters(filters)
    const q = (f.search || '').trim().toLowerCase()
    const matched = []
    for (const exp of experiments || []) {
      if (f.competition !== 'all' && exp.competition !== f.competition) continue
      const comp = compBySlug.get(exp.competition)
      const isExpired = Boolean(comp && (comp.is_expired || comp.competition_status === 'closed'))
      if (f.lifecycle === 'active' && isExpired) continue
      if (f.lifecycle === 'expired' && !isExpired) continue
      if (f.account !== 'all') {
        if (f.account === 'main') {
          const role = String(exp.account_role || '').toLowerCase()
          if (role && role !== 'main' && role !== 'unknown') continue
        } else if (exp.account !== f.account) {
          continue
        }
      }
      const st = String(exp.status || '').toLowerCase()
      const isRunning = isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)
      const isPending = st === 'pending' || st === 'scoring' || exp.sota_verdict === 'pending'
      const hasLb =
        (typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) ||
        (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score))
      if (f.status !== 'all') {
        if (f.status === 'running' && !isRunning) continue
        if (f.status === 'pending' && !isPending) continue
        if (f.status === 'submitted' && !hasLb && st !== 'submitted') continue
        if (f.status === 'local' && (hasLb || isRunning || isPending || st === 'failed')) continue
        if (f.status === 'failed' && st !== 'failed' && st !== 'error') continue
      }
      if (f.source !== 'all') {
        const src = String(exp.source_type || '').toLowerCase()
        const isAuto = src.includes('rsi') || src.includes('auto') || src.includes('harness') || src.includes('pipeline')
        if (f.source === 'auto' && !isAuto) continue
        if (f.source === 'manual' && isAuto) continue
      }
      if (f.strategyVersion !== 'all') {
        const sv = getExpStrategyVersion(exp)
        if (f.strategyVersion === STRATEGY_UNLABELED_KEY) {
          if (sv) continue
        } else if (sv !== f.strategyVersion) {
          continue
        }
      }
      if (f.dockerImage !== 'all') {
        const ds = getExpDockerShort(exp)
        const di = getExpDockerImage(exp)
        if (f.dockerImage === DOCKER_UNRECORDED_KEY) {
          if (ds || di) continue
        } else {
          const isFullRefFilter = f.dockerImage.includes(':') || f.dockerImage.includes('/')
          if (isFullRefFilter) {
            if (di !== f.dockerImage) continue
          } else if (ds !== f.dockerImage && di !== f.dockerImage) {
            continue
          }
        }
      }
      if (q) {
        const hay = [
          exp.competition,
          (comp && comp.title) || exp.competition_title || '',
          exp.title || '',
          exp.run_id || '',
          exp.cv_scheme || '',
          getExpStrategyVersion(exp) || '',
          exp.engine || '',
          getExpDockerImage(exp) || '',
          getExpDockerShort(exp) || '',
          exp.code_sha || '',
          exp.method_summary || '',
          (exp.zh_summary && exp.zh_summary.headline) || '',
          (exp.zh_summary && exp.zh_summary.takeaway) || '',
          exp.account || ''
        ]
          .join(' ')
          .toLowerCase()
        if (!hay.includes(q)) continue
      }
      matched.push(exp)
    }
    let hiddenEmptyCount = 0
    const visible = []
    for (const exp of matched) {
      if (isEmptyScoreExperiment(exp, liveDockers, liveDockerAvailable)) {
        if (f.hideEmpty) {
          hiddenEmptyCount += 1
          continue
        }
      }
      visible.push(exp)
    }
    return { visible, hiddenEmptyCount, matchedBeforeEmptyHide: matched.length }
  }

  function renderTopbar(snap, uiState, hasFilterDot, expBadgeCount) {
    const activeTab = (uiState && uiState.activeTab) === 'experiments' ? 'experiments' : 'results'
    const loading =
      activeTab === 'experiments'
        ? Boolean(uiState && uiState.expLoading)
        : Boolean(uiState && uiState.loading)
    const advOpen =
      activeTab === 'experiments'
        ? Boolean(uiState && uiState.expFilterOpen)
        : Boolean(uiState && uiState.advancedOpen)
    const via = snap && snap.connectedVia ? snap.connectedVia : 'SSH'
    let dotClass = 'is-ok'
    let statusLabel = `SSH · ${via}`
    if (!snap) {
      dotClass = ''
      statusLabel = '连接中'
    } else if (snap.stale) {
      dotClass = 'is-stale'
      statusLabel = `缓存 · ${via}`
    } else if (!snap.ok) {
      dotClass = 'is-err'
      statusLabel = '连接异常'
    }

    const syncClock = snap ? formatClockTime(snap.collectedAt) : '--:--'
    const tooltipParts = [`${statusLabel} · 同步 ${syncClock}`]
    if (snap && snap.dbLastRefreshAt) {
      tooltipParts.push(`DB 刷新: ${snap.dbLastRefreshAt}`)
    }
    if (snap && snap.error) {
      tooltipParts.push(snap.error)
    }
    const connTooltip = tooltipParts.join(' · ')
    const dashUrl = snap ? safeHttpUrl(snap.dashboardUrl) : null
    const liveExpBadge = typeof expBadgeCount === 'number' && expBadgeCount > 0 ? expBadgeCount : 0

    return `
      <header class="krb-topbar" data-morph-key="topbar">
        <div class="krb-brand">
          <span class="krb-brand-title">Kaggle · RSI 看板</span>
          <span class="krb-conn-dot ${dotClass}" title="${escapeHtml(connTooltip)}" aria-label="${escapeHtml(connTooltip)}"></span>
          ${
            dashUrl
              ? `<button type="button" class="krb-top-ext-btn" data-open-url="${escapeHtml(dashUrl)}" title="打开网页看板 ${escapeHtml(dashUrl)}" aria-label="打开网页看板">↗</button>`
              : ''
          }
        </div>
        <div class="krb-top-actions">
          <button
            type="button"
            class="krb-filter-btn${advOpen ? ' is-open' : ''}${hasFilterDot ? ' has-active' : ''}"
            data-action="toggle-advanced"
            aria-expanded="${advOpen ? 'true' : 'false'}"
            title="展开/收起筛选"
          >
            ${hasFilterDot ? '<span class="krb-filter-dot" aria-hidden="true"></span>' : ''}
            <span>筛选</span>
          </button>
          <button
            type="button"
            class="krb-icon-btn is-icon-only"
            data-action="refresh"
            title="强制刷新当前标签只读快照 (${escapeHtml(syncClock)})"
            aria-label="刷新快照"
            ${loading ? ' disabled' : ''}
          >
            <svg class="krb-refresh-icon${loading ? ' icon-spin' : ''}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          </button>
        </div>
      </header>
      <nav class="krb-main-tabs" role="tablist" aria-label="看板视图切换" data-morph-key="main-tabs">
        <button
          type="button"
          role="tab"
          aria-selected="${activeTab === 'results' ? 'true' : 'false'}"
          class="krb-main-tab${activeTab === 'results' ? ' is-active' : ''}"
          data-action="switch-tab"
          data-tab="results"
        >榜单成绩</button>
        <button
          type="button"
          role="tab"
          aria-selected="${activeTab === 'experiments' ? 'true' : 'false'}"
          class="krb-main-tab${activeTab === 'experiments' ? ' is-active' : ''}"
          data-action="switch-tab"
          data-tab="experiments"
        >
          <span>实验过程</span>
          ${liveExpBadge > 0 ? `<span class="krb-tab-live-badge" title="当前有 ${liveExpBadge} 个在跑容器或计分中提交">${liveExpBadge}</span>` : ''}
        </button>
      </nav>
    `
  }

  function renderFilterDrawer(snap, uiState, activeAccountId, defaultRes, accountRows) {
    if (!uiState || !uiState.advancedOpen) return ''

    const groups = (snap && snap.groups) || []
    const accounts = (snap && snap.accounts) || []
    const grp4pd = detect4pdGroup(groups)
    const primary = defaultRes && defaultRes.primaryAccount

    const isPrimaryActive = Boolean(primary && activeAccountId === primary.id)
    const is4pdActive = Boolean(grp4pd && uiState.groupId === grp4pd.id)
    const isOfficialActive = uiState.officialMedal === 'yes'
    const isHasLbActive = uiState.hasLeaderboard === 'yes'

    const sortOptionsHtml = SORT_OPTIONS.map(
      (opt) =>
        `<option value="${opt.value}"${uiState.sortBy === opt.value ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`
    ).join('')

    const groupOpts =
      `<option value="all"${uiState.groupId === 'all' ? ' selected' : ''}>全部分组</option>` +
      groups
        .map(
          (g) =>
            `<option value="${escapeHtml(g.id)}"${uiState.groupId === g.id ? ' selected' : ''}>${escapeHtml(g.name)} (${g.slugs.length})</option>`
        )
        .join('')

    const acctOpts =
      `<option value="all"${activeAccountId === 'all' ? ' selected' : ''}>全部账号 (${accounts.length})</option>` +
      `<option value="non-test"${activeAccountId === 'non-test' ? ' selected' : ''}>全部非测试账号</option>` +
      accounts
        .map(
          (a) =>
            `<option value="${escapeHtml(a.id)}"${activeAccountId === a.id ? ' selected' : ''}>${escapeHtml(a.name)}${a.isTest ? ' (测)' : ''}</option>`
        )
        .join('')

    const acctRowsHtml = (accountRows || [])
      .map((row) => {
        const selected = activeAccountId === row.accountId
        const om = row.officialMedals
        const bestStr = row.bestPercent !== null ? `T${formatPercent(row.bestPercent)}` : '—'
        return `
          <button type="button" class="krb-acct-row${selected ? ' is-selected' : ''}" data-action="set-account" data-account-id="${escapeHtml(row.accountId)}" data-morph-key="acct-row:${escapeHtml(row.accountId)}">
            <span class="krb-acct-name">
              <span class="truncate">${escapeHtml(row.accountName)}</span>
              ${primary && primary.id === row.accountId ? '<span class="krb-badge is-official">主</span>' : ''}
              ${row.isTest ? '<span class="krb-badge">测</span>' : ''}
            </span>
            <span class="krb-acct-stat mono">${om.gold}金 ${om.silver}银 ${om.bronze}铜</span>
            <span class="krb-acct-stat mono">T10:${row.top10} · ${escapeHtml(bestStr)}</span>
            <span class="krb-acct-stat mono">${row.participated}场</span>
          </button>
        `
      })
      .join('')

    return `
      <section class="krb-filter-drawer krb-adv-panel" data-morph-key="adv-panel">
        <div class="krb-filter-row-top">
          <div class="krb-search-wrap">
            <input
              type="text"
              class="krb-search-input"
              data-role="search"
              placeholder="搜赛题 / metric / 账号…"
              value="${escapeHtml(uiState.search || '')}"
            />
            ${uiState.search ? '<button type="button" class="krb-search-clear" data-action="clear-search" title="清空搜索">×</button>' : ''}
          </div>
          <select class="krb-select krb-sort-select" data-filter="sortBy" title="排序方式">${sortOptionsHtml}</select>
        </div>

        <div class="krb-filter-chips">
          ${
            primary
              ? `<button type="button" class="krb-chip${isPrimaryActive ? ' is-active' : ''}" data-action="quick-primary">${isPrimaryActive ? '仅主账号' : '切回主账号'}</button>`
              : ''
          }
          ${
            primary
              ? `<button type="button" class="krb-chip${activeAccountId === 'all' ? ' is-active' : ''}" data-action="set-account" data-account-id="all">全部账号</button>`
              : ''
          }
          ${
            grp4pd
              ? `<button type="button" class="krb-chip${is4pdActive ? ' is-active' : ''}" data-action="quick-4pd" data-group-id="${escapeHtml(grp4pd.id)}">4PD</button>`
              : ''
          }
          <button type="button" class="krb-chip${isOfficialActive ? ' is-active' : ''}" data-action="quick-official">官方有牌</button>
          <button type="button" class="krb-chip${isHasLbActive ? ' is-active' : ''}" data-action="quick-has-lb">仅有 LB</button>
        </div>

        <div class="krb-adv-grid">
          <div class="krb-field">
            <label for="krb-f-group">比赛分组</label>
            <select id="krb-f-group" class="krb-select" data-filter="groupId">${groupOpts}</select>
          </div>
          <div class="krb-field">
            <label for="krb-f-acct">账号视角</label>
            <select id="krb-f-acct" class="krb-select" data-filter="accountId">${acctOpts}</select>
          </div>
          <div class="krb-field">
            <label for="krb-f-medal">官方奖牌</label>
            <select id="krb-f-medal" class="krb-select" data-filter="officialMedal">
              <option value="all"${uiState.officialMedal === 'all' ? ' selected' : ''}>全部</option>
              <option value="yes"${uiState.officialMedal === 'yes' ? ' selected' : ''}>仅官方有牌</option>
              <option value="no"${uiState.officialMedal === 'no' ? ' selected' : ''}>仅无官方牌</option>
            </select>
          </div>
          <div class="krb-field">
            <label for="krb-f-lb">榜单状态</label>
            <select id="krb-f-lb" class="krb-select" data-filter="hasLeaderboard">
              <option value="all"${uiState.hasLeaderboard === 'all' ? ' selected' : ''}>全部</option>
              <option value="yes"${uiState.hasLeaderboard === 'yes' ? ' selected' : ''}>仅有 LB</option>
              <option value="no"${uiState.hasLeaderboard === 'no' ? ' selected' : ''}>无 LB / 论文</option>
            </select>
          </div>
          <div class="krb-field">
            <label for="krb-f-phase">赛程阶段</label>
            <select id="krb-f-phase" class="krb-select" data-filter="phase">
              <option value="all"${uiState.phase === 'all' ? ' selected' : ''}>全部赛程</option>
              <option value="active"${uiState.phase === 'active' ? ' selected' : ''}>仅进行中</option>
              <option value="closed"${uiState.phase === 'closed' ? ' selected' : ''}>仅已结束</option>
            </select>
          </div>
          <div class="krb-field">
            <label for="krb-f-board">Public / Private</label>
            <select id="krb-f-board" class="krb-select" data-filter="boardMode">
              <option value="auto"${uiState.boardMode === 'auto' ? ' selected' : ''}>自动 (结束看私榜)</option>
              <option value="public"${uiState.boardMode === 'public' ? ' selected' : ''}>强制 Public LB</option>
              <option value="private"${uiState.boardMode === 'private' ? ' selected' : ''}>强制 Private LB</option>
            </select>
          </div>
        </div>

        <div class="krb-adv-footer">
          <span class="krb-sub-title">真实账号最佳成绩概览 (${accounts.length} 个账号)</span>
          <button type="button" class="krb-mini-btn" data-action="reset-filters">重置默认</button>
        </div>
        <div class="krb-acct-list">${acctRowsHtml}</div>
      </section>
    `
  }

  // v0.8.4: OpenSOTA KPI denominator alignment (1:1 mirror of src/scoring.ts)
  function buildSotaKpiDisplay(kpi, options) {
    const safeKpi = kpi || {}
    const totalCount = Math.max(
      0,
      typeof safeKpi.matchedCompetitions === 'number' ? safeKpi.matchedCompetitions : 0
    )
    const rawPWith =
      typeof safeKpi.primaryWithSota === 'number' ? safeKpi.primaryWithSota : safeKpi.withSota
    const rawPBeat =
      typeof safeKpi.primarySurpassedSota === 'number'
        ? safeKpi.primarySurpassedSota
        : safeKpi.surpassedSota
    const rawOWith =
      typeof safeKpi.overallWithSota === 'number' ? safeKpi.overallWithSota : safeKpi.withSota
    const rawOBeat =
      typeof safeKpi.overallSurpassedSota === 'number'
        ? safeKpi.overallSurpassedSota
        : safeKpi.surpassedSota

    const pWith = Math.max(0, Math.min(totalCount, typeof rawPWith === 'number' ? rawPWith : 0))
    const pBeat = Math.max(0, Math.min(pWith, typeof rawPBeat === 'number' ? rawPBeat : 0))
    const oWith = Math.max(0, Math.min(totalCount, typeof rawOWith === 'number' ? rawOWith : 0))
    const oBeat = Math.max(0, Math.min(oWith, typeof rawOBeat === 'number' ? rawOBeat : 0))

    const isExplicitOtherSingle = Boolean(options && options.isExplicitOtherSingle)
    const useOverallSota = Boolean(options && options.useOverallSota)
    const rawWith = isExplicitOtherSingle ? safeKpi.withSota : useOverallSota ? oWith : pWith
    const rawBeat = isExplicitOtherSingle ? safeKpi.surpassedSota : useOverallSota ? oBeat : pBeat

    const comparableCount = Math.max(
      0,
      Math.min(totalCount, typeof rawWith === 'number' ? rawWith : 0)
    )
    const beatCount = Math.max(
      0,
      Math.min(comparableCount, typeof rawBeat === 'number' ? rawBeat : 0)
    )
    const nonComparableCount = Math.max(0, totalCount - comparableCount)

    const top1 = typeof safeKpi.top1 === 'number' ? safeKpi.top1 : 0
    const top5 = typeof safeKpi.top5 === 'number' ? safeKpi.top5 : 0
    const top10 = typeof safeKpi.top10 === 'number' ? safeKpi.top10 : 0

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

  function renderKpiStrip(snap, kpi, activeAccountId, defaultRes, optIndex, optSummary, uiState, evaluated) {
    const accounts = (snap && snap.accounts) || []
    const om = kpi.officialMedals
    const pm = kpi.primaryOfficialMedals || om
    const ovm = kpi.overallOfficialMedals || om
    const pum = kpi.primaryUnofficialMedals || kpi.unofficialMedals
    const ovum = kpi.overallUnofficialMedals || kpi.unofficialMedals
    const primary = defaultRes && defaultRes.primaryAccount
    const isExplicitOtherSingle = Boolean(
      activeAccountId &&
        activeAccountId !== 'all' &&
        activeAccountId !== 'non-test' &&
        (!primary || activeAccountId !== primary.id)
    )
    const activeAcctObj = isExplicitOtherSingle
      ? accounts.find((a) => a.id === activeAccountId) || null
      : null

    const displayMedals = isExplicitOtherSingle
      ? om
      : activeAccountId === 'all' || activeAccountId === 'non-test'
        ? ovm
        : primary
          ? pm
          : om

    let medalScopeShort = '仅主号'
    if (isExplicitOtherSingle) {
      medalScopeShort = formatAccountShortName(activeAcctObj ? activeAcctObj.name : activeAccountId, 10)
    } else if (activeAccountId === 'all') {
      medalScopeShort = '全账号'
    } else if (activeAccountId === 'non-test') {
      medalScopeShort = '非测试'
    } else if (primary) {
      medalScopeShort = `主账号 ${formatAccountShortName(primary.name, 9)}`
    }

    const medalTitle =
      `主账号官方 ${pm.gold}金 ${pm.silver}银 ${pm.bronze}铜（等值 ${pum.gold}金 ${pum.silver}银 ${pum.bronze}铜）` +
      `｜全账号官方 ${ovm.gold}金 ${ovm.silver}银 ${ovm.bronze}铜（等值 ${ovum.gold}金 ${ovum.silver}银 ${ovum.bronze}铜）`

    // Count active official-medal competitions & beat/tie within them for crisp 1-line summary
    let officialActiveCount = 0
    let officialBeat = 0
    let officialTie = 0
    for (const ev of evaluated || []) {
      if (ev.comp.status !== 'closed' && ev.comp.awardsMedals === true) {
        officialActiveCount += 1
        const focusSota = isExplicitOtherSingle
          ? ev.sotaComparison
          : ev.primarySotaComparison || ev.sotaComparison
        if (focusSota && focusSota.status === 'beat') officialBeat += 1
        else if (focusSota && focusSota.status === 'tied') officialTie += 1
      }
    }

    const useOverallSota = activeAccountId === 'all' || activeAccountId === 'non-test'
    const sotaKpi = buildSotaKpiDisplay(kpi, { useOverallSota, isExplicitOtherSingle })
    const sotaValHtml =
      sotaKpi.totalCount > 0
        ? `<span class="${sotaKpi.beatCount > 0 ? 'is-beat' : ''}">${sotaKpi.beatCount}</span><span class="krb-kpi-slash"> / </span><span>${sotaKpi.totalCount}</span>`
        : '<span class="is-dim">0</span><span class="krb-kpi-slash"> / </span><span class="is-dim">0</span>'

    const opt = snap && snap.optimization
    const gpuPool = opt && opt.gpuPool
    const summary = optSummary || computeOptimizationSummary(opt)
    const matched = (gpuPool && Array.isArray(gpuPool.leases) && gpuPool.leases) || []
    const unmatched = (gpuPool && Array.isArray(gpuPool.unmatchedLeases) && gpuPool.unmatchedLeases) || []
    const activeGpuCount = matched.length + unmatched.length
    const gpuOk = !gpuPool || gpuPool.ok !== false

    let trainingComps = 0
    if (optIndex) {
      for (const view of optIndex.values()) {
        if (view.hasActiveGpu || view.hasRunningItem || view.hasActiveRsiDocker) {
          trainingComps += 1
        }
      }
    }
    const cloudCount = summary.cloudScoringCount || 0
    const rsiDockerCount = summary.rsiDockerCount || 0
    const rsiDockerAvailable = Boolean(summary.rsiDockerAvailable)
    const rsiDockerError = getOptimizationRsiDockerError(opt)
    const activeTrainingCount = Math.max(trainingComps, summary.runningTaskCount || 0)
    const isComputeLive =
      activeGpuCount > 0 || rsiDockerCount > 0 || activeTrainingCount > 0 || cloudCount > 0
    const computeOpen = Boolean(uiState && (uiState.computeDrawerOpen || uiState.rsiDockerOpen))

    const gpuStr = gpuOk ? `${activeGpuCount}卡` : '—卡'
    const dockerSubPart = rsiDockerAvailable ? `${rsiDockerCount} Docker` : 'Docker —'
    const computeTooltipParts = [
      gpuOk ? `活跃 GPU: ${activeGpuCount} 卡` : `GPU 算力池降级: ${gpuPool.error || '不可用'}`,
      `24h 云端计分: ${cloudCount} 单`,
      `在训/在跑: ${activeTrainingCount}`,
      rsiDockerAvailable
        ? `RSI Docker: ${rsiDockerCount} 在跑`
        : `RSI Docker 探测异常: ${rsiDockerError || '不可用'}`
    ]
    const computeTooltip = `${computeTooltipParts.join(' · ')}（点击${computeOpen ? '收起' : '展开'}明细）`
    const medalSummaryText =
      displayMedals.total > 0
        ? `${displayMedals.gold}金${displayMedals.silver}银${displayMedals.bronze}铜`
        : `${officialActiveCount}场(${officialBeat}超·${officialTie}平)`

    return `
      <section class="krb-summary-strip krb-kpi-strip" data-morph-key="kpi-grid">
        <span class="krb-sum-seg" data-morph-key="kpi-medals" title="${escapeHtml(medalTitle)}">
          <span>🏅 有牌</span>
          <strong class="is-gold mono">${escapeHtml(medalSummaryText)}</strong>
        </span>
        <span class="krb-sum-div" aria-hidden="true">|</span>
        <span class="krb-sum-seg" data-morph-key="kpi-sota" title="${escapeHtml(sotaKpi.tooltip)}">
          <span>超 baseline</span>
          <strong class="mono">${sotaValHtml}</strong>
          <span class="krb-sum-sub mono">${escapeHtml(sotaKpi.subText)}</span>
        </span>
        <span class="krb-sum-div" aria-hidden="true">|</span>
        <button
          type="button"
          class="krb-sum-seg krb-sum-btn${computeOpen ? ' is-open' : ''}${isComputeLive ? ' is-live' : ''}"
          data-morph-key="kpi-compute"
          data-action="toggle-compute-drawer"
          aria-expanded="${computeOpen ? 'true' : 'false'}"
          title="${escapeHtml(computeTooltip)}"
        >
          ${isComputeLive ? '<span class="krb-kpi-live-sq" aria-hidden="true"></span>' : ''}
          <strong class="mono">${escapeHtml(gpuStr)}·${cloudCount}单</strong>
          <span class="krb-sum-sub">${escapeHtml(medalScopeShort)}</span>
          <span class="krb-sum-sub mono is-sr-meta">${escapeHtml(`${activeTrainingCount}在训 · ${dockerSubPart}`)}</span>
          <span class="krb-kpi-caret" aria-hidden="true">${computeOpen ? '▴' : '▾'}</span>
        </button>
      </section>
    `
  }

  function renderActiveFilterPills(snap, uiState, activeAccountId, defaultRes) {
    const pills = []
    const groups = (snap && snap.groups) || []
    const accounts = (snap && snap.accounts) || []
    const defId = defaultRes && defaultRes.accountFilterId ? defaultRes.accountFilterId : 'all'

    if (uiState.groupId && uiState.groupId !== 'all') {
      const g = groups.find((x) => x.id === uiState.groupId)
      pills.push({ key: 'groupId', label: g ? g.name : '分组筛选' })
    }
    if (uiState.accountId && activeAccountId && activeAccountId !== defId) {
      let label = activeAccountId === 'all' ? '账号: 全部' : activeAccountId === 'non-test' ? '账号: 非测试' : activeAccountId
      const a = accounts.find((x) => x.id === activeAccountId)
      if (a) label = `账号: ${formatAccountShortName(a.name, 12)}`
      pills.push({ key: 'accountId', label })
    }
    if (uiState.officialMedal === 'yes') pills.push({ key: 'officialMedal', label: '仅官方有牌' })
    else if (uiState.officialMedal === 'no') pills.push({ key: 'officialMedal', label: '仅非奖牌赛' })
    if (uiState.hasLeaderboard === 'yes') pills.push({ key: 'hasLeaderboard', label: '仅有 LB' })
    else if (uiState.hasLeaderboard === 'no') pills.push({ key: 'hasLeaderboard', label: '仅无 LB' })
    if (uiState.phase === 'active') pills.push({ key: 'phase', label: '仅进行中' })
    else if (uiState.phase === 'closed') pills.push({ key: 'phase', label: '仅已结束' })
    if (uiState.onlyRunning) pills.push({ key: 'onlyRunning', label: '仅在跑' })
    if (uiState.boardMode && uiState.boardMode !== 'auto') {
      pills.push({ key: 'boardMode', label: uiState.boardMode === 'private' ? 'Private LB' : 'Public LB' })
    }
    if (uiState.search && uiState.search.trim()) {
      pills.push({ key: 'search', label: `搜索: ${clipCompactText(uiState.search.trim(), 16)}` })
    }

    if (pills.length === 0) return ''
    return `
      <div class="krb-active-pills" data-morph-key="active-filter-pills">
        ${pills
          .map(
            (p) =>
              `<button type="button" class="krb-fpill" data-action="clear-filter-pill" data-pill-key="${escapeHtml(p.key)}" title="点击清除此筛选">${escapeHtml(p.label)} <span class="krb-fpill-x" aria-hidden="true">×</span></button>`
          )
          .join('')}
        ${pills.length >= 2 ? '<button type="button" class="krb-fpill is-clear-all" data-action="reset-filters">清空</button>' : ''}
      </div>
    `
  }

  function renderComputeDrawer(snap, optIndex, optSummary, uiState) {
    const isOpen = Boolean(uiState && (uiState.computeDrawerOpen || uiState.rsiDockerOpen))
    if (!isOpen) return ''

    const opt = snap && snap.optimization
    if (!opt || !opt.enabled) {
      return `
        <section class="krb-compute-drawer" data-morph-key="compute-drawer">
          <div class="krb-compute-empty">未启用算力与优化追踪</div>
        </section>
      `
    }

    const gpuPool = opt.gpuPool
    const matched = (gpuPool && Array.isArray(gpuPool.leases) && gpuPool.leases) || []
    const unmatched = (gpuPool && Array.isArray(gpuPool.unmatchedLeases) && gpuPool.unmatchedLeases) || []
    const allLeases = [...matched, ...unmatched]
    const summary = optSummary || computeOptimizationSummary(opt)
    const dockerContainers = getOptimizationRsiDockerContainers(opt)
    const rsiDockerCount = summary.rsiDockerCount || dockerContainers.length
    const rsiDockerAvailable = Boolean(summary.rsiDockerAvailable)
    const rsiDockerError = getOptimizationRsiDockerError(opt)

    const compTitleBySlug = new Map()
    for (const c of (snap && snap.competitions) || []) {
      if (c && c.slug) compTitleBySlug.set(c.slug, c.title || c.slug)
    }

    const sampleClock = formatClockTime((gpuPool && gpuPool.sampledAt) || opt.sampledAt || snap.collectedAt)
    const agg = summarizeCompetitionGpus(allLeases)
    const headParts = []
    if (gpuPool && !gpuPool.ok) {
      headParts.push(`⚠ 算力池降级 (${clipCompactText(gpuPool.error || '不可用', 24)})`)
    } else if (agg) {
      headParts.push(`GPU ${agg.modelSummary}`)
    } else {
      headParts.push('GPU 0卡')
    }
    if (summary.runningTaskCount > 0 || summary.activeWorkerCount > 0) {
      const wStr = summary.activeWorkerCount > 0 ? ` (${summary.activeWorkerCount}W)` : ''
      headParts.push(`任务 ${summary.runningTaskCount} 在跑${wStr}`)
    }
    if (summary.needsYouTaskCount > 0) {
      headParts.push(`${summary.needsYouTaskCount} 待拍`)
    }
    if (summary.cloudScoringCount > 0) {
      headParts.push(`云端计分 ${summary.cloudScoringCount} 单`)
    }

    let dockerHeadText = 'RSI Docker: 0'
    let dockerHeadCls = 'is-zero'
    if (rsiDockerCount > 0) {
      dockerHeadText = `RSI Docker: ${rsiDockerCount} 在跑`
      dockerHeadCls = 'is-live'
    } else if (!rsiDockerAvailable) {
      dockerHeadText = 'RSI Docker: —'
      dockerHeadCls = 'is-degraded'
    }

    let dockerListHtml = ''
    if (dockerContainers.length > 0) {
      dockerListHtml = `
        <div class="krb-docker-drawer" data-morph-key="opt-rsi-docker-list">
          ${dockerContainers
            .map((c) => {
              const compactUp = formatDockerStatusCompact(c.statusText)
              const hasRound = c.round !== undefined && c.round !== null && String(c.round).trim() !== ''
              const stageRoundParts = []
              if (hasRound) stageRoundParts.push(`R${c.round}`)
              if (c.stage) stageRoundParts.push(c.stage)
              const stageHtml =
                stageRoundParts.length > 0
                  ? `<span class="krb-docker-stage mono">${escapeHtml(stageRoundParts.join(' · '))}</span>`
                  : ''
              const compSlug = c.competition || null
              const knownTitle = compSlug ? compTitleBySlug.get(compSlug) : null
              const compHtml =
                compSlug && knownTitle
                  ? `<button type="button" class="krb-docker-comp-link" data-action="focus-comp" data-slug="${escapeHtml(compSlug)}" title="${escapeHtml(`展开并定位 ${knownTitle}`)}">↗ ${escapeHtml(clipCompactText(knownTitle, 28))}</button>`
                  : compSlug
                    ? `<span class="krb-docker-comp-muted" title="${escapeHtml(compSlug)}">${escapeHtml(clipCompactText(compSlug, 24))}</span>`
                    : '<span class="krb-docker-comp-muted">未归属赛题</span>'
              return `
                <div class="krb-docker-row">
                  <div class="krb-docker-row-top">
                    <span class="krb-docker-name mono" title="${escapeHtml(c.containerName)}">${escapeHtml(c.containerName)}</span>
                    <span class="krb-docker-tag mono">${escapeHtml(c.imageTag)}</span>
                    <span class="krb-docker-up mono" title="${escapeHtml(c.statusText || '')}">${escapeHtml(compactUp)}</span>
                  </div>
                  <div class="krb-docker-row-meta">
                    ${stageHtml}
                    ${compHtml}
                  </div>
                </div>
              `
            })
            .join('')}
        </div>
      `
    } else if (!rsiDockerAvailable && rsiDockerError) {
      dockerListHtml = `<div class="krb-compute-err">${escapeHtml(rsiDockerError)}</div>`
    }

    return `
      <section class="krb-compute-drawer" data-morph-key="compute-drawer">
        <div class="krb-compute-head">
          <span class="krb-compute-summary mono">${escapeHtml(headParts.join(' · '))}</span>
          <span class="krb-compute-clock mono">${escapeHtml(sampleClock)}</span>
        </div>
        <div class="krb-compute-docker-sec">
          <div class="krb-compute-docker-head">
            <span class="krb-compute-docker-title ${dockerHeadCls} mono">${escapeHtml(dockerHeadText)}</span>
            ${rsiDockerAvailable && rsiDockerCount === 0 ? '<span class="krb-compute-sub">实时探测正常</span>' : ''}
          </div>
          ${dockerListHtml}
        </div>
      </section>
    `
  }

  function renderScopeBar(uiState, scopeCounts) {
    const isRunning = Boolean(uiState && uiState.onlyRunning)
    const phase = (uiState && uiState.phase) || 'all'
    const activeTab = isRunning ? 'running' : phase === 'active' ? 'active' : phase === 'all' ? 'all' : ''

    return `
      <nav class="krb-scope-bar" data-morph-key="scope-bar" aria-label="赛题范围切换">
        <div class="krb-scope-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected="${activeTab === 'active' ? 'true' : 'false'}"
            class="krb-scope-tab${activeTab === 'active' ? ' is-active' : ''}"
            data-action="scope-tab"
            data-scope="active"
          >进行中 <span class="krb-tab-cnt mono">(${scopeCounts.active})</span></button>
          <button
            type="button"
            role="tab"
            aria-selected="${activeTab === 'running' ? 'true' : 'false'}"
            class="krb-scope-tab${activeTab === 'running' ? ' is-active' : ''}${scopeCounts.running > 0 ? ' has-live' : ''}"
            data-action="scope-tab"
            data-scope="running"
            title="包含 GPU 在跑、RSI Docker 在跑、活跃优化任务或 24h 云端计分"
          >在跑 <span class="krb-tab-cnt mono">(${scopeCounts.running})</span></button>
          <button
            type="button"
            role="tab"
            aria-selected="${activeTab === 'all' ? 'true' : 'false'}"
            class="krb-scope-tab${activeTab === 'all' ? ' is-active' : ''}"
            data-action="scope-tab"
            data-scope="all"
          >全部 <span class="krb-tab-cnt mono">(${scopeCounts.all})</span></button>
        </div>
        <span class="krb-scope-hint">点行展开详情</span>
      </nav>
    `
  }

  function renderMedalBadge(account) {
    if (!account) return ''
    if (account.medal) {
      return `<span class="krb-badge is-${account.medal}">${MEDAL_EMOJI[account.medal]} ${MEDAL_LABEL[account.medal]}</span>`
    }
    if (account.unofficialMedal) {
      return `<span class="krb-badge is-${account.unofficialMedal}">${MEDAL_EMOJI[account.unofficialMedal]} 等值${MEDAL_SHORT[account.unofficialMedal]}</span>`
    }
    return ''
  }

  function renderComparisonMatrix(item, activeAccountId, primaryAccountObj) {
    const {
      comp,
      bestAccount,
      primaryAccount,
      overallBestAccount,
      overallBestTiedNames,
      sotaComparison,
      primarySotaComparison,
      overallSotaComparison
    } = item
    const isExplicitOtherSingle = Boolean(
      activeAccountId &&
        activeAccountId !== 'all' &&
        activeAccountId !== 'non-test' &&
        (!primaryAccountObj || activeAccountId !== primaryAccountObj.id)
    )

    // Col 1: Anchored to primary account by default (even under 'all'/'non-test'), or explicitly selected single account
    const col1Account = isExplicitOtherSingle ? bestAccount : (primaryAccount || (!primaryAccountObj ? bestAccount : null))
    const col1Title = isExplicitOtherSingle ? '选定账号' : primaryAccountObj ? '主账号' : '我的成绩'
    const col1SubName = isExplicitOtherSingle
      ? col1Account
        ? col1Account.accountName
        : ''
      : primaryAccountObj
        ? primaryAccountObj.name
        : col1Account
          ? col1Account.accountName
          : ''

    const myScoreStr =
      col1Account && col1Account.bestScore !== null
        ? formatScore(col1Account.bestScore)
        : comp.hasLeaderboard === false
          ? '无 LB'
          : '未提交'
    const myRankHtml =
      col1Account && col1Account.rank !== null && col1Account.total !== null
        ? `<span class="mono">#${escapeHtml(formatInt(col1Account.rank))}/${escapeHtml(formatInt(col1Account.total))}</span><span class="krb-rank-pct mono">Top ${escapeHtml(formatPercent(col1Account.percent))}</span>`
        : col1Account && col1Account.submissionCount > 0
          ? `<span>已提交 ${col1Account.submissionCount} 次</span>`
          : '<span>暂无排名</span>'

    // Col 2: OpenSOTA (anchored to Col 1 comparison, with extra hint if overall best beats SOTA while primary is behind)
    const activeSotaCmp = isExplicitOtherSingle ? sotaComparison : (primarySotaComparison || sotaComparison)
    let sotaCellClass = 'krb-cell'
    let sotaMainHtml = ''
    if (activeSotaCmp && activeSotaCmp.status !== 'none') {
      if (activeSotaCmp.status === 'beat') sotaCellClass += ' is-sota-beat'
      else if (activeSotaCmp.status === 'behind') sotaCellClass += ' is-sota-behind'
      else if (activeSotaCmp.status === 'tied') sotaCellClass += ' is-sota-tied'

      const sotaScoreStr = formatScore(activeSotaCmp.sotaScore)
      const projStr =
        activeSotaCmp.projectedRank !== null
          ? `~#${formatInt(activeSotaCmp.projectedRank)}${activeSotaCmp.projectedPercent !== null ? ` (T${formatPercent(activeSotaCmp.projectedPercent)})` : ''}`
          : '开源基准'

      const cmpPrefix = isExplicitOtherSingle ? '选' : '主'
      let deltaBadgeHtml = `<span class="krb-delta-badge is-muted">${cmpPrefix}未上榜</span>`
      if (activeSotaCmp.status === 'beat') {
        deltaBadgeHtml = `<span class="krb-delta-badge is-beat mono" title="${cmpPrefix}分数 - SOTA 分数 = ${escapeHtml(activeSotaCmp.deltaText)}">▲ 超 ${escapeHtml(activeSotaCmp.deltaText)}</span>`
      } else if (activeSotaCmp.status === 'behind') {
        deltaBadgeHtml = `<span class="krb-delta-badge is-behind mono" title="${cmpPrefix}分数 - SOTA 分数 = ${escapeHtml(activeSotaCmp.deltaText)}">▼ 差 ${escapeHtml(activeSotaCmp.deltaText)}</span>`
      } else if (activeSotaCmp.status === 'tied') {
        deltaBadgeHtml = '<span class="krb-delta-badge is-tied">= 平 SOTA</span>'
      }

      let overallSotaHint = ''
      if (
        !isExplicitOtherSingle &&
        overallSotaComparison &&
        overallBestAccount &&
        (!col1Account || col1Account.accountId !== overallBestAccount.accountId) &&
        overallSotaComparison.status !== 'none' &&
        overallSotaComparison.status !== 'unranked'
      ) {
        const ovCls =
          overallSotaComparison.status === 'beat'
            ? 'is-beat'
            : overallSotaComparison.status === 'tied'
              ? 'is-tied'
              : 'is-behind'
        const ovSym =
          overallSotaComparison.status === 'beat'
            ? '▲'
            : overallSotaComparison.status === 'tied'
              ? '='
              : '▼'
        const ovVal =
          overallSotaComparison.status === 'tied'
            ? '平'
            : formatCompactSignedDelta(overallSotaComparison.delta)
        overallSotaHint = `<span class="krb-delta-badge ${ovCls} mono" title="全账号最佳 (${escapeHtml(overallBestAccount.accountName)}) 对比 SOTA: ${escapeHtml(overallSotaComparison.deltaText || '0')}">全${ovSym}${escapeHtml(ovVal)}</span>`
      }

      const sotaUrl = safeHttpUrl(activeSotaCmp.url)
      const authorLabel = activeSotaCmp.author ? activeSotaCmp.author : 'Notebook'
      const sotaTooltip = [activeSotaCmp.title, activeSotaCmp.author ? `by ${activeSotaCmp.author}` : '']
        .filter(Boolean)
        .join(' · ')

      const linkHtml = sotaUrl
        ? `<button class="krb-sota-link-btn" data-open-url="${escapeHtml(sotaUrl)}" title="${escapeHtml(sotaTooltip || sotaUrl)}">${escapeHtml(authorLabel)} ↗</button>`
        : activeSotaCmp.author
          ? `<span class="krb-cell-rank" title="${escapeHtml(sotaTooltip)}">${escapeHtml(activeSotaCmp.author)}</span>`
          : ''

      sotaMainHtml = `
        <div class="krb-cell-score mono">${escapeHtml(sotaScoreStr)}</div>
        <div class="krb-cell-rank num">${escapeHtml(projStr)}</div>
        <div class="krb-cell-foot">${deltaBadgeHtml}${overallSotaHint}${linkHtml}</div>
      `
    } else {
      const emptyLabel = comp.hasLeaderboard === false ? '无 LB 论文赛' : '暂无开源 SOTA'
      sotaMainHtml = `
        <div class="krb-cell-score is-muted">${emptyLabel}</div>
        <div class="krb-cell-rank">未收录公开基准</div>
      `
    }

    // Col 3: Overall Best across all accounts
    let bestColHtml = ''
    if (overallBestAccount) {
      const obScoreStr = formatScore(overallBestAccount.bestScore)
      const obRankHtml =
        overallBestAccount.rank !== null && overallBestAccount.total !== null
          ? `<span class="mono">#${escapeHtml(formatInt(overallBestAccount.rank))}</span><span class="krb-rank-pct mono">Top ${escapeHtml(formatPercent(overallBestAccount.percent))}</span>`
          : '<span>有分无排</span>'

      const isSelfBest =
        col1Account &&
        (col1Account.accountId === overallBestAccount.accountId ||
          overallBestTiedNames.includes(col1Account.accountName))

      let ownerFoot = ''
      if (isSelfBest) {
        const tiedNote =
          overallBestTiedNames.length > 0 ? ` (并列+${overallBestTiedNames.length})` : ''
        const selfLabel = isExplicitOtherSingle ? '✓ 当前最强' : '✓ 主号最强'
        ownerFoot = `<span class="krb-best-owner is-self" title="${escapeHtml([overallBestAccount.accountName, ...overallBestTiedNames].join(', '))}">${selfLabel}${escapeHtml(tiedNote)}</span>`
      } else {
        let gapNote = ''
        if (
          col1Account &&
          col1Account.bestScore !== null &&
          overallBestAccount.bestScore !== null &&
          Math.abs(overallBestAccount.bestScore - col1Account.bestScore) > SCORE_EPS
        ) {
          gapNote = `领先 ${formatAbsDelta(overallBestAccount.bestScore - col1Account.bestScore)}`
        } else if (
          col1Account &&
          col1Account.rank !== null &&
          overallBestAccount.rank !== null &&
          col1Account.rank > overallBestAccount.rank
        ) {
          gapNote = `领先 ${col1Account.rank - overallBestAccount.rank}名`
        }
        const gapBadge = gapNote ? `<span class="krb-peer-gap mono">${escapeHtml(gapNote)}</span>` : ''
        ownerFoot = `<span class="krb-best-owner is-peer" title="全账号最佳: ${escapeHtml(overallBestAccount.accountName)}">${escapeHtml(overallBestAccount.accountName)}</span>${gapBadge}`
      }

      bestColHtml = `
        <div class="krb-cell-score mono">${escapeHtml(obScoreStr)}</div>
        <div class="krb-cell-rank krb-rank-wrap num">${obRankHtml}</div>
        <div class="krb-cell-foot${isSelfBest ? '' : ' is-stack'}">${ownerFoot}</div>
      `
    } else {
      bestColHtml = `
        <div class="krb-cell-score is-muted">暂无成绩</div>
        <div class="krb-cell-rank">全账号尚未上榜</div>
      `
    }

    return `
      <div class="krb-matrix">
        <div class="krb-cell">
          <div class="krb-cell-head">
            <span>${col1Title}</span>
            ${col1SubName ? `<span class="krb-cell-sub-name" title="${escapeHtml(col1SubName)}">${escapeHtml(col1SubName)}</span>` : ''}
          </div>
          <div class="krb-cell-score${col1Account && col1Account.bestScore !== null ? ' mono' : ' is-muted'}">${escapeHtml(myScoreStr)}</div>
          <div class="krb-cell-rank krb-rank-wrap num">${myRankHtml}</div>
          <div class="krb-cell-foot">${renderMedalBadge(col1Account)}</div>
        </div>
        <div class="${sotaCellClass}">
          <div class="krb-cell-head"><span>开源 OpenSOTA</span></div>
          ${sotaMainHtml}
        </div>
        <div class="krb-cell">
          <div class="krb-cell-head"><span>全账号最好</span></div>
          ${bestColHtml}
        </div>
      </div>
    `
  }

  function renderMedalBar(medalGap) {
    if (!medalGap) return ''
    const prefix = medalGap.official ? '奖牌线' : '等值牌线'
    const lineParts = []
    if (medalGap.gold) lineParts.push(`🥇#${medalGap.gold.cutoffRank}(${medalGap.gold.cutoffDisplayScore})`)
    if (medalGap.silver) lineParts.push(`🥈#${medalGap.silver.cutoffRank}(${medalGap.silver.cutoffDisplayScore})`)
    if (medalGap.bronze) lineParts.push(`🥉#${medalGap.bronze.cutoffRank}(${medalGap.bronze.cutoffDisplayScore})`)

    const gapParts = []
    let isGoldZone = false
    if (medalGap.currentTier === 'gold' && medalGap.currentLine) {
      isGoldZone = true
      const cushion =
        medalGap.currentLine.rankGap !== null && medalGap.currentLine.rankGap <= 0
          ? ` (+${Math.abs(medalGap.currentLine.rankGap)}名)`
          : ''
      gapParts.push(`✓ 已在金区${cushion}`)
    } else {
      if (medalGap.nextTarget) {
        const nt = medalGap.nextTarget
        const detail = []
        if (nt.signedScoreDelta !== null) detail.push(formatSignedDelta(nt.signedScoreDelta))
        if (nt.rankGap !== null && nt.rankGap > 0) detail.push(`${nt.rankGap}名`)
        if (detail.length > 0) {
          gapParts.push(`距${MEDAL_SHORT[nt.tier]} ${detail.join(' / ')}`)
        }
      }
      if (medalGap.currentTier && medalGap.currentLine && medalGap.currentLine.rankGap !== null && medalGap.currentLine.rankGap <= 0) {
        gapParts.push(`稳${MEDAL_SHORT[medalGap.currentTier]} +${Math.abs(medalGap.currentLine.rankGap)}名`)
      }
    }

    let fillPct = 0
    let fillTier = 'approach'
    if (medalGap.currentTier === 'gold') {
      fillPct = 95
      fillTier = 'gold'
    } else if (medalGap.currentTier === 'silver') {
      fillTier = 'silver'
      const gCut = medalGap.gold && medalGap.gold.cutoffRank
      const sCut = medalGap.silver && medalGap.silver.cutoffRank
      const gap = medalGap.nextTarget && medalGap.nextTarget.rankGap
      if (gCut && sCut && sCut > gCut && typeof gap === 'number' && gap >= 0) {
        const ratio = Math.max(0, Math.min(1, 1 - gap / Math.max(1, sCut - gCut)))
        fillPct = 65 + Math.round(ratio * 25)
      } else {
        fillPct = 75
      }
    } else if (medalGap.currentTier === 'bronze') {
      fillTier = 'bronze'
      const sCut = medalGap.silver && medalGap.silver.cutoffRank
      const bCut = medalGap.bronze && medalGap.bronze.cutoffRank
      const gap = medalGap.nextTarget && medalGap.nextTarget.rankGap
      if (sCut && bCut && bCut > sCut && typeof gap === 'number' && gap >= 0) {
        const ratio = Math.max(0, Math.min(1, 1 - gap / Math.max(1, bCut - sCut)))
        fillPct = 35 + Math.round(ratio * 25)
      } else {
        fillPct = 50
      }
    } else if (medalGap.nextTarget && medalGap.bronze && medalGap.bronze.cutoffRank) {
      const bCut = medalGap.bronze.cutoffRank
      const gap = medalGap.nextTarget.rankGap
      if (typeof gap === 'number' && gap > 0) {
        const ratio = Math.max(0, Math.min(1, bCut / (bCut + gap)))
        fillPct = Math.max(10, Math.round(ratio * 30))
      } else {
        fillPct = 15
      }
    }
    const pctBucket = Math.max(0, Math.min(100, Math.round(fillPct / 5) * 5))
    const trackHtml =
      pctBucket > 0
        ? `<div class="krb-medal-track" aria-hidden="true"><div class="krb-medal-fill is-${fillTier} krb-mp-${pctBucket}"></div><span class="krb-medal-tick is-t-bronze"></span><span class="krb-medal-tick is-t-silver"></span><span class="krb-medal-tick is-t-gold"></span></div>`
        : ''

    return `
      <div class="krb-medal-bar">
        <div class="krb-medal-bar-top">
          <span class="krb-medal-lines mono" title="${escapeHtml(lineParts.join(' · '))}">${prefix} ${escapeHtml(lineParts.join(' · '))}</span>
          ${gapParts.length > 0 ? `<span class="krb-medal-gap mono${isGoldZone ? ' is-gold' : ''}">${escapeHtml(gapParts.join(' · '))}</span>` : ''}
        </div>
        ${trackHtml}
      </div>
    `
  }

  function renderIterationSection(item, gradIdx) {
    const { comp, bestAccount } = item
    if (comp.hasLeaderboard === false) {
      return `<div class="krb-chart-note">无 LB 论文赛 · 暂无分数迭代轨迹</div>`
    }
    const iter = bestAccount && bestAccount.iteration
    if (!iter || iter.pointCount === 0) {
      return `<div class="krb-chart-note">暂无有效分数迭代记录</div>`
    }

    if (iter.validPointCount < 2) {
      const only = iter.best || iter.first
      const onlyStr = only
        ? `${formatScore(only.score)}${only.rank !== null ? ` (#${formatInt(only.rank)})` : ''}`
        : ''
      const anomHtml =
        iter.anomalousCount > 0
          ? ` <span class="krb-anom-tag">含${iter.anomalousCount}条非榜分</span>`
          : ''
      return `<div class="krb-chart-note mono">仅 1 条有效记录 · ${escapeHtml(onlyStr)}${anomHtml}</div>`
    }

    const chart = buildIterationSvgChart(item, gradIdx)
    const firstScore = iter.first ? formatScore(iter.first.score) : '—'
    const bestScore = iter.best ? formatScore(iter.best.score) : '—'
    const dScore =
      iter.deltaScoreBestFromFirst !== null
        ? ` (${formatSignedDelta(iter.deltaScoreBestFromFirst)})`
        : ''

    const rankSeg =
      iter.first && iter.best && iter.first.rank !== null && iter.best.rank !== null
        ? ` · #${iter.first.rank}→#${iter.best.rank} (${formatRankDelta(iter.deltaRankBestFromFirst)})`
        : ''

    const dateSpan =
      iter.first && iter.latest
        ? `${formatShortDate(iter.first.at)}~${formatShortDate(iter.latest.at)}`
        : ''

    const anomTag =
      iter.anomalousCount > 0
        ? `<span class="krb-anom-tag" title="高于当前官方榜分的历史异常/未入选提交，已从趋势线剔除">含${iter.anomalousCount}条非榜分</span>`
        : ''

    return `
      <div class="krb-chart-box">
        <div class="krb-svg-wrap">${chart ? chart.svg : ''}</div>
        <div class="krb-chart-meta">
          <span class="mono">${escapeHtml(`${firstScore} → ${bestScore}${dScore}${rankSeg}`)}</span>
          <span class="mono">${escapeHtml(`${iter.changeCount}次变化 · ${dateSpan}`)} ${anomTag}</span>
        </div>
      </div>
    `
  }

  function renderIterDrawer(item, bestOnly) {
    const bestAcc = item.bestAccount
    const iter = bestAcc && bestAcc.iteration
    if (!iter) return ''

    const slug = item.comp.slug
    const allPts = iter.points || []
    const newBestPts = allPts.filter((p, idx) => !p.anomalous && (idx === 0 || p.isNewBest))
    const visiblePts = bestOnly ? newBestPts : allPts
    const boardLabel = iter.board === 'private' ? 'Private LB' : 'Public LB'

    const rowsHtml = visiblePts
      .slice()
      .reverse()
      .map((pt) => {
        const trClass = pt.anomalous ? 'is-anomalous' : pt.isNewBest ? 'is-new-best' : ''
        const deltaHtml =
          pt.deltaScore !== null
            ? `<span class="${pt.improvedFromPrev === true ? 'text-beat' : pt.improvedFromPrev === false ? 'text-behind' : 'text-muted'}"> (${escapeHtml(formatSignedDelta(pt.deltaScore))})</span>`
            : ''
        const rankText =
          pt.rank !== null && pt.total !== null
            ? `${pt.rankEstimated ? '~' : ''}#${formatInt(pt.rank)} (${formatPercent(pt.percent)})`
            : '—'
        const flags = []
        if (pt.isNewBest) flags.push('<span class="krb-badge is-gold">★ 新高</span>')
        if (pt.anomalous) flags.push('<span class="krb-anom-tag">非有效榜分</span>')
        if (pt.collapsedCount > 0) flags.push(`<span class="krb-badge">×${pt.collapsedCount + 1}</span>`)

        return `
          <tr class="${trClass}">
            <td class="mono">${escapeHtml(formatDateTimeShort(pt.at))}</td>
            <td class="mono">${escapeHtml(formatScore(pt.score))}${deltaHtml}</td>
            <td class="mono">${escapeHtml(rankText)}</td>
            <td>${flags.join(' ') || `<span class="text-muted">${pt.board === 'private' ? '私榜' : '公榜'}</span>`}</td>
          </tr>
        `
      })
      .join('')

    return `
      <div class="krb-drawer" data-morph-key="drawer-iter:${escapeHtml(slug)}">
        <div class="krb-drawer-head">
          <span class="krb-drawer-title">迭代轨迹 (${escapeHtml(bestAcc.accountName)} · ${boardLabel})</span>
          <div class="krb-seg">
            <button class="krb-seg-btn${!bestOnly ? ' is-active' : ''}" data-action="iter-mode" data-slug="${escapeHtml(slug)}" data-mode="all">全部 (${allPts.length})</button>
            <button class="krb-seg-btn${bestOnly ? ' is-active' : ''}" data-action="iter-mode" data-slug="${escapeHtml(slug)}" data-mode="best">仅新高 ★ (${newBestPts.length})</button>
          </div>
        </div>
        <table class="krb-table">
          <thead>
            <tr><th>时间</th><th>分数 (Δ)</th><th>排名 / Top%</th><th>标记</th></tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `
  }

  function renderAccountsDrawer(item, primaryAccountId) {
    const slug = item.comp.slug
    const overallId = item.overallBestAccount ? item.overallBestAccount.accountId : null

    const rowsHtml = item.participatingAccounts
      .map((acc) => {
        const isBest = acc.accountId === overallId
        const rankStr =
          acc.rank !== null && acc.total !== null
            ? `#${formatInt(acc.rank)} (${formatPercent(acc.percent)})`
            : '—'
        const medalStr = acc.medal
          ? `${MEDAL_EMOJI[acc.medal]}官`
          : acc.unofficialMedal
            ? `${MEDAL_EMOJI[acc.unofficialMedal]}等`
            : '—'
        return `
          <tr class="${isBest ? 'is-new-best' : ''}">
            <td>
              <button class="krb-table-btn" data-action="set-account" data-account-id="${escapeHtml(acc.accountId)}" title="点击聚焦此账号">${escapeHtml(acc.accountName)}</button>
              ${primaryAccountId === acc.accountId ? ' <span class="krb-badge is-official">主</span>' : ''}
              ${acc.isTest ? ' <span class="krb-badge">测</span>' : ''}
              ${isBest ? ' <span class="krb-badge is-gold">最强</span>' : ''}
            </td>
            <td class="mono">${escapeHtml(formatScore(acc.bestScore))}</td>
            <td class="mono">${escapeHtml(rankStr)}</td>
            <td class="num">${medalStr} · ${acc.submissionCount}次</td>
          </tr>
        `
      })
      .join('')

    return `
      <div class="krb-drawer" data-morph-key="drawer-acc:${escapeHtml(slug)}">
        <div class="krb-drawer-head">
          <span class="krb-drawer-title">全部参赛账号对比 (${item.participatingAccounts.length}) · 点击账号可聚焦</span>
        </div>
        <table class="krb-table">
          <thead>
            <tr><th>账号</th><th>分数</th><th>排名 / Top%</th><th>奖牌/提交</th></tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `
  }

  function formatCloudScoringTooltip(opt) {
    if (!opt || !opt.cloudScoringCount) return ''
    const details = (opt.cloudScoringItems || [])
      .map((e) => {
        const who = e.accountName || '账号'
        const at = e.submittedAt ? formatDateTimeShort(e.submittedAt) : ''
        return at ? `${who} (${at})` : who
      })
      .join(' · ')
    return details ? `云端计分中 (${opt.cloudScoringCount} 单)：${details}` : `云端计分中 (${opt.cloudScoringCount} 单)`
  }

  function formatRsiDockerTooltip(opt) {
    const list = (opt && opt.rsiDockerContainers) || []
    if (list.length === 0) return ''
    return list
      .slice(0, 4)
      .map((c) => {
        const meta = [c.imageTag, formatDockerStatusCompact(c.statusText)]
        if (c.round !== undefined && c.round !== null) meta.push(`R${c.round}`)
        if (c.stage) meta.push(c.stage)
        return `${c.containerName} (${meta.filter(Boolean).join(' · ')})`
      })
      .join(' | ')
  }

  function renderCardOptStrip(opt) {
    if (
      !opt ||
      (!opt.hasActiveGpu &&
        !opt.hasActiveRsiDocker &&
        !opt.primaryItem &&
        !opt.cloudScoringCount)
    ) {
      return ''
    }

    const item = opt.primaryItem
    const itemSummary = item ? (item.waitText || item.title || '') : ''
    const cloudBadgeHtml =
      opt.cloudScoringCount > 0
        ? `<span class="krb-ov-cloud num" title="${escapeHtml(formatCloudScoringTooltip(opt))}">☁ ${opt.cloudScoringCount}单计分</span>`
        : ''
    const workerBadgeHtml =
      opt.activeWorkers > 0
        ? `<span class="krb-badge is-official">⚡ ${opt.activeWorkers}W</span>`
        : ''
    const dockerBadgeHtml =
      opt.rsiDockerCount > 0
        ? `<span class="krb-badge is-docker num" title="${escapeHtml(formatRsiDockerTooltip(opt))}">Docker×${opt.rsiDockerCount}</span>`
        : ''

    if (opt.hasActiveGpu && opt.gpu) {
      const utilPart =
        opt.gpu.avgUtilPercent !== null ? ` · 均 ${opt.gpu.avgUtilPercent}%` : ''
      const gpuLine = `${opt.gpu.modelSummary} (${opt.gpu.machineSpec}${utilPart})`
      const itemLineHtml = item
        ? `
          <div class="krb-card-opt-note" title="${escapeHtml(`#${item.number} ${itemSummary}`)}">
            <span class="krb-card-opt-id mono">#${item.number}</span>
            <span class="krb-card-opt-ellipsis">${escapeHtml(itemSummary)}</span>
            ${workerBadgeHtml}
            ${cloudBadgeHtml}
          </div>
        `
        : cloudBadgeHtml
          ? `<div class="krb-card-opt-note">${cloudBadgeHtml}</div>`
          : ''
      return `
        <div class="krb-card-opt is-gpu-live">
          <div class="krb-card-opt-gpu mono" title="${escapeHtml(gpuLine)}">
            <span class="krb-opt-dot is-live"></span>
            ${dockerBadgeHtml}
            <span class="krb-card-opt-ellipsis">${escapeHtml(gpuLine)}</span>
            ${!item && workerBadgeHtml ? workerBadgeHtml : ''}
          </div>
          ${itemLineHtml}
        </div>
      `
    }

    if (opt.hasActiveRsiDocker) {
      const first = opt.rsiDockerContainers[0]
      const metaParts = first ? [first.imageTag, formatDockerStatusCompact(first.statusText)] : []
      if (first && first.round !== undefined && first.round !== null) metaParts.push(`R${first.round}`)
      if (first && first.stage) metaParts.push(first.stage)
      const dockerLine = first
        ? `${first.containerName}${opt.rsiDockerCount > 1 ? ` 等 ${opt.rsiDockerCount} 容器` : ''} · ${metaParts.filter(Boolean).join(' · ')}`
        : `${opt.rsiDockerCount} 个 RSI Docker 在跑`
      const itemLineHtml = item
        ? `
          <div class="krb-card-opt-note" title="${escapeHtml(`#${item.number} ${itemSummary}`)}">
            <span class="krb-card-opt-id mono">#${item.number}</span>
            <span class="krb-card-opt-ellipsis">${escapeHtml(itemSummary)}</span>
            ${workerBadgeHtml}
            ${cloudBadgeHtml}
          </div>
        `
        : cloudBadgeHtml
          ? `<div class="krb-card-opt-note">${cloudBadgeHtml}</div>`
          : ''
      return `
        <div class="krb-card-opt is-gpu-live">
          <div class="krb-card-opt-gpu mono" title="${escapeHtml(formatRsiDockerTooltip(opt))}">
            <span class="krb-opt-dot is-live"></span>
            ${dockerBadgeHtml}
            <span class="krb-card-opt-ellipsis">${escapeHtml(dockerLine)}</span>
            ${!item && workerBadgeHtml ? workerBadgeHtml : ''}
          </div>
          ${itemLineHtml}
        </div>
      `
    }

    if (item) {
      const st = formatItemStatusBadge(item.status)
      const pillLabel =
        opt.activeWorkers > 0
          ? `▶ ${opt.activeWorkers}W · 0 GPU`
          : `${st.icon} 0 GPU · ${st.label}`
      const stripCls = opt.activeWorkers > 0 ? 'is-item-active' : st.cls
      return `
        <div class="krb-card-opt ${stripCls}">
          <div class="krb-card-opt-note" title="${escapeHtml(`#${item.number} ${itemSummary}`)}">
            <span class="krb-item-pill ${stripCls}">${escapeHtml(pillLabel)}</span>
            <span class="krb-card-opt-id mono">#${item.number}</span>
            <span class="krb-card-opt-ellipsis">${escapeHtml(itemSummary)}</span>
            ${cloudBadgeHtml}
          </div>
        </div>
      `
    }

    return `
      <div class="krb-card-opt is-cloud-live">
        <div class="krb-card-opt-note" title="${escapeHtml(formatCloudScoringTooltip(opt))}">
          ${cloudBadgeHtml}
          <span class="krb-card-opt-ellipsis">Public 榜云端计分中</span>
        </div>
      </div>
    `
  }

  function renderOptDrawer(item) {
    const slug = item.comp.slug
    const opt = item.optimization
    if (!opt) return ''

    const sections = []

    if (opt.rsiDockerContainers && opt.rsiDockerContainers.length > 0) {
      const dockerRows = opt.rsiDockerContainers
        .map((c) => {
          const compactUp = formatDockerStatusCompact(c.statusText)
          const hasRound = c.round !== undefined && c.round !== null && String(c.round).trim() !== ''
          const stageBadges = []
          if (hasRound) stageBadges.push(`<span class="krb-docker-stage mono">R${escapeHtml(c.round)}</span>`)
          if (c.stage) stageBadges.push(`<span class="krb-docker-stage mono">${escapeHtml(c.stage)}</span>`)
          return `
            <div class="krb-docker-card-row">
              <div class="krb-docker-row-top">
                <span class="krb-opt-dot is-live"></span>
                <span class="krb-docker-name mono" title="${escapeHtml(c.containerName)}">${escapeHtml(c.containerName)}</span>
                <span class="krb-docker-tag mono">${escapeHtml(c.imageTag)}</span>
                <span class="krb-docker-up mono" title="${escapeHtml(c.statusText || '')}">${escapeHtml(compactUp)}</span>
              </div>
              ${stageBadges.length > 0 ? `<div class="krb-docker-card-meta">${stageBadges.join('')}</div>` : ''}
            </div>
          `
        })
        .join('')

      sections.push(`
        <div class="krb-opt-sec">
          <div class="krb-drawer-head">
            <span class="krb-drawer-title">RSI Docker 在跑（${opt.rsiDockerContainers.length}）</span>
          </div>
          <div class="krb-docker-card-list">${dockerRows}</div>
        </div>
      `)
    }

    if (opt.gpu && opt.gpu.leases && opt.gpu.leases.length > 0) {
      const rows = opt.gpu.leases
        .map((l) => {
          const utilStr =
            typeof l.utilPercent === 'number' && Number.isFinite(l.utilPercent)
              ? `${l.utilPercent}%`
              : '—'
          return `
            <tr>
              <td class="mono">${escapeHtml(`${normalizeServerName(l.server)}:${l.gpuIndex}`)}</td>
              <td class="krb-task-cell" title="${escapeHtml(l.taskName || '')}">${escapeHtml(l.taskName || '—')}</td>
              <td class="mono">${escapeHtml(utilStr)}</td>
              <td class="mono">${escapeHtml(formatVramPair(l.memUsedMb, l.memTotalMb))}</td>
              <td class="mono">${escapeHtml(formatTtlShort(l.ttlRemainingSec))}</td>
            </tr>
          `
        })
        .join('')

      sections.push(`
        <div class="krb-opt-sec">
          <div class="krb-drawer-head">
            <span class="krb-drawer-title">活跃 GPU 租约 (${opt.gpu.modelSummary} · ${escapeHtml(opt.gpu.machineSpec)})</span>
          </div>
          <table class="krb-table krb-gpu-table">
            <thead>
              <tr><th>机卡</th><th>任务</th><th>Util</th><th>显存</th><th>TTL</th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `)
    }

    if (opt.items && opt.items.length > 0) {
      const itemCards = opt.items
        .map((it) => {
          const st = formatItemStatusBadge(it.status)
          const waitTimeStr =
            typeof it.waitAt === 'number' && Number.isFinite(it.waitAt)
              ? formatDateTimeShort(new Date(it.waitAt).toISOString())
              : ''
          return `
            <div class="krb-item-card">
              <div class="krb-item-card-head">
                <span class="krb-item-card-id mono">#${it.number}</span>
                <span class="krb-item-pill ${st.cls}">${st.icon} ${escapeHtml(st.label)}</span>
                ${it.activeWorkers > 0 ? `<span class="krb-badge is-official">⚡ ${it.activeWorkers} Worker</span>` : ''}
                ${waitTimeStr ? `<span class="krb-item-time mono">更新 ${escapeHtml(waitTimeStr)}</span>` : ''}
              </div>
              <div class="krb-item-card-title">${escapeHtml(it.title)}</div>
              ${it.waitText ? `<div class="krb-item-card-wait">${escapeHtml(it.waitText)}</div>` : ''}
            </div>
          `
        })
        .join('')

      sections.push(`
        <div class="krb-opt-sec">
          <div class="krb-drawer-head">
            <span class="krb-drawer-title">绑定 Orca 优化 Item (${opt.items.length})</span>
          </div>
          <div class="krb-item-list">${itemCards}</div>
        </div>
      `)
    }

    if (opt.cloudScoringCount > 0) {
      const cloudItems = opt.cloudScoringItems || []
      const rowsHtml =
        cloudItems.length > 0
          ? cloudItems
              .map(
                (c) => `
                  <div class="krb-cloud-row">
                    <span class="krb-cloud-acct">${escapeHtml(c.accountName || '未知账号')}</span>
                    <span class="mono text-muted">${escapeHtml(c.submittedAt ? formatDateTimeShort(c.submittedAt) : '近24h')}</span>
                    <span class="krb-ov-cloud">☁ 计分中</span>
                  </div>
                `
              )
              .join('')
          : `<div class="krb-cloud-row"><span class="text-muted">近 24h 内有 ${opt.cloudScoringCount} 单 Public 榜云端计分中</span></div>`

      sections.push(`
        <div class="krb-opt-sec">
          <div class="krb-drawer-head">
            <span class="krb-drawer-title">☁ 云端计分中 (${opt.cloudScoringCount} 单 · 近24h Public)</span>
          </div>
          <div class="krb-cloud-list">${rowsHtml}</div>
        </div>
      `)
    }

    if (opt.ledger && opt.ledger.length > 0) {
      const ledgerCards = opt.ledger
        .map((entry) => {
          const stCls = formatLedgerStatusClass(entry.status)
          const scoreParts = []
          if (typeof entry.cvScore === 'number' && Number.isFinite(entry.cvScore)) {
            scoreParts.push(`CV ${formatScore(entry.cvScore)}`)
          }
          if (typeof entry.baselineScore === 'number' && Number.isFinite(entry.baselineScore)) {
            scoreParts.push(`基准 ${formatScore(entry.baselineScore)}`)
          }
          return `
            <div class="krb-ledger-row">
              <div class="krb-ledger-head">
                <span class="mono text-muted">${escapeHtml(entry.ts ? formatDateTimeShort(entry.ts) : '—')}</span>
                <span class="krb-badge ${stCls}">${escapeHtml(entry.status)}</span>
                ${entry.hardware ? `<span class="krb-badge mono">${escapeHtml(entry.hardware)}</span>` : ''}
                ${scoreParts.length > 0 ? `<span class="krb-ledger-score mono">${escapeHtml(scoreParts.join(' / '))}</span>` : ''}
              </div>
              ${entry.summary ? `<div class="krb-ledger-summary">${escapeHtml(entry.summary)}</div>` : ''}
            </div>
          `
        })
        .join('')

      sections.push(`
        <div class="krb-opt-sec">
          <div class="krb-drawer-head">
            <span class="krb-drawer-title">最近实验台账 (最新 ${opt.ledger.length} 条)</span>
          </div>
          <div class="krb-ledger-list">${ledgerCards}</div>
        </div>
      `)
    }

    if (sections.length === 0) return ''

    return `
      <div class="krb-drawer krb-opt-drawer" data-morph-key="drawer-opt:${escapeHtml(slug)}">
        ${sections.join('')}
      </div>
    `
  }

  function competitionHasOptDrawer(optimization) {
    return Boolean(
      optimization &&
        (optimization.hasActiveGpu ||
          optimization.hasActiveRsiDocker ||
          (optimization.rsiDockerContainers && optimization.rsiDockerContainers.length > 0) ||
          optimization.cloudScoringCount > 0 ||
          (optimization.items && optimization.items.length > 0) ||
          (optimization.ledger && optimization.ledger.length > 0))
    )
  }

  function buildFilterSyncPayload(uiState, opts) {
    const payload = {
      accountId: typeof uiState.accountId === 'string' && uiState.accountId ? uiState.accountId : null,
      groupId: typeof uiState.groupId === 'string' && uiState.groupId ? uiState.groupId : 'all',
      officialMedal:
        uiState.officialMedal === 'yes' || uiState.officialMedal === 'no'
          ? uiState.officialMedal
          : 'all',
      hasLeaderboard:
        uiState.hasLeaderboard === 'yes' || uiState.hasLeaderboard === 'no'
          ? uiState.hasLeaderboard
          : 'all',
      phase:
        uiState.phase === 'active' || uiState.phase === 'closed' ? uiState.phase : 'all',
      boardMode:
        uiState.boardMode === 'public' || uiState.boardMode === 'private'
          ? uiState.boardMode
          : 'auto',
      onlyRunning: Boolean(uiState.onlyRunning),
      search: typeof uiState.search === 'string' ? uiState.search.slice(0, 120) : ''
    }
    if (!opts || !opts.omitExpGroupBy) {
      const gb = uiState && uiState.expFilters && uiState.expFilters.groupBy === 'version' ? 'version' : 'cv'
      payload.expGroupBy = gb
    }
    return payload
  }

  function applyOverviewRowSelection(uiState, snap, slug) {
    if (!uiState || !slug) return { expandedOptDrawer: false }
    if (!uiState.openOptDrawers || typeof uiState.openOptDrawers !== 'object') {
      uiState.openOptDrawers = Object.create(null)
    }
    const optIndex = buildOptimizationIndex(snap && snap.optimization)
    const opt = optIndex.get(slug) || null
    const expandedOptDrawer = competitionHasOptDrawer(opt)
    if (expandedOptDrawer) {
      uiState.openOptDrawers[slug] = true
    }
    uiState.expandedSlug = slug
    uiState.selectedOverviewSlug = slug
    uiState.flashSlug = slug
    return { expandedOptDrawer }
  }

  function formatCompactDeadline(deadlineInfo) {
    if (!deadlineInfo || deadlineInfo.urgency === 'unknown') {
      return { text: '待定', cls: '' }
    }
    if (deadlineInfo.urgency === 'closed') {
      return { text: '已结束', cls: 'is-closed' }
    }
    const rem = deadlineInfo.remainingMs
    if (typeof rem === 'number' && Number.isFinite(rem)) {
      if (rem <= 0) return { text: '已结束', cls: 'is-closed' }
      if (rem < 24 * 3600000) return { text: '今天', cls: 'is-urgent' }
      const days = Math.ceil(rem / 86400000)
      return {
        text: `剩 ${days}d`,
        cls:
          deadlineInfo.urgency === 'urgent'
            ? 'is-urgent'
            : deadlineInfo.urgency === 'soon'
              ? 'is-soon'
              : ''
      }
    }
    return { text: deadlineInfo.label || '待定', cls: '' }
  }

  function computeRowProgressWash(focusAcc, fallbackAcc) {
    const acc =
      focusAcc && focusAcc.percent !== null
        ? focusAcc
        : fallbackAcc && fallbackAcc.percent !== null
          ? fallbackAcc
          : null
    if (!acc || acc.percent === null) {
      return { cls: '' }
    }
    const medalTier = acc.medal || acc.unofficialMedal || null
    const zone =
      medalTier === 'gold'
        ? 'gold'
        : medalTier === 'silver'
          ? 'silver'
          : medalTier === 'bronze'
            ? 'bronze'
            : 'neutral'
    const rawPct = Math.max(10, Math.min(100, Math.round((100 - acc.percent) / 5) * 5))
    return {
      cls: ` krb-row-has-bar is-zone-${zone} krb-row-p-${rawPct}`
    }
  }

  function renderRowSignals(opt, quotaBadgeHtml) {
    const parts = []
    if (opt) {

    if (opt.hasActiveGpu && opt.gpu) {
      const utilPart = opt.gpu.avgUtilPercent !== null ? ` · 均 ${opt.gpu.avgUtilPercent}%` : ''
      const tip = `${opt.gpu.modelSummary} (${opt.gpu.machineSpec}${utilPart})`
      parts.push(
        `<span class="krb-sig is-gpu" title="${escapeHtml(tip)}"><span class="krb-sig-sq" aria-hidden="true"></span>${escapeHtml(opt.gpu.modelSummary)}</span>`
      )
    }

    if (opt.cloudScoringCount > 0) {
      parts.push(
        `<span class="krb-sig is-cloud" title="${escapeHtml(formatCloudScoringTooltip(opt))}"><span class="krb-sig-ico" aria-hidden="true">☁</span><span>${opt.cloudScoringCount}</span></span>`
      )
    }

    if (opt.rsiDockerCount > 0) {
      parts.push(
        `<span class="krb-sig is-docker" title="${escapeHtml(formatRsiDockerTooltip(opt))}"><span class="krb-sig-ico" aria-hidden="true">🐳</span><span>${opt.rsiDockerCount}</span></span>`
      )
    }

    if (!opt.hasActiveGpu && !opt.hasActiveRsiDocker && opt.activeWorkers > 0) {
      const itemTip = opt.primaryItem ? `#${opt.primaryItem.number} ${opt.primaryItem.title}` : '活跃 Worker'
      parts.push(
        `<span class="krb-sig is-task" title="${escapeHtml(itemTip)}"><span class="krb-sig-sq" aria-hidden="true"></span>${opt.activeWorkers}W</span>`
      )
    }

    const pItem = opt.primaryItem
    const pStatus = pItem ? normalizeOrcaItemStatus(pItem.status) : null
    if (pStatus === 'needs-you') {
      parts.push(
        `<span class="krb-sig is-warn" title="${escapeHtml(`#${pItem.number} ${pItem.waitText || pItem.title}`)}">待拍</span>`
      )
    } else if (parts.length === 0 && pStatus === 'waiting') {
      parts.push(
        `<span class="krb-sig is-wait" title="${escapeHtml(`#${pItem.number} ${pItem.waitText || pItem.title}`)}">等待</span>`
      )
    }

    }
    if (quotaBadgeHtml) {
      parts.push(quotaBadgeHtml)
    }
    if (parts.length === 0) return ''
    return `<span class="krb-row-signals mono">${parts.join('')}</span>`
  }

  function renderRankProgressSvg(idx, opts) {
    const W = 360
    const isMedal = Boolean(opts && opts.isOfficialMedal)
    const cutoffs = opts && opts.cutoffs
    const tieCluster = opts && opts.tieCluster
    const youPct = opts && typeof opts.youPct === 'number' && Number.isFinite(opts.youPct) ? opts.youPct : null
    const basePct = opts && typeof opts.basePct === 'number' && Number.isFinite(opts.basePct) ? opts.basePct : null
    const tone = (opts && opts.tone) || 'gap'

    const toX = (pct) => {
      const p = pctToBarPos(pct)
      return p === null ? null : Number(((p / 100) * W).toFixed(1))
    }

    let zonesSvg = ''
    let defsSvg = ''
    const total = (cutoffs && cutoffs.total) || (opts && opts.total) || null

    if (isMedal && cutoffs && total && total > 0) {
      const bPct = cutoffs.bronze ? (cutoffs.bronze.rank / total) * 100 : null
      const sPct = cutoffs.silver ? (cutoffs.silver.rank / total) * 100 : null
      const gPct = cutoffs.gold ? (cutoffs.gold.rank / total) * 100 : null
      const bX = bPct !== null ? toX(bPct) : null
      const sX = sPct !== null ? toX(sPct) : null
      const gX = gPct !== null ? Math.min(W - 10, toX(gPct)) : null
      if (bX !== null) {
        zonesSvg += `<rect class="krb-svg-z-bronze" x="${bX}" y="3" width="${Number((W - bX).toFixed(1))}" height="6" />`
        zonesSvg += `<line class="krb-svg-d-bronze" x1="${bX}" x2="${bX}" y1="3" y2="9" />`
      }
      if (sX !== null) {
        zonesSvg += `<rect class="krb-svg-z-silver" x="${sX}" y="3" width="${Number((W - sX).toFixed(1))}" height="6" />`
        zonesSvg += `<line class="krb-svg-d-silver" x1="${sX}" x2="${sX}" y1="3" y2="9" />`
      }
      if (gX !== null) {
        zonesSvg += `<rect class="krb-svg-z-gold" x="${gX}" y="3" width="${Number((W - gX).toFixed(1))}" height="6" />`
        zonesSvg += `<line class="krb-svg-d-gold" x1="${gX}" x2="${gX}" y1="3" y2="9" />`
      }
    }

    if (isMedal && tieCluster && tieCluster.startPct !== null && tieCluster.endPct !== null) {
      const leftX = toX(tieCluster.endPct)
      const rightX = toX(tieCluster.startPct)
      if (leftX !== null && rightX !== null) {
        const patId = `krb-tie-pat-${idx}`
        const bandX = Math.max(0, Math.min(leftX, rightX))
        const bandW = Math.max(14, Math.abs(rightX - leftX))
        defsSvg += `<pattern id="${patId}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><rect width="6" height="6" class="krb-svg-tie-bg"/><line x1="0" y1="0" x2="0" y2="6" class="krb-svg-tie-stripe"/></pattern>`
        zonesSvg += `<rect class="krb-svg-tie-band" x="${bandX.toFixed(1)}" y="2" width="${Math.min(W - bandX, bandW).toFixed(1)}" height="8" rx="2" fill="url(#${patId})"><title>${escapeHtml(tieCluster.label)}</title></rect>`
      }
    }

    const uX = youPct !== null ? toX(youPct) : null
    const bTickX = basePct !== null ? toX(basePct) : null
    const fillSvg =
      uX !== null && uX > 0
        ? `<rect class="krb-svg-fill is-${escapeHtml(tone)}" x="0" y="3.5" width="${uX}" height="5" rx="2.5" />`
        : ''
    const tickSvg =
      bTickX !== null && !tieCluster
        ? `<line class="krb-svg-btick" x1="${bTickX}" x2="${bTickX}" y1="1" y2="11"><title>${escapeHtml(`baseline 预计 Top ${formatTopPctCompact(basePct)}`)}</title></line>`
        : ''
    const dotSvg =
      uX !== null
        ? `<circle class="krb-svg-udot is-${escapeHtml(tone)}" cx="${Math.max(4, Math.min(W - 4, uX))}" cy="6" r="3.6"><title>${escapeHtml(`当前 Top ${formatTopPctCompact(youPct)}`)}</title></circle>`
        : ''

    return `
      <svg class="krb-rank-svg" viewBox="0 0 ${W} 12" preserveAspectRatio="none" role="img" aria-label="排名进度条">
        ${defsSvg ? `<defs>${defsSvg}</defs>` : ''}
        <rect class="krb-svg-track" x="0" y="3" width="${W}" height="6" rx="3" />
        ${zonesSvg}
        ${fillSvg}
        ${tickSvg}
        ${dotSvg}
      </svg>
    `
  }

  function renderExpandedDetail(item, idx, uiState, activeAccountId, primaryAccountObj, accounts) {
    const quotaFocus = resolveFocusedDailyQuotaAccount(activeAccountId, accounts, primaryAccountObj)
    const {
      comp,
      activeBoard,
      deadlineInfo,
      bestAccount,
      primaryAccount,
      participatingAccounts,
      medalGap,
      optimization
    } = item
    const primaryAccountId = primaryAccountObj ? primaryAccountObj.id : null
    const slug = comp.slug
    const compUrl = buildKaggleCompetitionUrl(slug) || safeHttpUrl(comp.url)
    const cutoffs = comp.medalCutoffs ? comp.medalCutoffs[activeBoard] : null
    const activeOpenSota = comp.openSota ? comp.openSota[activeBoard] : null
    const focusAcc = primaryAccount || bestAccount
    const fairRank = resolveFairRank(focusAcc, activeOpenSota, comp.teamCount)
    const tieCluster = detectTieCluster({
      isOfficialMedal: comp.awardsMedals === true,
      direction: comp.direction,
      bestScore: focusAcc ? focusAcc.bestScore : null,
      fairRank,
      cutoffs,
      openSota: activeOpenSota
    })

    const metaParts = []
    if (comp.awardsMedals === true) metaParts.push('官方有牌')
    else if (comp.awardsMedals === false) metaParts.push('无官方牌')
    for (const gName of comp.groupNames || []) {
      metaParts.push(clipCompactText(gName, 14))
    }
    if (comp.hasLeaderboard === false) {
      metaParts.push('无 LB')
    } else {
      metaParts.push(activeBoard === 'private' ? 'Private LB' : 'Public LB')
    }
    if (comp.metric) {
      const arrow = comp.direction === 'lower' ? ' ↓' : comp.direction === 'higher' ? ' ↑' : ''
      metaParts.push(`${comp.metric}${arrow}`)
    }
    if (deadlineInfo && deadlineInfo.shortDate) {
      metaParts.push(
        deadlineInfo.urgency === 'closed'
          ? `已截止 ${deadlineInfo.shortDate}`
          : `截止 ${deadlineInfo.shortDate}`
      )
    }

    const cutoffLineParts = []
    if (comp.awardsMedals === true && cutoffs) {
      if (cutoffs.gold) cutoffLineParts.push(`🥇 #${cutoffs.gold.rank} (${cutoffs.gold.displayScore || formatCompactScore(cutoffs.gold.score)})`)
      if (cutoffs.silver) cutoffLineParts.push(`🥈 #${cutoffs.silver.rank} (${cutoffs.silver.displayScore || formatCompactScore(cutoffs.silver.score)})`)
      if (cutoffs.bronze) cutoffLineParts.push(`🥉 #${cutoffs.bronze.rank} (${cutoffs.bronze.displayScore || formatCompactScore(cutoffs.bronze.score)})`)
    }
    const cutoffBannerHtml =
      cutoffLineParts.length > 0
        ? `<div class="krb-detail-cutoffs mono">${escapeHtml(cutoffLineParts.join(' · '))}</div>`
        : ''
    const tieNoteHtml = tieCluster
      ? `<div class="krb-detail-tie-note">⚠ ${escapeHtml(tieCluster.label)}：同分取最前为 #${escapeHtml(String(fairRank.rankMin ?? tieCluster.startRank ?? '—'))}，当前顺位 #${escapeHtml(String(fairRank.rawRank ?? '—'))}，${escapeHtml(tieCluster.breakNeedText)} 才能稳拿牌。</div>`
      : ''

    // Faint gray reference note for test-account scores (strictly never mixed into primary score)
    const testAccounts = (participatingAccounts || []).filter((a) => a.isTest && a.bestScore !== null)
    const testRefHtml =
      testAccounts.length > 0
        ? `<div class="krb-detail-test-ref mono">测试号参考（不计入主号）：${escapeHtml(
            testAccounts
              .slice(0, 3)
              .map((a) => `${formatAccountShortName(a.accountName, 10)} ${formatCompactScore(a.bestScore)}${a.rank ? ` (#${a.rank})` : ''}`)
              .join(' · ')
          )}</div>`
        : ''

    const iterOpen = Boolean(uiState.openIterDrawers && uiState.openIterDrawers[slug])
    const iterBestOnly = Boolean(uiState.iterBestOnly && uiState.iterBestOnly[slug])
    const accOpen = Boolean(uiState.openAccDrawers && uiState.openAccDrawers[slug])
    const optOpen = Boolean(uiState.openOptDrawers && uiState.openOptDrawers[slug])
    const iterCount = bestAccount && bestAccount.iteration ? bestAccount.iteration.pointCount : 0
    const hasOptDrawer = competitionHasOptDrawer(optimization)

    let optBtnLabel = '算力与台账'
    if (hasOptDrawer) {
      const tagParts = []
      if (optimization.rsiDockerCount > 0) tagParts.push(`Docker×${optimization.rsiDockerCount}`)
      if (optimization.gpu && optimization.gpu.count > 0) tagParts.push(`${optimization.gpu.count}卡`)
      if (optimization.activeWorkers > 0) tagParts.push(`${optimization.activeWorkers}W`)
      if (optimization.cloudScoringCount > 0) tagParts.push(`☁${optimization.cloudScoringCount}`)
      if (optimization.primaryItem) tagParts.push(`#${optimization.primaryItem.number}`)
      else if (optimization.ledger && optimization.ledger.length > 0 && tagParts.length === 0) {
        tagParts.push(`${optimization.ledger.length}条`)
      }
      if (tagParts.length > 0) optBtnLabel = `算力与台账 (${tagParts.join('·')})`
    }

    return `
      <div class="krb-row-detail" data-morph-key="detail:${escapeHtml(slug)}">
        <div class="krb-detail-meta mono">
          ${renderRoundBadge(comp, 'detail')}<span class="krb-detail-meta-text">${escapeHtml(metaParts.join(' · '))}</span>
        </div>
        ${cutoffBannerHtml}
        ${tieNoteHtml}
        ${renderDetailDailyQuotaBar(comp, quotaFocus.accountId, quotaFocus.accountName)}
        ${renderCardOptStrip(optimization)}
        ${renderComparisonMatrix(item, activeAccountId, primaryAccountObj)}
        ${testRefHtml}
        ${renderMedalBar(medalGap)}
        ${renderIterationSection(item, idx)}
        <div class="krb-detail-actions">
          <div class="krb-detail-action-group">
            ${
              iterCount > 0
                ? `<button type="button" class="krb-sub-toggle${iterOpen ? ' is-open' : ''}" data-action="toggle-iter" data-slug="${escapeHtml(slug)}">时间轨迹 (${iterCount}) ${iterOpen ? '▾' : '▸'}</button>`
                : ''
            }
            ${
              hasOptDrawer
                ? `<button type="button" class="krb-sub-toggle${optOpen ? ' is-open' : ''}${(optimization.hasActiveGpu || optimization.hasActiveRsiDocker) ? ' is-live' : ''}" data-action="toggle-opt" data-slug="${escapeHtml(slug)}">${escapeHtml(optBtnLabel)} ${optOpen ? '▾' : '▸'}</button>`
                : ''
            }
            ${
              participatingAccounts.length > 0
                ? `<button type="button" class="krb-sub-toggle${accOpen ? ' is-open' : ''}" data-action="toggle-acc" data-slug="${escapeHtml(slug)}">全部账号对比 (${participatingAccounts.length}) ${accOpen ? '▾' : '▸'}</button>`
                : ''
            }
          </div>
          <div class="krb-detail-cta-group">
            <button type="button" class="krb-detail-jump" data-action="jump-experiments" data-slug="${escapeHtml(slug)}">查看该赛实验 →</button>
            ${
              compUrl
                ? `<button type="button" class="krb-detail-ext" data-open-url="${escapeHtml(compUrl)}">前往 Kaggle 比赛页 ↗</button>`
                : ''
            }
          </div>
        </div>
        ${optOpen ? renderOptDrawer(item) : ''}
        ${iterOpen ? renderIterDrawer(item, iterBestOnly) : ''}
        ${accOpen ? renderAccountsDrawer(item, primaryAccountId) : ''}
      </div>
    `
  }

  function renderAccordionItem(item, idx, uiState, activeAccountId, primaryAccountObj, accounts) {
    const quotaFocus = resolveFocusedDailyQuotaAccount(activeAccountId, accounts, primaryAccountObj)
    const {
      comp,
      activeBoard,
      deadlineInfo,
      bestAccount,
      primaryAccount,
      sotaComparison,
      primarySotaComparison,
      optimization
    } = item
    const slug = comp.slug
    const isExpanded =
      (uiState && uiState.expandedSlug === slug) ||
      Boolean(uiState && uiState.expandedSlugs && uiState.expandedSlugs[slug])
    const isFlashing = Boolean(uiState && uiState.flashSlug === slug)
    const isMedal = comp.awardsMedals === true
    const isClosed = comp.status === 'closed'

    const isExplicitOtherSingle = Boolean(
      activeAccountId &&
        activeAccountId !== 'all' &&
        activeAccountId !== 'non-test' &&
        (!primaryAccountObj || activeAccountId !== primaryAccountObj.id)
    )
    const focusAcc = isExplicitOtherSingle
      ? bestAccount
      : primaryAccount || (!primaryAccountObj ? bestAccount : null)
    const focusSota = isExplicitOtherSingle
      ? sotaComparison
      : primarySotaComparison || sotaComparison

    const activeOpenSota = comp.openSota ? comp.openSota[activeBoard] : null
    const cutoffs = comp.medalCutoffs ? comp.medalCutoffs[activeBoard] : null
    const fairRank = resolveFairRank(focusAcc, activeOpenSota, comp.teamCount)
    const tieCluster = detectTieCluster({
      isOfficialMedal: isMedal,
      direction: comp.direction,
      bestScore: focusAcc ? focusAcc.bestScore : null,
      fairRank,
      cutoffs,
      openSota: activeOpenSota
    })
    const pendingCount = optimization ? optimization.cloudScoringCount || 0 : 0
    const outcome = computeBaselineOutcome(
      focusAcc ? focusAcc.bestScore : null,
      focusSota ? focusSota.sotaScore : null,
      comp.direction,
      { pendingCount }
    )
    const personalMedal = computePersonalMedalStatus({
      isOfficialMedal: isMedal,
      isClosed,
      activeBoard,
      direction: comp.direction,
      bestScore: focusAcc ? focusAcc.bestScore : null,
      fairRank,
      cutoffs,
      tieCluster,
      pendingCount
    })

    const compUrl = buildKaggleCompetitionUrl(slug)
    const titleHtml = compUrl
      ? `<a class="krb-comp-link" href="${escapeHtml(compUrl)}" data-open-url="${escapeHtml(compUrl)}" title="打开 Kaggle 比赛页: ${escapeHtml(comp.title)}"><span class="krb-comp-link-text">${escapeHtml(comp.title)}</span><span class="krb-ext-arrow" aria-hidden="true">↗</span></a>`
      : `<span class="krb-comp-link"><span class="krb-comp-link-text">${escapeHtml(comp.title)}</span></span>`

    const prize = normalizePrizeDisplay(comp)
    const prizeHtml = prize
      ? `<span class="krb-prize-tag mono" title="真实奖金 ${escapeHtml(comp.prize || comp.rewardText || prize.text)}">💰 ${escapeHtml(prize.text)}</span>`
      : ''

    const dl = formatCompactDeadline(deadlineInfo)
    const dayHtml = `<span class="krb-day-tag${dl.cls ? ` ${dl.cls}` : ''}" title="${escapeHtml(comp.deadline || deadlineInfo.label)}">${escapeHtml(dl.text)}</span>`
    const dirHtml = comp.direction === 'lower' ? '<span class="krb-dir-mark" title="越低越好 (minimize)">↓</span>' : ''
    const roundBadgeHtml = renderRoundBadge(comp, 'row')
    const quotaBadgeHtml = renderDailyQuotaBadge(comp, quotaFocus.accountId, quotaFocus.accountName, 'row')
    const signalsHtml = renderRowSignals(optimization, quotaBadgeHtml)

    const scopePrefix = isExplicitOtherSingle && focusAcc ? formatAccountShortName(focusAcc.accountName, 8) : '主号'
    const myScoreText = focusAcc && focusAcc.bestScore !== null ? formatCompactScore(focusAcc.bestScore) : '未交'
    const baseScoreText = focusSota && focusSota.sotaScore !== null ? formatCompactScore(focusSota.sotaScore) : '—'
    const scoreCompareHtml =
      comp.hasLeaderboard === false
        ? '<span class="krb-card-scores mono is-muted">无 LB</span>'
        : `<span class="krb-card-scores mono">${escapeHtml(scopePrefix)} <span class="${outcome.kind === 'win' ? 'is-win' : ''}">${escapeHtml(myScoreText)}</span> <span class="is-dim">vs ${escapeHtml(baseScoreText)}</span></span>`

    const basePct =
      activeOpenSota && typeof activeOpenSota.projectedPercent === 'number' && Number.isFinite(activeOpenSota.projectedPercent)
        ? activeOpenSota.projectedPercent
        : null
    const barTone = tieCluster ? 'tie' : outcome.kind === 'win' ? 'win' : outcome.kind === 'close' ? 'close' : 'gap'
    const hasBarData =
      comp.hasLeaderboard !== false &&
      (fairRank.percentMin !== null || basePct !== null || (isMedal && Boolean(cutoffs)))

    let barLeftText = '暂无排名'
    if (fairRank.isTiedCluster && fairRank.rankMin !== null && fairRank.rawRank !== null) {
      barLeftText = `Top ${formatTopPctCompact(fairRank.percentMin)} (并列#${fairRank.rankMin} · 顺位#${fairRank.rawRank}${fairRank.total ? ` / ${fairRank.total}` : ''})`
    } else if (fairRank.rankMin !== null) {
      barLeftText = `Top ${formatTopPctCompact(fairRank.percentMin)} (#${fairRank.rankMin}${fairRank.total ? `/${fairRank.total}` : ''})`
    }

    let barRightHtml = ''
    if (isMedal && tieCluster) {
      barRightHtml = `<span class="krb-bm-tie">${escapeHtml(tieCluster.label)}</span>`
    } else if (isMedal && cutoffs && cutoffs.total > 0) {
      const parts = []
      if (cutoffs.gold) parts.push(`🥇${formatTopPctCompact((cutoffs.gold.rank / cutoffs.total) * 100)}`)
      if (cutoffs.silver) parts.push(`🥈${formatTopPctCompact((cutoffs.silver.rank / cutoffs.total) * 100)}`)
      if (cutoffs.bronze) parts.push(`🥉${formatTopPctCompact((cutoffs.bronze.rank / cutoffs.total) * 100)}`)
      barRightHtml = `<span class="krb-bm-cut">${escapeHtml(parts.join(' '))}</span>`
    } else if (basePct !== null) {
      barRightHtml = `<span class="krb-bm-cut">baseline Top ${escapeHtml(formatTopPctCompact(basePct))}</span>`
    }

    const barAreaHtml = hasBarData
      ? `
        <div class="krb-bar-area">
          ${renderRankProgressSvg(idx, {
            isOfficialMedal: isMedal,
            cutoffs,
            tieCluster,
            youPct: fairRank.percentMin,
            basePct,
            total: fairRank.total || comp.teamCount,
            tone: barTone
          })}
          <div class="krb-bar-meta mono">
            <span class="krb-bm-you">${escapeHtml(barLeftText)}</span>
            ${barRightHtml}
          </div>
        </div>
      `
      : ''

    return `
      <article
        class="krb-acc-item krb-plan-card${isMedal ? '' : ' is-non-medal'}${isExpanded ? ' is-expanded' : ''}${isFlashing ? ' krb-card-flash' : ''}"
        data-morph-key="comp:${escapeHtml(slug)}"
        data-comp-slug="${escapeHtml(slug)}"
      >
        <div
          class="krb-row krb-card-body${isExpanded ? ' is-expanded' : ''}"
          role="button"
          tabindex="0"
          data-action="toggle-row"
          data-slug="${escapeHtml(slug)}"
          aria-expanded="${isExpanded ? 'true' : 'false'}"
        >
          <div class="krb-a-row1">
            <div class="krb-a-left">
              <div class="krb-a-title-line">
                ${titleHtml}
                ${prizeHtml}
                ${dayHtml}
                ${dirHtml}
                ${roundBadgeHtml}
              </div>
              <div class="krb-a-sub-line">
                <span class="krb-mpill is-${escapeHtml(personalMedal.kind)} mono">${escapeHtml(personalMedal.text)}</span>
                ${scoreCompareHtml}
              </div>
            </div>
            <div class="krb-tile-sm is-${escapeHtml(outcome.kind)} mono" title="${escapeHtml(`${outcome.tileMain} ${outcome.tileSub}`)}">
              <span class="krb-tm">${escapeHtml(outcome.tileMain)}</span>
              <span class="krb-ts">${escapeHtml(outcome.tileSub)}</span>
            </div>
          </div>
          ${signalsHtml ? `<div class="krb-a-sig-row">${signalsHtml}</div>` : ''}
          ${barAreaHtml}
        </div>
        ${isExpanded ? renderExpandedDetail(item, idx, uiState, activeAccountId, primaryAccountObj, accounts) : ''}
      </article>
    `
  }

  function renderUnboundFooter(unboundItems, unmatchedLeases, isOpen) {
    const items = Array.isArray(unboundItems) ? unboundItems : []
    const leases = Array.isArray(unmatchedLeases) ? unmatchedLeases : []
    if (items.length === 0 && leases.length === 0) return ''

    const summaryChunks = []
    if (items.length > 0) {
      const sample = items.slice(0, 2).map((it) => {
        const shortTitle = clipCompactText(String(it.title || '').replace(/^\[[^\]]+\]\s*/, ''), 16)
        const wTag = it.activeWorkers > 0 ? `(${it.activeWorkers}W)` : ''
        return `#${it.number} ${shortTitle}${wTag}`
      })
      const more = items.length > 2 ? ` +${items.length - 2}` : ''
      summaryChunks.push(`⚙ 框架/进化在跑 (${items.length}): ${sample.join(' · ')}${more}`)
    }
    if (leases.length > 0) {
      summaryChunks.push(`未归属活跃租约 (${leases.length} 卡)`)
    }
    const summaryLine = summaryChunks.join(' ｜ ')

    let detailHtml = ''
    if (isOpen) {
      const blocks = []
      if (items.length > 0) {
        blocks.push(`
          <div class="krb-unbound-list">
            ${items
              .map((it) => {
                const st = formatItemStatusBadge(it.status)
                const stShort =
                  normalizeOrcaItemStatus(it.status) === 'in-progress'
                    ? '进行'
                    : normalizeOrcaItemStatus(it.status) === 'needs-you'
                      ? '待拍'
                      : st.label
                return `
                  <div class="krb-unbound-item">
                    <div class="krb-unbound-item-head">
                      <span class="krb-item-card-id mono">#${it.number}</span>
                      <span class="krb-item-pill ${st.cls}">${st.icon} ${escapeHtml(stShort)}</span>
                      ${it.activeWorkers > 0 ? `<span class="krb-badge is-official">▶ ${it.activeWorkers}W</span>` : ''}
                    </div>
                    <div class="krb-unbound-item-title">${escapeHtml(it.title)}</div>
                    ${it.waitText ? `<div class="krb-unbound-item-wait">${escapeHtml(it.waitText)}</div>` : ''}
                  </div>
                `
              })
              .join('')}
          </div>
        `)
      }
      if (leases.length > 0) {
        blocks.push(`
          <div class="krb-unmatched-table-wrap">
            <table class="krb-table krb-gpu-table">
              <thead>
                <tr><th>节点:卡</th><th>未归属任务名</th><th>利用率</th></tr>
              </thead>
              <tbody>
                ${leases
                  .map((l) => {
                    const utilStr =
                      typeof l.utilPercent === 'number' && Number.isFinite(l.utilPercent)
                        ? `${l.utilPercent}%`
                        : '—'
                    return `
                      <tr>
                        <td class="mono">${escapeHtml(`${normalizeServerName(l.server)}:${l.gpuIndex}`)}</td>
                        <td class="krb-task-cell" title="${escapeHtml(l.taskName || '')}">${escapeHtml(l.taskName || '—')}</td>
                        <td class="mono">${escapeHtml(utilStr)}</td>
                      </tr>
                    `
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        `)
      }
      detailHtml = `<div class="krb-unbound-detail">${blocks.join('')}</div>`
    }

    return `
      <section class="krb-unbound-footer" data-morph-key="ov-unbound-items">
        <button
          type="button"
          class="krb-unbound-toggle"
          data-action="toggle-unbound-items"
          aria-expanded="${isOpen ? 'true' : 'false'}"
          title="${escapeHtml(summaryLine)}"
        >
          <span class="krb-unbound-summary">${escapeHtml(summaryLine)}</span>
          <span class="krb-unbound-caret">${isOpen ? '▾' : '▸'}</span>
        </button>
        ${detailHtml}
      </section>
    `
  }

  // ===== v1.2.0 Live Campaigns (campaign_v1 Search Tree Hero Cards) =====

  const CAMPAIGN_DIRECTION_FALLBACK = {
    'santa-2026': 'lower',
    'google-verifiable-quantum-circuit-compilation': 'lower',
    'squares-in-squares': 'lower',
    'name-that-llm': 'higher',
    'generalist-gaming-agent': 'higher'
  }

  const CAMPAIGN_COMP_SHORT_NAMES = {
    'santa-2026': 'Santa 2026',
    'name-that-llm': 'Name That LLM',
    'google-verifiable-quantum-circuit-compilation': 'Quantum Circuit',
    'generalist-gaming-agent': 'Gaming Agent',
    'squares-in-squares': 'Squares in Squares'
  }

  function resolveCampaignDirection(exp, comp) {
    const expDir = normalizeScoreDirection(exp && exp.direction)
    if (expDir) return expDir
    const compDir = normalizeScoreDirection(comp && comp.direction)
    if (compDir) return compDir
    const slug = String((exp && (exp.competition_slug || exp.competition)) || (comp && comp.slug) || '')
      .trim()
      .toLowerCase()
    if (slug && CAMPAIGN_DIRECTION_FALLBACK[slug]) return CAMPAIGN_DIRECTION_FALLBACK[slug]
    return 'higher'
  }

  function formatCampaignCompShort(exp, comp) {
    const slug = String((exp && (exp.competition_slug || exp.competition)) || (comp && comp.slug) || '')
      .trim()
      .toLowerCase()
    if (slug && CAMPAIGN_COMP_SHORT_NAMES[slug]) return CAMPAIGN_COMP_SHORT_NAMES[slug]
    const rawTitle = (comp && comp.title) || (exp && exp.competition_title) || slug || ''
    const cleaned = String(rawTitle).split(/\s+[-–—]\s+/)[0].trim()
    return clipCompactText(cleaned || slug, 20)
  }

  function formatCampaignScore(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
    const abs = Math.abs(value)
    if (abs >= 1000 && Math.abs(value - Math.round(value)) < 1e-6) {
      return Math.round(value).toLocaleString('en-US')
    }
    if (abs >= 100) return Number(value.toFixed(2)).toString()
    if (abs >= 1) return Number(value.toFixed(4)).toString()
    if (abs === 0) return '0'
    if (abs < 0.001) return value.toFixed(5)
    return value.toFixed(4)
  }

  function formatCampaignDeltaNumber(rawDiff) {
    const sign = rawDiff > 0 ? '+' : rawDiff < 0 ? '-' : ''
    const abs = Math.abs(rawDiff)
    if (abs >= 1000 && Math.abs(abs - Math.round(abs)) < 1e-6) {
      return `${sign}${Math.round(abs).toLocaleString('en-US')}`
    }
    if (abs >= 10 && Math.abs(abs - Math.round(abs)) < 1e-6) {
      return `${sign}${Math.round(abs)}`
    }
    if (abs >= 1 && Math.abs(abs - Math.round(abs)) < 1e-6) {
      return `${sign}${Math.round(abs)}`
    }
    if (abs >= 10) return `${sign}${Number(abs.toFixed(2)).toString()}`
    if (abs >= 1) return `${sign}${Number(abs.toFixed(3)).toString()}`
    if (abs >= 0.0001) return `${sign}${abs.toFixed(4)}`
    return `${sign}${abs.toExponential(1)}`
  }

  function computeCampaignNetGain(bestScore, baselineScore, direction) {
    if (
      typeof bestScore !== 'number' ||
      !Number.isFinite(bestScore) ||
      typeof baselineScore !== 'number' ||
      !Number.isFinite(baselineScore)
    ) {
      return { kind: 'none', text: '', arrow: '', rawDiff: null }
    }
    const rawDiff = bestScore - baselineScore
    if (Math.abs(rawDiff) <= 1e-12) {
      return { kind: 'flat', text: '= baseline', arrow: '=', rawDiff: 0 }
    }
    const lowerIsBetter = direction === 'lower' || direction === 'minimize'
    const improved = lowerIsBetter ? rawDiff < 0 : rawDiff > 0
    const arrow = rawDiff > 0 ? '↑' : '↓'
    return {
      kind: improved ? 'gain' : 'loss',
      arrow,
      rawDiff,
      text: `${arrow} ${formatCampaignDeltaNumber(rawDiff)} vs baseline`
    }
  }

  function formatDurationCompact(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—'
    const s = Math.round(seconds)
    if (s < 60) return `${s}s`
    const totalMin = Math.floor(s / 60)
    if (totalMin < 60) return `${totalMin}m`
    const h = Math.floor(totalMin / 60)
    const m = totalMin % 60
    return m > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${h}h`
  }

  function formatCompactTokens(tokens) {
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return '—'
    if (tokens >= 1e9) return `${(tokens / 1e9).toFixed(2)}B`
    if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`
    if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(1)}K`
    return `${Math.round(tokens)}`
  }

  function clampPctInt(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return 0
    return Math.max(0, Math.min(100, Math.round(pct)))
  }

  function resolveCampaignTokenSummary(tokens) {
    if (!tokens || typeof tokens !== 'object') return null
    const fin = (v) => typeof v === 'number' && Number.isFinite(v)
    const hasLegCounts = fin(tokens.leg_paid_tokens) || fin(tokens.leg_free_tokens)
    const hasLegPct = fin(tokens.leg_free_share_pct)
    const hasTotCounts = fin(tokens.paid_tokens) || fin(tokens.free_tokens) || fin(tokens.total_tokens)
    const hasTotPct = fin(tokens.free_share_pct)
    if (!hasLegCounts && !hasLegPct && !hasTotCounts && !hasTotPct) return null

    const useLeg = hasLegCounts || hasLegPct
    const hasCounts = useLeg ? hasLegCounts : hasTotCounts
    const paidTokens = useLeg
      ? fin(tokens.leg_paid_tokens)
        ? tokens.leg_paid_tokens
        : 0
      : fin(tokens.paid_tokens)
        ? tokens.paid_tokens
        : 0
    const freeTokens = useLeg
      ? fin(tokens.leg_free_tokens)
        ? tokens.leg_free_tokens
        : 0
      : fin(tokens.free_tokens)
        ? tokens.free_tokens
        : 0
    const totalTokens = hasCounts
      ? useLeg
        ? paidTokens + freeTokens
        : fin(tokens.total_tokens)
          ? tokens.total_tokens
          : paidTokens + freeTokens
      : null
    const rawPct = useLeg
      ? hasLegPct
        ? tokens.leg_free_share_pct
        : totalTokens && totalTokens > 0
          ? (freeTokens / totalTokens) * 100
          : 0
      : hasTotPct
        ? tokens.free_share_pct
        : totalTokens && totalTokens > 0
          ? (freeTokens / totalTokens) * 100
          : 0
    const freeSharePct = Math.max(0, Math.min(100, rawPct))
    const hasBar = (totalTokens !== null && totalTokens > 0) || freeSharePct > 0 || hasLegPct || hasTotPct
    const freePctInt = hasBar ? clampPctInt(freeSharePct) : 0
    const paidPctInt = hasBar ? Math.max(0, 100 - freePctInt) : 0
    return {
      scope: useLeg ? 'leg' : 'total',
      scopeLabel: useLeg ? '本轮' : '累计',
      hasCounts,
      paidTokens: hasCounts ? paidTokens : null,
      freeTokens: hasCounts ? freeTokens : null,
      totalTokens,
      freeSharePct,
      freePctInt,
      paidPctInt,
      paidCalls: useLeg
        ? fin(tokens.leg_paid_calls)
          ? tokens.leg_paid_calls
          : null
        : fin(tokens.paid_calls)
          ? tokens.paid_calls
          : null,
      freeCalls: useLeg
        ? fin(tokens.leg_free_calls)
          ? tokens.leg_free_calls
          : null
        : fin(tokens.free_calls)
          ? tokens.free_calls
          : null,
      incomplete: Boolean(tokens.accounting_incomplete),
      source: tokens.source || null
    }
  }

  function renderCampaignSparklineSvg(recentEvals, direction, sparkIdx) {
    const scored = Array.isArray(recentEvals)
      ? recentEvals.filter((e) => e && typeof e.score === 'number' && Number.isFinite(e.score))
      : []
    const W = 92
    const H = 34
    const padX = 5
    const padT = 5
    const padB = 5
    const lowerIsBetter = direction === 'lower' || direction === 'minimize'
    const orient = (s) => (lowerIsBetter ? -s : s)

    if (scored.length === 0) {
      return `
        <div class="krb-camp-spark-wrap is-empty" title="暂无已评分评测点">
          <svg class="krb-camp-spark is-flat" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="暂无评测折线">
            <line class="krb-camp-spark-base" x1="${padX}" y1="${(H / 2).toFixed(1)}" x2="${W - padX}" y2="${(H / 2).toFixed(1)}" />
          </svg>
          <span class="krb-camp-spark-empty-lbl">待评测</span>
        </div>
      `
    }

    if (scored.length === 1) {
      const only = scored[0]
      const cx = (W / 2).toFixed(1)
      const cy = (H / 2).toFixed(1)
      return `
        <div class="krb-camp-spark-wrap" title="单次已评测: ${escapeHtml(formatCampaignScore(only.score))}">
          <svg class="krb-camp-spark is-flat" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="单次评测点">
            <line class="krb-camp-spark-base" x1="${padX}" y1="${cy}" x2="${W - padX}" y2="${cy}" />
            <circle class="krb-camp-spark-glow" cx="${cx}" cy="${cy}" r="4.5" />
            <circle class="krb-camp-spark-end" cx="${cx}" cy="${cy}" r="2.4" />
          </svg>
        </div>
      `
    }

    const oriented = scored.map((p) => orient(p.score))
    const minO = Math.min(...oriented)
    const maxO = Math.max(...oriented)
    const span = maxO - minO
    const plotW = W - padX * 2
    const plotH = H - padT - padB

    const coords = scored.map((pt, i) => {
      const x = padX + (i / (scored.length - 1)) * plotW
      const y =
        span <= 1e-12
          ? padT + plotH * 0.5
          : padT + (1 - (oriented[i] - minO) / span) * plotH
      return {
        x: Number(x.toFixed(1)),
        y: Number(y.toFixed(1)),
        score: pt.score
      }
    })

    const firstO = oriented[0]
    const lastO = oriented[oriented.length - 1]
    const trendCls =
      lastO > firstO + 1e-12 ? 'is-gain' : lastO < firstO - 1e-12 ? 'is-loss' : 'is-flat'
    const gradId = `krb-csg-${sparkIdx}`
    const linePts = coords.map((c) => `${c.x},${c.y}`).join(' ')
    const areaPath =
      `M ${coords[0].x},${H - padB} ` +
      coords.map((c) => `L ${c.x},${c.y}`).join(' ') +
      ` L ${coords[coords.length - 1].x},${H - padB} Z`
    const lastPt = coords[coords.length - 1]
    const dirNote = lowerIsBetter ? '越低越好，向上=改进' : '越高越好'
    const tip = `${formatCampaignScore(scored[0].score)} → ${formatCampaignScore(scored[scored.length - 1].score)} (${scored.length} 次已评 · ${dirNote})`

    return `
      <div class="krb-camp-spark-wrap" title="${escapeHtml(tip)}">
        <svg class="krb-camp-spark ${trendCls}" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(tip)}">
          <defs>
            <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="currentColor" stop-opacity="0.28" />
              <stop offset="100%" stop-color="currentColor" stop-opacity="0" />
            </linearGradient>
          </defs>
          <path class="krb-camp-spark-area" d="${areaPath}" fill="url(#${gradId})" />
          <polyline class="krb-camp-spark-line" points="${linePts}" />
          ${coords
            .slice(0, -1)
            .map((c) => `<circle class="krb-camp-spark-pt" cx="${c.x}" cy="${c.y}" r="1.4" />`)
            .join('')}
          <circle class="krb-camp-spark-glow" cx="${lastPt.x}" cy="${lastPt.y}" r="4.5" />
          <circle class="krb-camp-spark-end" cx="${lastPt.x}" cy="${lastPt.y}" r="2.3" />
        </svg>
      </div>
    `
  }

  function renderCampaignBucketPill(label, bucket, extraCls) {
    if (!bucket || typeof bucket !== 'object') return ''
    const segs = []
    const addSeg = (cls, count, title) => {
      if (typeof count === 'number' && count > 0) {
        segs.push(
          `<span class="krb-camp-bseg is-${cls}" title="${escapeHtml(title)}"><span class="krb-bdot is-${cls}"></span><span class="mono">${count}</span></span>`
        )
      }
    }
    addSeg('running', bucket.running, `运行中 ${bucket.running}`)
    addSeg('ok', bucket.ok, `成功 ${bucket.ok}`)
    addSeg('fail', bucket.fail, `失败 ${bucket.fail}`)
    addSeg('pruned', bucket.pruned, `剪枝 ${bucket.pruned}`)
    addSeg('max-turns', bucket.max_turns, `达上限 ${bucket.max_turns}`)
    const inner = segs.length > 0 ? segs.join('') : '<span class="krb-camp-bzero mono">0</span>'
    return `<span class="krb-camp-bucket ${extraCls}"><span class="krb-camp-blbl">${escapeHtml(label)}</span>${inner}</span>`
  }

  function formatEvalShortClock(iso) {
    if (!iso || typeof iso !== 'string') return ''
    const m = /T(\d{2}:\d{2})/.exec(iso)
    return m ? m[1] : ''
  }

  function renderCampaignDrawer(exp, comp, tokenSummary) {
    const tree = exp.campaign_tree || null
    const tokens = exp.campaign_tokens || null
    const alerts = Array.isArray(exp.alerts) ? exp.alerts : []

    const renderBranchGroup = (title, bucket, toneCls) => {
      const branches = bucket && Array.isArray(bucket.branches) ? bucket.branches : []
      if (branches.length === 0 && (!bucket || !bucket.total)) return ''
      const rowsHtml =
        branches.length > 0
          ? branches
              .map((b) => {
                const st = String(b.state || 'unknown').toLowerCase()
                const stCls =
                  st === 'running'
                    ? 'is-running'
                    : st === 'ok'
                      ? 'is-ok'
                      : st === 'fail'
                        ? 'is-fail'
                        : st === 'pruned'
                          ? 'is-pruned'
                          : 'is-max-turns'
                const turnsText = typeof b.turns === 'number' && Number.isFinite(b.turns) ? `${b.turns}t` : '—'
                const scoreText =
                  typeof b.score === 'number' && Number.isFinite(b.score) ? formatCampaignScore(b.score) : '—'
                return `
                  <div class="krb-camp-br-row">
                    <span class="krb-camp-br-id mono" title="${escapeHtml(b.id)}">${escapeHtml(b.id)}</span>
                    <span class="krb-camp-br-state ${stCls}">${escapeHtml(st)}</span>
                    <span class="krb-camp-br-turns mono">${escapeHtml(turnsText)}</span>
                    <span class="krb-camp-br-score mono">${escapeHtml(scoreText)}</span>
                  </div>
                `
              })
              .join('')
          : '<div class="krb-camp-drawer-empty">仅保留计数汇总（无单分支明细）</div>'
      return `
        <div class="krb-camp-br-group ${toneCls}">
          <div class="krb-camp-br-ghead">
            <span>${escapeHtml(title)}</span>
            <span class="mono">${branches.length > 0 ? branches.length : (bucket && bucket.total) || 0} 分支</span>
          </div>
          <div class="krb-camp-br-list">${rowsHtml}</div>
        </div>
      `
    }

    const flagshipHtml = renderBranchGroup('旗舰分支', tree && tree.flagship, 'is-flagship')
    const freeHtml = renderBranchGroup('免费 $0 分支', tree && tree.free, 'is-free')
    const legacyFiltered =
      tree && typeof tree.legacy_branches_filtered === 'number' && tree.legacy_branches_filtered > 0
        ? tree.legacy_branches_filtered
        : 0

    const recentEvals = tree && Array.isArray(tree.recent_evals) ? tree.recent_evals : []
    const evalsHtml =
      recentEvals.length > 0
        ? recentEvals
            .slice()
            .reverse()
            .map((ev) => {
              const stRaw = String(ev.status || 'UNKNOWN').toUpperCase()
              const stCls = stRaw === 'SCORED' ? 'is-ok' : stRaw === 'REJECTED' ? 'is-fail' : 'is-dim'
              const shortId = String(ev.eval_id || '').replace(/^eval_/, '').slice(0, 8)
              const scoreText =
                typeof ev.score === 'number' && Number.isFinite(ev.score)
                  ? formatCampaignScore(ev.score)
                  : '—'
              const clock = formatEvalShortClock(ev.ts)
              return `
                <div class="krb-camp-ev-row">
                  <span class="krb-camp-ev-id mono" title="${escapeHtml(ev.eval_id || '')}">${escapeHtml(shortId || '—')}</span>
                  <span class="krb-camp-ev-st ${stCls}">${escapeHtml(stRaw)}</span>
                  <span class="krb-camp-ev-score mono">${escapeHtml(scoreText)}</span>
                  <span class="krb-camp-ev-ts mono">${escapeHtml(clock)}</span>
                </div>
              `
            })
            .join('')
        : '<div class="krb-camp-drawer-empty">暂无评测轮次记录</div>'

    const fin = (v) => typeof v === 'number' && Number.isFinite(v)
    const tilde = tokens && tokens.accounting_incomplete ? '~' : ''
    const hasLegRow =
      tokens && (fin(tokens.leg_paid_tokens) || fin(tokens.leg_free_tokens) || fin(tokens.leg_free_share_pct))
    const hasTotRow =
      tokens && (fin(tokens.paid_tokens) || fin(tokens.free_tokens) || fin(tokens.total_tokens))
    const legPaid = hasLegRow && fin(tokens.leg_paid_tokens) ? tokens.leg_paid_tokens : null
    const legFree = hasLegRow && fin(tokens.leg_free_tokens) ? tokens.leg_free_tokens : null
    const legPct = hasLegRow && fin(tokens.leg_free_share_pct) ? `${tokens.leg_free_share_pct.toFixed(1)}%` : '—'
    const legPaidC = hasLegRow && fin(tokens.leg_paid_calls) ? `${tokens.leg_paid_calls}次` : ''
    const legFreeC = hasLegRow && fin(tokens.leg_free_calls) ? `${tokens.leg_free_calls}次` : ''

    const totPaid = hasTotRow && fin(tokens.paid_tokens) ? tokens.paid_tokens : null
    const totFree = hasTotRow && fin(tokens.free_tokens) ? tokens.free_tokens : null
    const totPct = hasTotRow && fin(tokens.free_share_pct) ? `${tokens.free_share_pct.toFixed(1)}%` : '—'
    const totPaidC = hasTotRow && fin(tokens.paid_calls) ? `${tokens.paid_calls}次` : ''
    const totFreeC = hasTotRow && fin(tokens.free_calls) ? `${tokens.free_calls}次` : ''

    const tokCompareHtml = tokens
      ? `
        <div class="krb-camp-drawer-sec">
          <div class="krb-camp-drawer-stitle">
            <span>Token 与调用对比</span>
            ${tokens.accounting_incomplete ? '<span class="krb-camp-incomp">~ 统计未完整</span>' : tokens.source ? `<span class="krb-camp-dmeta mono">${escapeHtml(tokens.source)}</span>` : ''}
          </div>
          <div class="krb-camp-tok-table">
            <div class="krb-camp-tok-trow is-head">
              <span>口径</span>
              <span>付费</span>
              <span>$0 免费</span>
              <span>免费占比</span>
            </div>
            ${
              hasLegRow
                ? `
              <div class="krb-camp-tok-trow">
                <span class="krb-camp-tok-scope">本轮</span>
                <span class="mono">${legPaid !== null ? `${tilde}${formatCompactTokens(legPaid)}` : '—'}${legPaidC ? `<em class="krb-camp-calls"> ${legPaidC}</em>` : ''}</span>
                <span class="mono is-free-val">${legFree !== null ? `${tilde}${formatCompactTokens(legFree)}` : '—'}${legFreeC ? `<em class="krb-camp-calls"> ${legFreeC}</em>` : ''}</span>
                <span class="mono is-free-val">${tilde}${legPct}</span>
              </div>
            `
                : ''
            }
            ${
              hasTotRow
                ? `
              <div class="krb-camp-tok-trow">
                <span class="krb-camp-tok-scope">累计</span>
                <span class="mono">${totPaid !== null ? `${tilde}${formatCompactTokens(totPaid)}` : '—'}${totPaidC ? `<em class="krb-camp-calls"> ${totPaidC}</em>` : ''}</span>
                <span class="mono is-free-val">${totFree !== null ? `${tilde}${formatCompactTokens(totFree)}` : '—'}${totFreeC ? `<em class="krb-camp-calls"> ${totFreeC}</em>` : ''}</span>
                <span class="mono is-free-val">${tilde}${totPct}</span>
              </div>
            `
                : ''
            }
          </div>
        </div>
      `
      : ''

    const alertTone = exp.health === 'red' ? 'is-red' : 'is-yellow'
    const alertsHtml =
      alerts.length > 0
        ? `
        <div class="krb-camp-drawer-sec">
          <div class="krb-camp-drawer-stitle"><span>健康告警 (${alerts.length})</span></div>
          <div class="krb-camp-alert-list">
            ${alerts.map((a) => `<span class="krb-camp-alert-pill ${alertTone} mono">⚠ ${escapeHtml(a)}</span>`).join('')}
          </div>
        </div>
      `
        : ''

    const metaBits = []
    if (exp.best_checkpoint_id) metaBits.push(`ckpt ${exp.best_checkpoint_id}`)
    if (tree && tree.session_id) metaBits.push(tree.session_id)
    if (exp.docker_short || exp.docker_image) metaBits.push(exp.docker_short || formatDockerShortTag(exp.docker_image) || '')

    return `
      <div class="krb-camp-drawer" data-morph-key="live-camp-drawer:${escapeHtml(exp.id)}">
        ${
          flagshipHtml || freeHtml
            ? `
          <div class="krb-camp-drawer-sec">
            <div class="krb-camp-drawer-stitle">
              <span>搜索树分支明细</span>
              ${tree && tree.leg_attribution ? `<span class="krb-camp-dmeta mono">leg:${escapeHtml(tree.leg_attribution)}</span>` : ''}
            </div>
            <div class="krb-camp-br-grid">${flagshipHtml}${freeHtml}</div>
            ${legacyFiltered > 0 ? `<div class="krb-camp-legacy-note">已过滤 ${legacyFiltered} 条历史 leg 旧分支</div>` : ''}
          </div>
        `
            : ''
        }
        <div class="krb-camp-drawer-sec">
          <div class="krb-camp-drawer-stitle">
            <span>最近评测轮次</span>
            <span class="krb-camp-dmeta mono">${recentEvals.length} 条</span>
          </div>
          <div class="krb-camp-ev-list">${evalsHtml}</div>
        </div>
        ${tokCompareHtml}
        ${alertsHtml}
        ${metaBits.filter(Boolean).length > 0 ? `<div class="krb-camp-drawer-foot mono">${escapeHtml(metaBits.filter(Boolean).join(' · '))}</div>` : ''}
      </div>
    `
  }

  function renderLiveCampaignCard(exp, comp, isOpen, sparkIdx) {
    const campKey = exp.id || exp.run_id || `camp-${sparkIdx}`
    const runId = exp.run_id || exp.title || exp.id
    const compShort = formatCampaignCompShort(exp, comp)
    const dir = resolveCampaignDirection(exp, comp)
    const health = exp.health === 'green' || exp.health === 'yellow' || exp.health === 'red' ? exp.health : 'green'
    const bestScore =
      typeof exp.best_score === 'number' && Number.isFinite(exp.best_score)
        ? exp.best_score
        : typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
          ? exp.cv_score
          : null
    const baselineScore =
      typeof exp.baseline_score === 'number' && Number.isFinite(exp.baseline_score)
        ? exp.baseline_score
        : null
    const bestText = formatCampaignScore(bestScore)
    const gain = computeCampaignNetGain(bestScore, baselineScore, dir)
    const gainHtml =
      gain.kind !== 'none'
        ? `<span class="krb-camp-gain is-${gain.kind} mono">${escapeHtml(gain.text)}</span>`
        : ''

    const evalBits = []
    if (typeof exp.n_evals === 'number' && Number.isFinite(exp.n_evals)) evalBits.push(`${exp.n_evals} 评测`)
    if (typeof exp.n_promoted === 'number' && Number.isFinite(exp.n_promoted)) evalBits.push(`${exp.n_promoted} 晋级`)
    if (baselineScore !== null) evalBits.push(`baseline ${formatCampaignScore(baselineScore)}`)
    const evalMetaText = evalBits.join(' · ') || '等待首轮评测'

    const tree = exp.campaign_tree || null
    const sparkHtml = renderCampaignSparklineSvg(tree && tree.recent_evals, dir, sparkIdx)

    // Budget progress bar (zero inline style: quantized .w-0..w-100; determinate only when both uptime & remaining exist)
    const hasUptime = typeof exp.uptime_s === 'number' && Number.isFinite(exp.uptime_s) && exp.uptime_s >= 0
    const hasRem = typeof exp.remaining_s === 'number' && Number.isFinite(exp.remaining_s) && exp.remaining_s >= 0
    const hasDeterminateBudget = hasUptime && hasRem && exp.uptime_s + exp.remaining_s > 0
    const budgetPct = hasDeterminateBudget ? clampPctInt((exp.uptime_s / (exp.uptime_s + exp.remaining_s)) * 100) : 0
    const budgetLabel =
      hasUptime && hasRem
        ? `已跑 ${formatDurationCompact(exp.uptime_s)} · 余 ${formatDurationCompact(exp.remaining_s)}`
        : hasUptime
          ? `已跑 ${formatDurationCompact(exp.uptime_s)} · 余未知`
          : '时长未知'

    // Search tree layer capsules + alerts
    const orchDisplay =
      (tree && tree.orchestrator_display) ||
      (tree && tree.orchestrator_model
        ? tree.thinking_level
          ? `${tree.orchestrator_model} (${tree.thinking_level})`
          : tree.orchestrator_model
        : null) ||
      exp.brain_model ||
      ''
    const flagshipPill = renderCampaignBucketPill('旗舰', tree && tree.flagship, 'is-flagship')
    const freePill = renderCampaignBucketPill('免费 $0', tree && tree.free, 'is-free')
    const alerts = Array.isArray(exp.alerts) ? exp.alerts : []
    const alertTone = health === 'red' ? 'is-red' : 'is-yellow'
    const visibleAlerts = alerts.slice(0, 1)
    const extraAlerts = alerts.length > 1 ? alerts.length - 1 : 0
    const alertsInlineHtml = visibleAlerts
      .map((a) => `<span class="krb-camp-alert-pill ${alertTone} mono" title="${escapeHtml(alerts.join(', '))}">⚠ ${escapeHtml(a)}${extraAlerts > 0 ? ` +${extraAlerts}` : ''}</span>`)
      .join('')

    // Paid vs $0 Free token bar (leg priority, fallback cumulative)
    const tokenSummary = resolveCampaignTokenSummary(exp.campaign_tokens)
    let tokenBlockHtml = ''
    if (tokenSummary) {
      const tilde = tokenSummary.incomplete ? '~' : ''
      const pctText = `${tilde}${tokenSummary.freeSharePct.toFixed(1)}%`
      const numsText = tokenSummary.hasCounts
        ? `${tilde}${formatCompactTokens(tokenSummary.freeTokens)} / ${tilde}${formatCompactTokens(tokenSummary.totalTokens)}`
        : '明细未知'
      const tokTip = tokenSummary.hasCounts
        ? `${tokenSummary.scopeLabel} 付费 ${tilde}${formatCompactTokens(tokenSummary.paidTokens)} · $0 免费 ${tilde}${formatCompactTokens(tokenSummary.freeTokens)} (${pctText})`
        : `${tokenSummary.scopeLabel} $0 免费占比 ${pctText}（Token 明细未上报）`
      tokenBlockHtml = `
        <div class="krb-camp-tok-block">
          <div class="krb-camp-tok-track" title="${escapeHtml(tokTip)}">
            <span class="krb-camp-tok-paid w-${tokenSummary.paidPctInt}"></span>
            <span class="krb-camp-tok-free w-${tokenSummary.freePctInt}"></span>
          </div>
          <div class="krb-camp-tok-legend">
            <span class="krb-camp-tok-share">
              <span class="krb-tok-swatch is-free"></span>
              <span>${escapeHtml(tokenSummary.scopeLabel)} $0 免费 <strong class="mono">${escapeHtml(pctText)}</strong></span>
            </span>
            <span class="krb-camp-tok-nums mono">${escapeHtml(numsText)}</span>
          </div>
        </div>
      `
    }

    const gpuLabel = exp.gpu_label || ''
    const fullSha = exp.snapshot_sha || exp.code_sha || ''
    const shaShort = fullSha.length > 7 && /^[0-9a-f]+$/i.test(fullSha) ? fullSha.slice(0, 7) : fullSha
    return `
      <article class="krb-camp-card is-health-${health}${isOpen ? ' is-open' : ''}" data-morph-key="live-camp:${escapeHtml(campKey)}">
        <div class="krb-camp-head">
          <div
            class="krb-camp-head-toggle"
            role="button"
            tabindex="0"
            data-action="toggle-campaign"
            data-campaign-id="${escapeHtml(campKey)}"
            aria-expanded="${isOpen ? 'true' : 'false'}"
          >
            <div class="krb-camp-head-l">
              <span class="krb-camp-dot is-${health}" title="健康状态: ${escapeHtml(health)}"></span>
              <span class="krb-camp-run mono" title="${escapeHtml(runId)}">${escapeHtml(runId)}</span>
              <span class="krb-camp-comp" title="${escapeHtml((comp && comp.title) || exp.competition)}">${escapeHtml(compShort)}</span>
            </div>
            <div class="krb-camp-head-badges">
              ${gpuLabel ? `<span class="krb-camp-pill is-gpu mono" title="${escapeHtml(gpuLabel)}">${escapeHtml(gpuLabel)}</span>` : ''}
              ${shaShort ? `<span class="krb-camp-pill is-sha mono" title="${escapeHtml(fullSha)}">${escapeHtml(shaShort)}</span>` : ''}
            </div>
          </div>
          <div class="krb-camp-head-r">
            ${renderPararsiTreeButton('hero')}
            <button
              type="button"
              class="krb-camp-chev-btn"
              data-action="toggle-campaign"
              data-campaign-id="${escapeHtml(campKey)}"
              aria-expanded="${isOpen ? 'true' : 'false'}"
              aria-label="${isOpen ? '收起详情' : '展开详情'}"
            ><span class="krb-camp-chev" aria-hidden="true">${isOpen ? '▾' : '▸'}</span></button>
          </div>
        </div>
        <div
          class="krb-camp-summary"
          data-action="toggle-campaign"
          data-campaign-id="${escapeHtml(campKey)}"
        >

          <div class="krb-camp-hero">
            <div class="krb-camp-score-col">
              <div class="krb-camp-score-line">
                <span class="krb-camp-score mono">${escapeHtml(bestText)}</span>
                ${gainHtml}
              </div>
              <div class="krb-camp-eval-meta mono">${escapeHtml(evalMetaText)}</div>
            </div>
            <div class="krb-camp-spark-col">${sparkHtml}</div>
          </div>

          <div class="krb-camp-budget-row">
            <div class="krb-camp-budget-track${hasDeterminateBudget ? '' : ' is-indeterminate'}">
              <span class="krb-camp-budget-fill w-${budgetPct}"></span>
            </div>
            <span class="krb-camp-budget-lbl mono">${escapeHtml(budgetLabel)}</span>
          </div>

          <div class="krb-camp-tree-row">
            ${orchDisplay ? `<span class="krb-camp-orch mono" title="总控模型">${escapeHtml(orchDisplay)}</span>` : ''}
            ${flagshipPill}
            ${freePill}
            ${alertsInlineHtml}
          </div>

          ${tokenBlockHtml}
        </div>
        ${isOpen ? renderCampaignDrawer(exp, comp, tokenSummary) : ''}
      </article>
    `
  }

  function renderLiveCampaignsSection(liveCampaigns, compBySlug, openCampaignIds) {
    if (!Array.isArray(liveCampaigns) || liveCampaigns.length === 0) return ''
    const openMap = openCampaignIds && typeof openCampaignIds === 'object' ? openCampaignIds : {}
    const cardsHtml = liveCampaigns
      .map((exp, idx) => {
        const comp = compBySlug.get(exp.competition) || null
        const key = exp.id || exp.run_id || `camp-${idx}`
        return renderLiveCampaignCard(exp, comp, Boolean(openMap[key]), idx)
      })
      .join('')
    return `
      <section class="krb-camp-live-sec" data-morph-key="live-campaigns-sec">
        <div class="krb-camp-sec-head">
          <span class="krb-camp-sec-title">
            <span class="krb-camp-live-pulse" aria-hidden="true"></span>
            <span>在跑实战</span>
          </span>
          <span class="krb-camp-sec-sub mono">${liveCampaigns.length} LIVE · campaign_v1</span>
        </div>
        <div class="krb-camp-grid">${cardsHtml}</div>
      </section>
    `
  }

  function extractCampaignRunIdFromDocker(d) {
    if (d && d.run_id) return String(d.run_id)
    const name = String((d && (d.containerName || d.container_name)) || '')
    const m = /^rsi-camp-(.+?)-[0-9a-f]{6,12}-r\d+$/i.exec(name)
    return m ? m[1] : clipCompactText(name.replace(/^rsi-camp-/i, ''), 16)
  }

  function isCampaignDockerRecord(d) {
    const name = String((d && (d.containerName || d.container_name)) || '').toLowerCase()
    return name.startsWith('rsi-camp-') || (d && d.engine === 'campaign_v1')
  }

  function resolveResultsLiveCampaignPillData(snap, expSnap) {
    const snapTs = snap && typeof snap.collectedAt === 'number' ? snap.collectedAt : 0
    const expTs = expSnap && typeof expSnap.collectedAt === 'number' ? expSnap.collectedAt : 0
    const snapDockerAvail = isOptimizationRsiDockerAvailable(snap && snap.optimization)
    const snapDockers = getOptimizationRsiDockerContainers(snap && snap.optimization).filter(isCampaignDockerRecord)
    const expIsFresh = Boolean(expSnap && !expSnap.stale && (expTs >= snapTs - 60000 || !snapDockerAvail))

    if (expSnap && expIsFresh) {
      const liveExps = Array.isArray(expSnap.experiments)
        ? expSnap.experiments.filter((e) => isRunningCampaignV1Exp(e))
        : []
      if (liveExps.length > 0) {
        let worst = 'green'
        for (const e of liveExps) {
          if (e.health === 'red') {
            worst = 'red'
            break
          }
          if (e.health === 'yellow') worst = 'yellow'
        }
        return {
          count: liveExps.length,
          runIds: liveExps.map((e) => e.run_id || e.title || e.id).slice(0, 3),
          health: worst
        }
      }
      const expDockers = Array.isArray(expSnap.liveDockerContainers)
        ? expSnap.liveDockerContainers.filter(isCampaignDockerRecord)
        : []
      if (expDockers.length > 0) {
        return {
          count: expDockers.length,
          runIds: expDockers.map(extractCampaignRunIdFromDocker).filter(Boolean).slice(0, 3),
          health: 'green'
        }
      }
      if (expSnap.liveDockerAvailable) return null
    }

    if (snapDockerAvail) {
      if (snapDockers.length === 0) return null
      const runIds = snapDockers.map(extractCampaignRunIdFromDocker).filter(Boolean)
      let worst = 'green'
      if (expSnap && Array.isArray(expSnap.experiments)) {
        const byRunId = new Map()
        for (const e of expSnap.experiments) {
          if (e && e.run_id) byRunId.set(e.run_id, e)
        }
        for (const rid of runIds) {
          const match = byRunId.get(rid)
          if (match && match.health === 'red') {
            worst = 'red'
            break
          }
          if (match && match.health === 'yellow') worst = 'yellow'
        }
      }
      return {
        count: snapDockers.length,
        runIds: runIds.slice(0, 3),
        health: worst
      }
    }

    // Final fallback when snap Docker probe is unavailable: check expSnap even if stale
    if (expSnap) {
      const liveExps = Array.isArray(expSnap.experiments)
        ? expSnap.experiments.filter((e) => isRunningCampaignV1Exp(e))
        : []
      if (liveExps.length > 0) {
        return {
          count: liveExps.length,
          runIds: liveExps.map((e) => e.run_id || e.title || e.id).slice(0, 3),
          health: liveExps.some((e) => e.health === 'red')
            ? 'red'
            : liveExps.some((e) => e.health === 'yellow')
              ? 'yellow'
              : 'green'
        }
      }
      const expDockers = Array.isArray(expSnap.liveDockerContainers)
        ? expSnap.liveDockerContainers.filter(isCampaignDockerRecord)
        : []
      if (expDockers.length > 0) {
        return {
          count: expDockers.length,
          runIds: expDockers.map(extractCampaignRunIdFromDocker).filter(Boolean).slice(0, 3),
          health: 'green'
        }
      }
    }
    return null
  }

  function renderResultsLiveCampaignPill(snap, expSnap) {
    const info = resolveResultsLiveCampaignPillData(snap, expSnap)
    if (!info || info.count <= 0) return ''
    const runsLabel = info.runIds.length > 0 ? info.runIds.join(' · ') : `${info.count} 场实战`
    const moreText = info.count > info.runIds.length ? ` +${info.count - info.runIds.length}` : ''
    return `
      <button
        type="button"
        class="krb-live-camp-pill-bar"
        data-action="jump-live-campaigns"
        data-morph-key="results-live-camp-pill"
        title="切换到实验过程查看 campaign_v1 实时搜索树"
      >
        <span class="krb-live-camp-pill-l">
          <span class="krb-camp-dot is-${info.health}"></span>
          <span class="krb-live-camp-pill-tag">在跑实战</span>
          <span class="krb-live-camp-pill-runs mono">${escapeHtml(runsLabel + moreText)}</span>
        </span>
        <span class="krb-live-camp-pill-cta">搜索树 ↗</span>
      </button>
    `
  }

  // ===== Tab 2: Experiments Board Renderer (Plan C CV Auto-Grouping & Empty-Hide) =====

  function formatExpDeltaText(exp, comp) {
    const base =
      (comp && typeof comp.open_sota_score === 'number' && Number.isFinite(comp.open_sota_score)
        ? comp.open_sota_score
        : null) ??
      (typeof exp.open_sota_score === 'number' && Number.isFinite(exp.open_sota_score)
        ? exp.open_sota_score
        : null)
    const dir = (comp && comp.direction) || exp.direction || 'maximize'
    const pub = typeof exp.public_score === 'number' && Number.isFinite(exp.public_score) ? exp.public_score : null
    if (pub === null || base === null) {
      if (exp.sota_verdict === 'pending' || exp.status === 'pending' || exp.status === 'scoring') {
        return { text: '计分中', cls: 'is-pending' }
      }
      return { text: '—', cls: 'is-dim' }
    }
    const out = computeBaselineOutcome(pub, base, dir)
    if (out.kind === 'win') return { text: out.tileMain, cls: 'is-win' }
    if (out.kind === 'tie') return { text: '打平', cls: 'is-tie' }
    if (out.kind === 'close') return { text: out.tileMain, cls: 'is-close' }
    return { text: out.tileMain, cls: 'is-gap' }
  }

  function renderRuntimeBadgesHtml(strategyLabel, dockerShort, dockerImage) {
    const sv = typeof strategyLabel === 'string' && strategyLabel.trim() ? strategyLabel.trim() : null
    const ds = typeof dockerShort === 'string' && dockerShort.trim() ? dockerShort.trim() : null
    const di = typeof dockerImage === 'string' && dockerImage.trim() ? dockerImage.trim() : null
    const stratHtml = sv
      ? `<span class="krb-ver-badge mono" title="策略版本: ${escapeHtml(sv)}">${escapeHtml(sv)}</span>`
      : '<span class="krb-ver-badge is-empty mono" title="历史记录未标注策略版本">未标注</span>'
    const dockerHtml = ds
      ? `<span class="krb-docker-badge mono" title="Docker 镜像: ${escapeHtml(di || ds)}">🐳 ${escapeHtml(ds)}</span>`
      : '<span class="krb-docker-badge is-missing mono" title="历史记录未采集 Docker 镜像">🐳 未记录</span>'
    return `${stratHtml}${dockerHtml}`
  }

  function renderExperimentDetailDrawer(exp, comp) {
    const zh = exp.zh_summary || null
    const det = exp.details || null
    const weights = det && det.ensemble_weights ? Object.entries(det.ensemble_weights) : []
    const families = Array.isArray(exp.model_families) ? exp.model_families : []
    const tags = Array.isArray(exp.optimization_tags) ? exp.optimization_tags : []

    const sv = getExpStrategyVersion(exp)
    const eng = typeof exp.engine === 'string' && exp.engine.trim() ? exp.engine.trim() : null
    const strategyDisplay =
      sv && eng && !sv.toLowerCase().includes(eng.toLowerCase())
        ? `${sv} (${eng})`
        : sv || eng || '未标注'
    const codeSha = typeof exp.code_sha === 'string' && exp.code_sha.trim() ? exp.code_sha.trim() : null
    const shaDisplay = codeSha ? `@${codeSha}` : '未记录'
    const dockerFull = getExpDockerImage(exp)
    const dockerFullDisplay = dockerFull || '未记录（历史记录未采集镜像）'

    const envCardHtml = `
      <div class="krb-exp-env-card" data-morph-key="exp-env:${escapeHtml(exp.id)}">
        <div class="krb-exp-env-grid">
          <div class="krb-exp-env-cell">
            <div class="krb-exp-env-label">策略引擎与版本</div>
            <div class="krb-exp-env-val mono${strategyDisplay === '未标注' ? ' is-dim' : ''}">${escapeHtml(strategyDisplay)}</div>
          </div>
          <div class="krb-exp-env-cell">
            <div class="krb-exp-env-label">代码修订</div>
            <div class="krb-exp-env-val mono${!codeSha ? ' is-dim' : ''}">${escapeHtml(shaDisplay)}</div>
          </div>
          <div class="krb-exp-env-cell is-full">
            <div class="krb-exp-env-label">Docker 镜像全称</div>
            <div class="krb-exp-env-val mono is-image${!dockerFull ? ' is-dim' : ''}">${escapeHtml(dockerFullDisplay)}</div>
          </div>
        </div>
      </div>
    `

    const scoreChips = []
    if (typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)) {
      scoreChips.push(`本地 CV: ${formatCompactScore(exp.cv_score)}`)
    }
    if (
      exp.engine === 'campaign_v1' &&
      !(typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)) &&
      typeof exp.best_score === 'number' &&
      Number.isFinite(exp.best_score)
    ) {
      scoreChips.push(`最优分: ${formatCampaignScore(exp.best_score)}`)
    }
    if (exp.engine === 'campaign_v1' && typeof exp.baseline_score === 'number' && Number.isFinite(exp.baseline_score)) {
      scoreChips.push(`baseline: ${formatCampaignScore(exp.baseline_score)}`)
    }
    if (exp.engine === 'campaign_v1' && typeof exp.n_evals === 'number' && Number.isFinite(exp.n_evals)) {
      const prom = typeof exp.n_promoted === 'number' && Number.isFinite(exp.n_promoted) ? exp.n_promoted : 0
      scoreChips.push(`评测 ${exp.n_evals} · 晋级 ${prom}`)
    }
    if (exp.engine === 'campaign_v1' && exp.campaign_tokens) {
      const tokSum = resolveCampaignTokenSummary(exp.campaign_tokens)
      if (tokSum) {
        const tilde = tokSum.incomplete ? '~' : ''
        const totalPart = tokSum.hasCounts ? ` (${tilde}${formatCompactTokens(tokSum.totalTokens)})` : ''
        scoreChips.push(`${tokSum.scopeLabel} $0 免费 ${tilde}${tokSum.freeSharePct.toFixed(1)}%${totalPart}`)
      }
    }
    if (typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)) {
      scoreChips.push(`公榜: ${formatCompactScore(exp.public_score)}${exp.public_rank ? ` (#${exp.public_rank})` : ''}`)
    }
    if (typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)) {
      scoreChips.push(`私榜: ${formatCompactScore(exp.private_score)}${exp.private_rank ? ` (#${exp.private_rank})` : ''}`)
    }

    const metaParts = []
    if (exp.account) metaParts.push(`账号: ${exp.account}`)
    if (exp.run_id) metaParts.push(`Run: ${exp.run_id}`)
    if (exp.cv_scheme) metaParts.push(`CV 口径: ${exp.cv_scheme}`)
    if (exp.submission_ref) metaParts.push(`Sub: #${exp.submission_ref}`)
    if (exp.brain_model || exp.worker_model) {
      metaParts.push(`模型: ${[exp.brain_model, exp.worker_model].filter(Boolean).join(' / ')}`)
    }

    return `
      <div class="krb-exp-drawer" data-morph-key="exp-drawer:${escapeHtml(exp.id)}">
        ${envCardHtml}
        ${
          scoreChips.length > 0
            ? `<div class="krb-exp-drawer-scores mono">${scoreChips.map((s) => `<span class="krb-exp-sc-chip">${escapeHtml(s)}</span>`).join('')}</div>`
            : ''
        }
        ${
          zh
            ? `
              <div class="krb-exp-zh">
                ${zh.headline ? `<div class="krb-exp-zh-head">${escapeHtml(zh.headline)}</div>` : ''}
                ${zh.takeaway ? `<div class="krb-exp-zh-body">${escapeHtml(zh.takeaway)}</div>` : ''}
                ${zh.strategy_summary ? `<div class="krb-exp-zh-body">${escapeHtml(zh.strategy_summary)}</div>` : ''}
                ${
                  Array.isArray(zh.key_changes) && zh.key_changes.length > 0
                    ? `<ul class="krb-exp-zh-list">${zh.key_changes.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>`
                    : ''
                }
                ${zh.risk_or_next ? `<div class="krb-exp-zh-next">下一步：${escapeHtml(zh.risk_or_next)}</div>` : ''}
              </div>
            `
            : ''
        }
        ${
          exp.method_summary || (det && (det.description || det.notes || det.hypothesis))
            ? `
              <div class="krb-exp-method">
                ${exp.method_summary ? `<div>${escapeHtml(exp.method_summary)}</div>` : ''}
                ${det && det.hypothesis ? `<div class="is-dim">假设：${escapeHtml(det.hypothesis)}</div>` : ''}
                ${det && det.description ? `<div class="is-dim">${escapeHtml(det.description)}</div>` : ''}
                ${det && det.notes ? `<div class="is-dim">${escapeHtml(det.notes)}</div>` : ''}
              </div>
            `
            : ''
        }
        ${
          weights.length > 0
            ? `
              <div class="krb-exp-weights mono">
                ${weights
                  .map(([k, v]) => {
                    const pct = Math.max(0, Math.min(100, Math.round(v <= 1 ? v * 100 : v)))
                    return `<span class="krb-exp-wt">${escapeHtml(k)} ${pct}%</span>`
                  })
                  .join('')}
              </div>
            `
            : ''
        }
        ${
          families.length > 0 || tags.length > 0
            ? `<div class="krb-exp-tags">${[...families, ...tags].slice(0, 8).map((t) => `<span class="krb-exp-tag">${escapeHtml(t)}</span>`).join('')}</div>`
            : ''
        }
        ${metaParts.length > 0 ? `<div class="krb-exp-drawer-meta mono">${escapeHtml(metaParts.join(' · '))}</div>` : ''}
        ${
          exp.engine === 'campaign_v1'
            ? (() => {
                const treeBtn = renderPararsiTreeButton('drawer')
                return treeBtn ? `<div class="krb-camp-drawer-actions">${treeBtn}</div>` : ''
              })()
            : ''
        }
      </div>
    `
  }

  function renderExperimentRow(exp, comp, isOpen, rowOpts, hasPrivateLb, liveDockers, liveDockerAvailable) {
    const opts =
      typeof rowOpts === 'boolean'
        ? { showCompBadge: rowOpts, showCvBadge: rowOpts, showRuntimeBadges: true }
        : {
            showCompBadge: Boolean(rowOpts && rowOpts.showCompBadge),
            showCvBadge: Boolean(rowOpts && rowOpts.showCvBadge),
            showRuntimeBadges: !rowOpts || rowOpts.showRuntimeBadges !== false
          }
    const cls = classifyExperimentCvScheme(exp)
    const isLive = isLiveRunningExperiment(exp, liveDockers, liveDockerAvailable)
    const stLow = String(exp.status || '').toLowerCase()
    const isPending = stLow === 'pending' || stLow === 'scoring' || exp.sota_verdict === 'pending'
    const headline =
      (exp.zh_summary && exp.zh_summary.headline) ||
      exp.title ||
      exp.run_id ||
      exp.id
    const effCvScore =
      typeof exp.cv_score === 'number' && Number.isFinite(exp.cv_score)
        ? exp.cv_score
        : exp.engine === 'campaign_v1' && typeof exp.best_score === 'number' && Number.isFinite(exp.best_score)
          ? exp.best_score
          : null
    const cvText = effCvScore !== null ? formatCompactScore(effCvScore) : '—'
    const pubText =
      typeof exp.public_score === 'number' && Number.isFinite(exp.public_score)
        ? formatCompactScore(exp.public_score)
        : isLive
          ? '在跑'
          : isPending
            ? '计分中'
            : '—'
    const privText =
      typeof exp.private_score === 'number' && Number.isFinite(exp.private_score)
        ? formatCompactScore(exp.private_score)
        : '—'
    const delta = formatExpDeltaText(exp, comp)
    const compTitle = (comp && comp.title) || exp.competition_title || exp.competition
    const subParts = []
    if (opts.showCompBadge) subParts.push(clipCompactText(compTitle, 22))
    if (exp.run_id) subParts.push(clipCompactText(exp.run_id, 18))
    if (exp.engine === 'campaign_v1') {
      if (typeof exp.n_evals === 'number' && Number.isFinite(exp.n_evals)) {
        const prom = typeof exp.n_promoted === 'number' && Number.isFinite(exp.n_promoted) ? exp.n_promoted : 0
        subParts.push(`${exp.n_evals}评/${prom}晋`)
      }
      const histTok = resolveCampaignTokenSummary(exp.campaign_tokens)
      if (histTok) {
        const tilde = histTok.incomplete ? '~' : ''
        subParts.push(`$0:${tilde}${histTok.freeSharePct.toFixed(0)}%`)
      }
    }
    if (exp.account) subParts.push(formatAccountShortName(exp.account, 10))
    if (exp.timestamp) {
      const md = shortMonthDay(exp.timestamp)
      if (md) subParts.push(md)
    }

    const badgePieces = []
    if (exp.engine === 'campaign_v1') {
      badgePieces.push('<span class="krb-camp-engine-badge mono">campaign_v1</span>')
    }
    if (opts.showRuntimeBadges) {
      badgePieces.push(
        renderRuntimeBadgesHtml(
          getExpStrategyVersion(exp),
          getExpDockerShort(exp),
          getExpDockerImage(exp)
        )
      )
    }
    if (opts.showCvBadge && cls.badge) {
      badgePieces.push(`<span class="krb-cv-badge is-${escapeHtml(cls.tone)}">${escapeHtml(cls.badge)}</span>`)
    }
    if (isLive) {
      badgePieces.push('<span class="krb-live-pill">运行中</span>')
    }

    return `
      <div class="krb-exp-item${isOpen ? ' is-open' : ''}${isLive ? ' is-live' : ''}" data-morph-key="exp:${escapeHtml(exp.id)}">
        <div
          class="krb-exp-row${hasPrivateLb ? ' has-priv' : ''}"
          role="button"
          tabindex="0"
          data-action="toggle-exp"
          data-exp-id="${escapeHtml(exp.id)}"
          aria-expanded="${isOpen ? 'true' : 'false'}"
        >
          <div class="krb-exp-main">
            <div class="krb-exp-title-line">
              ${isLive ? '<span class="krb-exp-live-dot" title="Docker 运行中"></span>' : ''}
              <span class="krb-exp-title" title="${escapeHtml(headline)}">${escapeHtml(headline)}</span>
            </div>
            ${badgePieces.length > 0 ? `<div class="krb-exp-badges-line">${badgePieces.join('')}</div>` : ''}
            ${subParts.length > 0 ? `<div class="krb-exp-sub mono">${escapeHtml(subParts.join(' · '))}</div>` : ''}
          </div>
          <span class="krb-exp-num mono" title="本地 CV">${escapeHtml(cvText)}</span>
          <span class="krb-exp-num mono${isPending || isLive ? ' is-pending' : ''}" title="公榜分">${escapeHtml(pubText)}</span>
          ${hasPrivateLb ? `<span class="krb-exp-num mono" title="私榜分">${escapeHtml(privText)}</span>` : ''}
          <span class="krb-exp-delta mono ${delta.cls}">${escapeHtml(delta.text)}</span>
        </div>
        ${isOpen ? renderExperimentDetailDrawer(exp, comp) : ''}
      </div>
    `
  }

  function renderExperimentsActivePills(expFilters, compBySlug, hiddenEmptyCount) {
    const f = normalizeExpFilters(expFilters)
    const pills = []
    if (f.competition !== 'all') {
      const c = compBySlug.get(f.competition)
      pills.push({ key: 'competition', label: `赛题: ${clipCompactText((c && c.title) || f.competition, 18)}` })
    }
    if (f.strategyVersion !== 'all') {
      pills.push({
        key: 'strategyVersion',
        label: `版本: ${f.strategyVersion === STRATEGY_UNLABELED_KEY ? '未标注' : f.strategyVersion}`
      })
    }
    if (f.dockerImage !== 'all') {
      const dockerPillText =
        f.dockerImage === DOCKER_UNRECORDED_KEY
          ? '未记录'
          : clipCompactText(f.dockerImage, 22)
      pills.push({
        key: 'dockerImage',
        label: `镜像: ${dockerPillText}`
      })
    }
    if (f.status !== 'all') {
      const statusMap = { running: '运行中', pending: '计分中', submitted: '已提交', local: '仅本地', failed: '失败' }
      pills.push({ key: 'status', label: `状态: ${statusMap[f.status] || f.status}` })
    }
    if (f.source !== 'all') {
      pills.push({ key: 'source', label: f.source === 'auto' ? '来源: 自主 RSI' : '来源: 外部/手工' })
    }
    if (f.lifecycle !== 'active') {
      pills.push({ key: 'lifecycle', label: f.lifecycle === 'expired' ? '赛题: 已结束' : '赛题: 全部' })
    }
    if (f.account !== 'main') {
      pills.push({ key: 'account', label: f.account === 'all' ? '账号: 全部' : `账号: ${f.account}` })
    }
    if (f.search) {
      pills.push({ key: 'search', label: `搜索: ${clipCompactText(f.search, 16)}` })
    }

    const emptyPillHtml =
      hiddenEmptyCount > 0
        ? `<button type="button" class="krb-fpill is-empty-toggle" data-action="toggle-hide-empty" title="点击展开显示无 CV 且无 LB 的空记录">已隐藏 ${hiddenEmptyCount} 条无分空记录 · 显示</button>`
        : !f.hideEmpty
          ? `<button type="button" class="krb-fpill is-empty-toggle is-shown" data-action="toggle-hide-empty" title="点击重新隐藏既无 CV 也无 LB 的空记录">含无分空记录 · 隐藏</button>`
          : ''

    if (pills.length === 0 && !emptyPillHtml) return ''
    return `
      <div class="krb-active-pills" data-morph-key="exp-active-pills">
        ${pills
          .map(
            (p) =>
              `<button type="button" class="krb-fpill" data-action="clear-exp-pill" data-pill-key="${escapeHtml(p.key)}">${escapeHtml(p.label)} <span class="krb-fpill-x" aria-hidden="true">×</span></button>`
          )
          .join('')}
        ${emptyPillHtml}
        ${pills.length >= 2 ? '<button type="button" class="krb-fpill is-clear-all" data-action="reset-exp-filters">清空</button>' : ''}
      </div>
    `
  }

  function renderExperimentsFilterDrawer(expSnap, expFilters, isOpen) {
    if (!isOpen) return ''
    const f = normalizeExpFilters(expFilters)
    const comps = (expSnap && Array.isArray(expSnap.competitions) && expSnap.competitions) || []
    const accts = (expSnap && Array.isArray(expSnap.accounts) && expSnap.accounts) || []
    const allExps = (expSnap && Array.isArray(expSnap.experiments) && expSnap.experiments) || []

    const strategySet = new Set()
    let hasUnlabeledStrategy = false
    const dockerEntries = new Map()
    let hasUnrecordedDocker = false
    for (const e of allExps) {
      const sv = getExpStrategyVersion(e)
      if (sv) strategySet.add(sv)
      else hasUnlabeledStrategy = true
      const di = getExpDockerImage(e)
      const ds = getExpDockerShort(e)
      const fullKey = di || ds
      if (fullKey) {
        if (!dockerEntries.has(fullKey)) {
          dockerEntries.set(fullKey, { value: fullKey, short: ds || fullKey, full: di || fullKey })
        }
      } else {
        hasUnrecordedDocker = true
      }
    }
    const shortCounts = new Map()
    for (const entry of dockerEntries.values()) {
      shortCounts.set(entry.short, (shortCounts.get(entry.short) || 0) + 1)
    }
    const strategyOptions = Array.from(strategySet).sort((a, b) => {
      const ra = strategyVersionRank(a)
      const rb = strategyVersionRank(b)
      if (ra !== rb) return rb - ra
      return a.localeCompare(b)
    })
    const dockerOptions = Array.from(dockerEntries.values())
      .map((entry) => ({
        value: entry.value,
        label: (shortCounts.get(entry.short) || 0) > 1 ? entry.full : entry.short
      }))
      .sort((a, b) => b.label.localeCompare(a.label))

    return `
      <section class="krb-filter-drawer" data-morph-key="exp-filter-drawer">
        <div class="krb-search-row">
          <input
            type="text"
            class="krb-search-input"
            data-role="exp-search"
            value="${escapeHtml(f.search)}"
            placeholder="搜索实验、策略版本、镜像、CV 口径、赛题…"
            aria-label="搜索实验"
          />
          ${f.search ? '<button type="button" class="krb-mini-btn" data-action="clear-exp-pill" data-pill-key="search">清空</button>' : ''}
        </div>
        <div class="krb-filter-grid">
          <label class="krb-f-item">
            <span>赛题</span>
            <select data-exp-filter="competition">
              <option value="all"${f.competition === 'all' ? ' selected' : ''}>全部赛题 (${comps.length})</option>
              ${comps
                .map(
                  (c) =>
                    `<option value="${escapeHtml(c.slug)}"${f.competition === c.slug ? ' selected' : ''}>${escapeHtml(clipCompactText(c.title || c.slug, 28))}</option>`
                )
                .join('')}
            </select>
          </label>
          <label class="krb-f-item">
            <span>策略版本</span>
            <select data-exp-filter="strategyVersion">
              <option value="all"${f.strategyVersion === 'all' ? ' selected' : ''}>全部版本 (${strategyOptions.length})</option>
              ${strategyOptions
                .map(
                  (sv) =>
                    `<option value="${escapeHtml(sv)}"${f.strategyVersion === sv ? ' selected' : ''}>${escapeHtml(sv)}</option>`
                )
                .join('')}
              ${hasUnlabeledStrategy ? `<option value="${STRATEGY_UNLABELED_KEY}"${f.strategyVersion === STRATEGY_UNLABELED_KEY ? ' selected' : ''}>未标注</option>` : ''}
            </select>
          </label>
          <label class="krb-f-item">
            <span>Docker 镜像</span>
            <select data-exp-filter="dockerImage">
              <option value="all"${f.dockerImage === 'all' ? ' selected' : ''}>全部镜像 (${dockerOptions.length})</option>
              ${dockerOptions
                .map(
                  (opt) =>
                    `<option value="${escapeHtml(opt.value)}"${f.dockerImage === opt.value ? ' selected' : ''}>${escapeHtml(clipCompactText(opt.label, 28))}</option>`
                )
                .join('')}
              ${hasUnrecordedDocker ? `<option value="${DOCKER_UNRECORDED_KEY}"${f.dockerImage === DOCKER_UNRECORDED_KEY ? ' selected' : ''}>未记录</option>` : ''}
            </select>
          </label>
          <label class="krb-f-item">
            <span>状态</span>
            <select data-exp-filter="status">
              <option value="all"${f.status === 'all' ? ' selected' : ''}>全部状态</option>
              <option value="running"${f.status === 'running' ? ' selected' : ''}>运行中</option>
              <option value="pending"${f.status === 'pending' ? ' selected' : ''}>计分中</option>
              <option value="submitted"${f.status === 'submitted' ? ' selected' : ''}>已提交</option>
              <option value="local"${f.status === 'local' ? ' selected' : ''}>仅本地</option>
              <option value="failed"${f.status === 'failed' ? ' selected' : ''}>失败</option>
            </select>
          </label>
          <label class="krb-f-item">
            <span>来源</span>
            <select data-exp-filter="source">
              <option value="all"${f.source === 'all' ? ' selected' : ''}>全部来源</option>
              <option value="auto"${f.source === 'auto' ? ' selected' : ''}>自主 RSI</option>
              <option value="manual"${f.source === 'manual' ? ' selected' : ''}>外部 / 手工</option>
            </select>
          </label>
          <label class="krb-f-item">
            <span>赛题阶段</span>
            <select data-exp-filter="lifecycle">
              <option value="active"${f.lifecycle === 'active' ? ' selected' : ''}>仅进行中</option>
              <option value="expired"${f.lifecycle === 'expired' ? ' selected' : ''}>仅已结束</option>
              <option value="all"${f.lifecycle === 'all' ? ' selected' : ''}>全部赛题</option>
            </select>
          </label>
          <label class="krb-f-item">
            <span>账号</span>
            <select data-exp-filter="account">
              <option value="main"${f.account === 'main' ? ' selected' : ''}>主号优先</option>
              <option value="all"${f.account === 'all' ? ' selected' : ''}>全部账号</option>
              ${accts
                .map(
                  (a) =>
                    `<option value="${escapeHtml(a)}"${f.account === a ? ' selected' : ''}>${escapeHtml(a)}</option>`
                )
                .join('')}
            </select>
          </label>
          <div class="krb-f-item krb-f-actions">
            <button type="button" class="krb-mini-btn${f.hideEmpty ? ' is-on' : ''}" data-action="toggle-hide-empty">${f.hideEmpty ? '已隐空记录' : '显示空记录'}</button>
            <button type="button" class="krb-mini-btn" data-action="reset-exp-filters">重置</button>
          </div>
        </div>
      </section>
    `
  }

  function renderExperimentsTab(expSnap, resultsSnap, uiState) {
    const expFilters = normalizeExpFilters(uiState && uiState.expFilters)
    const openExpId = (uiState && uiState.expandedExpId) || null
    const openVerGroups = (uiState && uiState.openVerGroups) || {}
    const loading = Boolean(uiState && uiState.expLoading)
    const expError = (uiState && uiState.expError) || (expSnap && !expSnap.ok ? expSnap.error : null)

    if (!expSnap) {
      if (expError) {
        return `
          <div class="krb-empty" data-morph-key="exp-error">
            <div>实验过程数据加载失败：${escapeHtml(expError)}</div>
            <button type="button" class="krb-mini-btn" data-action="refresh">重试加载</button>
          </div>
        `
      }
      return `
        <div class="krb-empty" data-morph-key="exp-loading">
          <div>${loading ? '正在按需加载实验过程分片 (experiments-v1.json)…' : '等待加载实验过程数据…'}</div>
        </div>
      `
    }

    const comps = Array.isArray(expSnap.competitions) ? expSnap.competitions : []
    const compBySlug = new Map()
    for (const c of comps) compBySlug.set(c.slug, c)
    // Also attach titles from Tab 1 snapshot if a competition slug was jumped from Tab 1
    if (resultsSnap && Array.isArray(resultsSnap.competitions)) {
      for (const rc of resultsSnap.competitions) {
        if (!compBySlug.has(rc.slug)) {
          compBySlug.set(rc.slug, {
            slug: rc.slug,
            title: rc.title,
            direction: rc.direction === 'lower' ? 'minimize' : 'maximize',
            competition_status: rc.status,
            is_expired: rc.status === 'closed',
            count: 0
          })
        }
      }
    }

    const liveDockers = Array.isArray(expSnap.liveDockerContainers) ? expSnap.liveDockerContainers : []
    const liveDockerAvail = Boolean(expSnap.liveDockerAvailable)
    const filteredRes = filterExperiments(
      expSnap.experiments || [],
      expFilters,
      compBySlug,
      liveDockers,
      liveDockerAvail
    )
    const allRunningCampaigns = filteredRes.visible.filter((e) => isRunningCampaignV1Exp(e))
    const liveCampaignIdSet = new Set(allRunningCampaigns.map((e) => e.id))
    const visibleExps = filteredRes.visible.filter((e) => !liveCampaignIdSet.has(e.id))
    const openCampaignIds = (uiState && uiState.expandedCampaignIds) || {}
    const liveCampaignsHtml = renderLiveCampaignsSection(allRunningCampaigns, compBySlug, openCampaignIds)

    // For competition version scoreboard strips, exclude pinned running campaigns so clicking any
    // historical chip always yields a visible group in the competition list below.
    const historicalOnlyExps = (expSnap.experiments || []).filter((e) => !isRunningCampaignV1Exp(e))
    const stripBaseRes =
      expFilters.strategyVersion !== 'all'
        ? filterExperiments(
            historicalOnlyExps,
            { ...expFilters, strategyVersion: 'all' },
            compBySlug,
            liveDockers,
            liveDockerAvail
          )
        : { visible: visibleExps }
    const stripExpsByComp = new Map()
    for (const e of stripBaseRes.visible) {
      const list = stripExpsByComp.get(e.competition)
      if (list) list.push(e)
      else stripExpsByComp.set(e.competition, [e])
    }

    const pendingCount = (expSnap.experiments || []).filter(
      (e) => e.status === 'pending' || e.status === 'scoring' || e.sota_verdict === 'pending'
    ).length

    const statusBarHtml = `
      <section class="krb-summary-strip krb-exp-status" data-morph-key="exp-summary-strip">
        <div class="krb-exp-stat-left">
          <span class="krb-sum-seg">🐳 <strong class="${liveDockers.length > 0 ? 'is-live-val' : ''} mono">${liveDockers.length}</strong>在跑</span>
          <span class="krb-sum-div">|</span>
          <span class="krb-sum-seg">⏳ <strong class="mono">${pendingCount}</strong>计分</span>
          <span class="krb-sum-div">|</span>
          <span class="krb-sum-seg">🧪 <strong class="mono">${visibleExps.length + allRunningCampaigns.length}</strong>/${(expSnap.experiments || []).length}条</span>
        </div>
        <div class="krb-exp-view-seg" role="tablist" aria-label="实验视图模式">
          <button type="button" class="krb-view-btn${expFilters.viewMode === 'grouped' ? ' is-active' : ''}" data-action="set-exp-view" data-view="grouped">按赛题</button>
          <button type="button" class="krb-view-btn${expFilters.viewMode === 'timeline' ? ' is-active' : ''}" data-action="set-exp-view" data-view="timeline">时间线</button>
        </div>
      </section>
    `

    const expBannerErr = (uiState && uiState.expError) || (expSnap && expSnap.error) || ''
    const showExpBanner = Boolean(expSnap.stale || !expSnap.ok || (uiState && uiState.expError))
    const bannerHtml = showExpBanner
      ? `
        <div class="krb-banner${!expSnap.ok && !expSnap.stale && !(uiState && uiState.expError) ? ' is-err' : ''}" data-morph-key="exp-banner">
          <span class="krb-banner-text">${expSnap.stale || (uiState && uiState.expError) ? '⚠ 实验分片刷新失败，展示缓存：' : '实验接口异常：'}${escapeHtml(expBannerErr || '未知错误')}</span>
          <button type="button" class="krb-mini-btn" data-action="refresh">重试</button>
        </div>
      `
      : ''

    const filterDrawerHtml = renderExperimentsFilterDrawer(expSnap, expFilters, Boolean(uiState && uiState.expFilterOpen))
    const activePillsHtml = renderExperimentsActivePills(expFilters, compBySlug, filteredRes.hiddenEmptyCount)

    let bodyHtml = ''
    if (visibleExps.length === 0 && allRunningCampaigns.length === 0) {
      bodyHtml = `
        <div class="krb-empty" data-morph-key="exp-empty">
          <div>${
            filteredRes.hiddenEmptyCount > 0
              ? `当前条件下有 ${filteredRes.hiddenEmptyCount} 条无分空记录已默认隐藏`
              : '当前筛选条件下暂无实验记录'
          }</div>
          <div class="krb-empty-actions">
            ${
              filteredRes.hiddenEmptyCount > 0
                ? '<button type="button" class="krb-mini-btn" data-action="toggle-hide-empty">显示无分空记录</button>'
                : ''
            }
            <button type="button" class="krb-mini-btn" data-action="reset-exp-filters">重置实验筛选</button>
          </div>
        </div>
      `
    } else if (expFilters.viewMode === 'timeline') {
      const anyPriv = visibleExps.some((e) => typeof e.private_score === 'number' && Number.isFinite(e.private_score))
      bodyHtml = `
        <div class="krb-exp-colhead mono${anyPriv ? ' has-priv' : ''}">
          <span>实验 (${visibleExps.length})</span>
          <span>本地 CV</span>
          <span>公榜分</span>
          ${anyPriv ? '<span>私榜分</span>' : ''}
          <span>距 baseline</span>
        </div>
        <div class="krb-exp-list" data-morph-key="exp-timeline">
          ${visibleExps
            .map((e) =>
              renderExperimentRow(
                e,
                compBySlug.get(e.competition),
                openExpId === e.id,
                { showCompBadge: true, showCvBadge: true, showRuntimeBadges: true },
                anyPriv,
                liveDockers,
                liveDockerAvail
              )
            )
            .join('')}
        </div>
      `
    } else {
      // Grouped by competition, supporting dual sub-views: 'cv' (按 CV 口径) | 'version' (按版本分组)
      const byComp = new Map()
      for (const e of visibleExps) {
        const list = byComp.get(e.competition)
        if (list) list.push(e)
        else byComp.set(e.competition, [e])
      }
      const compGroups = Array.from(byComp.entries()).map(([slug, exps]) => ({
        slug,
        comp:
          compBySlug.get(slug) || {
            slug,
            title: exps[0].competition_title || slug,
            direction: resolveExplicitExpDirection(null, exps),
            count: exps.length
          },
        exps
      }))
      compGroups.sort((a, b) => {
        const aDock = a.comp.running_docker_count || 0
        const bDock = b.comp.running_docker_count || 0
        if (aDock !== bDock) return bDock - aDock
        const aTs = a.exps[0] && a.exps[0].timestamp ? a.exps[0].timestamp : ''
        const bTs = b.exps[0] && b.exps[0].timestamp ? b.exps[0].timestamp : ''
        return bTs.localeCompare(aTs)
      })

      const groupBy = expFilters.groupBy === 'version' ? 'version' : 'cv'

      bodyHtml = compGroups
        .map(({ slug, comp, exps }) => {
          const compUrl = buildKaggleCompetitionUrl(slug)
          const titleEl = compUrl
            ? `<a class="krb-comp-link" href="${escapeHtml(compUrl)}" data-open-url="${escapeHtml(compUrl)}" title="打开 Kaggle 比赛页"><span class="krb-comp-link-text">${escapeHtml(comp.title || slug)}</span><span class="krb-ext-arrow">↗</span></a>`
            : `<span class="krb-comp-link"><span class="krb-comp-link-text">${escapeHtml(comp.title || slug)}</span></span>`
          const mainText =
            typeof comp.main_best_score === 'number' && Number.isFinite(comp.main_best_score)
              ? formatCompactScore(comp.main_best_score)
              : '未交'
          const baseText =
            typeof comp.open_sota_score === 'number' && Number.isFinite(comp.open_sota_score)
              ? formatCompactScore(comp.open_sota_score)
              : '—'
          const dockCnt = comp.running_docker_count || liveDockers.filter((d) => d.competition === slug).length
          const pendCnt = comp.pending_count || exps.filter((e) => e.status === 'pending' || e.sota_verdict === 'pending').length
          const zhOverview = comp.zh_summary && comp.zh_summary.overview ? clipCompactText(comp.zh_summary.overview, 110) : ''
          const hasPrivateLb = Boolean(
            comp.has_private_lb || exps.some((e) => typeof e.private_score === 'number' && Number.isFinite(e.private_score))
          )

          const verSummaries = summarizeCompetitionStrategyVersions(
            stripExpsByComp.get(slug) || exps,
            comp,
            liveDockers,
            liveDockerAvail
          )
          const verStripHtml =
            verSummaries.length > 0
              ? `
                <div class="krb-exp-ver-strip" role="group" aria-label="策略版本战绩">
                  ${verSummaries
                    .map((vs) => {
                      const isSelected = expFilters.strategyVersion === vs.key
                      const scoreText = vs.bestScore !== null ? formatCompactScore(vs.bestScore) : '—'
                      const tip = `${vs.label} · ${vs.count}条实验${vs.isBest ? '（当前最优）' : ''}，点击筛选或取消`
                      return `<button type="button" class="krb-ver-chip mono${vs.isBest ? ' is-best' : ''}${isSelected ? ' is-selected' : ''}" data-action="toggle-strategy-chip" data-strategy="${escapeHtml(vs.key)}" aria-pressed="${isSelected ? 'true' : 'false'}" title="${escapeHtml(tip)}"><span class="krb-ver-chip-name">${escapeHtml(vs.label)}</span> <span class="krb-ver-chip-score">${escapeHtml(scoreText)}</span></button>`
                    })
                    .join('')}
                </div>
              `
              : ''

          const groupToggleHtml = `
            <div class="krb-exp-group-seg" role="tablist" aria-label="实验分组视角">
              <button type="button" role="tab" aria-selected="${groupBy === 'cv' ? 'true' : 'false'}" class="krb-grp-btn${groupBy === 'cv' ? ' is-active' : ''}" data-action="set-exp-group-by" data-group-by="cv">按 CV 口径</button>
              <button type="button" role="tab" aria-selected="${groupBy === 'version' ? 'true' : 'false'}" class="krb-grp-btn${groupBy === 'version' ? ' is-active' : ''}" data-action="set-exp-group-by" data-group-by="version">按版本分组</button>
            </div>
          `

          let innerBodyHtml = ''
          let countMetaText = ''
          if (groupBy === 'version') {
            const verGroups = groupExperimentsByVersion(exps, comp, liveDockers, liveDockerAvail)
            const dockerShortCounts = new Map()
            for (const vg of verGroups) {
              if (vg.dockerShort) {
                const sKey = `${vg.strategyKey}::${vg.dockerShort}`
                dockerShortCounts.set(sKey, (dockerShortCounts.get(sKey) || 0) + 1)
              }
            }
            countMetaText = `${exps.length}条实验 · ${verGroups.length}个版本批次`
            innerBodyHtml = verGroups
              .map((vg, vgIdx) => {
                const defaultOpen = vgIdx === 0 || vg.hasLive
                const vgStateKey = `${slug}::${vg.key}`
                const isVgOpen = Object.prototype.hasOwnProperty.call(openVerGroups, vgStateKey)
                  ? Boolean(openVerGroups[vgStateKey])
                  : defaultOpen
                const bestCvText = vg.bestCvScore !== null ? formatCompactScore(vg.bestCvScore) : '—'
                const bestLbText =
                  vg.bestLbScore !== null ? formatCompactScore(vg.bestLbScore) : vg.hasLive ? '在跑' : '—'
                const strategyForBadge = vg.strategyKey === STRATEGY_UNLABELED_KEY ? null : vg.strategyLabel
                const needsDockerDisambig =
                  Boolean(vg.dockerShort && vg.dockerImage) &&
                  (dockerShortCounts.get(`${vg.strategyKey}::${vg.dockerShort}`) || 0) > 1
                const dockerBadgeLabel = needsDockerDisambig ? vg.dockerImage : vg.dockerShort
                return `
                  <div class="krb-ver-block${isVgOpen ? ' is-open' : ''}${vg.hasLive ? ' is-live' : ''}" data-morph-key="vg:${escapeHtml(vgStateKey)}">
                    <button
                      type="button"
                      class="krb-ver-block-head"
                      data-action="toggle-ver-group"
                      data-ver-group-key="${escapeHtml(vgStateKey)}"
                      data-default-open="${defaultOpen ? 'true' : 'false'}"
                      aria-expanded="${isVgOpen ? 'true' : 'false'}"
                    >
                      <div class="krb-ver-head-l1">
                        <span class="krb-ver-chevron" aria-hidden="true">${isVgOpen ? '▾' : '▸'}</span>
                        ${renderRuntimeBadgesHtml(strategyForBadge, dockerBadgeLabel, vg.dockerImage)}
                        ${vg.hasLive ? '<span class="krb-live-pill">在跑</span>' : ''}
                        <span class="krb-ver-head-cnt mono">${vg.experiments.length} 条</span>
                      </div>
                      <div class="krb-ver-head-l2">
                        <span class="krb-ver-head-best mono">最优 CV ${escapeHtml(bestCvText)} · LB ${escapeHtml(bestLbText)}</span>
                        <span class="krb-ver-delta mono is-${escapeHtml(vg.delta.kind)}">${escapeHtml(vg.delta.text)}</span>
                      </div>
                    </button>
                    ${
                      isVgOpen
                        ? `
                          <div class="krb-ver-block-body">
                            <div class="krb-exp-colhead mono${hasPrivateLb ? ' has-priv' : ''}">
                              <span>实验</span>
                              <span>本地 CV</span>
                              <span>公榜分</span>
                              ${hasPrivateLb ? '<span>私榜分</span>' : ''}
                              <span>距 baseline</span>
                            </div>
                            ${vg.experiments
                              .map((e) =>
                                renderExperimentRow(
                                  e,
                                  comp,
                                  openExpId === e.id,
                                  { showCompBadge: false, showCvBadge: true, showRuntimeBadges: false },
                                  hasPrivateLb,
                                  liveDockers,
                                  liveDockerAvail
                                )
                              )
                              .join('')}
                          </div>
                        `
                        : ''
                    }
                  </div>
                `
              })
              .join('')
          } else {
            const cvBuckets = groupExperimentsByCvScheme(exps)
            countMetaText = `${exps.length}条实验 · ${cvBuckets.length}组CV口径`
            innerBodyHtml = cvBuckets
              .map((bucket) => {
                const showBucketHead = cvBuckets.length > 1 || bucket.badge
                return `
                  <div class="krb-cv-group" data-morph-key="cvg:${escapeHtml(slug)}:${escapeHtml(bucket.key)}">
                    ${
                      showBucketHead
                        ? `
                          <div class="krb-cv-group-head">
                            <span class="krb-cv-badge is-${escapeHtml(bucket.tone)}">${escapeHtml(bucket.badge || bucket.groupTitle)}</span>
                            <span class="krb-cv-group-title">${escapeHtml(bucket.groupTitle)}</span>
                            <span class="krb-cv-group-hint${bucket.comparable ? '' : ' is-warn'}">${escapeHtml(bucket.hint)} · ${bucket.experiments.length}条</span>
                          </div>
                        `
                        : ''
                    }
                    <div class="krb-exp-colhead mono${hasPrivateLb ? ' has-priv' : ''}">
                      <span>实验</span>
                      <span>本地 CV</span>
                      <span>公榜分</span>
                      ${hasPrivateLb ? '<span>私榜分</span>' : ''}
                      <span>距 baseline</span>
                    </div>
                    ${bucket.experiments
                      .map((e) =>
                        renderExperimentRow(
                          e,
                          comp,
                          openExpId === e.id,
                          { showCompBadge: false, showCvBadge: false, showRuntimeBadges: true },
                          hasPrivateLb,
                          liveDockers,
                          liveDockerAvail
                        )
                      )
                      .join('')}
                  </div>
                `
              })
              .join('')
          }

          return `
            <section class="krb-exp-comp-card" data-morph-key="exp-comp:${escapeHtml(slug)}">
              <div class="krb-exp-comp-head">
                <div class="krb-exp-comp-l1">
                  ${titleEl}
                  <span class="krb-exp-comp-scores mono">主号 ${escapeHtml(mainText)} <span class="is-dim">vs ${escapeHtml(baseText)}</span></span>
                </div>
                <div class="krb-exp-comp-l2">
                  <div class="krb-exp-comp-l2-left">
                    ${dockCnt > 0 ? `<span class="krb-sig is-docker">🐳 ${dockCnt}</span>` : ''}
                    ${pendCnt > 0 ? `<span class="krb-sig is-cloud">⏳ ${pendCnt}</span>` : ''}
                    <span class="krb-exp-comp-cnt mono">${escapeHtml(countMetaText)}</span>
                  </div>
                  ${groupToggleHtml}
                </div>
                ${verStripHtml}
                ${zhOverview ? `<div class="krb-exp-comp-zh">${escapeHtml(zhOverview)}</div>` : ''}
              </div>
              <div class="krb-exp-comp-body">${innerBodyHtml}</div>
            </section>
          `
        })
        .join('')
    }

    const kbBytes = expSnap.budget && expSnap.budget.bytes ? `${(expSnap.budget.bytes / 1024).toFixed(1)} KiB` : '分片缓存'
    return `
      ${filterDrawerHtml}
      ${statusBarHtml}
      ${activePillsHtml}
      ${bannerHtml}
      ${liveCampaignsHtml}
      ${bodyHtml ? `<main class="krb-list krb-exp-main-list" data-morph-key="exp-list">${bodyHtml}</main>` : ''}
      <footer class="krb-footer" data-morph-key="exp-footer">
        <span>实验分片 · ${escapeHtml(kbBytes)}${expSnap.budget && expSnap.budget.truncated ? ' (已预算裁剪)' : ''}</span>
        <span class="mono">Kaggle · RSI v1.2.1</span>
      </footer>
    `
  }

  function hasActiveExpFilters(expFilters) {
    const f = normalizeExpFilters(expFilters)
    return Boolean(
      f.competition !== 'all' ||
        f.strategyVersion !== 'all' ||
        f.dockerImage !== 'all' ||
        f.status !== 'all' ||
        f.source !== 'all' ||
        f.lifecycle !== 'active' ||
        f.account !== 'main' ||
        f.search
    )
  }

  function renderBoardHtml(snap, uiState, nowMs) {
    const activeTab = (uiState && uiState.activeTab) === 'experiments' ? 'experiments' : 'results'
    const expSnap = uiState && uiState.experimentsSnapshot ? uiState.experimentsSnapshot : null
    const optSummary = computeOptimizationSummary(snap && snap.optimization)
    const expLiveDockerCount =
      expSnap && Array.isArray(expSnap.liveDockerContainers)
        ? expSnap.liveDockerContainers.length
        : optSummary.rsiDockerCount || 0
    const expLiveCloudCount = optSummary.cloudScoringCount || 0
    const expBadgeCount = expLiveDockerCount + expLiveCloudCount

    if (activeTab === 'experiments') {
      const hasExpDot = hasActiveExpFilters(uiState && uiState.expFilters)
      return `
        ${renderTopbar(expSnap || snap, uiState, hasExpDot, expBadgeCount)}
        ${renderExperimentsTab(expSnap, snap, uiState)}
      `
    }

    if (!snap) {
      const errMsg = uiState && uiState.error ? String(uiState.error) : null
      return `
        ${renderTopbar(null, uiState, false, expBadgeCount)}
        <div class="krb-boot" data-morph-key="${errMsg ? 'boot-error' : 'boot-loading'}">
          ${errMsg ? '' : '<div class="krb-spinner"></div>'}
          <div class="krb-boot-title${errMsg ? ' text-behind' : ''}">${errMsg ? 'Kaggle · RSI 看板连接失败' : '正在连接 Kaggle · RSI 只读看板…'}</div>
          <div class="krb-boot-sub">${escapeHtml(errMsg || '双分片只读 SSH 缓存 · 零写入')}</div>
          ${errMsg ? '<button type="button" class="krb-icon-btn is-accent" data-action="refresh">重试连接</button>' : ''}
        </div>
      `
    }

    const defaultRes = resolveDefaultAccountFilter(snap)
    const accounts = (snap && snap.accounts) || []
    let activeAccountId = uiState.accountId || defaultRes.accountFilterId
    if (
      activeAccountId !== 'all' &&
      activeAccountId !== 'non-test' &&
      !accounts.some((a) => a.id === activeAccountId)
    ) {
      activeAccountId = defaultRes.accountFilterId
    }

    const optIndex = buildOptimizationIndex(snap && snap.optimization)
    const primaryAccountObj = defaultRes.primaryAccount || null
    const primaryId = primaryAccountObj ? primaryAccountObj.id : null
    const comps = (snap && snap.competitions) || []

    const baseFilters = {
      groupId: uiState.groupId || 'all',
      officialMedal: uiState.officialMedal || 'all',
      hasLeaderboard: uiState.hasLeaderboard || 'all',
      boardMode: uiState.boardMode || 'auto',
      accountId: activeAccountId,
      search: uiState.search || '',
      sortBy: VALID_SORTS.has(uiState.sortBy) ? uiState.sortBy : 'official-deadline'
    }

    const filters = {
      ...baseFilters,
      phase: uiState.phase || 'all',
      onlyRunning: Boolean(uiState.onlyRunning)
    }

    const allBaseEvaluated = filterAndEvaluateCompetitions(
      comps,
      { ...baseFilters, phase: 'all', onlyRunning: false },
      nowMs,
      snap && snap.optimization,
      primaryId
    )
    const evaluated =
      filters.phase === 'all' && !filters.onlyRunning
        ? allBaseEvaluated
        : filterAndEvaluateCompetitions(comps, filters, nowMs, snap && snap.optimization, primaryId)

    const kpi = computeKpiSummary(evaluated, comps.length)
    const accountRows = uiState.advancedOpen
      ? computeAccountSummaries(comps, accounts, filters)
      : []

    const hasFilterDot = hasNonDefaultFilterDrawerState(uiState, defaultRes, activeAccountId)
    const activePillsHtml = renderActiveFilterPills(snap, uiState, activeAccountId, defaultRes)

    const bannerHtml =
      snap.stale || !snap.ok
        ? `
          <div class="krb-banner${snap.ok ? '' : snap.stale ? '' : ' is-err'}" data-morph-key="status-banner">
            <span class="krb-banner-text" title="${escapeHtml(snap.error || '')}">
              ${snap.stale ? '⚠ 实时同步失败，展示上次缓存：' : '连接异常：'}${escapeHtml(snap.error || '未知错误')}
            </span>
            <button type="button" class="krb-mini-btn" data-action="refresh">重试</button>
          </div>
        `
        : ''

    const part = partitionCompetitionsForBoard(evaluated)
    const hasExpandedClosed = part.closed.some(
      (item) =>
        (uiState && uiState.expandedSlug === item.comp.slug) ||
        Boolean(uiState && uiState.expandedSlugs && uiState.expandedSlugs[item.comp.slug])
    )
    const closedAutoOpen =
      filters.phase === 'closed' ||
      Boolean((uiState.search || '').trim()) ||
      Boolean(uiState.closedSectionOpen) ||
      hasExpandedClosed

    let cardSeq = 0
    const renderCards = (items) =>
      items
        .map((item) => {
          const html = renderAccordionItem(item, cardSeq, uiState, activeAccountId, primaryAccountObj, accounts)
          cardSeq += 1
          return html
        })
        .join('')

    let listSectionsHtml = ''
    if (evaluated.length === 0) {
      listSectionsHtml = `
        <div class="krb-empty" data-morph-key="empty-state">
          <div>当前筛选条件下暂无匹配的比赛</div>
          <button type="button" class="krb-mini-btn" data-action="reset-filters">重置全部筛选</button>
        </div>
      `
    } else {
      const blocks = []
      if (part.officialActive.length > 0) {
        blocks.push(`
          <div class="krb-sec-banner is-gold" data-morph-key="sec-gold">
            <span>🏅 官方奖牌赛（重点冲牌）</span>
            <span class="mono">${part.officialActive.length} 场 · 点标题 ↗ 直达</span>
          </div>
          <div class="krb-sec-list" data-morph-key="list-gold">${renderCards(part.officialActive)}</div>
        `)
      }
      if (part.nonMedalActive.length > 0) {
        blocks.push(`
          <div class="krb-sec-banner is-gray" data-morph-key="sec-gray">
            <span>⚪ 非奖牌赛 / 社区赛</span>
            <span class="mono">${part.nonMedalActive.length} 场</span>
          </div>
          <div class="krb-sec-list" data-morph-key="list-gray">${renderCards(part.nonMedalActive)}</div>
        `)
      }
      if (part.closed.length > 0) {
        blocks.push(`
          <section class="krb-closed-sec" data-morph-key="sec-closed">
            <button
              type="button"
              class="krb-closed-toggle"
              data-action="toggle-closed-section"
              aria-expanded="${closedAutoOpen ? 'true' : 'false'}"
            >
              <span>已结束赛题 (${part.closed.length}) ${closedAutoOpen ? '▾' : '▸'}</span>
              <span class="krb-closed-hint">斜纹区 = 同分扎堆 · 白线 = baseline</span>
            </button>
            ${closedAutoOpen ? `<div class="krb-sec-list" data-morph-key="list-closed">${renderCards(part.closed)}</div>` : ''}
          </section>
        `)
      }
      listSectionsHtml = blocks.join('')
    }

    const unmatchedLeases =
      (snap &&
        snap.optimization &&
        snap.optimization.gpuPool &&
        Array.isArray(snap.optimization.gpuPool.unmatchedLeases) &&
        snap.optimization.gpuPool.unmatchedLeases) ||
      []
    const unboundFooterOpen = Boolean(uiState.unboundItemsOpen || uiState.unmatchedOpen)
    const unboundHtml = renderUnboundFooter(
      optSummary.unboundActiveItems,
      unmatchedLeases,
      unboundFooterOpen
    )

    const liveCampPillHtml = renderResultsLiveCampaignPill(snap, expSnap)
    return `
      ${renderTopbar(snap, uiState, hasFilterDot, expBadgeCount)}
      ${renderFilterDrawer(snap, uiState, activeAccountId, defaultRes, accountRows)}
      ${renderKpiStrip(snap, kpi, activeAccountId, defaultRes, optIndex, optSummary, uiState, evaluated)}
      ${renderComputeDrawer(snap, optIndex, optSummary, uiState)}
      ${liveCampPillHtml}
      ${activePillsHtml}
      ${bannerHtml}
      <main class="krb-list" data-morph-key="comp-list">${listSectionsHtml}</main>
      ${unboundHtml}
      <footer class="krb-footer" data-morph-key="footer">
        <span>只读 SSH 双分片 · ${escapeHtml(snap.durationMs != null ? `${snap.durationMs}ms` : '缓存')}</span>
        <span class="mono">Kaggle · RSI v1.2.1</span>
      </footer>
    `
  }

  // ===== Keyed DOM Morphing (focus-safe & scroll-safe) =====

  function getNodeKey(node) {
    if (!node || node.nodeType !== 1) return null
    return node.getAttribute('data-morph-key') || null
  }

  function isFocusedFormControl(el) {
    if (typeof document === 'undefined') return false
    return (
      document.activeElement === el &&
      (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')
    )
  }

  function syncAttributes(existing, next) {
    const keepFocused = isFocusedFormControl(existing)
    const nextAttrs = next.attributes
    const existingAttrs = existing.attributes

    for (let i = existingAttrs.length - 1; i >= 0; i -= 1) {
      const name = existingAttrs[i].name
      if (keepFocused && name === 'value') continue
      if (!next.hasAttribute(name)) {
        existing.removeAttribute(name)
      }
    }

    for (let i = 0; i < nextAttrs.length; i += 1) {
      const attr = nextAttrs[i]
      if (keepFocused && attr.name === 'value') continue
      if (existing.getAttribute(attr.name) !== attr.value) {
        existing.setAttribute(attr.name, attr.value)
      }
    }

    if (!keepFocused) {
      if (existing.tagName === 'INPUT' || existing.tagName === 'TEXTAREA') {
        const nextVal = next.getAttribute('value') || ''
        if (existing.value !== nextVal) existing.value = nextVal
      } else if (existing.tagName === 'SELECT') {
        const selectedOpt = next.querySelector('option[selected]')
        if (selectedOpt && existing.value !== selectedOpt.value) {
          existing.value = selectedOpt.value
        }
      }
    }
  }

  function morphElement(existing, next) {
    if (existing.tagName === 'SVG' || existing.namespaceURI === 'http://www.w3.org/2000/svg') {
      if (existing.outerHTML !== next.outerHTML) {
        existing.replaceWith(next.cloneNode(true))
      }
      return
    }
    syncAttributes(existing, next)
    if (existing.tagName === 'SELECT' && isFocusedFormControl(existing)) {
      return
    }
    morphChildren(existing, next)
  }

  function morphChildren(parent, nextParent) {
    const nextNodes = Array.from(nextParent.childNodes)
    const keyedExisting = new Map()
    for (let i = 0; i < parent.childNodes.length; i += 1) {
      const child = parent.childNodes[i]
      const key = getNodeKey(child)
      if (key) keyedExisting.set(key, child)
    }

    let cursor = parent.firstChild
    for (let i = 0; i < nextNodes.length; i += 1) {
      const nextNode = nextNodes[i]
      const nextKey = getNodeKey(nextNode)
      let matched = null

      if (nextKey && keyedExisting.has(nextKey)) {
        matched = keyedExisting.get(nextKey)
      } else if (
        cursor &&
        !getNodeKey(cursor) &&
        cursor.nodeType === nextNode.nodeType &&
        (cursor.nodeType !== 1 || cursor.tagName === nextNode.tagName)
      ) {
        matched = cursor
      }

      if (matched) {
        if (matched !== cursor) {
          parent.insertBefore(matched, cursor)
        } else {
          cursor = cursor.nextSibling
        }
        if (matched.nodeType === 1) {
          morphElement(matched, nextNode)
        } else if (matched.textContent !== nextNode.textContent) {
          matched.textContent = nextNode.textContent
        }
      } else {
        const clone = nextNode.cloneNode(true)
        parent.insertBefore(clone, cursor)
      }
    }

    while (cursor) {
      const toRemove = cursor
      cursor = cursor.nextSibling
      parent.removeChild(toRemove)
    }
  }

  function morphHtml(root, html) {
    const tpl = document.createElement('template')
    tpl.innerHTML = html
    morphChildren(root, tpl.content)
  }

  // ===== Browser Runtime Controller =====

  function startBrowserApp() {
    const root = document.getElementById('app')
    if (!root) return

    const initialPrefs = loadPrefs()
    const initialSnapshot = loadCachedSnapshot()
    const initialExperiments = loadCachedExperimentsSnapshot()
    const state = {
      activeTab: loadActiveTab(),
      snapshot: initialSnapshot,
      experimentsSnapshot: initialExperiments,
      loading: false,
      expLoading: false,
      error: null,
      expError: null,
      ...initialPrefs,
      expFilters: loadExpFilters(),
      hasLocalExpGroupBy: hasStoredExpGroupBy(),
      expGroupByRevision: 0,
      expFilterOpen: false,
      expandedExpId: null,
      expandedCampaignIds: Object.create(null),
      openVerGroups: Object.create(null),
      closedSectionOpen: false,
      search: '',
      expandedSlug: null,
      openIterDrawers: Object.create(null),
      iterBestOnly: Object.create(null),
      openAccDrawers: Object.create(null),
      openOptDrawers: Object.create(null),
      computeDrawerOpen: false,
      unmatchedOpen: false,
      unboundItemsOpen: false,
      rsiDockerOpen: false,
      selectedOverviewSlug: null,
      flashSlug: null,
      flashTimer: null,
      filterSyncTimer: null,
      hasSyncedInitialFilters: false,
      lastSyncedFilterJson: '',
      watchdogTimer: null
    }

    function persistPrefs() {
      savePrefs({
        sortBy: state.sortBy,
        groupId: state.groupId,
        officialMedal: state.officialMedal,
        hasLeaderboard: state.hasLeaderboard,
        phase: state.phase,
        boardMode: state.boardMode,
        accountId: state.accountId,
        onlyRunning: Boolean(state.onlyRunning),
        overviewTableOpen: state.overviewTableOpen !== false,
        advancedOpen: state.advancedOpen,
        accountsOpen: state.accountsOpen
      })
    }

    function pushFiltersNow(force) {
      if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
        return Promise.resolve()
      }
      const omitExpGroupBy = !state.hasLocalExpGroupBy
      const reqRev = state.expGroupByRevision
      const payload = buildFilterSyncPayload(state, { omitExpGroupBy })
      const json = JSON.stringify(payload)
      if (!force && json === state.lastSyncedFilterJson) return Promise.resolve()
      state.lastSyncedFilterJson = json
      return window.orca.plugin
        .request('kaggle.setFilters', payload, { timeoutMs: 5000 })
        .then((res) => {
          if (
            omitExpGroupBy &&
            !state.hasLocalExpGroupBy &&
            state.expGroupByRevision === reqRev &&
            res &&
            res.filters &&
            (res.filters.expGroupBy === 'version' || res.filters.expGroupBy === 'cv')
          ) {
            state.hasLocalExpGroupBy = true
            if (state.expFilters.groupBy !== res.filters.expGroupBy) {
              state.expFilters = { ...normalizeExpFilters(state.expFilters), groupBy: res.filters.expGroupBy }
              saveExpFilters(state.expFilters)
              render()
            }
          }
        })
        .catch(() => {})
    }

    function syncFiltersToWorker(immediate, force) {
      if (state.filterSyncTimer) {
        clearTimeout(state.filterSyncTimer)
        state.filterSyncTimer = null
      }
      if (immediate) {
        pushFiltersNow(Boolean(force))
        return
      }
      state.filterSyncTimer = setTimeout(() => {
        state.filterSyncTimer = null
        pushFiltersNow(false)
      }, FILTER_SYNC_DEBOUNCE_MS)
    }

    function focusCompetitionCard(slug) {
      if (!slug) return
      applyOverviewRowSelection(state, state.snapshot, slug)
      state.computeDrawerOpen = false
      state.rsiDockerOpen = false
      if (state.flashTimer) {
        clearTimeout(state.flashTimer)
        state.flashTimer = null
      }
      render()
      let targetCard = null
      const cards = root.querySelectorAll('article[data-comp-slug]')
      for (let i = 0; i < cards.length; i += 1) {
        if (cards[i].getAttribute('data-comp-slug') === slug) {
          targetCard = cards[i]
          break
        }
      }
      if (targetCard && typeof targetCard.scrollIntoView === 'function') {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
      state.flashTimer = setTimeout(() => {
        state.flashTimer = null
        if (state.flashSlug === slug) {
          state.flashSlug = null
          render()
        }
      }, CARD_FLASH_DURATION_MS)
    }

    function syncLoadingUi() {
      const btn = root.querySelector('button[data-action="refresh"]')
      if (!btn) return
      const isLoading = state.activeTab === 'experiments' ? Boolean(state.expLoading) : Boolean(state.loading)
      btn.disabled = isLoading
      const icon = btn.querySelector('.krb-refresh-icon')
      if (icon) icon.classList.toggle('icon-spin', isLoading)
    }

    function render() {
      morphHtml(root, renderBoardHtml(state.snapshot, state, Date.now()))
      syncLoadingUi()
    }

    function openExternalUrl(url, requireHttps) {
      const safe = requireHttps ? safeHttpsUrl(url) : safeHttpUrl(url)
      if (!safe) return
      if (window.orca && window.orca.shell && typeof window.orca.shell.openExternal === 'function') {
        void window.orca.shell.openExternal(safe).catch(() => {})
      } else if (window.orca && typeof window.orca.openUrl === 'function') {
        window.orca.openUrl(safe)
      } else if (window.open) {
        window.open(safe, '_blank', 'noopener,noreferrer')
      }
    }

    function clearWatchdog() {
      if (state.watchdogTimer) {
        clearTimeout(state.watchdogTimer)
        state.watchdogTimer = null
      }
    }

    function scheduleWatchdog(intervalSec) {
      clearWatchdog()
      const sec = typeof intervalSec === 'number' && intervalSec > 0 ? intervalSec : 120
      const ms = Math.max(45000, (sec + 30) * 1000)
      state.watchdogTimer = setTimeout(() => {
        if (document.visibilityState === 'visible') {
          if (state.activeTab === 'experiments') {
            void fetchExperimentsSnapshot(false)
          } else {
            void fetchSnapshot(false)
          }
        }
      }, ms)
    }

    async function fetchExperimentsSnapshot(force) {
      if (state.expLoading) return
      state.expLoading = true
      syncLoadingUi()
      try {
        if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
          throw new Error('Orca plugin host bridge unavailable')
        }
        const snap = await window.orca.plugin.request(
          'kaggle.experimentsSnapshot',
          { force: Boolean(force) },
          { timeoutMs: REQUEST_TIMEOUT_MS }
        )
        if (snap && typeof snap === 'object') {
          state.experimentsSnapshot = snap
          state.expError = snap.ok ? null : snap.error
          saveCachedExperimentsSnapshot(snap)
          if (state.activeTab === 'experiments' && document.visibilityState !== 'hidden') {
            scheduleWatchdog((state.snapshot && state.snapshot.refreshIntervalSec) || 120)
          }
        }
      } catch (err) {
        state.expError = err && err.message ? err.message : String(err)
      } finally {
        state.expLoading = false
        render()
      }
    }

    async function fetchSnapshot(force) {
      if (state.loading) return
      state.loading = true
      syncLoadingUi()
      try {
        if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
          throw new Error('Orca plugin host bridge unavailable')
        }
        const snap = await window.orca.plugin.request(
          'kaggle.snapshot',
          { force: Boolean(force) },
          { timeoutMs: REQUEST_TIMEOUT_MS }
        )
        if (snap && typeof snap === 'object') {
          state.snapshot = snap
          state.error = snap.ok ? null : snap.error
          saveCachedSnapshot(snap)
          scheduleWatchdog(snap.refreshIntervalSec)
          if (!state.hasSyncedInitialFilters) {
            state.hasSyncedInitialFilters = true
            syncFiltersToWorker(true, true)
          }
        }
      } catch (err) {
        state.error = err && err.message ? err.message : String(err)
      } finally {
        state.loading = false
        render()
      }
    }

    root.addEventListener('click', (ev) => {
      const target =
        ev.target && ev.target.closest ? ev.target.closest('button, [data-open-url], [data-action]') : null
      if (!target) return

      const openUrl = target.getAttribute('data-open-url')
      if (openUrl) {
        // Never let nested links (e.g. the Round/清榜 badge or ParaRSI tree button inside an accordion row) toggle the row.
        ev.preventDefault()
        ev.stopPropagation()
        openExternalUrl(openUrl, target.getAttribute('data-url-scheme') === 'https')
        return
      }

      const action = target.getAttribute('data-action')
      if (!action) return

      if (action === 'refresh') {
        if (state.activeTab === 'experiments') {
          void fetchExperimentsSnapshot(true)
        } else {
          void fetchSnapshot(true)
        }
        return
      }

      if (action === 'switch-tab') {
        const nextTab = target.getAttribute('data-tab') === 'experiments' ? 'experiments' : 'results'
        if (state.activeTab !== nextTab) {
          clearWatchdog()
          state.activeTab = nextTab
          saveActiveTab(nextTab)
          render()
          if (nextTab === 'experiments') {
            void fetchExperimentsSnapshot(false)
            scheduleWatchdog((state.snapshot && state.snapshot.refreshIntervalSec) || 120)
          } else {
            if (!state.snapshot) void fetchSnapshot(false)
            scheduleWatchdog((state.snapshot && state.snapshot.refreshIntervalSec) || 120)
          }
        }
        return
      }

      if (action === 'jump-live-campaigns') {
        clearWatchdog()
        const prevGroupBy = normalizeExpFilters(state.expFilters).groupBy
        state.expFilters = {
          ...DEFAULT_EXP_FILTERS,
          groupBy: prevGroupBy
        }
        saveExpFilters(state.expFilters)
        state.activeTab = 'experiments'
        saveActiveTab('experiments')
        render()
        void fetchExperimentsSnapshot(false)
        scheduleWatchdog((state.snapshot && state.snapshot.refreshIntervalSec) || 120)
        return
      }

      if (action === 'toggle-campaign') {
        const cid = target.getAttribute('data-campaign-id')
        if (cid) {
          state.expandedCampaignIds[cid] = !state.expandedCampaignIds[cid]
          render()
        }
        return
      }

      if (action === 'jump-experiments') {
        const slug = target.getAttribute('data-slug')
        if (slug) {
          clearWatchdog()
          const prevGroupBy = normalizeExpFilters(state.expFilters).groupBy
          state.expFilters = {
            ...DEFAULT_EXP_FILTERS,
            competition: slug,
            lifecycle: 'all',
            viewMode: 'grouped',
            groupBy: prevGroupBy,
            hideEmpty: true
          }
          saveExpFilters(state.expFilters)
          state.activeTab = 'experiments'
          saveActiveTab('experiments')
          render()
          void fetchExperimentsSnapshot(false)
          scheduleWatchdog((state.snapshot && state.snapshot.refreshIntervalSec) || 120)
        }
        return
      }

      if (action === 'toggle-closed-section') {
        state.closedSectionOpen = !state.closedSectionOpen
        render()
        return
      }

      if (action === 'clear-filter-pill') {
        const key = target.getAttribute('data-pill-key')
        if (key === 'groupId') state.groupId = 'all'
        else if (key === 'accountId') state.accountId = null
        else if (key === 'officialMedal') state.officialMedal = 'all'
        else if (key === 'hasLeaderboard') state.hasLeaderboard = 'all'
        else if (key === 'phase') state.phase = 'all'
        else if (key === 'onlyRunning') state.onlyRunning = false
        else if (key === 'boardMode') state.boardMode = 'auto'
        else if (key === 'search') state.search = ''
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'toggle-exp') {
        const eid = target.getAttribute('data-exp-id')
        if (eid) {
          state.expandedExpId = state.expandedExpId === eid ? null : eid
          render()
        }
        return
      }

      if (action === 'set-exp-view') {
        const v = target.getAttribute('data-view') === 'timeline' ? 'timeline' : 'grouped'
        state.expFilters = { ...normalizeExpFilters(state.expFilters), viewMode: v }
        saveExpFilters(state.expFilters)
        render()
        return
      }

      if (action === 'set-exp-group-by') {
        const g = target.getAttribute('data-group-by') === 'version' ? 'version' : 'cv'
        state.expGroupByRevision += 1
        state.hasLocalExpGroupBy = true
        state.expFilters = { ...normalizeExpFilters(state.expFilters), groupBy: g }
        saveExpFilters(state.expFilters)
        syncFiltersToWorker(true)
        render()
        return
      }

      if (action === 'toggle-strategy-chip') {
        const sv = target.getAttribute('data-strategy')
        if (sv) {
          const cur = normalizeExpFilters(state.expFilters)
          cur.strategyVersion = cur.strategyVersion === sv ? 'all' : sv
          state.expFilters = cur
          saveExpFilters(cur)
          render()
        }
        return
      }

      if (action === 'toggle-ver-group') {
        const vkey = target.getAttribute('data-ver-group-key')
        if (vkey) {
          const defOpen = target.getAttribute('data-default-open') === 'true'
          const curOpen = Object.prototype.hasOwnProperty.call(state.openVerGroups, vkey)
            ? Boolean(state.openVerGroups[vkey])
            : defOpen
          state.openVerGroups[vkey] = !curOpen
          render()
        }
        return
      }

      if (action === 'toggle-hide-empty') {
        const cur = normalizeExpFilters(state.expFilters)
        state.expFilters = { ...cur, hideEmpty: !cur.hideEmpty }
        saveExpFilters(state.expFilters)
        render()
        return
      }

      if (action === 'clear-exp-pill') {
        const key = target.getAttribute('data-pill-key')
        const cur = normalizeExpFilters(state.expFilters)
        if (key === 'competition') cur.competition = 'all'
        else if (key === 'strategyVersion') cur.strategyVersion = 'all'
        else if (key === 'dockerImage') cur.dockerImage = 'all'
        else if (key === 'status') cur.status = 'all'
        else if (key === 'source') cur.source = 'all'
        else if (key === 'lifecycle') cur.lifecycle = 'active'
        else if (key === 'account') cur.account = 'main'
        else if (key === 'search') cur.search = ''
        state.expFilters = cur
        saveExpFilters(cur)
        render()
        return
      }

      if (action === 'reset-exp-filters') {
        const prevGroupBy = normalizeExpFilters(state.expFilters).groupBy
        state.expFilters = { ...DEFAULT_EXP_FILTERS, groupBy: prevGroupBy }
        saveExpFilters(state.expFilters)
        render()
        return
      }

      if (action === 'toggle-row') {
        const slug = target.getAttribute('data-slug')
        if (slug) {
          state.expandedSlug = state.expandedSlug === slug ? null : slug
          state.selectedOverviewSlug = state.expandedSlug
          render()
        }
        return
      }

      if (action === 'scope-tab') {
        const scope = target.getAttribute('data-scope')
        if (scope === 'active') {
          state.phase = 'active'
          state.onlyRunning = false
        } else if (scope === 'running') {
          state.phase = 'all'
          state.onlyRunning = true
        } else if (scope === 'all') {
          state.phase = 'all'
          state.onlyRunning = false
        }
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'toggle-compute-drawer' || action === 'toggle-rsi-docker') {
        const nextOpen = !(state.computeDrawerOpen || state.rsiDockerOpen)
        state.computeDrawerOpen = nextOpen
        state.rsiDockerOpen = nextOpen
        render()
        return
      }

      if (action === 'focus-comp') {
        const slug = target.getAttribute('data-slug')
        if (slug) focusCompetitionCard(slug)
        return
      }

      if (action === 'set-account') {
        const aid = target.getAttribute('data-account-id')
        if (aid) {
          state.accountId = aid
          persistPrefs()
          render()
          syncFiltersToWorker(true)
        }
        return
      }

      if (action === 'quick-running') {
        state.onlyRunning = !state.onlyRunning
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'toggle-unmatched' || action === 'toggle-unbound-items') {
        const nextOpen = !(state.unboundItemsOpen || state.unmatchedOpen)
        state.unboundItemsOpen = nextOpen
        state.unmatchedOpen = nextOpen
        render()
        return
      }

      if (action === 'quick-primary') {
        const defRes = resolveDefaultAccountFilter(state.snapshot)
        const primaryId = defRes.primaryAccount ? defRes.primaryAccount.id : null
        if (primaryId) {
          const curId = state.accountId || defRes.accountFilterId
          state.accountId = curId === primaryId ? 'all' : primaryId
          persistPrefs()
          render()
          syncFiltersToWorker(true)
        }
        return
      }

      if (action === 'quick-4pd') {
        const gid = target.getAttribute('data-group-id')
        if (gid) {
          state.groupId = state.groupId === gid ? 'all' : gid
          persistPrefs()
          render()
          syncFiltersToWorker(true)
        }
        return
      }

      if (action === 'quick-official') {
        state.officialMedal = state.officialMedal === 'yes' ? 'all' : 'yes'
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'quick-has-lb') {
        state.hasLeaderboard = state.hasLeaderboard === 'yes' ? 'all' : 'yes'
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'quick-active') {
        state.phase = state.phase === 'active' ? 'all' : 'active'
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'clear-search') {
        state.search = ''
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'toggle-advanced') {
        if (state.activeTab === 'experiments') {
          state.expFilterOpen = !state.expFilterOpen
        } else {
          state.advancedOpen = !state.advancedOpen
          persistPrefs()
        }
        render()
        return
      }

      if (action === 'reset-filters') {
        state.sortBy = 'official-deadline'
        state.groupId = 'all'
        state.officialMedal = 'all'
        state.hasLeaderboard = 'all'
        state.phase = 'all'
        state.boardMode = 'auto'
        state.accountId = null
        state.onlyRunning = false
        state.search = ''
        persistPrefs()
        render()
        syncFiltersToWorker(true)
        return
      }

      if (action === 'toggle-opt') {
        const slug = target.getAttribute('data-slug')
        if (slug) {
          state.openOptDrawers[slug] = !state.openOptDrawers[slug]
          render()
        }
        return
      }

      if (action === 'toggle-iter') {
        const slug = target.getAttribute('data-slug')
        if (slug) {
          state.openIterDrawers[slug] = !state.openIterDrawers[slug]
          render()
        }
        return
      }

      if (action === 'iter-mode') {
        const slug = target.getAttribute('data-slug')
        const mode = target.getAttribute('data-mode')
        if (slug) {
          state.iterBestOnly[slug] = mode === 'best'
          render()
        }
        return
      }

      if (action === 'toggle-acc') {
        const slug = target.getAttribute('data-slug')
        if (slug) {
          state.openAccDrawers[slug] = !state.openAccDrawers[slug]
          render()
        }
        return
      }
    })

    root.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return
      if (ev.target && ev.target.closest && ev.target.closest('[data-open-url]')) return
      const campTarget =
        ev.target && ev.target.closest ? ev.target.closest('[data-action="toggle-campaign"]') : null
      if (campTarget) {
        const cid = campTarget.getAttribute('data-campaign-id')
        if (cid) {
          ev.preventDefault()
          state.expandedCampaignIds[cid] = !state.expandedCampaignIds[cid]
          render()
        }
        return
      }
      const expTarget =
        ev.target && ev.target.closest ? ev.target.closest('[data-action="toggle-exp"]') : null
      if (expTarget) {
        const eid = expTarget.getAttribute('data-exp-id')
        if (eid) {
          ev.preventDefault()
          state.expandedExpId = state.expandedExpId === eid ? null : eid
          render()
        }
        return
      }
      const target =
        ev.target && ev.target.closest ? ev.target.closest('[data-action="toggle-row"]') : null
      if (!target) return
      const slug = target.getAttribute('data-slug')
      if (slug) {
        ev.preventDefault()
        state.expandedSlug = state.expandedSlug === slug ? null : slug
        state.selectedOverviewSlug = state.expandedSlug
        render()
      }
    })

    root.addEventListener('change', (ev) => {
      const el = ev.target
      if (!el || !el.getAttribute) return
      const expKey = el.getAttribute('data-exp-filter')
      if (expKey) {
        const cur = normalizeExpFilters(state.expFilters)
        if (
          expKey === 'competition' ||
          expKey === 'strategyVersion' ||
          expKey === 'dockerImage' ||
          expKey === 'status' ||
          expKey === 'source' ||
          expKey === 'lifecycle' ||
          expKey === 'account'
        ) {
          cur[expKey] = el.value
          state.expFilters = normalizeExpFilters(cur)
          saveExpFilters(state.expFilters)
          render()
        }
        return
      }
      const filterKey = el.getAttribute('data-filter')
      if (!filterKey) return
      const val = el.value
      let shouldSyncFilters = false
      if (filterKey === 'sortBy' && VALID_SORTS.has(val)) {
        state.sortBy = val
      } else if (
        filterKey === 'groupId' ||
        filterKey === 'officialMedal' ||
        filterKey === 'hasLeaderboard' ||
        filterKey === 'phase' ||
        filterKey === 'boardMode' ||
        filterKey === 'accountId'
      ) {
        state[filterKey] = val
        shouldSyncFilters = true
      }
      persistPrefs()
      render()
      if (shouldSyncFilters) syncFiltersToWorker(true)
    })

    root.addEventListener('input', (ev) => {
      const el = ev.target
      if (!el || !el.getAttribute) return
      const role = el.getAttribute('data-role')
      if (role === 'search') {
        state.search = el.value || ''
        render()
        syncFiltersToWorker(false)
      } else if (role === 'exp-search') {
        state.expFilters = { ...normalizeExpFilters(state.expFilters), search: el.value || '' }
        saveExpFilters(state.expFilters)
        render()
      }
    })

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        clearWatchdog()
      } else if (state.activeTab === 'experiments') {
        void fetchExperimentsSnapshot(false)
      } else {
        void fetchSnapshot(false)
      }
    })

    if (window.orca && window.orca.plugin && typeof window.orca.plugin.on === 'function') {
      window.orca.plugin.on('kaggle.updated', (snap) => {
        if (!snap || typeof snap !== 'object') return
        state.snapshot = snap
        state.error = snap.ok ? null : snap.error
        saveCachedSnapshot(snap)
        if (document.visibilityState !== 'hidden') {
          scheduleWatchdog(snap.refreshIntervalSec)
        }
        if (!state.hasSyncedInitialFilters) {
          state.hasSyncedInitialFilters = true
          syncFiltersToWorker(true, true)
        }
        render()
      })
      window.orca.plugin.on('kaggle.experimentsUpdated', (expSnap) => {
        if (!expSnap || typeof expSnap !== 'object') return
        state.experimentsSnapshot = expSnap
        state.expError = expSnap.ok ? null : expSnap.error
        saveCachedExperimentsSnapshot(expSnap)
        render()
      })
    }

    if (window.orca && typeof window.orca.on === 'function') {
      window.orca.on('theme', () => {
        // CSS variables & html.dark/light class update automatically
      })
    }

    if (state.snapshot || state.activeTab === 'experiments') {
      render()
    }

    // Parallel mount initialization: sync filters & fetch active shard SWR snapshot
    state.hasSyncedInitialFilters = true
    const bootTasks = [pushFiltersNow(true), fetchSnapshot(false)]
    if (state.activeTab === 'experiments') {
      bootTasks.push(fetchExperimentsSnapshot(false))
    }
    void Promise.allSettled(bootTasks)
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      PREFS_STORAGE_KEY,
      ACTIVE_TAB_STORAGE_KEY,
      EXP_FILTERS_STORAGE_KEY,
      SNAPSHOT_CACHE_STORAGE_KEY,
      EXPERIMENTS_CACHE_STORAGE_KEY,
      SNAPSHOT_CACHE_MAX_CHARS,
      DEFAULT_PREFS,
      DEFAULT_EXP_FILTERS,
      STRATEGY_UNLABELED_KEY,
      DOCKER_UNRECORDED_KEY,
      SORT_OPTIONS,
      escapeHtml,
      safeHttpUrl,
      safeHttpsUrl,
      PARARSI_TREE_URL,
      PARARSI_TREE_LABEL,
      PARARSI_TREE_TOOLTIP,
      renderPararsiTreeButton,
      buildKaggleCompetitionUrl,
      shortMonthDay,
      roundBadgeLabel,
      buildRoundTooltip,
      renderRoundBadge,
      resolveFocusedDailyQuotaAccount,
      resolveCompetitionDailyQuota,
      getDailyQuotaTone,
      dailyQuotaSourceLabel,
      buildDailyQuotaTooltip,
      renderDailyQuotaBadge,
      renderDetailDailyQuotaBar,
      loadPrefs,
      savePrefs,
      loadActiveTab,
      saveActiveTab,
      normalizeExpFilters,
      loadExpFilters,
      saveExpFilters,
      loadCachedSnapshot,
      saveCachedSnapshot,
      loadCachedExperimentsSnapshot,
      saveCachedExperimentsSnapshot,
      normalizePrizeDisplay,
      pctToBarPos,
      computeBaselineOutcome,
      resolveFairRank,
      detectTieCluster,
      computePersonalMedalStatus,
      partitionCompetitionsForBoard,
      formatDockerShortTag,
      strategyVersionRank,
      resolveExplicitExpDirection,
      resolveCvComparisonKey,
      summarizeCompetitionStrategyVersions,
      groupExperimentsByVersion,
      isEmptyScoreExperiment,
      classifyExperimentCvScheme,
      groupExperimentsByCvScheme,
      filterExperiments,
      renderRankProgressSvg,
      resolveCampaignDirection,
      computeCampaignNetGain,
      formatDurationCompact,
      formatCompactTokens,
      resolveCampaignTokenSummary,
      renderCampaignSparklineSvg,
      renderLiveCampaignCard,
      renderLiveCampaignsSection,
      renderResultsLiveCampaignPill,
      renderExperimentsTab,
      computeDeadlineInfo,
      compareWithSota,
      evaluateCompetition,
      sortEvaluatedCompetitions,
      filterAndEvaluateCompetitions,
      computeKpiSummary,
      buildSotaKpiDisplay,
      computeAccountSummaries,
      buildIterationSvgChart,
      compressGpuIndices,
      compactGpuModel,
      summarizeCompetitionGpus,
      normalizeOrcaItemStatus,
      formatDockerStatusCompact,
      computeOptimizationSummary,
      buildOptimizationIndex,
      formatAccountShortName,
      formatCompactScore,
      formatCompactSignedDelta,
      competitionHasOptDrawer,
      buildFilterSyncPayload,
      applyOverviewRowSelection,
      formatCompactDeadline,
      hasNonDefaultFilterDrawerState,
      renderBoardHtml
    }
  } else if (typeof document !== 'undefined') {
    startBrowserApp()
  }
})()
