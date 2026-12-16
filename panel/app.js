;(function () {
  'use strict'

  const REQUEST_TIMEOUT_MS = 20000
  const FILTER_SYNC_DEBOUNCE_MS = 200
  const CARD_FLASH_DURATION_MS = 1600
  const PREFS_STORAGE_KEY = 'krb_ui_prefs_v4'
  const LEGACY_V3_PREFS_KEY = 'krb_ui_prefs_v3'
  const SNAPSHOT_CACHE_STORAGE_KEY = 'krb_snapshot_cache_v1'
  const SNAPSHOT_CACHE_MAX_CHARS = 280000
  const SCORE_EPS = 1e-12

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
    const total = active.rank ? active.rank.total : null
    const percent = computePercent(rank, total)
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
      total,
      percent,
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

  function renderTopbar(snap, uiState, hasFilterDot) {
    const loading = Boolean(uiState && uiState.loading)
    const advOpen = Boolean(uiState && uiState.advancedOpen)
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

    return `
      <header class="krb-topbar" data-morph-key="topbar">
        <div class="krb-brand">
          <span class="krb-brand-title">Kaggle 成绩</span>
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
            title="展开/收起搜索、账号、分组与排序筛选"
          >
            ${hasFilterDot ? '<span class="krb-filter-dot" aria-hidden="true"></span>' : ''}
            <span>筛选</span>
          </button>
          <button
            type="button"
            class="krb-icon-btn is-icon-only"
            data-action="refresh"
            title="强制刷新 SSH 只读快照 (${escapeHtml(syncClock)})"
            aria-label="刷新快照"
            ${loading ? ' disabled' : ''}
          >
            <svg class="krb-refresh-icon${loading ? ' icon-spin' : ''}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          </button>
        </div>
      </header>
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

  function renderKpiStrip(snap, kpi, activeAccountId, defaultRes, optIndex, optSummary, uiState) {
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

    const medalValHtml =
      `<span class="krb-m-num${displayMedals.gold > 0 ? ' is-gold' : ''}">${displayMedals.gold}金</span>` +
      `<span class="krb-m-num${displayMedals.silver > 0 ? ' is-silver' : ''}">${displayMedals.silver}银</span>` +
      `<span class="krb-m-num${displayMedals.bronze > 0 ? ' is-bronze' : ''}">${displayMedals.bronze}铜</span>`

    let medalSubText = ''
    if (isExplicitOtherSingle) {
      medalSubText = `账号 ${formatAccountShortName(activeAcctObj ? activeAcctObj.name : activeAccountId, 11)}`
    } else if (activeAccountId === 'all') {
      medalSubText = primary ? `全部 · 主 ${pm.gold}金${pm.silver}银${pm.bronze}铜` : '全部账号'
    } else if (activeAccountId === 'non-test') {
      medalSubText = primary ? `非测试 · 主 ${pm.gold}金${pm.silver}银${pm.bronze}铜` : '全部非测试'
    } else if (primary) {
      medalSubText = `主账号 ${formatAccountShortName(primary.name, 10)}`
    } else {
      medalSubText = `等值 ${kpi.unofficialMedals.gold}金 ${kpi.unofficialMedals.silver}银 ${kpi.unofficialMedals.bronze}铜`
    }

    const medalTitle =
      `主账号官方 ${pm.gold}金 ${pm.silver}银 ${pm.bronze}铜（等值 ${pum.gold}金 ${pum.silver}银 ${pum.bronze}铜）` +
      `｜全账号官方 ${ovm.gold}金 ${ovm.silver}银 ${ovm.bronze}铜（等值 ${ovum.gold}金 ${ovum.silver}银 ${ovum.bronze}铜）`

    const useOverallSota = activeAccountId === 'all' || activeAccountId === 'non-test'
    const sotaKpi = buildSotaKpiDisplay(kpi, { useOverallSota, isExplicitOtherSingle })
    const sotaValHtml =
      sotaKpi.totalCount > 0
        ? `<span class="${sotaKpi.beatCount > 0 ? 'is-beat' : ''}">${sotaKpi.beatCount}</span><span class="krb-kpi-slash"> / </span><span>${sotaKpi.totalCount}</span>`
        : '<span class="is-dim">0</span><span class="krb-kpi-slash"> / </span><span class="is-dim">0</span>'
    const sotaSubText = sotaKpi.subText
    const sotaTitle = sotaKpi.tooltip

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
    const computeValHtml =
      `${isComputeLive ? '<span class="krb-kpi-live-sq" aria-hidden="true"></span>' : ''}` +
      `<span class="${activeGpuCount > 0 ? 'is-live-val' : ''}">${escapeHtml(gpuStr)}</span>` +
      `<span class="krb-kpi-dot-sep">·</span>` +
      `<span class="${cloudCount > 0 ? 'is-cloud-val' : ''}">${cloudCount}单</span>`

    const dockerSubPart = rsiDockerAvailable ? `${rsiDockerCount} Docker` : 'Docker —'
    const computeSubText = `${activeTrainingCount}在训 · ${dockerSubPart}`

    const computeTooltipParts = [
      gpuOk ? `活跃 GPU: ${activeGpuCount} 卡` : `GPU 算力池降级: ${gpuPool.error || '不可用'}`,
      `24h 云端计分: ${cloudCount} 单`,
      `在训/在跑: ${activeTrainingCount}`,
      rsiDockerAvailable
        ? `RSI Docker: ${rsiDockerCount} 在跑`
        : `RSI Docker 探测异常: ${rsiDockerError || '不可用'}`
    ]
    const computeTooltip = `${computeTooltipParts.join(' · ')}（点击${computeOpen ? '收起' : '展开'}明细）`

    return `
      <section class="krb-kpi-strip" data-morph-key="kpi-grid">
        <div class="krb-kpi-cell" data-morph-key="kpi-medals" title="${escapeHtml(medalTitle)}">
          <span class="krb-kpi-label">官方奖牌</span>
          <span class="krb-kpi-val mono">${medalValHtml}</span>
          <span class="krb-kpi-sub">${escapeHtml(medalSubText)}</span>
        </div>
        <div class="krb-kpi-cell" data-morph-key="kpi-sota" title="${escapeHtml(sotaTitle)}">
          <span class="krb-kpi-label">超 OpenSOTA</span>
          <span class="krb-kpi-val mono">${sotaValHtml}</span>
          <span class="krb-kpi-sub mono">${escapeHtml(sotaSubText)}</span>
        </div>
        <button
          type="button"
          class="krb-kpi-cell is-interactive${computeOpen ? ' is-open' : ''}${isComputeLive ? ' is-live' : ''}"
          data-morph-key="kpi-compute"
          data-action="toggle-compute-drawer"
          aria-expanded="${computeOpen ? 'true' : 'false'}"
          title="${escapeHtml(computeTooltip)}"
        >
          <span class="krb-kpi-label"><span>算力 · 计分</span><span class="krb-kpi-caret" aria-hidden="true">${computeOpen ? '▴' : '▾'}</span></span>
          <span class="krb-kpi-val mono">${computeValHtml}</span>
          <span class="krb-kpi-sub mono">${escapeHtml(computeSubText)}</span>
        </button>
      </section>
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

  function buildFilterSyncPayload(uiState) {
    return {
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

  function renderExpandedDetail(item, idx, uiState, activeAccountId, primaryAccountObj, accounts) {
    const quotaFocus = resolveFocusedDailyQuotaAccount(activeAccountId, accounts, primaryAccountObj)
    const {
      comp,
      activeBoard,
      deadlineInfo,
      bestAccount,
      participatingAccounts,
      medalGap,
      optimization
    } = item
    const primaryAccountId = primaryAccountObj ? primaryAccountObj.id : null
    const slug = comp.slug
    const compUrl = safeHttpUrl(comp.url)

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
        ${renderDetailDailyQuotaBar(comp, quotaFocus.accountId, quotaFocus.accountName)}
        ${renderCardOptStrip(optimization)}
        ${renderComparisonMatrix(item, activeAccountId, primaryAccountObj)}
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
          ${
            compUrl
              ? `<button type="button" class="krb-detail-ext" data-open-url="${escapeHtml(compUrl)}">Kaggle ↗</button>`
              : ''
          }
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
      deadlineInfo,
      bestAccount,
      primaryAccount,
      overallBestAccount,
      overallBestTiedNames,
      sotaComparison,
      primarySotaComparison,
      optimization
    } = item
    const slug = comp.slug
    const isExpanded =
      (uiState && uiState.expandedSlug === slug) ||
      Boolean(uiState && uiState.expandedSlugs && uiState.expandedSlugs[slug])
    const isFlashing = Boolean(uiState && uiState.flashSlug === slug)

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

    let scoreHtml = ''
    if (comp.hasLeaderboard === false) {
      scoreHtml = '<span class="krb-row-score is-muted">无 LB</span>'
    } else if (focusAcc && focusAcc.bestScore !== null) {
      const medalTier = focusAcc.medal || focusAcc.unofficialMedal || null
      const medalTitle = focusAcc.medal
        ? `官方${MEDAL_LABEL[focusAcc.medal]}`
        : focusAcc.unofficialMedal
          ? `等值${MEDAL_LABEL[focusAcc.unofficialMedal]}`
          : ''
      const medalDotHtml = medalTier
        ? `<span class="krb-medal-dot is-${medalTier}${!focusAcc.medal ? ' is-unofficial' : ''}" title="${escapeHtml(medalTitle)}" aria-label="${escapeHtml(medalTitle)}"></span>`
        : ''
      const rankHtml =
        focusAcc.rank !== null
          ? `<span class="krb-row-rank">#${escapeHtml(formatInt(focusAcc.rank))}</span>`
          : ''
      scoreHtml =
        `<span class="krb-row-score">${escapeHtml(formatCompactScore(focusAcc.bestScore))}</span>` +
        medalDotHtml +
        rankHtml
    } else {
      scoreHtml = '<span class="krb-row-score is-muted">未交</span>'
    }

    const metaNodes = []
    if (comp.awardsMedals === true) {
      metaNodes.push('<span class="krb-meta-item" title="官方奖牌赛">官</span>')
    }

    const dl = formatCompactDeadline(deadlineInfo)
    metaNodes.push(
      `<span class="krb-meta-item${dl.cls ? ` ${dl.cls}` : ''}" title="${escapeHtml(comp.deadline || deadlineInfo.label)}">${escapeHtml(dl.text)}</span>`
    )
    const roundBadgeHtml = renderRoundBadge(comp, 'row')
    if (roundBadgeHtml) metaNodes.push(roundBadgeHtml)

    if (focusSota && focusSota.status !== 'none') {
      if (focusSota.status === 'beat' && focusSota.advantageDelta !== null) {
        metaNodes.push(
          `<span class="krb-meta-item is-beat mono" title="${escapeHtml(`超 OpenSOTA (${formatScore(focusSota.sotaScore)}) · 原始差值 ${focusSota.deltaText}`)}">OS ${escapeHtml(formatCompactSignedDelta(focusSota.advantageDelta))}</span>`
        )
      } else if (focusSota.status === 'behind' && focusSota.advantageDelta !== null) {
        metaNodes.push(
          `<span class="krb-meta-item is-behind mono" title="${escapeHtml(`差 OpenSOTA (${formatScore(focusSota.sotaScore)}) · 原始差值 ${focusSota.deltaText}`)}">OS ${escapeHtml(formatCompactSignedDelta(focusSota.advantageDelta))}</span>`
        )
      } else if (focusSota.status === 'tied') {
        metaNodes.push(
          `<span class="krb-meta-item is-tied mono" title="${escapeHtml(`平 OpenSOTA (${formatScore(focusSota.sotaScore)})`)}">OS =0</span>`
        )
      } else if (focusSota.sotaScore !== null) {
        metaNodes.push(
          `<span class="krb-meta-item mono" title="${escapeHtml(`OpenSOTA 基准 ${formatScore(focusSota.sotaScore)}`)}">OS ${escapeHtml(formatCompactScore(focusSota.sotaScore))}</span>`
        )
      }
    }

    const overallDiffersFromFocus = Boolean(
      overallBestAccount &&
        overallBestAccount.bestScore !== null &&
        (!focusAcc ||
          focusAcc.bestScore === null ||
          (overallBestAccount.accountId !== focusAcc.accountId &&
            !overallBestTiedNames.includes(focusAcc.accountName) &&
            (Math.abs(overallBestAccount.bestScore - focusAcc.bestScore) > SCORE_EPS ||
              (overallBestAccount.rank !== null &&
                focusAcc.rank !== null &&
                overallBestAccount.rank !== focusAcc.rank))))
    )
    if (overallDiffersFromFocus) {
      metaNodes.push(
        `<span class="krb-meta-item krb-meta-peer mono" title="${escapeHtml(`全账号最好 (${overallBestAccount.accountName}): ${formatScore(overallBestAccount.bestScore)}`)}">全 ${escapeHtml(formatCompactScore(overallBestAccount.bestScore))}</span>`
      )
    }

    const metaHtml = metaNodes.join('<span class="krb-meta-sep" aria-hidden="true">·</span>')
    const quotaBadgeHtml = renderDailyQuotaBadge(comp, quotaFocus.accountId, quotaFocus.accountName, 'row')
    const signalsHtml = renderRowSignals(optimization, quotaBadgeHtml)
    const wash = computeRowProgressWash(focusAcc, overallBestAccount)

    return `
      <article
        class="krb-acc-item${isExpanded ? ' is-expanded' : ''}${isFlashing ? ' krb-card-flash' : ''}"
        data-morph-key="comp:${escapeHtml(slug)}"
        data-comp-slug="${escapeHtml(slug)}"
      >
        <div
          class="krb-row${wash.cls}${isExpanded ? ' is-expanded' : ''}"
          role="button"
          tabindex="0"
          data-action="toggle-row"
          data-slug="${escapeHtml(slug)}"
          aria-expanded="${isExpanded ? 'true' : 'false'}"
        >
          <div class="krb-row-l1">
            <span class="krb-row-title" title="${escapeHtml(comp.title)}">${escapeHtml(comp.title)}</span>
            <span class="krb-row-score-group mono">${scoreHtml}</span>
          </div>
          <div class="krb-row-l2">
            <span class="krb-row-meta">${metaHtml}</span>
            ${signalsHtml}
          </div>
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

  function renderBoardHtml(snap, uiState, nowMs) {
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
    const optSummary = computeOptimizationSummary(snap && snap.optimization)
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
    let activeScopeCount = 0
    let runningScopeCount = 0
    for (const ev of allBaseEvaluated) {
      if (ev.comp.status === 'active') activeScopeCount += 1
      if (ev.optimization && ev.optimization.isRunning) runningScopeCount += 1
    }
    const scopeCounts = {
      active: activeScopeCount,
      running: runningScopeCount,
      all: allBaseEvaluated.length
    }

    const evaluated =
      filters.phase === 'all' && !filters.onlyRunning
        ? allBaseEvaluated
        : filterAndEvaluateCompetitions(comps, filters, nowMs, snap && snap.optimization, primaryId)

    const kpi = computeKpiSummary(evaluated, comps.length)
    const accountRows = uiState.advancedOpen
      ? computeAccountSummaries(comps, accounts, filters)
      : []

    const hasFilterDot = hasNonDefaultFilterDrawerState(uiState, defaultRes, activeAccountId)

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

    const listHtml =
      evaluated.length > 0
        ? evaluated
            .map((item, idx) =>
              renderAccordionItem(item, idx, uiState, activeAccountId, primaryAccountObj, accounts)
            )
            .join('')
        : `
          <div class="krb-empty" data-morph-key="empty-state">
            <div>当前筛选条件下暂无匹配的比赛</div>
            <button type="button" class="krb-mini-btn" data-action="reset-filters">重置全部筛选</button>
          </div>
        `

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

    return `
      ${renderTopbar(snap, uiState, hasFilterDot)}
      ${renderFilterDrawer(snap, uiState, activeAccountId, defaultRes, accountRows)}
      ${renderKpiStrip(snap, kpi, activeAccountId, defaultRes, optIndex, optSummary, uiState)}
      ${renderComputeDrawer(snap, optIndex, optSummary, uiState)}
      ${renderScopeBar(uiState, scopeCounts)}
      ${bannerHtml}
      <main class="krb-list" data-morph-key="comp-list">${listHtml}</main>
      ${unboundHtml}
      <footer class="krb-footer" data-morph-key="footer">
        <span>只读 SSH SQLite · ${escapeHtml(snap.durationMs != null ? `${snap.durationMs}ms` : '缓存')}</span>
        <span class="mono">Kaggle Board v0.8.4</span>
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
    const state = {
      snapshot: initialSnapshot,
      loading: false,
      error: null,
      ...initialPrefs,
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
      const payload = buildFilterSyncPayload(state)
      const json = JSON.stringify(payload)
      if (!force && json === state.lastSyncedFilterJson) return Promise.resolve()
      state.lastSyncedFilterJson = json
      return window.orca.plugin
        .request('kaggle.setFilters', payload, { timeoutMs: 5000 })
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
      btn.disabled = Boolean(state.loading)
      const icon = btn.querySelector('.krb-refresh-icon')
      if (icon) icon.classList.toggle('icon-spin', Boolean(state.loading))
    }

    function render() {
      if (!state.snapshot) {
        if (state.error) {
          morphHtml(
            root,
            `
            <div class="krb-boot" data-morph-key="boot-error">
              <div class="krb-boot-title text-behind">Kaggle 只读看板连接失败</div>
              <div class="krb-boot-sub">${escapeHtml(state.error)}</div>
              <button type="button" class="krb-icon-btn is-accent" data-action="refresh">重试连接</button>
            </div>
            `
          )
        }
        syncLoadingUi()
        return
      }
      morphHtml(root, renderBoardHtml(state.snapshot, state, Date.now()))
      syncLoadingUi()
    }

    function openExternalUrl(url) {
      const safe = safeHttpUrl(url)
      if (!safe) return
      if (window.orca && typeof window.orca.openUrl === 'function') {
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
          void fetchSnapshot(false)
        }
      }, ms)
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
        // Never let nested links (e.g. the Round/清榜 badge inside an accordion row) toggle the row.
        ev.preventDefault()
        ev.stopPropagation()
        openExternalUrl(openUrl)
        return
      }

      const action = target.getAttribute('data-action')
      if (!action) return

      if (action === 'refresh') {
        void fetchSnapshot(true)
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
        state.advancedOpen = !state.advancedOpen
        persistPrefs()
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
      if (el.getAttribute('data-role') === 'search') {
        state.search = el.value || ''
        render()
        syncFiltersToWorker(false)
      }
    })

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        clearWatchdog()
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
    }

    if (window.orca && typeof window.orca.on === 'function') {
      window.orca.on('theme', () => {
        // CSS variables & html.dark/light class update automatically
      })
    }

    if (state.snapshot) {
      render()
    }

    // Parallel mount initialization: sync filters & fetch SWR snapshot concurrently
    state.hasSyncedInitialFilters = true
    void Promise.allSettled([pushFiltersNow(true), fetchSnapshot(false)])
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      PREFS_STORAGE_KEY,
      SNAPSHOT_CACHE_STORAGE_KEY,
      SNAPSHOT_CACHE_MAX_CHARS,
      DEFAULT_PREFS,
      SORT_OPTIONS,
      escapeHtml,
      safeHttpUrl,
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
      loadCachedSnapshot,
      saveCachedSnapshot,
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
