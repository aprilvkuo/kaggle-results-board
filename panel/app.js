;(function () {
  'use strict'

  const REQUEST_TIMEOUT_MS = 20000
  const FILTER_SYNC_DEBOUNCE_MS = 200
  const CARD_FLASH_DURATION_MS = 1600
  const PREFS_STORAGE_KEY = 'krb_ui_prefs_v4'
  const LEGACY_V3_PREFS_KEY = 'krb_ui_prefs_v3'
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

  function renderTopbar(snap, loading) {
    const via = snap && snap.connectedVia ? snap.connectedVia : 'SSH'
    let pillClass = 'is-ok'
    let pillText = `SSH · ${via}`
    if (!snap) {
      pillClass = ''
      pillText = '连接中'
    } else if (snap.stale) {
      pillClass = 'is-stale'
      pillText = `缓存 · ${via}`
    } else if (!snap.ok) {
      pillClass = 'is-err'
      pillText = '连接异常'
    }

    const syncClock = snap ? formatClockTime(snap.collectedAt) : '--:--'
    const dashUrl = snap ? safeHttpUrl(snap.dashboardUrl) : null
    const dashHost = dashUrl ? dashUrl.replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : 'Web'

    return `
      <header class="krb-topbar" data-morph-key="topbar">
        <div class="krb-brand">
          <span class="krb-brand-icon" aria-hidden="true">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
          </span>
          <span class="krb-brand-title">Kaggle 成绩</span>
          <span class="krb-status-pill ${pillClass}" title="${escapeHtml(snap && snap.dbLastRefreshAt ? `DB 刷新: ${snap.dbLastRefreshAt}` : pillText)}">
            <span class="krb-dot"></span>
            <span>${escapeHtml(pillText)}</span>
          </span>
        </div>
        <div class="krb-top-actions">
          <span class="krb-sync-time mono" title="最近同步时间">${escapeHtml(syncClock)}</span>
          <button class="krb-icon-btn is-icon-only" data-action="refresh" title="强制刷新 SSH 只读快照"${loading ? ' disabled' : ''}>
            <svg class="krb-refresh-icon${loading ? ' icon-spin' : ''}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          </button>
          ${
            dashUrl
              ? `<button class="krb-icon-btn krb-top-web-btn" data-open-url="${escapeHtml(dashUrl)}" title="打开网页看板 ${escapeHtml(dashUrl)}">${escapeHtml(dashHost)} ↗</button>`
              : ''
          }
        </div>
      </header>
    `
  }

  function renderFocusBar(snap, activeAccountId, defaultRes, matchedCount) {
    const totalComps = (snap && snap.competitions && snap.competitions.length) || 0
    const primary = defaultRes.primaryAccount
    const accounts = (snap && snap.accounts) || []

    let scopePrefix = '当前视角'
    let scopeName = '全部账号'
    let toggleActionLabel = primary ? `回到主账号` : '仅看非测试'
    let toggleTargetId = primary ? primary.id : 'non-test'

    if (activeAccountId === 'all') {
      scopePrefix = '全部账号'
      scopeName = `${accounts.length} 个账号`
      toggleActionLabel = primary ? `仅看 ${primary.name}` : '非测试账号'
      toggleTargetId = primary ? primary.id : 'non-test'
    } else if (activeAccountId === 'non-test') {
      scopePrefix = '非测试账号'
      scopeName = `${accounts.filter((a) => !a.isTest).length} 个账号`
      toggleActionLabel = '切换全部账号'
      toggleTargetId = 'all'
    } else {
      const acc = accounts.find((a) => a.id === activeAccountId)
      const isPrimary = primary && primary.id === activeAccountId
      scopePrefix = isPrimary ? '主账号' : '单账号'
      scopeName = acc ? acc.name : activeAccountId
      toggleActionLabel = '切换全部账号'
      toggleTargetId = 'all'
    }

    return `
      <section class="krb-focus-bar" data-morph-key="focus-bar">
        <div class="krb-focus-left">
          <span class="krb-focus-tag">
            <span>${escapeHtml(scopePrefix)}</span>
            <span class="krb-focus-acct" title="${escapeHtml(scopeName)}">${escapeHtml(scopeName)}</span>
          </span>
          <span class="krb-focus-meta num">命中 ${matchedCount} / ${totalComps} 场</span>
        </div>
        <button class="krb-icon-btn" data-action="set-account" data-account-id="${escapeHtml(toggleTargetId)}">${escapeHtml(toggleActionLabel)}</button>
      </section>
    `
  }

  function renderKpis(kpi, activeAccountId, defaultRes) {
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
    const medalsSame =
      pm.gold === ovm.gold && pm.silver === ovm.silver && pm.bronze === ovm.bronze

    let medalMainHtml = ''
    let medalSubHtml = ''
    const medalTitle = `主账号官方 🥇${pm.gold} 🥈${pm.silver} 🥉${pm.bronze}（等值 🥇${pum.gold} 🥈${pum.silver} 🥉${pum.bronze}）｜全账号最佳官方 🥇${ovm.gold} 🥈${ovm.silver} 🥉${ovm.bronze}（等值 🥇${ovum.gold} 🥈${ovum.silver} 🥉${ovum.bronze}）`

    if (isExplicitOtherSingle) {
      medalMainHtml = `<span class="krb-kpi-tag is-pri">选</span>🥇${om.gold} 🥈${om.silver} 🥉${om.bronze}`
      medalSubHtml = `主 🥇${pm.gold}🥈${pm.silver}🥉${pm.bronze} · 全 🥇${ovm.gold}🥈${ovm.silver}🥉${ovm.bronze}`
    } else if (primary) {
      medalMainHtml = `<span class="krb-kpi-tag is-pri">主</span>🥇${pm.gold} 🥈${pm.silver} 🥉${pm.bronze}`
      medalSubHtml =
        medalsSame && activeAccountId === primary.id
          ? `<span class="krb-kpi-tag is-all">全</span>🥇${ovm.gold} 🥈${ovm.silver} 🥉${ovm.bronze} · 同主`
          : `<span class="krb-kpi-tag is-all">全</span>🥇${ovm.gold} 🥈${ovm.silver} 🥉${ovm.bronze}`
    } else {
      medalMainHtml = `🥇${om.gold} 🥈${om.silver} 🥉${om.bronze}`
      medalSubHtml = `等值 🥇${kpi.unofficialMedals.gold} 🥈${kpi.unofficialMedals.silver} 🥉${kpi.unofficialMedals.bronze}`
    }

    const pWith = typeof kpi.primaryWithSota === 'number' ? kpi.primaryWithSota : kpi.withSota
    const pBeat = typeof kpi.primarySurpassedSota === 'number' ? kpi.primarySurpassedSota : kpi.surpassedSota
    const oWith = typeof kpi.overallWithSota === 'number' ? kpi.overallWithSota : kpi.withSota
    const oBeat = typeof kpi.overallSurpassedSota === 'number' ? kpi.overallSurpassedSota : kpi.surpassedSota
    let sotaSub = '暂无 SOTA 对照'
    if (primary && (pWith > 0 || oWith > 0)) {
      sotaSub = `超SOTA 主${pBeat}/${pWith} · 全${oBeat}/${oWith}`
    } else if (kpi.withSota > 0) {
      sotaSub = `超 SOTA ${kpi.surpassedSota}/${kpi.withSota}`
    }
    const sotaClass =
      pBeat > 0 || oBeat > 0 || kpi.surpassedSota > 0
        ? 'krb-kpi-sub is-beat num'
        : 'krb-kpi-sub num'

    return `
      <section class="krb-kpi-grid" data-morph-key="kpi-grid">
        <div class="krb-kpi-card" data-morph-key="kpi-medals" title="${escapeHtml(medalTitle)}">
          <span class="krb-kpi-label">官方奖牌</span>
          <span class="krb-kpi-val is-medal-row num">${medalMainHtml}</span>
          <span class="krb-kpi-sub is-medal-sub num">${medalSubHtml}</span>
        </div>
        <div class="krb-kpi-card" data-morph-key="kpi-top" title="${escapeHtml(`Top1%:${kpi.top1} Top5%:${kpi.top5} Top10%:${kpi.top10}｜${sotaSub}`)}">
          <span class="krb-kpi-label">Top &amp; SOTA</span>
          <span class="krb-kpi-top-row num"><span>1%:${kpi.top1}</span><span>5%:${kpi.top5}</span><span>10%:${kpi.top10}</span></span>
          <span class="${sotaClass}">${escapeHtml(sotaSub)}</span>
        </div>
        <div class="krb-kpi-card" data-morph-key="kpi-phase">
          <span class="krb-kpi-label">赛程命中</span>
          <span class="krb-kpi-val num">${kpi.matchedCompetitions} 场</span>
          <span class="krb-kpi-sub num">进行中 ${kpi.activeCount} · 结束 ${kpi.closedCount}</span>
        </div>
      </section>
    `
  }

  function renderOptSummaryBar(snap, optIndex, optSummary, uiState) {
    const opt = snap && snap.optimization
    if (!opt || !opt.enabled) return ''

    const gpuPool = opt.gpuPool
    const unmatched = (gpuPool && Array.isArray(gpuPool.unmatchedLeases) && gpuPool.unmatchedLeases) || []
    const matched = (gpuPool && Array.isArray(gpuPool.leases) && gpuPool.leases) || []
    const allLeases = [...matched, ...unmatched]
    const summary = optSummary || computeOptimizationSummary(opt)

    let trainingComps = 0
    let waitingOnlyComps = 0
    for (const view of optIndex.values()) {
      if (view.hasActiveGpu) trainingComps += 1
      else if (view.hasActiveItem && !view.hasRunningItem) waitingOnlyComps += 1
    }

    const activeGpuCount = allLeases.length
    const dockerContainers = getOptimizationRsiDockerContainers(opt)
    const rsiDockerCount = summary.rsiDockerCount || dockerContainers.length
    const rsiDockerAvailable = Boolean(summary.rsiDockerAvailable)
    const rsiDockerError = getOptimizationRsiDockerError(opt)
    const hasRunningTasks = summary.runningTaskCount > 0 || summary.activeWorkerCount > 0
    const hasCloudScoring = summary.cloudScoringCount > 0
    const isLive = activeGpuCount > 0 || rsiDockerCount > 0 || hasRunningTasks || hasCloudScoring

    let summaryLineHtml = ''
    if (gpuPool && gpuPool.ok) {
      const sampleClock = formatClockTime(gpuPool.sampledAt || opt.sampledAt || snap.collectedAt)
      const agg = summarizeCompetitionGpus(allLeases)
      const parts = []
      if (agg) {
        parts.push(`我方算力 ${agg.modelSummary}`)
      } else if (isLive) {
        parts.push('GPU 0卡')
      } else {
        parts.push('我方算力 0 GPU')
      }
      if (hasRunningTasks) {
        const wSuffix = summary.activeWorkerCount > 0 ? ` (${summary.activeWorkerCount}W)` : ''
        parts.push(`任务 ${summary.runningTaskCount} 在跑${wSuffix}`)
      } else if (trainingComps > 0) {
        parts.push(`${trainingComps} 场在训`)
      }
      if (summary.needsYouTaskCount > 0) {
        parts.push(`⚠ ${summary.needsYouTaskCount} 待拍`)
      }
      if (hasCloudScoring) {
        parts.push(`云端 ${summary.cloudScoringCount} 单`)
      }
      if (waitingOnlyComps > 0) {
        parts.push(`${waitingOnlyComps} 等待`)
      }
      if (!isLive && waitingOnlyComps === 0) {
        parts.push('暂无在跑实验')
      }
      const barText = parts.join(' · ')
      summaryLineHtml = `
        <div class="krb-opt-bar${isLive ? ' is-live' : ''}" data-morph-key="opt-summary" title="${escapeHtml(barText)}">
          <div class="krb-opt-bar-main">
            <span class="krb-opt-dot${isLive ? ' is-live' : ''}"></span>
            <span class="krb-opt-bar-text num">${escapeHtml(barText)}</span>
          </div>
          <span class="krb-opt-clock mono">采样 ${escapeHtml(sampleClock)}</span>
        </div>
      `
    } else if (gpuPool && !gpuPool.ok) {
      const extraParts = []
      if (hasRunningTasks) {
        extraParts.push(
          `任务 ${summary.runningTaskCount} 在跑${summary.activeWorkerCount > 0 ? `(${summary.activeWorkerCount}W)` : ''}`
        )
      }
      if (hasCloudScoring) extraParts.push(`云端 ${summary.cloudScoringCount} 单`)
      if (waitingOnlyComps > 0) extraParts.push(`${waitingOnlyComps} 等待`)
      const extraText = extraParts.length > 0 ? ` · ${extraParts.join(' · ')}` : ''
      summaryLineHtml = `
        <div class="krb-opt-bar is-degraded" data-morph-key="opt-summary" title="${escapeHtml(gpuPool.error || 'gpu-pool 采集失败')}">
          <div class="krb-opt-bar-main">
            <span class="krb-opt-bar-text">⚠ 算力池暂不可用${escapeHtml(extraText)}</span>
          </div>
          <span class="krb-opt-clock">${escapeHtml((gpuPool.error || '降级').slice(0, 22))}</span>
        </div>
      `
    } else if (isLive || waitingOnlyComps > 0) {
      const parts = []
      if (hasRunningTasks) {
        const wSuffix = summary.activeWorkerCount > 0 ? ` (${summary.activeWorkerCount}W)` : ''
        parts.push(`任务 ${summary.runningTaskCount} 在跑${wSuffix}`)
      }
      if (hasCloudScoring) parts.push(`云端 ${summary.cloudScoringCount} 单`)
      if (waitingOnlyComps > 0) parts.push(`${waitingOnlyComps} 场等待`)
      summaryLineHtml = `
        <div class="krb-opt-bar${isLive ? ' is-live' : ''}" data-morph-key="opt-summary">
          <div class="krb-opt-bar-main">
            <span class="krb-opt-dot${isLive ? ' is-live' : ''}"></span>
            <span class="krb-opt-bar-text num">${escapeHtml(parts.join(' · '))}</span>
          </div>
        </div>
      `
    }

    let unmatchedHtml = ''
    if (unmatched.length > 0) {
      const isOpen = Boolean(uiState.unmatchedOpen)
      const rowsHtml = isOpen
        ? unmatched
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
        : ''

      unmatchedHtml = `
        <div class="krb-unmatched-box" data-morph-key="opt-unmatched">
          <button class="krb-unmatched-toggle" data-action="toggle-unmatched">
            <span>⚠ 未归属活跃租约 (${unmatched.length} 张卡)</span>
            <span class="krb-unmatched-caret">${isOpen ? '收起 ▴' : '展开 ▾'}</span>
          </button>
          ${
            isOpen
              ? `
                <table class="krb-table krb-gpu-table">
                  <thead>
                    <tr><th>机卡</th><th>任务名</th><th>Util</th><th>显存</th><th>TTL</th></tr>
                  </thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              `
              : ''
          }
        </div>
      `
    }

    const compTitleBySlug = new Map()
    for (const c of (snap && snap.competitions) || []) {
      if (c && c.slug) compTitleBySlug.set(c.slug, c.title || c.slug)
    }

    const dockerOpen = Boolean(uiState && uiState.rsiDockerOpen)
    let dockerPillHtml = ''
    let dockerHintHtml = ''
    if (rsiDockerCount > 0) {
      const boundComps = new Set()
      let unboundDocker = 0
      for (const c of dockerContainers) {
        if (c && c.competition) boundComps.add(c.competition)
        else unboundDocker += 1
      }
      const hintParts = []
      if (boundComps.size > 0) hintParts.push(`${boundComps.size} 赛题`)
      if (unboundDocker > 0) hintParts.push(`${unboundDocker} 未归属`)
      dockerPillHtml = `
        <button
          type="button"
          class="krb-docker-pill is-live${dockerOpen ? ' is-open' : ''}"
          data-action="toggle-rsi-docker"
          aria-expanded="${dockerOpen ? 'true' : 'false'}"
          title="点击${dockerOpen ? '收起' : '展开'}实时在跑 RSI Docker 容器明细"
        >
          <span class="krb-opt-dot is-live"></span>
          <span class="num">RSI Docker: ${rsiDockerCount} 在跑</span>
          <span class="krb-docker-caret">${dockerOpen ? '▴' : '▾'}</span>
        </button>
      `
      dockerHintHtml = `<span class="krb-docker-sub-hint num">${escapeHtml(hintParts.join(' · ') || '点击查看明细')}</span>`
    } else if (rsiDockerAvailable) {
      dockerPillHtml = `
        <span class="krb-docker-pill is-zero" title="docker ps 实时探测正常，当前 0 个 rsi-auto 容器在跑">
          <span class="krb-opt-dot"></span>
          <span class="num">RSI Docker: 0</span>
        </span>
      `
      dockerHintHtml = `<span class="krb-docker-sub-hint">实时探测正常</span>`
    } else {
      dockerPillHtml = `
        <span class="krb-docker-pill is-degraded" title="${escapeHtml(rsiDockerError || 'docker ps 探测暂不可用')}">
          <span>RSI Docker: —</span>
        </span>
      `
      dockerHintHtml = `<span class="krb-docker-sub-hint">${escapeHtml(clipCompactText(rsiDockerError || 'docker ps 暂不可用', 26))}</span>`
    }

    let dockerDrawerHtml = ''
    if (dockerOpen && dockerContainers.length > 0) {
      const rowsHtml = dockerContainers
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
          const compHtml = compSlug && knownTitle
            ? `<button type="button" class="krb-docker-comp-link" data-action="focus-comp" data-slug="${escapeHtml(compSlug)}" title="${escapeHtml(`定位并展开 ${knownTitle}`)}">↗ ${escapeHtml(clipCompactText(knownTitle, 26))}</button>`
            : compSlug
              ? `<span class="krb-docker-comp-muted" title="${escapeHtml(compSlug)}">${escapeHtml(clipCompactText(compSlug, 24))}</span>`
              : `<span class="krb-docker-comp-muted">未归属赛题</span>`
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
        .join('')
      dockerDrawerHtml = `<div class="krb-docker-drawer" data-morph-key="opt-rsi-docker-list">${rowsHtml}</div>`
    }

    const dockerBarHtml = `
      <div class="krb-docker-bar${rsiDockerCount > 0 ? ' is-live' : rsiDockerAvailable ? '' : ' is-degraded'}" data-morph-key="opt-rsi-docker">
        <div class="krb-docker-bar-head">
          ${dockerPillHtml}
          ${dockerHintHtml}
        </div>
        ${dockerDrawerHtml}
      </div>
    `

    return `${summaryLineHtml}${dockerBarHtml}${unmatchedHtml}`
  }

  function renderToolbar(snap, uiState, activeAccountId, defaultRes, accountRows, runningCount) {
    const groups = (snap && snap.groups) || []
    const accounts = (snap && snap.accounts) || []
    const grp4pd = detect4pdGroup(groups)
    const primary = defaultRes.primaryAccount

    const isPrimaryActive = primary && activeAccountId === primary.id
    const is4pdActive = grp4pd && uiState.groupId === grp4pd.id
    const isOfficialActive = uiState.officialMedal === 'yes'
    const isHasLbActive = uiState.hasLeaderboard === 'yes'
    const isActivePhase = uiState.phase === 'active'
    const isRunningOnly = Boolean(uiState.onlyRunning)
    const optEnabled = Boolean(snap && snap.optimization && snap.optimization.enabled)

    const hasAdvancedFilter =
      uiState.groupId !== 'all' ||
      uiState.officialMedal !== 'all' ||
      uiState.hasLeaderboard !== 'all' ||
      uiState.phase !== 'all' ||
      uiState.boardMode !== 'auto'

    const sortOptionsHtml = SORT_OPTIONS.map(
      (opt) =>
        `<option value="${opt.value}"${uiState.sortBy === opt.value ? ' selected' : ''}>${escapeHtml(opt.label)}</option>`
    ).join('')

    const advOpen = Boolean(uiState.advancedOpen)

    let advHtml = ''
    if (advOpen) {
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

      const acctRowsHtml = accountRows
        .map((row) => {
          const selected = activeAccountId === row.accountId
          const om = row.officialMedals
          const bestStr = row.bestPercent !== null ? `T${formatPercent(row.bestPercent)}` : '—'
          return `
            <button class="krb-acct-row${selected ? ' is-selected' : ''}" data-action="set-account" data-account-id="${escapeHtml(row.accountId)}" data-morph-key="acct-row:${escapeHtml(row.accountId)}">
              <span class="krb-acct-name">
                <span class="truncate">${escapeHtml(row.accountName)}</span>
                ${primary && primary.id === row.accountId ? '<span class="krb-badge is-official">主</span>' : ''}
                ${row.isTest ? '<span class="krb-badge">测</span>' : ''}
              </span>
              <span class="krb-acct-stat num">🥇${om.gold} 🥈${om.silver} 🥉${om.bronze}</span>
              <span class="krb-acct-stat num">T10:${row.top10} · 佳${escapeHtml(bestStr)}</span>
              <span class="krb-acct-stat num">${row.participated}场</span>
            </button>
          `
        })
        .join('')

      advHtml = `
        <div class="krb-adv-panel" data-morph-key="adv-panel">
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
            <button class="krb-mini-btn" data-action="reset-filters">重置默认</button>
          </div>
          <div class="krb-acct-list">${acctRowsHtml}</div>
        </div>
      `
    }

    return `
      <section class="krb-toolbar" data-morph-key="toolbar">
        <div class="krb-chip-row">
          <button class="krb-chip${isRunningOnly ? ' is-active is-running' : ''}" data-action="quick-running" title="仅显示有我方活跃 GPU 租约、在跑 RSI Docker、活跃 Orca 优化 Item 或云端计分的赛题">仅看在跑${optEnabled && runningCount > 0 ? ` (${runningCount})` : ''}</button>
          ${
            primary
              ? `<button class="krb-chip${isPrimaryActive ? ' is-active' : ''}" data-action="quick-primary">仅主账号</button>`
              : ''
          }
          ${
            grp4pd
              ? `<button class="krb-chip${is4pdActive ? ' is-active' : ''}" data-action="quick-4pd" data-group-id="${escapeHtml(grp4pd.id)}">4PD</button>`
              : ''
          }
          <button class="krb-chip${isOfficialActive ? ' is-active' : ''}" data-action="quick-official">官方有牌</button>
          <button class="krb-chip${isHasLbActive ? ' is-active' : ''}" data-action="quick-has-lb">仅有LB</button>
          <button class="krb-chip${isActivePhase ? ' is-active' : ''}" data-action="quick-active">进行中</button>
        </div>
        <div class="krb-control-row">
          <div class="krb-search-wrap">
            <input
              type="text"
              class="krb-search-input"
              data-role="search"
              placeholder="搜比赛 / metric / 账号…"
              value="${escapeHtml(uiState.search || '')}"
            />
            ${uiState.search ? '<button class="krb-search-clear" data-action="clear-search" title="清空搜索">×</button>' : ''}
          </div>
          <select class="krb-select" data-filter="sortBy" title="排序方式">${sortOptionsHtml}</select>
          <button class="krb-adv-toggle${advOpen ? ' is-open' : ''}" data-action="toggle-advanced">
            ${hasAdvancedFilter ? '<span class="krb-adv-dot"></span>' : ''}
            <span>筛选/账号(${accounts.length})</span>
          </button>
        </div>
        ${advHtml}
      </section>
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
        cls: deadlineInfo.urgency === 'urgent' ? 'is-urgent' : deadlineInfo.urgency === 'soon' ? 'is-soon' : ''
      }
    }
    return { text: deadlineInfo.label || '待定', cls: '' }
  }

  function renderOverviewDeltaSpan(cmp) {
    if (!cmp || cmp.status === 'none' || cmp.status === 'unranked') return ''
    if (cmp.status === 'beat') {
      return `<span class="krb-ov-d is-beat mono" title="领先 OpenSOTA (${escapeHtml(formatScore(cmp.sotaScore))}): ${escapeHtml(cmp.deltaText)}">▲${escapeHtml(formatCompactSignedDelta(cmp.delta))}</span>`
    }
    if (cmp.status === 'behind') {
      return `<span class="krb-ov-d is-behind mono" title="落后 OpenSOTA (${escapeHtml(formatScore(cmp.sotaScore))}): ${escapeHtml(cmp.deltaText)}">▼${escapeHtml(formatCompactSignedDelta(cmp.delta))}</span>`
    }
    if (cmp.status === 'tied') {
      return `<span class="krb-ov-d is-tied mono" title="平 OpenSOTA (${escapeHtml(formatScore(cmp.sotaScore))})">=0</span>`
    }
    return ''
  }

  function renderUnboundActiveFooter(unboundItems, isOpen) {
    if (!Array.isArray(unboundItems) || unboundItems.length === 0) return ''

    const summaryParts = unboundItems.slice(0, 3).map((it) => {
      const shortTitle = clipCompactText(
        String(it.title || '').replace(/^\[[^\]]+\]\s*/, ''),
        18
      )
      const wTag = it.activeWorkers > 0 ? `(${it.activeWorkers}W)` : ''
      return `#${it.number} ${shortTitle}${wTag}`
    })
    const moreSuffix = unboundItems.length > 3 ? ` +${unboundItems.length - 3}` : ''
    const summaryLine = `⚙ 框架/进化在跑 (${unboundItems.length}): ${summaryParts.join(' · ')}${moreSuffix}`

    const detailHtml = isOpen
      ? `
        <div class="krb-unbound-list">
          ${unboundItems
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
      `
      : ''

    return `
      <div class="krb-unbound-bar" data-morph-key="ov-unbound-items">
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
      </div>
    `
  }

  function renderOverviewTable(evaluated, totalComps, uiState, optSummary, primaryAccountObj) {
    const summary = optSummary || {
      runningTaskCount: 0,
      needsYouTaskCount: 0,
      activeWorkerCount: 0,
      cloudScoringCount: 0,
      cloudScoringCompCount: 0,
      unboundActiveItems: []
    }
    const unboundHtml = renderUnboundActiveFooter(
      summary.unboundActiveItems,
      Boolean(uiState.unboundItemsOpen)
    )
    if (!Array.isArray(evaluated) || evaluated.length === 0) {
      if (!unboundHtml) return ''
      return `<section class="krb-overview-card" data-morph-key="overview-table">${unboundHtml}</section>`
    }

    const isOpen = uiState.overviewTableOpen !== false
    const matchedLeases = []
    for (const item of evaluated) {
      if (item.optimization && item.optimization.gpu && Array.isArray(item.optimization.gpu.leases)) {
        matchedLeases.push(...item.optimization.gpu.leases)
      }
    }
    const matchedGpuAgg = summarizeCompetitionGpus(matchedLeases)

    const rowsHtml = isOpen
      ? evaluated
          .map((item) => {
            const {
              comp,
              deadlineInfo,
              primaryAccount,
              overallBestAccount,
              overallBestTiedNames,
              primarySotaComparison,
              overallSotaComparison,
              optimization
            } = item
            const slug = comp.slug
            const dl = formatCompactDeadline(deadlineInfo)
            const selected = uiState.selectedOverviewSlug === slug

            // Col 2: Three-Way Comparison (Primary / Overall SOTA / OpenSOTA)
            let col2Html = ''
            const col2TooltipParts = []
            if (comp.hasLeaderboard === false) {
              col2Html = '<div class="krb-ov-tline"><span class="krb-ov-muted">无 LB 论文赛</span></div>'
              col2TooltipParts.push('无 Leaderboard 论文赛')
            } else {
              const priAcc = primaryAccount
              const hasPri = Boolean(priAcc && (priAcc.rank !== null || priAcc.bestScore !== null))
              const hasOverall = Boolean(
                overallBestAccount &&
                  (overallBestAccount.rank !== null || overallBestAccount.bestScore !== null)
              )
              const isPrimarySameAsOverall = Boolean(
                hasPri &&
                  hasOverall &&
                  (priAcc.accountId === overallBestAccount.accountId ||
                    overallBestTiedNames.includes(priAcc.accountName))
              )

              // Layer 1: Primary Account
              let priLineHtml = ''
              if (hasPri) {
                const medalHtml = priAcc.medal
                  ? `${MEDAL_EMOJI[priAcc.medal]}`
                  : priAcc.unofficialMedal
                    ? `<span class="krb-ov-unmedal" title="等值${MEDAL_LABEL[priAcc.unofficialMedal]}">${MEDAL_EMOJI[priAcc.unofficialMedal]}</span>`
                    : ''
                const valParts = []
                if (priAcc.rank !== null) valParts.push(`#${formatInt(priAcc.rank)}`)
                if (priAcc.bestScore !== null) valParts.push(formatCompactScore(priAcc.bestScore))
                const deltaHtml = renderOverviewDeltaSpan(primarySotaComparison)
                priLineHtml = `
                  <div class="krb-ov-tline">
                    <span class="krb-ov-tkey is-pri">主</span>
                    <span class="krb-ov-tval mono">${medalHtml}${escapeHtml(valParts.join(' '))}</span>
                    ${deltaHtml}
                  </div>
                `
                col2TooltipParts.push(
                  `主(${priAcc.accountName}): ${priAcc.rank !== null ? `#${formatInt(priAcc.rank)}/${formatInt(priAcc.total)}` : '未排'} · ${formatScore(priAcc.bestScore)}${primarySotaComparison && primarySotaComparison.deltaText ? ` (Δ${primarySotaComparison.deltaText})` : ''}`
                )
              } else {
                priLineHtml = `
                  <div class="krb-ov-tline">
                    <span class="krb-ov-tkey is-pri">主</span>
                    <span class="krb-ov-muted">未交</span>
                  </div>
                `
                col2TooltipParts.push(
                  `主(${primaryAccountObj ? primaryAccountObj.name : '主账号'}): 未提交`
                )
              }

              // Layer 2: Overall Best Account
              let allLineHtml = ''
              if (isPrimarySameAsOverall) {
                const tieNote =
                  overallBestTiedNames.length > 0 ? ` +${overallBestTiedNames.length}` : ''
                allLineHtml = `
                  <div class="krb-ov-tline">
                    <span class="krb-ov-same-pill">主=全优${escapeHtml(tieNote)}</span>
                  </div>
                `
              } else if (hasOverall) {
                const oAcc = overallBestAccount
                const oMedalHtml = oAcc.medal
                  ? `${MEDAL_EMOJI[oAcc.medal]}`
                  : oAcc.unofficialMedal
                    ? `<span class="krb-ov-unmedal" title="等值${MEDAL_LABEL[oAcc.unofficialMedal]}">${MEDAL_EMOJI[oAcc.unofficialMedal]}</span>`
                    : ''
                const oValParts = []
                if (oAcc.rank !== null) oValParts.push(`#${formatInt(oAcc.rank)}`)
                if (oAcc.bestScore !== null) oValParts.push(formatCompactScore(oAcc.bestScore))
                const shortName = formatAccountShortName(oAcc.accountName, 5)
                const oDeltaHtml = renderOverviewDeltaSpan(overallSotaComparison)
                allLineHtml = `
                  <div class="krb-ov-tline" title="${escapeHtml(`全账号最优: ${oAcc.accountName}`)}">
                    <span class="krb-ov-tkey is-all">全</span>
                    <span class="krb-ov-tval mono">${oMedalHtml}${escapeHtml(oValParts.join(' '))}</span>
                    ${shortName ? `<span class="krb-ov-who" title="${escapeHtml(oAcc.accountName)}">(${escapeHtml(shortName)})</span>` : ''}
                    ${oDeltaHtml}
                  </div>
                `
                col2TooltipParts.push(
                  `全(${oAcc.accountName}): ${oAcc.rank !== null ? `#${formatInt(oAcc.rank)}/${formatInt(oAcc.total)}` : '未排'} · ${formatScore(oAcc.bestScore)}${overallSotaComparison && overallSotaComparison.deltaText ? ` (Δ${overallSotaComparison.deltaText})` : ''}`
                )
              } else {
                allLineHtml = `
                  <div class="krb-ov-tline">
                    <span class="krb-ov-tkey is-all">全</span>
                    <span class="krb-ov-muted">未提交</span>
                  </div>
                `
              }

              // Layer 3: OpenSOTA Anchor
              let osLineHtml = ''
              const osRef =
                (primarySotaComparison && primarySotaComparison.status !== 'none'
                  ? primarySotaComparison
                  : overallSotaComparison && overallSotaComparison.status !== 'none'
                    ? overallSotaComparison
                    : null)
              if (osRef && osRef.sotaScore !== null) {
                const osTitle = [
                  `OpenSOTA ${formatScore(osRef.sotaScore)}`,
                  osRef.author ? `by ${osRef.author}` : '',
                  osRef.title || ''
                ]
                  .filter(Boolean)
                  .join(' · ')
                osLineHtml = `
                  <div class="krb-ov-tline is-os" title="${escapeHtml(osTitle)}">
                    <span class="krb-ov-tkey is-os">OS</span>
                    <span class="krb-ov-os-val mono">${escapeHtml(formatCompactScore(osRef.sotaScore))}</span>
                  </div>
                `
                col2TooltipParts.push(osTitle)
              } else if (hasPri || hasOverall) {
                osLineHtml = `
                  <div class="krb-ov-tline is-os">
                    <span class="krb-ov-tkey is-os">OS</span>
                    <span class="krb-ov-muted">—</span>
                  </div>
                `
              }

              col2Html = `${priLineHtml}${allLineHtml}${osLineHtml}`
            }

            // Col 3: Compute / Progress / Cloud Scoring
            const optBlocks = []
            const optTitleParts = []
            if (optimization && optimization.hasActiveRsiDocker) {
              const dockerCnt = optimization.rsiDockerCount
              const dockerTip = formatRsiDockerTooltip(optimization)
              if (optimization.hasActiveGpu && optimization.gpu) {
                const gpu = optimization.gpu
                const serverSet = new Set(
                  (gpu.leases || []).map((l) => normalizeServerName(l.server))
                )
                const servers = Array.from(serverSet)
                let subText = ''
                if (servers.length <= 1) {
                  const srv = servers[0] || 'gpu'
                  subText =
                    gpu.avgUtilPercent !== null ? `${srv} · ${gpu.avgUtilPercent}%` : srv
                } else {
                  subText =
                    gpu.avgUtilPercent !== null
                      ? `均 ${gpu.avgUtilPercent}% · ${servers.length}机`
                      : `${servers.length}机`
                }
                if (optimization.primaryItem && optimization.activeWorkers > 0) {
                  subText = `${subText} · #${optimization.primaryItem.number}`
                } else if (optimization.activeWorkers > 0) {
                  subText = `${subText} · ${optimization.activeWorkers}W`
                }
                optTitleParts.push(`Docker×${dockerCnt} · ${gpu.modelSummary} (${gpu.machineSpec}) | ${dockerTip}`)
                optBlocks.push(`
                  <span class="krb-ov-gpu is-run is-docker num"><span class="krb-opt-dot is-live"></span>${escapeHtml(`Docker×${dockerCnt} · ${gpu.count}卡`)}</span>
                  <div class="krb-ov-gpu-sub num">${escapeHtml(subText)}</div>
                `)
              } else {
                const firstDocker = optimization.rsiDockerContainers[0]
                let subText = ''
                if (optimization.activeWorkers > 0 && optimization.primaryItem) {
                  subText = `▶ ${optimization.activeWorkers}W · #${optimization.primaryItem.number}`
                } else if (optimization.primaryItem) {
                  const brief = (optimization.primaryItem.waitText || optimization.primaryItem.title || '').trim()
                  subText = brief ? `#${optimization.primaryItem.number} ${brief}` : `#${optimization.primaryItem.number}`
                } else if (firstDocker) {
                  const p = [firstDocker.imageTag]
                  if (firstDocker.round !== undefined && firstDocker.round !== null) p.push(`R${firstDocker.round}`)
                  else if (firstDocker.statusText) p.push(formatDockerStatusCompact(firstDocker.statusText))
                  subText = p.filter(Boolean).join(' · ')
                }
                optTitleParts.push(`Docker×${dockerCnt} · 0卡 | ${dockerTip}`)
                optBlocks.push(`
                  <span class="krb-ov-gpu is-run is-docker num"><span class="krb-opt-dot is-live"></span>${escapeHtml(`Docker×${dockerCnt} · 0卡`)}</span>
                  ${subText ? `<div class="krb-ov-gpu-sub num">${escapeHtml(subText)}</div>` : ''}
                `)
              }
            } else if (optimization && optimization.hasActiveGpu && optimization.gpu) {
              const gpu = optimization.gpu
              const serverSet = new Set(
                (gpu.leases || []).map((l) => normalizeServerName(l.server))
              )
              const servers = Array.from(serverSet)
              let subText = ''
              if (servers.length <= 1) {
                const srv = servers[0] || 'gpu'
                subText =
                  gpu.avgUtilPercent !== null ? `${srv} · ${gpu.avgUtilPercent}%` : srv
              } else {
                subText =
                  gpu.avgUtilPercent !== null
                    ? `均 ${gpu.avgUtilPercent}% · ${servers.length}机`
                    : `${servers.length}机`
              }
              const wTag = optimization.activeWorkers > 0 ? ` · ${optimization.activeWorkers}W` : ''
              if (optimization.primaryItem && optimization.activeWorkers > 0) {
                subText = `${subText} · #${optimization.primaryItem.number}`
              }
              const itemNote = optimization.primaryItem
                ? ` | #${optimization.primaryItem.number} ${optimization.primaryItem.waitText || optimization.primaryItem.title}`
                : ''
              optTitleParts.push(`${gpu.modelSummary}${wTag} (${gpu.machineSpec})${itemNote}`)
              optBlocks.push(`
                <span class="krb-ov-gpu is-run num"><span class="krb-opt-dot is-live"></span>${escapeHtml(`${gpu.modelSummary}${wTag}`)}</span>
                <div class="krb-ov-gpu-sub num">${escapeHtml(subText)}</div>
              `)
            } else if (optimization && optimization.hasActiveItem && optimization.primaryItem) {
              const it = optimization.primaryItem
              const st = normalizeOrcaItemStatus(it.status)
              const workers = optimization.activeWorkers || 0
              let pillCls = 'is-wait'
              let pillText = '⏸ 0卡 · 等'
              if (workers > 0) {
                pillCls = 'is-active'
                pillText = `▶ ${workers}W · 0卡`
              } else if (st === 'in-progress') {
                pillCls = 'is-active'
                pillText = '▶ 进行 · 0卡'
              } else if (st === 'needs-you') {
                pillCls = 'is-needs'
                pillText = '⚠ 待拍 · 0卡'
              }
              const brief = (it.waitText || it.title || '').trim()
              const subLine = brief ? `#${it.number} ${brief}` : `#${it.number}`
              optTitleParts.push(`#${it.number} ${it.title}${it.waitText ? ` · ${it.waitText}` : ''}`)
              optBlocks.push(`
                <span class="krb-ov-gpu ${pillCls}">${pillText}</span>
                <div class="krb-ov-gpu-sub">${escapeHtml(subLine)}</div>
              `)
            }

            if (optimization && optimization.cloudScoringCount > 0) {
              const cloudTip = formatCloudScoringTooltip(optimization)
              optTitleParts.push(cloudTip)
              optBlocks.push(
                `<div class="krb-ov-cloud-wrap"><span class="krb-ov-cloud num" title="${escapeHtml(cloudTip)}">☁ ${optimization.cloudScoringCount}单计分</span></div>`
              )
            }

            const optCellHtml =
              optBlocks.length > 0 ? optBlocks.join('') : '<span class="krb-ov-idle">—</span>'
            const optCellTitle =
              optTitleParts.length > 0 ? optTitleParts.join(' | ') : '暂无活跃算力、任务或云端计分'

            // Plausible-style inline row progress bar (quantized CSS classes, zero inline style)
            let rowBarCls = ''
            if (comp.hasLeaderboard !== false) {
              const barAcc =
                primaryAccount && (primaryAccount.rank !== null || primaryAccount.percent !== null)
                  ? primaryAccount
                  : overallBestAccount && (overallBestAccount.rank !== null || overallBestAccount.percent !== null)
                    ? overallBestAccount
                    : null
              if (barAcc) {
                const tier = barAcc.medal || barAcc.unofficialMedal
                const pct = typeof barAcc.percent === 'number' && Number.isFinite(barAcc.percent) ? barAcc.percent : null
                let rawBar = 0
                let zone = 'neutral'
                if (tier === 'gold') {
                  zone = 'gold'
                  rawBar = pct !== null && pct <= 0.6 ? 100 : pct !== null && pct <= 1.2 ? 95 : 90
                } else if (tier === 'silver') {
                  zone = 'silver'
                  rawBar = pct !== null ? Math.max(70, Math.min(85, Math.round(86 - pct * 2.4))) : 75
                } else if (tier === 'bronze') {
                  zone = 'bronze'
                  rawBar = pct !== null ? Math.max(50, Math.min(65, Math.round(70 - pct * 1.6))) : 55
                } else if (pct !== null) {
                  zone = 'neutral'
                  if (pct <= 15) rawBar = 40
                  else if (pct <= 30) rawBar = 30
                  else if (pct <= 50) rawBar = 20
                  else if (pct <= 75) rawBar = 15
                  else rawBar = 10
                } else {
                  rawBar = 15
                }
                const barBucket = Math.max(10, Math.min(100, Math.round(rawBar / 5) * 5))
                rowBarCls = ` krb-ov-has-bar is-zone-${zone} krb-ov-p-${barBucket}`
              }
            }

            return `
              <tr
                class="krb-ov-row${selected ? ' is-selected' : ''}${rowBarCls}"
                data-morph-key="ov-row:${escapeHtml(slug)}"
                data-action="focus-comp"
                data-slug="${escapeHtml(slug)}"
                role="button"
                tabindex="0"
                aria-label="定位并展开 ${escapeHtml(comp.title)}"
              >
                <td class="krb-ov-col-comp">
                  <div class="krb-ov-title" title="${escapeHtml(`${comp.title} (${slug})`)}">${escapeHtml(comp.title)}</div>
                  <div class="krb-ov-meta num">
                    ${comp.awardsMedals === true ? '<span class="krb-ov-tag is-off" title="官方有牌">官</span>' : ''}
                    <span class="krb-ov-dl ${dl.cls}">${escapeHtml(dl.text)}</span>
                    ${comp.hasLeaderboard === false ? '<span class="krb-ov-tag is-nolb" title="无 Leaderboard">无LB</span>' : ''}
                  </div>
                </td>
                <td class="krb-ov-col-rank" title="${escapeHtml(col2TooltipParts.join(' | ') || '暂无成绩')}">
                  ${col2Html}
                </td>
                <td class="krb-ov-col-opt" title="${escapeHtml(optCellTitle)}">
                  ${optCellHtml}
                </td>
              </tr>
            `
          })
          .join('')
      : ''

    const dockerHdrBadge =
      summary.rsiDockerCount > 0
        ? `<span class="krb-ov-hdr-docker num" title="实时在跑 RSI Docker 容器数">Docker×${summary.rsiDockerCount}</span>`
        : ''
    const taskHdrBadge =
      summary.runningTaskCount > 0 || summary.activeWorkerCount > 0
        ? `<span class="krb-ov-hdr-task num" title="在跑任务与活跃 Worker">${summary.runningTaskCount}任务${summary.activeWorkerCount > 0 ? `·${summary.activeWorkerCount}W` : ''}</span>`
        : ''
    const cloudHdrBadge =
      summary.cloudScoringCount > 0
        ? `<span class="krb-ov-hdr-cloud num" title="近24h Public 榜云端计分中">☁${summary.cloudScoringCount}单</span>`
        : ''

    return `
      <section class="krb-overview-card" data-morph-key="overview-table">
        <div class="krb-ov-hdr">
          <div class="krb-ov-hdr-left">
            <span class="krb-ov-hdr-title">算力 × 榜单总表</span>
            <span class="krb-ov-hdr-badge num">${evaluated.length}/${totalComps} 场</span>
            ${
              matchedGpuAgg
                ? `<span class="krb-ov-hdr-gpu num">${escapeHtml(matchedGpuAgg.modelSummary)}</span>`
                : ''
            }
            ${dockerHdrBadge}
            ${taskHdrBadge}
            ${cloudHdrBadge}
          </div>
          <button
            type="button"
            class="krb-ov-toggle"
            data-action="toggle-overview-table"
            aria-expanded="${isOpen ? 'true' : 'false'}"
          >${isOpen ? '▾ 收起' : '▸ 展开'}</button>
        </div>
        ${
          isOpen
            ? `
              <table class="krb-ov-table">
                <colgroup>
                  <col class="krb-ov-w1" />
                  <col class="krb-ov-w2" />
                  <col class="krb-ov-w3" />
                </colgroup>
                <thead>
                  <tr>
                    <th>赛题 / 截止</th>
                    <th>主 / 全 / OS</th>
                    <th class="is-right">算力 / 进度</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            `
            : ''
        }
        ${unboundHtml}
      </section>
    `
  }

  function renderCompetitionCard(item, idx, uiState, activeAccountId, primaryAccountObj) {
    const { comp, activeBoard, deadlineInfo, bestAccount, participatingAccounts, medalGap, optimization } = item
    const primaryAccountId = primaryAccountObj ? primaryAccountObj.id : null
    const slug = comp.slug
    const compUrl = safeHttpUrl(comp.url)

    const urgencyClass =
      deadlineInfo.urgency === 'urgent'
        ? 'is-urgent'
        : deadlineInfo.urgency === 'soon'
          ? 'is-soon'
          : deadlineInfo.urgency === 'closed'
            ? 'is-closed'
            : ''

    const dlText =
      deadlineInfo.shortDate && deadlineInfo.urgency !== 'closed'
        ? `${deadlineInfo.label} · ${deadlineInfo.shortDate}`
        : deadlineInfo.shortDate && deadlineInfo.urgency === 'closed'
          ? `已截止 · ${deadlineInfo.shortDate}`
          : deadlineInfo.label

    const badges = []
    if (comp.awardsMedals === true) {
      badges.push('<span class="krb-badge is-official">官方有牌</span>')
    } else if (comp.awardsMedals === false) {
      badges.push('<span class="krb-badge">无官方牌</span>')
    }
    for (const gName of comp.groupNames || []) {
      const shortG = gName.length > 12 ? `${gName.slice(0, 11)}…` : gName
      badges.push(`<span class="krb-badge is-group" title="${escapeHtml(gName)}">${escapeHtml(shortG)}</span>`)
    }
    if (comp.hasLeaderboard === false) {
      badges.push('<span class="krb-badge">无 LB</span>')
    } else {
      badges.push(
        activeBoard === 'private'
          ? '<span class="krb-badge is-private">Private LB</span>'
          : '<span class="krb-badge is-public">Public LB</span>'
      )
    }
    if (comp.metric) {
      const arrow = comp.direction === 'lower' ? ' ↓' : comp.direction === 'higher' ? ' ↑' : ''
      badges.push(`<span class="krb-badge mono">${escapeHtml(comp.metric)}${arrow}</span>`)
    }

    const iterOpen = Boolean(uiState.openIterDrawers && uiState.openIterDrawers[slug])
    const iterBestOnly = Boolean(uiState.iterBestOnly && uiState.iterBestOnly[slug])
    const accOpen = Boolean(uiState.openAccDrawers && uiState.openAccDrawers[slug])
    const optOpen = Boolean(uiState.openOptDrawers && uiState.openOptDrawers[slug])
    const iterCount = bestAccount && bestAccount.iteration ? bestAccount.iteration.pointCount : 0

    const hasOptDrawer = competitionHasOptDrawer(optimization)
    let optBtnLabel = '算力与优化'
    if (hasOptDrawer) {
      const tagParts = []
      if (optimization.rsiDockerCount > 0) tagParts.push(`Docker×${optimization.rsiDockerCount}`)
      if (optimization.gpu && optimization.gpu.count > 0) tagParts.push(`${optimization.gpu.count}卡`)
      if (optimization.activeWorkers > 0) tagParts.push(`${optimization.activeWorkers}W`)
      if (optimization.cloudScoringCount > 0) tagParts.push(`☁${optimization.cloudScoringCount}`)
      if (optimization.primaryItem) tagParts.push(`#${optimization.primaryItem.number}`)
      else if (optimization.ledger && optimization.ledger.length > 0 && tagParts.length === 0) {
        tagParts.push(`台账${optimization.ledger.length}`)
      }
      if (tagParts.length > 0) optBtnLabel = `算力与优化 (${tagParts.join('·')})`
    }

    const isFlashing = uiState.flashSlug === slug

    return `
      <article class="krb-card ${cardAccentClass(item)}${isFlashing ? ' krb-card-flash' : ''}" data-morph-key="comp:${escapeHtml(slug)}" data-comp-slug="${escapeHtml(slug)}">
        <div class="krb-card-head">
          <div class="krb-card-title-row">
            ${
              compUrl
                ? `<button class="krb-card-title-btn" data-open-url="${escapeHtml(compUrl)}" title="${escapeHtml(comp.title)}">${escapeHtml(comp.title)}</button>`
                : `<span class="krb-card-title-btn">${escapeHtml(comp.title)}</span>`
            }
            <span class="krb-deadline-pill ${urgencyClass} num" title="${escapeHtml(comp.deadline || deadlineInfo.label)}">${escapeHtml(dlText)}</span>
          </div>
          <div class="krb-badge-row">${badges.join('')}</div>
        </div>

        ${renderCardOptStrip(optimization)}
        ${renderComparisonMatrix(item, activeAccountId, primaryAccountObj)}
        ${renderMedalBar(medalGap)}
        ${renderIterationSection(item, idx)}

        <div class="krb-card-actions">
          <div class="krb-card-action-group">
            ${
              hasOptDrawer
                ? `<button class="krb-mini-btn${optOpen ? ' is-open' : ''}${(optimization.hasActiveGpu || optimization.hasActiveRsiDocker) ? ' is-gpu-btn' : ''}" data-action="toggle-opt" data-slug="${escapeHtml(slug)}">${optOpen ? '收起算力' : escapeHtml(optBtnLabel)}</button>`
                : ''
            }
            ${
              iterCount > 0
                ? `<button class="krb-mini-btn${iterOpen ? ' is-open' : ''}" data-action="toggle-iter" data-slug="${escapeHtml(slug)}">${iterOpen ? '收起轨迹' : `时间迭代轨迹 (${iterCount})`}</button>`
                : ''
            }
            ${
              participatingAccounts.length > 0
                ? `<button class="krb-mini-btn${accOpen ? ' is-open' : ''}" data-action="toggle-acc" data-slug="${escapeHtml(slug)}">${accOpen ? '收起对比' : `全部账号对比 (${participatingAccounts.length})`}</button>`
                : ''
            }
          </div>
          ${
            compUrl
              ? `<button class="krb-mini-link" data-open-url="${escapeHtml(compUrl)}">Kaggle 比赛页 ↗</button>`
              : ''
          }
        </div>

        ${optOpen ? renderOptDrawer(item) : ''}
        ${iterOpen ? renderIterDrawer(item, iterBestOnly) : ''}
        ${accOpen ? renderAccountsDrawer(item, primaryAccountId) : ''}
      </article>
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
    let runningCount = 0
    for (const view of optIndex.values()) {
      if (view.isRunning) runningCount += 1
    }

    const primaryAccountObj = defaultRes.primaryAccount || null
    const primaryId = primaryAccountObj ? primaryAccountObj.id : null

    const filters = {
      groupId: uiState.groupId || 'all',
      officialMedal: uiState.officialMedal || 'all',
      hasLeaderboard: uiState.hasLeaderboard || 'all',
      phase: uiState.phase || 'all',
      boardMode: uiState.boardMode || 'auto',
      accountId: activeAccountId,
      search: uiState.search || '',
      sortBy: VALID_SORTS.has(uiState.sortBy) ? uiState.sortBy : 'official-deadline',
      onlyRunning: Boolean(uiState.onlyRunning)
    }

    const evaluated = filterAndEvaluateCompetitions(
      snap.competitions || [],
      filters,
      nowMs,
      snap && snap.optimization,
      primaryId
    )
    const kpi = computeKpiSummary(evaluated, (snap.competitions || []).length)
    const accountRows = uiState.advancedOpen
      ? computeAccountSummaries(snap.competitions || [], accounts, filters)
      : []

    const bannerHtml =
      snap.stale || !snap.ok
        ? `
          <div class="krb-banner${snap.ok ? '' : snap.stale ? '' : ' is-err'}" data-morph-key="status-banner">
            <span class="krb-banner-text" title="${escapeHtml(snap.error || '')}">
              ${snap.stale ? '⚠ 实时同步失败，展示上次缓存：' : '连接异常：'}${escapeHtml(snap.error || '未知错误')}
            </span>
            <button class="krb-mini-btn" data-action="refresh">重试</button>
          </div>
        `
        : ''

    const cardsHtml =
      evaluated.length > 0
        ? evaluated
            .map((item, idx) =>
              renderCompetitionCard(item, idx, uiState, activeAccountId, primaryAccountObj)
            )
            .join('')
        : `
          <div class="krb-empty" data-morph-key="empty-state">
            <div>当前筛选条件下暂无匹配的比赛</div>
            <button class="krb-icon-btn is-accent" data-action="reset-filters">重置全部筛选</button>
          </div>
        `

    return `
      ${renderTopbar(snap, Boolean(uiState.loading))}
      ${renderFocusBar(snap, activeAccountId, defaultRes, evaluated.length)}
      ${renderKpis(kpi, activeAccountId, defaultRes)}
      ${renderOptSummaryBar(snap, optIndex, optSummary, uiState)}
      ${bannerHtml}
      ${renderToolbar(snap, uiState, activeAccountId, defaultRes, accountRows, runningCount)}
      ${renderOverviewTable(evaluated, (snap.competitions || []).length, uiState, optSummary, primaryAccountObj)}
      <main class="krb-list" data-morph-key="comp-list">${cardsHtml}</main>
      <footer class="krb-footer" data-morph-key="footer">
        <span>只读 SSH SQLite · ${escapeHtml(snap.durationMs != null ? `${snap.durationMs}ms` : '缓存')}</span>
        <span class="mono">Kaggle Board v0.7.1</span>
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
    const state = {
      snapshot: null,
      loading: false,
      error: null,
      ...initialPrefs,
      search: '',
      openIterDrawers: Object.create(null),
      iterBestOnly: Object.create(null),
      openAccDrawers: Object.create(null),
      openOptDrawers: Object.create(null),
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
        return
      }
      const payload = buildFilterSyncPayload(state)
      const json = JSON.stringify(payload)
      if (!force && json === state.lastSyncedFilterJson) return
      state.lastSyncedFilterJson = json
      void window.orca.plugin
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
              <button class="krb-icon-btn is-accent" data-action="refresh">重试连接</button>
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

    function openExternalUrl(rawUrl) {
      const url = safeHttpUrl(rawUrl)
      if (!url) return
      if (window.orca && window.orca.shell && typeof window.orca.shell.openExternal === 'function') {
        void window.orca.shell.openExternal(url).catch(() => {})
      } else {
        window.open(url, '_blank', 'noopener,noreferrer')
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
      if (document.visibilityState === 'hidden') return
      const sec = Number(intervalSec)
      if (!Number.isFinite(sec) || sec <= 0) return
      const ms = Math.max(60000, Math.round(sec * 1200))
      state.watchdogTimer = setTimeout(() => {
        state.watchdogTimer = null
        if (document.visibilityState === 'hidden' || state.loading) return
        void fetchSnapshot(false)
      }, ms)
    }

    async function fetchSnapshot(force) {
      if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
        state.error = 'Orca plugin worker bridge unavailable'
        render()
        return
      }
      state.loading = true
      syncLoadingUi()

      try {
        const snap = await window.orca.plugin.request(
          'kaggle.snapshot',
          { force: Boolean(force) },
          { timeoutMs: REQUEST_TIMEOUT_MS }
        )
        if (snap && typeof snap === 'object') {
          state.snapshot = snap
          state.error = snap.ok ? null : snap.error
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
        openExternalUrl(openUrl)
        return
      }

      const action = target.getAttribute('data-action')
      if (!action) return

      if (action === 'refresh') {
        void fetchSnapshot(true)
        return
      }

      if (action === 'toggle-overview-table') {
        state.overviewTableOpen = state.overviewTableOpen === false
        persistPrefs()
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

      if (action === 'toggle-rsi-docker') {
        state.rsiDockerOpen = !state.rsiDockerOpen
        render()
        return
      }

      if (action === 'toggle-unmatched') {
        state.unmatchedOpen = !state.unmatchedOpen
        render()
        return
      }

      if (action === 'toggle-unbound-items') {
        state.unboundItemsOpen = !state.unboundItemsOpen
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
        ev.target && ev.target.closest ? ev.target.closest('tr[data-action="focus-comp"]') : null
      if (!target) return
      const slug = target.getAttribute('data-slug')
      if (slug) {
        ev.preventDefault()
        focusCompetitionCard(slug)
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

    void fetchSnapshot(false)
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      PREFS_STORAGE_KEY,
      DEFAULT_PREFS,
      SORT_OPTIONS,
      escapeHtml,
      safeHttpUrl,
      loadPrefs,
      savePrefs,
      computeDeadlineInfo,
      compareWithSota,
      evaluateCompetition,
      sortEvaluatedCompetitions,
      filterAndEvaluateCompetitions,
      computeKpiSummary,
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
      renderOverviewTable,
      renderBoardHtml
    }
  } else if (typeof document !== 'undefined') {
    startBrowserApp()
  }
})()
