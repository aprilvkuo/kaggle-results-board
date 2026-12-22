import type { KaggleBoardSnapshot } from './types'
import { assert, describe, test } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import {
  buildKaggleCompetitionUrl,
  buildOptimizationIndex,
  buildSotaKpiDisplay,
  buildSparkline,
  buildStatusBarSummary,
  classifyExperimentCvScheme,
  compactGpuModel,
  compressGpuIndices,
  compressIterationPoints,
  computeAccountSummaries,
  computeBaselineOutcome,
  computeIterationSummary,
  computeKpiSummary,
  computeMedalGap,
  computeOptimizationSummary,
  computePersonalMedalStatus,
  COMPETITION_ALIAS_RULES,
  compareWithSota,
  computeDeadlineInfo,
  DEFAULT_EXPERIMENT_FILTERS,
  DEFAULT_FILTERS,
  DEFAULT_UI_FILTERS,
  detectTieCluster,
  evaluateCompetition,
  evaluateFilteredBoardSummary,
  DOCKER_UNRECORDED_KEY,
  filterExperiments,
  formatAccountShortName,
  formatCompactScore,
  formatCompactSignedDelta,
  groupExperimentsByCvScheme,
  groupExperimentsByVersion,
  STRATEGY_UNLABELED_KEY,
  summarizeCompetitionStrategyVersions,
  isActiveOrcaItemStatus,
  isEmptyScoreExperiment,
  isRunningOrcaItem,
  matchCompetitionSlugForItem,
  matchCompetitionSlugFromText,
  normalizeOrcaItemStatus,
  normalizePrizeDisplay,
  partitionCompetitionsForBoard,
  pctToBarPos,
  resolveFairRank,
  resolveRsiCompetitionFairRank,
  normalizeServerName,
  normalizeUiFilterState,
  sortEvaluatedCompetitions,
  summarizeCompetitionGpus,
  filterAndEvaluateCompetitions,
  getDailyQuotaTone,
  medalForRank,
  resolveCompetitionDailyQuota,
  resolveFocusedDailyQuotaAccount,
  medalThresholds,
  resolveActiveBoard,
  resolveDefaultAccountFilter,
  resolvePrimaryAccount
} from './scoring'
import type {
  CompetitionRecord,
  GpuLeaseRecord,
  IterationPointRaw,
  KaggleAccount,
  OptimizationTrackingSnapshot
} from './types'

describe('medalThresholds & medalForRank (Kaggle Progression parity)', () => {
  test('matches integer floor boundaries across all four team-count tiers', () => {
    assert.deepEqual(medalThresholds(50), { gold: 5, silver: 10, bronze: 20 })
    assert.deepEqual(medalThresholds(150), { gold: 10, silver: 30, bronze: 60 })
    assert.deepEqual(medalThresholds(800), { gold: 11, silver: 50, bronze: 100 })
    assert.deepEqual(medalThresholds(2500), { gold: 15, silver: 125, bronze: 250 })
    assert.equal(medalThresholds(0), null)
    assert.equal(medalThresholds(-10), null)

    assert.equal(medalForRank(15, 2500), 'gold')
    assert.equal(medalForRank(16, 2500), 'silver')
    assert.equal(medalForRank(125, 2500), 'silver')
    assert.equal(medalForRank(126, 2500), 'bronze')
    assert.equal(medalForRank(250, 2500), 'bronze')
    assert.equal(medalForRank(251, 2500), null)
    assert.equal(medalForRank(0, 100), null)
    assert.equal(medalForRank(101, 100), null)
  })
})

describe('primary account auto-focus resolution (zero hardcoded names)', () => {
  test('automatically selects first active non-test account in workspace order', () => {
    const primary = resolvePrimaryAccount(
      SYNTHETIC_SNAPSHOT.accounts,
      SYNTHETIC_SNAPSHOT.competitions
    )
    assert.equal(primary?.id, 'acc-1')
    assert.equal(primary?.name, 'demo-primary')

    const def = resolveDefaultAccountFilter(SYNTHETIC_SNAPSHOT)
    assert.equal(def.scope, 'primary')
    assert.equal(def.accountFilterId, 'acc-1')
    assert.equal(def.scopeLabel, 'demo-primary')
  })

  test('supports explicit defaultAccount override by name or id (case-insensitive)', () => {
    const byName = resolvePrimaryAccount(
      SYNTHETIC_SNAPSHOT.accounts,
      SYNTHETIC_SNAPSHOT.competitions,
      'DEMO-PEER-2'
    )
    assert.equal(byName?.id, 'acc-2')

    const byId = resolvePrimaryAccount(
      SYNTHETIC_SNAPSHOT.accounts,
      SYNTHETIC_SNAPSHOT.competitions,
      'acc-3'
    )
    assert.equal(byId?.id, 'acc-3')
  })

  test('falls back cleanly when all accounts are test accounts or non-test has no data', () => {
    const testOnlyAccounts: KaggleAccount[] = [
      { id: 't-1', name: 'demo-test-a', teamName: '', isTest: true },
      { id: 't-2', name: 'demo-test-b', teamName: '', isTest: true }
    ]
    const primary = resolvePrimaryAccount(testOnlyAccounts, [])
    assert.equal(primary?.id, 't-1')

    const scopeNonTest = resolveDefaultAccountFilter({
      accounts: SYNTHETIC_SNAPSHOT.accounts,
      competitions: SYNTHETIC_SNAPSHOT.competitions,
      defaultAccountScope: 'non-test',
      defaultAccount: ''
    })
    assert.equal(scopeNonTest.accountFilterId, 'non-test')

    const scopeAll = resolveDefaultAccountFilter({
      accounts: SYNTHETIC_SNAPSHOT.accounts,
      competitions: SYNTHETIC_SNAPSHOT.competitions,
      defaultAccountScope: 'all',
      defaultAccount: ''
    })
    assert.equal(scopeAll.accountFilterId, 'all')
  })
})

describe('medal cutoffs & distance calculation', () => {
  test('computes lead margin in gold zone, next-tier distance in silver zone, and bronze distance when unmedaled', () => {
    const [goldComp, silverLowerComp, unmedaledComp] = SYNTHETIC_SNAPSHOT.competitions

    // Gold zone (official, higher-is-better): rank #12 vs gold cutoff #15 (0.947), score 0.9488
    const evalGold = evaluateCompetition(goldComp, 'auto', 'acc-1')
    assert.ok(evalGold.medalGap)
    assert.equal(evalGold.medalGap.official, true)
    assert.equal(evalGold.medalGap.currentTier, 'gold')
    assert.equal(evalGold.medalGap.nextTarget, null)
    assert.equal(evalGold.medalGap.currentLine?.achieved, true)
    assert.equal(evalGold.medalGap.currentLine?.rankGap, -3) // 3 ranks ahead of gold cutoff #15
    assert.ok(Math.abs((evalGold.medalGap.currentLine?.scoreMargin ?? 0) - 0.0018) < 1e-9)

    // Unofficial silver zone (lower-is-better RMSE): rank #38 (0.418), gold cutoff #11 (0.398), silver cutoff #50 (0.425)
    const evalSilver = evaluateCompetition(silverLowerComp, 'auto', 'acc-1')
    assert.ok(evalSilver.medalGap)
    assert.equal(evalSilver.medalGap.official, false)
    assert.equal(evalSilver.medalGap.currentTier, 'silver')
    assert.equal(evalSilver.medalGap.nextTarget?.tier, 'gold')
    assert.equal(evalSilver.medalGap.nextTarget?.rankGap, 27) // 38 - 11
    assert.ok(Math.abs((evalSilver.medalGap.nextTarget?.signedScoreDelta ?? 0) - -0.02) < 1e-9)
    assert.equal(evalSilver.medalGap.currentLine?.rankGap, -12) // 12 ranks ahead of silver cutoff #50

    // Unmedaled (official, higher-is-better): rank #120 (0.712), bronze cutoff #100 (0.73)
    const evalNone = evaluateCompetition(unmedaledComp, 'auto', 'acc-1')
    assert.ok(evalNone.medalGap)
    assert.equal(evalNone.medalGap.currentTier, null)
    assert.equal(evalNone.medalGap.nextTarget?.tier, 'bronze')
    assert.equal(evalNone.medalGap.nextTarget?.rankGap, 20)
    assert.ok(Math.abs((evalNone.medalGap.nextTarget?.signedScoreDelta ?? 0) - 0.018) < 1e-9)

    // No medalCutoffs on paper track -> null
    assert.equal(computeMedalGap(SYNTHETIC_SNAPSHOT.competitions[3], 'public', null), null)
  })
})

describe('calibration fixes: stale-total ranking & anomalous historical score protection', () => {
  test('prefers strictly better effective score over stale smaller-team-count rank snapshot', () => {
    const staleRankComp: CompetitionRecord = {
      ...SYNTHETIC_SNAPSHOT.competitions[0],
      slug: 'demo-stale-snapshot',
      status: 'active',
      direction: 'higher',
      accounts: {
        'acc-stale': {
          accountId: 'acc-stale',
          accountName: 'demo-stale-account',
          teamName: '',
          isTest: true,
          public: {
            bestScore: 0.10039,
            bestAt: '2026-11-26T18:00:00Z',
            submissionCount: 4,
            rank: {
              rank: 71,
              total: 287,
              score: 0.10039,
              rankedAt: '2026-11-26T18:34:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: null
          },
          private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null },
          lastSyncAt: null,
          syncError: null
        },
        'acc-fresh': {
          accountId: 'acc-fresh',
          accountName: 'demo-fresh-account',
          teamName: '',
          isTest: false,
          public: {
            bestScore: 0.10223,
            bestAt: '2026-12-08T14:00:00Z',
            submissionCount: 12,
            rank: {
              rank: 80,
              total: 378,
              score: 0.10223,
              rankedAt: '2026-12-08T15:15:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: null
          },
          private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null },
          lastSyncAt: null,
          syncError: null
        }
      }
    }

    const ev = evaluateCompetition(staleRankComp, 'public', 'all')
    assert.equal(ev.overallBestAccount?.accountName, 'demo-fresh-account')
    assert.equal(ev.bestAccount?.accountName, 'demo-fresh-account')
  })

  test('uses authoritative ranks.score over anomalous better submissions score and flags anomaly in iterations', () => {
    const anomalyComp: CompetitionRecord = {
      ...SYNTHETIC_SNAPSHOT.competitions[1],
      slug: 'demo-anomalous-score',
      direction: 'lower',
      accounts: {
        'acc-1': {
          accountId: 'acc-1',
          accountName: 'demo-primary',
          teamName: '',
          isTest: false,
          public: {
            // Raw submissions had an invalidated outlier 0.0077, while official ranks.score is 0.0097
            bestScore: 0.0077,
            bestAt: '2026-11-16T12:15:00Z',
            submissionCount: 4,
            rank: {
              rank: 361,
              total: 848,
              score: 0.0097,
              rankedAt: '2026-12-08T14:05:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: null,
            iterations: [
              { at: '2026-10-20T23:10:00Z', score: 0.08294, rank: 800, total: 850, rankEstimated: true },
              { at: '2026-11-04T04:24:00Z', score: 0.01107, rank: 520, total: 850, rankEstimated: true },
              { at: '2026-11-16T12:15:00Z', score: 0.0077, rank: 1, total: 850, rankEstimated: true },
              { at: '2026-11-28T06:47:00Z', score: 0.0097, rank: 361, total: 848, rankEstimated: false }
            ]
          },
          private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null },
          lastSyncAt: null,
          syncError: null
        }
      },
      openSota: {
        public: {
          board: 'public',
          score: 0.009,
          title: 'Open Benchmark',
          url: null,
          author: 'demo',
          source: 'kaggle_code_list_score',
          discoveredAt: null,
          projectedRankMin: 100,
          projectedTotal: 850,
          projectedPercent: 11.7
        },
        private: null
      }
    }

    const ev = evaluateCompetition(anomalyComp, 'public', 'acc-1')
    assert.equal(ev.bestAccount?.bestScore, 0.0097)
    // Against SOTA 0.009 (lower is better): 0.0097 has NOT surpassed SOTA (would falsely surpass if 0.0077 were used!)
    assert.equal(ev.sotaComparison?.surpassed, false)
    const it = ev.bestAccount?.iteration
    assert.ok(it)
    assert.equal(it.anomalousCount, 1)
    assert.equal(it.validPointCount, 3)
    assert.equal(it.best?.score, 0.0097)
    assert.equal(it.points[2].anomalous, true)
    assert.equal(it.points[2].isNewBest, false)
    assert.equal(it.points[2].rank, null)
    assert.equal(it.sparkline.length, 3)
  })
})

describe('time-series iteration compression, delta metrics, new-best & sparkline', () => {
  test('deduplicates consecutive unchanged snapshots while preserving first, changes, new-best, and latest', () => {
    const raw: IterationPointRaw[] = [
      { at: '2026-11-01T00:00:00Z', ref: '1', score: 0.5, rank: 400, total: 1000, rankEstimated: true },
      { at: '2026-11-02T00:00:00Z', ref: '2', score: 0.5, rank: 400, total: 1000, rankEstimated: true },
      { at: '2026-11-03T00:00:00Z', ref: '3', score: 0.62, rank: 150, total: 1000, rankEstimated: true },
      { at: '2026-11-04T00:00:00Z', ref: '4', score: 0.62, rank: 150, total: 1000, rankEstimated: true },
      { at: '2026-11-05T00:00:00Z', ref: '5', score: 0.62, rank: 150, total: 1000, rankEstimated: true }
    ]
    const compressed = compressIterationPoints(raw, 'public', 'higher')
    assert.equal(compressed.length, 3)
    assert.equal(compressed[0].ref, '1')
    assert.equal(compressed[0].collapsedCount, 1)
    assert.equal(compressed[1].ref, '3')
    assert.equal(compressed[1].collapsedCount, 1)
    assert.equal(compressed[2].ref, '5')
  })

  test('computes higher-is-better iteration deltas, new-best markers, and sparkline accurately', () => {
    const comp = SYNTHETIC_SNAPSHOT.competitions[0]
    const summary = computeIterationSummary(comp.accounts['acc-1'].private, 'private', 'higher')
    assert.ok(summary)
    assert.equal(summary.pointCount, 5)
    assert.equal(summary.changeCount, 4)
    assert.equal(summary.newBestCount, 3)
    assert.equal(summary.first?.score, 0.895)
    assert.equal(summary.best?.score, 0.9488)
    assert.equal(summary.latest?.score, 0.9462)
    assert.equal(summary.bestImproved, true)
    assert.equal(summary.latestImproved, true)
    assert.ok(Math.abs((summary.deltaScoreBestFromFirst ?? 0) - (0.9488 - 0.895)) < 1e-9)
    assert.equal(summary.deltaRankBestFromFirst, 540 - 12)
    assert.equal(summary.points[0].isNewBest, false)
    assert.equal(summary.points[3].isNewBest, true)
    assert.equal(summary.points[4].isNewBest, false)
    assert.equal(summary.sparkline.length, 5)
    assert.equal(summary.sparkline[0], '▁')
    assert.equal(summary.sparkline[3], '█')
  })

  test('computes lower-is-better iteration metrics, ignores anomalous outlier in sparkline, and flips sparkline', () => {
    const comp = SYNTHETIC_SNAPSHOT.competitions[1]
    const summary = computeIterationSummary(comp.accounts['acc-1'].public, 'public', 'lower')
    assert.ok(summary)
    assert.equal(summary.pointCount, 5)
    assert.equal(summary.validPointCount, 4)
    assert.equal(summary.anomalousCount, 1)
    assert.equal(summary.changeCount, 3)
    assert.equal(summary.newBestCount, 2)
    assert.equal(summary.first?.score, 0.512)
    assert.equal(summary.best?.score, 0.418)
    assert.equal(summary.bestImproved, true)
    assert.ok((summary.deltaScoreBestFromFirst ?? 0) < 0)
    assert.equal(summary.deltaRankBestFromFirst, 320 - 38)
    assert.equal(summary.sparkline.length, 4)
    assert.equal(summary.sparkline[0], '▁')
    assert.equal(summary.sparkline[3], '█')

    assert.equal(buildSparkline([10, 8, 5], 'lower'), '▁▄█')
    assert.equal(buildSparkline([10, 8, 5], 'higher'), '█▅▁')
    assert.equal(buildSparkline([0.5, 0.5, 0.5], 'higher'), '▄▄▄')
  })
})

describe('board priority, overall-best comparison & SOTA comparison', () => {
  test('auto mode prefers final private rank for closed competitions and public for active', () => {
    const [closedComp, activeComp] = SYNTHETIC_SNAPSHOT.competitions
    assert.equal(resolveActiveBoard(closedComp, 'auto'), 'private')
    assert.equal(resolveActiveBoard(closedComp, 'public'), 'public')
    assert.equal(resolveActiveBoard(activeComp, 'auto'), 'public')
    assert.equal(resolveActiveBoard(activeComp, 'private'), 'private')
  })

  test('computes overallBestAccount independently of focused single account', () => {
    const [closedComp, activeComp] = SYNTHETIC_SNAPSHOT.competitions

    // On closedComp, demo-primary IS overall best
    const closedPrimary = evaluateCompetition(closedComp, 'auto', 'acc-1')
    assert.equal(closedPrimary.bestAccount?.accountName, 'demo-primary')
    assert.equal(closedPrimary.overallBestAccount?.accountName, 'demo-primary')

    // On activeComp, focused demo-primary (#38, 0.418) sees overallBestAccount = demo-peer-2 (#30, 0.412)
    const activePrimary = evaluateCompetition(activeComp, 'auto', 'acc-1')
    assert.equal(activePrimary.bestAccount?.accountName, 'demo-primary')
    assert.equal(activePrimary.bestAccount?.rank, 38)
    assert.equal(activePrimary.overallBestAccount?.accountName, 'demo-peer-2')
    assert.equal(activePrimary.overallBestAccount?.rank, 30)
    assert.equal(activePrimary.overallBestAccount?.bestScore, 0.412)
  })

  test('prefers non-test account on exact rank and score tie and populates overallBestTiedNames', () => {
    const tiedComp: CompetitionRecord = {
      ...SYNTHETIC_SNAPSHOT.competitions[1],
      slug: 'tied-demo',
      accounts: {
        'acc-test': {
          accountId: 'acc-test',
          accountName: 'demo-test-a',
          teamName: '',
          isTest: true,
          public: {
            bestScore: 0.5,
            bestAt: '2026-12-08T01:00:00Z',
            submissionCount: 2,
            rank: {
              rank: 10,
              total: 500,
              score: 0.5,
              rankedAt: '2026-12-08T01:00:00Z',
              source: 'same_score_best'
            },
            medal: null,
            unofficialMedal: 'gold'
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 0,
            rank: null,
            medal: null,
            unofficialMedal: null
          },
          lastSyncAt: null,
          syncError: null
        },
        'acc-real': {
          accountId: 'acc-real',
          accountName: 'demo-prod-z',
          teamName: '',
          isTest: false,
          public: {
            bestScore: 0.5,
            bestAt: '2026-12-08T01:00:00Z',
            submissionCount: 2,
            rank: {
              rank: 10,
              total: 500,
              score: 0.5,
              rankedAt: '2026-12-08T01:00:00Z',
              source: 'same_score_best'
            },
            medal: null,
            unofficialMedal: 'gold'
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 0,
            rank: null,
            medal: null,
            unofficialMedal: null
          },
          lastSyncAt: null,
          syncError: null
        }
      }
    }
    const evaluated = evaluateCompetition(tiedComp, 'public', 'acc-real')
    assert.equal(evaluated.bestAccount?.accountName, 'demo-prod-z')
    assert.equal(evaluated.overallBestAccount?.accountName, 'demo-prod-z')
    assert.deepEqual(evaluated.overallBestTiedNames, ['demo-test-a'])
  })
})

describe('4D orthogonal filters, account summaries, KPI & status bar consistency', () => {
  test('supports orthogonal filters + primary/non-test/all account scopes + iteration sorting', () => {
    const comps = SYNTHETIC_SNAPSHOT.competitions

    assert.equal(DEFAULT_FILTERS.sortBy, 'official-deadline')
    const all = filterAndEvaluateCompetitions(comps, DEFAULT_FILTERS)
    assert.equal(all.length, 4)
    // Default official-deadline puts active competitions before closed ones
    assert.equal(all[0].comp.status, 'active')
    const byPercent = filterAndEvaluateCompetitions(comps, { ...DEFAULT_FILTERS, sortBy: 'percent' })
    assert.equal(byPercent[0].comp.slug, 'demo-gold-tabular')

    const primaryOnly = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      accountId: 'acc-1'
    })
    assert.equal(primaryOnly.length, 3)
    assert.equal(
      primaryOnly.every((item) => item.bestAccount?.accountId === 'acc-1'),
      true
    )

    const sortedByIter = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      accountId: 'acc-1',
      sortBy: 'iterations'
    })
    assert.deepEqual(
      sortedByIter.map((x) => x.comp.slug),
      ['demo-gold-tabular', 'demo-active-nlp', 'demo-single-shot']
    )

    const officialOnly = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      groupId: 'grp-4pd',
      officialMedal: 'yes',
      hasLeaderboard: 'yes',
      phase: 'closed'
    })
    assert.deepEqual(
      officialOnly.map((x) => x.comp.slug),
      ['demo-gold-tabular']
    )

    const noLbPapers = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      hasLeaderboard: 'no'
    })
    assert.deepEqual(
      noLbPapers.map((x) => x.comp.slug),
      ['demo-paper-track']
    )

    const nonTestOnly = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      accountId: 'non-test'
    })
    assert.equal(nonTestOnly.length, 3)
  })

  test('computes consistent KPI and status bar for primary account vs all accounts', () => {
    const primarySummary = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'summary')
    assert.equal(primarySummary.visible, true)
    assert.equal(primarySummary.tone, 'success')
    assert.match(primarySummary.text, /^demo-primary · 3\/4场 · 🥇1 🥈0 🥉0 · T10:2$/)
    assert.match(primarySummary.tooltip, /视角：主账号 demo-primary｜筛选：全部/)
    assert.match(primarySummary.tooltip, /比赛：命中 3 \/ 总计 4 场/)

    const allSummary = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'summary', 'all')
    assert.match(allSummary.text, /^全账号 · 4\/4场 · 🥇1 🥈0 🥉0 · T10:2$/)

    const peerSummary = buildStatusBarSummary(
      SYNTHETIC_SNAPSHOT,
      'summary',
      'primary',
      'demo-peer-2'
    )
    assert.match(peerSummary.text, /^demo-peer-2 · 2\/4场 · 🥇0 🥈1 🥉0 · T10:2$/)
    assert.equal(peerSummary.tone, 'accent')

    const evaluatedPrimary = filterAndEvaluateCompetitions(SYNTHETIC_SNAPSHOT.competitions, {
      ...DEFAULT_FILTERS,
      accountId: 'acc-1'
    })
    const kpiPrimary = computeKpiSummary(evaluatedPrimary, SYNTHETIC_SNAPSHOT.competitions.length)
    assert.equal(kpiPrimary.matchedCompetitions, 3)
    assert.equal(kpiPrimary.officialMedals.gold, 1)
    assert.equal(kpiPrimary.unofficialMedals.silver, 1)
    assert.equal(kpiPrimary.top10, 2)

    const accountRows = computeAccountSummaries(
      SYNTHETIC_SNAPSHOT.competitions,
      SYNTHETIC_SNAPSHOT.accounts,
      DEFAULT_FILTERS
    )
    assert.equal(accountRows.length, 3)
    assert.equal(accountRows[0].accountName, 'demo-primary')
    assert.equal(accountRows[0].participated, 3)
    assert.equal(accountRows[1].accountName, 'demo-peer-2')
    assert.equal(accountRows[1].participated, 2)

    const staleSummary = buildStatusBarSummary(
      { ...SYNTHETIC_SNAPSHOT, ok: false, stale: true, error: 'timeout' },
      'summary'
    )
    assert.equal(staleSummary.tone, 'warning')
    assert.match(staleSummary.text, /^⚠ demo-primary · 3\/4场 · /)
    assert.match(staleSummary.tooltip, /缓存降级：timeout/)

    const errorsOnlyOk = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'errors-only')
    assert.equal(errorsOnlyOk.visible, false)

    const offSummary = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'off')
    assert.equal(offSummary.visible, false)
  })
})

describe('v0.3.0 official-deadline default sorting, deadline countdown & structured OpenSOTA', () => {
  function makeStubComp(overrides: Partial<CompetitionRecord>): CompetitionRecord {
    return {
      slug: 'stub',
      title: 'Stub Competition',
      url: 'https://www.kaggle.com/competitions/stub',
      metric: 'AUC',
      direction: 'higher',
      deadline: '2026-12-20T23:59:00Z',
      teamCount: 1000,
      status: 'active',
      awardsMedals: false,
      hasLeaderboard: true,
      groupIds: ['grp-4pd'],
      groupNames: ['4pd 榜单 v0'],
      accounts: {},
      openSota: { public: null, private: null },
      leader: { public: null, private: null },
      lastUpdatedAt: '2026-12-08T00:00:00Z',
      ...overrides
    }
  }

  test('sorts active before closed, official medals first, active deadline asc, closed deadline desc, missing deadline last', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const comps: CompetitionRecord[] = [
      makeStubComp({ slug: 'closed-unofficial-old', title: 'Closed Unofficial Old', status: 'closed', awardsMedals: false, deadline: '2026-09-01T00:00:00Z' }),
      makeStubComp({ slug: 'closed-official-old', title: 'Closed Official Old', status: 'closed', awardsMedals: true, deadline: '2026-10-01T00:00:00Z' }),
      makeStubComp({ slug: 'closed-official-recent', title: 'Closed Official Recent', status: 'closed', awardsMedals: true, deadline: '2026-11-20T00:00:00Z' }),
      makeStubComp({ slug: 'active-unofficial-later', title: 'Active Unofficial Later', status: 'active', awardsMedals: false, deadline: '2027-01-15T00:00:00Z' }),
      makeStubComp({ slug: 'active-unofficial-soon', title: 'Active Unofficial Soon', status: 'active', awardsMedals: false, deadline: '2026-12-12T00:00:00Z' }),
      makeStubComp({ slug: 'active-unofficial-nodl', title: 'Active Unofficial NoDL', status: 'active', awardsMedals: false, deadline: null }),
      makeStubComp({ slug: 'active-official-later', title: 'Active Official Later', status: 'active', awardsMedals: true, deadline: '2027-01-20T00:00:00Z' }),
      makeStubComp({ slug: 'active-official-soon', title: 'Active Official Soon', status: 'active', awardsMedals: true, deadline: '2026-12-14T00:00:00Z' }),
      makeStubComp({ slug: 'active-official-nodl', title: 'Active Official NoDL', status: 'active', awardsMedals: true, deadline: 'not-a-date' })
    ]

    const evaluated = comps.map((c) => evaluateCompetition(c, 'auto', 'all', nowMs))
    const ordered = sortEvaluatedCompetitions(evaluated, 'official-deadline')
    assert.deepEqual(
      ordered.map((x) => x.comp.slug),
      [
        'active-official-soon',
        'active-official-later',
        'active-official-nodl',
        'active-unofficial-soon',
        'active-unofficial-later',
        'active-unofficial-nodl',
        'closed-official-recent',
        'closed-official-old',
        'closed-unofficial-old'
      ]
    )
  })

  test('computes countdown labels and urgency tiers accurately', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const d4 = computeDeadlineInfo('2026-12-12T23:59:00Z', 'active', nowMs)
    assert.equal(d4.urgency, 'urgent')
    assert.equal(d4.label, '剩 4 天')

    const d12h = computeDeadlineInfo('2026-12-09T12:00:00Z', 'active', nowMs)
    assert.equal(d12h.urgency, 'urgent')
    assert.equal(d12h.label, '剩 12 小时')

    const d20 = computeDeadlineInfo('2026-12-29T00:00:00Z', 'active', nowMs)
    assert.equal(d20.urgency, 'soon')
    assert.equal(d20.label, '剩 20 天')

    const d90 = computeDeadlineInfo('2027-03-10T00:00:00Z', 'active', nowMs)
    assert.equal(d90.urgency, 'normal')
    assert.match(d90.label, /^剩 \d+ 天$/)

    const closed = computeDeadlineInfo('2026-11-01T00:00:00Z', 'closed', nowMs)
    assert.equal(closed.urgency, 'closed')
    assert.equal(closed.label, '已截止')

    const missing = computeDeadlineInfo(null, 'active', nowMs)
    assert.equal(missing.urgency, 'unknown')
    assert.equal(missing.label, '待定截止')
  })

  test('produces structured OpenSOTA comparison across beat/tied/behind/unranked/none and both directions', () => {
    const baseSota = {
      board: 'public' as const,
      score: 0.9000,
      title: 'Baseline Notebook',
      url: 'https://www.kaggle.com/code/demo-author/baseline',
      author: 'demo-author',
      source: 'kaggle',
      discoveredAt: '2026-12-01T00:00:00Z',
      projectedRankMin: 42,
      projectedTotal: 1000,
      projectedPercent: 4.2
    }

    const higherComp = makeStubComp({
      direction: 'higher',
      openSota: { public: baseSota, private: null }
    })

    const beatHigher = compareWithSota(higherComp, 'public', 0.90297)
    assert.equal(beatHigher.status, 'beat')
    assert.equal(beatHigher.surpassed, true)
    assert.equal(beatHigher.deltaText, '+0.00297')
    assert.ok((beatHigher.advantageDelta ?? 0) > 0)
    assert.equal(beatHigher.projectedRank, 42)
    assert.equal(beatHigher.author, 'demo-author')

    const behindHigher = compareWithSota(higherComp, 'public', 0.884)
    assert.equal(behindHigher.status, 'behind')
    assert.equal(behindHigher.surpassed, false)
    assert.equal(behindHigher.deltaText, '-0.016')
    assert.ok((behindHigher.advantageDelta ?? 0) < 0)

    const tiedHigher = compareWithSota(higherComp, 'public', 0.9000)
    assert.equal(tiedHigher.status, 'tied')
    assert.equal(tiedHigher.tied, true)
    assert.equal(tiedHigher.surpassed, false)

    const unranked = compareWithSota(higherComp, 'public', null)
    assert.equal(unranked.status, 'unranked')
    assert.equal(unranked.deltaScore, null)

    const none = compareWithSota(higherComp, 'private', 0.95)
    assert.equal(none.status, 'none')
    assert.equal(none.sota, null)

    // Lower-is-better metric (e.g. RMSE)
    const lowerComp = makeStubComp({
      metric: 'RMSE',
      direction: 'lower',
      openSota: { public: { ...baseSota, score: 0.431 }, private: null }
    })
    const beatLower = compareWithSota(lowerComp, 'public', 0.418)
    assert.equal(beatLower.status, 'beat')
    assert.equal(beatLower.surpassed, true)
    assert.equal(beatLower.deltaText, '-0.013')
    assert.ok((beatLower.advantageDelta ?? 0) > 0)
  })
})

describe('v0.4.0 optimization tracking: dual-track mapping, GPU aggregation & onlyRunning filter', () => {
  test('normalizes server names, extracts compact GPU models, and compresses consecutive GPU index ranges', () => {
    assert.equal(normalizeServerName('local'), 'gpu3')
    assert.equal(normalizeServerName('LOCAL'), 'gpu3')
    assert.equal(normalizeServerName('gpu16'), 'gpu16')

    assert.equal(compactGpuModel('NVIDIA A100-SXM4-80GB'), 'A100')
    assert.equal(compactGpuModel('NVIDIA H100 80GB HBM3'), 'H100')
    assert.equal(compactGpuModel('NVIDIA GeForce RTX 3090'), '3090')
    assert.equal(compactGpuModel('NVIDIA L40S'), 'L40S')

    assert.equal(compressGpuIndices([4, 6]), '4,6')
    assert.equal(compressGpuIndices([2, 3, 4, 5, 6, 7]), '2-7')
    assert.equal(compressGpuIndices([1, 2, 3, 4]), '1-4')
    assert.equal(compressGpuIndices([0, 1, 2, 3, 5, 7]), '0-3,5,7')
    assert.equal(compressGpuIndices([4, 5]), '4,5')

    const leases: GpuLeaseRecord[] = [
      { server: 'gpu81', gpuIndex: 2, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 92, taskName: 'santa-g2' },
      { server: 'local', gpuIndex: 6, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 88, taskName: 'santa-g6' },
      { server: 'local', gpuIndex: 4, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 94, taskName: 'santa-g4' },
      { server: 'gpu16', gpuIndex: 2, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 80, taskName: 'santa-16-2' },
      { server: 'gpu16', gpuIndex: 3, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 90, taskName: 'santa-16-3' },
      { server: 'gpu16', gpuIndex: 4, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 98, taskName: 'santa-16-4' },
      { server: 'gpu81', gpuIndex: 1, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 100, taskName: 'santa-g1' },
      { server: 'gpu81', gpuIndex: 3, gpuModel: 'NVIDIA A100-SXM4-80GB', utilPercent: 94, taskName: 'santa-g3' }
    ]
    const summary = summarizeCompetitionGpus(leases)
    assert.ok(summary)
    assert.equal(summary.count, 8)
    assert.equal(summary.modelSummary, '8×A100')
    assert.equal(summary.machineSpec, 'gpu3:4,6 · gpu16:2-4 · gpu81:1-3')
    assert.equal(summary.avgUtilPercent, 92)
  })

  test('maps competition slugs via comp: metadata, exact slug substring, alias table & rehab cross-subject distinction', () => {
    const slugs = [
      'enveda-CASMI26-molecule-id-mass-spectra',
      'santa-2026',
      'google-verifiable-quantum-circuit-compilation',
      'name-that-llm',
      'generalist-gaming-agent',
      'squares-in-squares',
      'neurips-2026-smart-buildings',
      'low-cost-motor-imagery-decoding-for-rehab',
      'low-cost-motor-imagery-decoding-for-rehab-cross-subject',
      'climx-main-track',
      'one-dollar'
    ]

    assert.equal(
      matchCompetitionSlugFromText('enveda-v3gold-wave2-gpu0', slugs),
      'enveda-CASMI26-molecule-id-mass-spectra'
    )
    assert.equal(matchCompetitionSlugFromText('santa-triwalk-v3-gpu81-g1', slugs), 'santa-2026')
    assert.equal(
      matchCompetitionSlugFromText('dfthc-v52-gpu5', slugs),
      'google-verifiable-quantum-circuit-compilation'
    )
    assert.equal(
      matchCompetitionSlugFromText('quantum-circuit-compilation', slugs),
      'google-verifiable-quantum-circuit-compilation'
    )
    assert.equal(matchCompetitionSlugFromText('ntl-logprob-5fold', slugs), 'name-that-llm')
    // Ensure short alias does not false-match inside unrelated words
    assert.equal(matchCompetitionSlugFromText('gentle-monthly-job', slugs), null)
    assert.equal(matchCompetitionSlugFromText('gga-cpu-gold-v2', slugs), 'generalist-gaming-agent')
    assert.equal(
      matchCompetitionSlugFromText('rehab-cross-subject-eeg', slugs),
      'low-cost-motor-imagery-decoding-for-rehab-cross-subject'
    )
    assert.equal(
      matchCompetitionSlugFromText('rehab-single-subject-eeg', slugs),
      'low-cost-motor-imagery-decoding-for-rehab'
    )
    assert.equal(matchCompetitionSlugFromText('unrelated-custom-job', slugs), null)

    // Orca Item binding: prefers first-line `comp:` metadata, falls back to title, ignores body mentions
    assert.equal(
      matchCompetitionSlugForItem(
        'depends_on: none | priority: P0 | comp: enveda-CASMI26-molecule-id-mass-spectra\nbody...',
        '[P0] Generic Title',
        slugs
      ),
      'enveda-CASMI26-molecule-id-mass-spectra'
    )
    assert.equal(
      matchCompetitionSlugForItem(
        'depends_on: none | priority: P2 | track: rsi\nMentions enveda in line 2 only',
        '[P2] Dashboard calibration helper',
        slugs
      ),
      null
    )
    assert.equal(isActiveOrcaItemStatus('waiting'), true)
    assert.equal(isActiveOrcaItemStatus('in-progress'), true)
    assert.equal(isActiveOrcaItemStatus('needs-you'), true)
    assert.equal(isActiveOrcaItemStatus('planned'), false)
  })

  test('filters competitions orthogonally with onlyRunning (active GPU OR active Orca item)', () => {
    const opt: OptimizationTrackingSnapshot = {
      enabled: true,
      sampledAt: 1_765_000_000_000,
      gpuPool: {
        ok: true,
        sampledAt: 1_765_000_000_000,
        activeLeaseCount: 2,
        leases: [
          {
            server: 'gpu3',
            gpuIndex: 0,
            gpuModel: 'NVIDIA A100-SXM4-80GB',
            utilPercent: 95,
            taskName: 'demo-active-nlp-train',
            matchedSlug: 'demo-active-nlp'
          }
        ],
        unmatchedLeases: [
          {
            server: 'gpu3',
            gpuIndex: 7,
            gpuModel: 'NVIDIA A100-SXM4-80GB',
            utilPercent: 50,
            taskName: 'adhoc-sandbox-run'
          }
        ]
      },
      orcaItems: {
        ok: true,
        botName: 'demo-bot',
        items: [
          {
            number: 5,
            status: 'waiting',
            title: 'Waiting optimization item',
            waitText: 'Wait until next gate',
            activeWorkers: 0,
            matchedSlug: 'demo-gold-tabular'
          },
          {
            number: 99,
            status: 'planned',
            title: 'Planned only item',
            activeWorkers: 0,
            matchedSlug: 'demo-paper-nolb'
          }
        ]
      },
      ledger: { ok: true, bySlug: {} }
    }

    const idx = buildOptimizationIndex(opt, SYNTHETIC_SNAPSHOT.competitions)
    assert.equal(idx.get('demo-active-nlp')?.isRunning, true)
    assert.equal(idx.get('demo-gold-tabular')?.isRunning, true)
    assert.equal(idx.get('demo-paper-nolb')?.isRunning, false)

    const runningOnly = filterAndEvaluateCompetitions(
      SYNTHETIC_SNAPSHOT.competitions,
      { ...DEFAULT_FILTERS, accountId: 'all', onlyRunning: true },
      Date.parse('2026-12-09T00:00:00Z'),
      opt
    )
    assert.deepEqual(
      runningOnly.map((x) => x.comp.slug),
      ['demo-active-nlp', 'demo-gold-tabular']
    )

    // Orthogonal combination: onlyRunning + phase='active'
    const runningActive = filterAndEvaluateCompetitions(
      SYNTHETIC_SNAPSHOT.competitions,
      { ...DEFAULT_FILTERS, accountId: 'all', onlyRunning: true, phase: 'active' },
      Date.parse('2026-12-09T00:00:00Z'),
      opt
    )
    assert.deepEqual(
      runningActive.map((x) => x.comp.slug),
      ['demo-active-nlp']
    )
  })
})

describe('v0.5.0 UiFilterState normalization, filtered summary & filter-synced status bar', () => {
  test('normalizes malformed inputs, legacy ended phase, accountScope aliases & long search strings', () => {
    assert.deepEqual(normalizeUiFilterState(null), DEFAULT_UI_FILTERS)
    assert.deepEqual(normalizeUiFilterState('invalid'), DEFAULT_UI_FILTERS)

    const normalized = normalizeUiFilterState({
      accountScope: 'single',
      selectedAccount: 'acc-2',
      groupId: 'grp-4pd\n',
      officialMedal: 'yes',
      hasLeaderboard: 'invalid',
      phase: 'ended',
      boardMode: 'private',
      onlyRunning: 1,
      search: 'x'.repeat(200)
    })
    assert.equal(normalized.accountId, 'acc-2')
    assert.equal(normalized.groupId, 'grp-4pd')
    assert.equal(normalized.officialMedal, 'yes')
    assert.equal(normalized.hasLeaderboard, 'all')
    assert.equal(normalized.phase, 'closed')
    assert.equal(normalized.boardMode, 'private')
    assert.equal(normalized.onlyRunning, true)
    assert.equal(normalized.search.length, 120)

    const allScope = normalizeUiFilterState({ accountScope: 'all' })
    assert.equal(allScope.accountId, 'all')
  })

  test('computes matched/total counts, dynamic scope prefix, and rich tooltip across filter combinations', () => {
    const nowMs = Date.parse('2026-12-09T08:30:45Z')
    const snapWithOpt = {
      ...SYNTHETIC_SNAPSHOT,
      collectedAt: nowMs,
      optimization: {
        enabled: true,
        sampledAt: nowMs,
        gpuPool: {
          ok: true,
          sampledAt: nowMs,
          activeLeaseCount: 3,
          leases: [
            {
              server: 'gpu3',
              gpuIndex: 0,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 92,
              taskName: 'demo-active-nlp-run',
              matchedSlug: 'demo-active-nlp'
            },
            {
              server: 'gpu16',
              gpuIndex: 1,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 88,
              taskName: 'demo-gold-tabular-run',
              matchedSlug: 'demo-gold-tabular'
            }
          ],
          unmatchedLeases: [
            {
              server: 'gpu81',
              gpuIndex: 2,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 60,
              taskName: 'adhoc-job'
            }
          ]
        },
        orcaItems: {
          ok: true,
          botName: 'demo-bot',
          items: [
            {
              number: 101,
              status: 'waiting',
              title: 'Waiting on demo-single-shot',
              activeWorkers: 0,
              matchedSlug: 'demo-single-shot'
            }
          ]
        },
        ledger: { ok: true, bySlug: {} }
      }
    }

    // Combo 1: primary account + 4PD + hasLeaderboard + active + onlyRunning -> demo-active-nlp (1/4)
    const c1 = evaluateFilteredBoardSummary(
      snapWithOpt,
      {
        accountId: 'acc-1',
        groupId: 'grp-4pd',
        officialMedal: 'no',
        hasLeaderboard: 'yes',
        phase: 'active',
        onlyRunning: true,
        search: ''
      },
      { nowMs }
    )
    assert.equal(c1.matchedCount, 1)
    assert.equal(c1.totalCount, 4)
    assert.equal(c1.filteredCompetitions[0].comp.slug, 'demo-active-nlp')
    assert.equal(c1.optimizationSummary.globalActiveGpuCount, 3)
    assert.equal(c1.optimizationSummary.filteredActiveGpuCount, 1)
    assert.equal(c1.optimizationSummary.globalRunningCompCount, 2)
    assert.equal(c1.optimizationSummary.globalWaitingCompCount, 1)

    const sb1 = buildStatusBarSummary(
      snapWithOpt,
      'summary',
      'primary',
      '',
      {
        accountId: 'acc-1',
        groupId: 'grp-4pd',
        officialMedal: 'no',
        hasLeaderboard: 'yes',
        phase: 'active',
        onlyRunning: true,
        search: ''
      },
      nowMs
    )
    assert.equal(sb1.text, 'demo-primary · 1/4场 · 🥇0 🥈0 🥉0 · T10:1')
    assert.match(sb1.tooltip, /视角：主账号 demo-primary｜筛选：仅看在跑 · 4pd 榜单 v0 · 无官方牌 · 仅有LB · 进行中/)
    assert.match(sb1.tooltip, /比赛：命中 1 \/ 总计 4 场（进行中 1 · 已结束 0）/)
    assert.match(sb1.tooltip, /奖牌：🥇0 🥈0 🥉0｜Top1% 0 · Top5% 1 · Top10% 1/)
    assert.match(sb1.tooltip, /算力与任务：3×A100 · 2 场在训 · 1 场等待（筛选内 1×A100）/)
    assert.match(sb1.tooltip, /数据源：SSH gpu3_ali · 更新于 \d{2}:\d{2}:\d{2}/)

    // Combo 1b: officialMedal='yes' matches demo-gold-tabular (1/4) with 1 gold
    const sbOfficial = buildStatusBarSummary(
      snapWithOpt,
      'summary',
      'primary',
      '',
      { accountId: 'acc-1', groupId: 'grp-4pd', officialMedal: 'yes' },
      nowMs
    )
    assert.equal(sbOfficial.text, 'demo-primary · 1/4场 · 🥇1 🥈0 🥉0 · T10:1')
    assert.match(sbOfficial.tooltip, /筛选：4pd 榜单 v0 · 官方有牌/)

    // Combo 2: all accounts with no filters -> still displays 4/4场
    const sbAll = buildStatusBarSummary(
      snapWithOpt,
      'summary',
      'primary',
      '',
      { accountId: 'all' },
      nowMs
    )
    assert.equal(sbAll.text, '全账号 · 4/4场 · 🥇1 🥈0 🥉0 · T10:2')
    assert.match(sbAll.tooltip, /视角：全部账号｜筛选：全部/)

    // Combo 3: search filter narrows down to 1 competition
    const sbSearch = buildStatusBarSummary(
      snapWithOpt,
      'summary',
      'primary',
      '',
      { accountId: 'all', search: 'Paper' },
      nowMs
    )
    assert.equal(sbSearch.text, '全账号 · 1/4场 · 🥇0 🥈0 🥉0 · T10:0')
    assert.match(sbSearch.tooltip, /筛选：搜:Paper/)

    // Combo 4: single peer account + closed
    const sbPeer = buildStatusBarSummary(
      snapWithOpt,
      'summary',
      'primary',
      '',
      { accountId: 'acc-2', phase: 'closed' },
      nowMs
    )
    assert.equal(sbPeer.text, 'demo-peer-2 · 1/4场 · 🥇0 🥈1 🥉0 · T10:1')
    assert.match(sbPeer.tooltip, /视角：单账号 demo-peer-2｜筛选：已结束/)
  })
})

describe('v0.6.0 status normalization, cloud scoring, unbound active items & three-way SOTA', () => {
  test('normalizes underscore in_progress / needs_you equivalently to hyphenated states across filters & priority', () => {
    assert.equal(normalizeOrcaItemStatus('in_progress'), 'in-progress')
    assert.equal(normalizeOrcaItemStatus('IN_PROGRESS'), 'in-progress')
    assert.equal(normalizeOrcaItemStatus('needs_you'), 'needs-you')
    assert.equal(normalizeOrcaItemStatus('needs-you'), 'needs-you')
    assert.equal(normalizeOrcaItemStatus(' waiting '), 'waiting')
    assert.equal(normalizeOrcaItemStatus(null), 'unknown')

    assert.equal(isActiveOrcaItemStatus('in_progress'), true)
    assert.equal(isActiveOrcaItemStatus('needs_you'), true)
    assert.equal(isActiveOrcaItemStatus('planned'), false)

    assert.equal(isRunningOrcaItem({ status: 'in_progress', activeWorkers: 0 }), true)
    assert.equal(isRunningOrcaItem({ status: 'waiting', activeWorkers: 1 }), true)
    assert.equal(isRunningOrcaItem({ status: 'waiting', activeWorkers: 0 }), false)
    assert.equal(isRunningOrcaItem({ status: 'done', activeWorkers: 2 }), false)

    // Bind ClimX and ROGII aliases, while keeping track: rsi2 framework items unbound
    const slugs = ['climx-main-track', 'rogii-2-wellbore-curve-tracing', 'demo-active-nlp']
    assert.equal(
      matchCompetitionSlugForItem(
        'depends_on: none | priority: P1 | track: rsi | comp: climx-main-track\nbody',
        'ClimX Sprint',
        slugs
      ),
      'climx-main-track'
    )
    assert.equal(
      matchCompetitionSlugForItem('', 'ROGII Wellbore Curve Tracing sprint', slugs),
      'rogii-2-wellbore-curve-tracing'
    )
    assert.equal(
      matchCompetitionSlugForItem(
        'depends_on: item:217 | priority: P1 | track: rsi2 | due: 2026-12-15\nbody',
        '[P1 · rsi2] ClimX NetCDF image build',
        slugs
      ),
      null
    )
  })

  test('aggregates unboundActiveItems (filtering waiting/planned), running tasks, workers & cloud scoring into onlyRunning', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z')
    const opt: OptimizationTrackingSnapshot = {
      enabled: true,
      sampledAt: nowMs,
      gpuPool: { ok: true, activeLeaseCount: 0, leases: [], unmatchedLeases: [] },
      orcaItems: {
        ok: true,
        botName: 'demo-bot',
        items: [
          {
            number: 214,
            status: 'in_progress',
            title: 'Active NLP 0-GPU worker sprint',
            activeWorkers: 1,
            matchedSlug: 'demo-active-nlp'
          },
          {
            number: 217,
            status: 'in_progress',
            title: '[P1 · rsi2] Framework defect fix '.repeat(5),
            waitText: 'Working on stage 1.5 timeout '.repeat(6),
            activeWorkers: 1
          },
          {
            number: 216,
            status: 'needs_you',
            title: '[P1 · rsi2] Need approval on release policy',
            activeWorkers: 0
          },
          {
            number: 202,
            status: 'waiting',
            title: '[P1 · rsi2] Waiting unbound evolution job',
            activeWorkers: 0
          },
          {
            number: 219,
            status: 'planned',
            title: '[P1 · rsi2] Planned image rebuild',
            activeWorkers: 0
          }
        ]
      },
      ledger: { ok: true, bySlug: {} },
      cloudScoring: {
        ok: true,
        bySlug: {
          'demo-single-shot': {
            count: 2,
            items: [
              { accountName: 'demo-primary', submittedAt: '2026-12-09T11:30:00Z' },
              { accountName: 'demo-peer-2', submittedAt: '2026-12-09T10:15:00Z' }
            ]
          }
        }
      }
    }

    const summary = computeOptimizationSummary(opt, SYNTHETIC_SNAPSHOT.competitions)
    assert.equal(summary.runningTaskCount, 2) // #214 + #217
    assert.equal(summary.needsYouTaskCount, 1) // #216
    assert.equal(summary.activeWorkerCount, 2) // #214 (1) + #217 (1)
    assert.equal(summary.cloudScoringCount, 2)
    assert.equal(summary.cloudScoringCompCount, 1)
    // Only unbound in_progress (#217) & needs_you (#216); waiting (#202) & planned (#219) excluded
    assert.deepEqual(
      summary.unboundActiveItems.map((x) => x.number),
      [217, 216]
    )
    assert.equal(summary.unboundActiveItems[0].status, 'in-progress')
    assert.equal(summary.unboundActiveItems[1].status, 'needs-you')
    assert.ok(summary.unboundActiveItems[0].title.length <= 96)
    assert.ok((summary.unboundActiveItems[0].waitText || '').length <= 120)

    // onlyRunning includes BOTH 0-GPU in_progress (#214) AND cloud-scoring-only (demo-single-shot)!
    const idx = buildOptimizationIndex(opt, SYNTHETIC_SNAPSHOT.competitions)
    assert.equal(idx.get('demo-active-nlp')?.isRunning, true)
    assert.equal(idx.get('demo-active-nlp')?.hasRunningItem, true)
    assert.equal(idx.get('demo-single-shot')?.isRunning, true)
    assert.equal(idx.get('demo-single-shot')?.cloudScoringCount, 2)

    const running = filterAndEvaluateCompetitions(
      SYNTHETIC_SNAPSHOT.competitions,
      { ...DEFAULT_FILTERS, accountId: 'all', onlyRunning: true },
      nowMs,
      opt,
      'acc-1'
    )
    assert.deepEqual(
      running.map((x) => x.comp.slug).sort(),
      ['demo-active-nlp', 'demo-single-shot']
    )

    // Status bar tooltip surfaces running tasks, workers, and cloud scoring even with 0 GPU
    const sb = buildStatusBarSummary(
      { ...SYNTHETIC_SNAPSHOT, collectedAt: nowMs, optimization: opt },
      'summary',
      'primary',
      '',
      { accountId: 'all' },
      nowMs
    )
    assert.match(sb.tooltip, /算力与任务：0 GPU · 任务 2 在跑\(2W\) · 云端 2 单计分/)
  })

  test('computes primary vs overall vs OpenSOTA three-way metrics and KPI breakdown cleanly', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const evaluated = filterAndEvaluateCompetitions(
      SYNTHETIC_SNAPSHOT.competitions,
      { ...DEFAULT_FILTERS, accountId: 'all' },
      nowMs,
      null,
      'acc-1'
    )
    const nlp = evaluated.find((x) => x.comp.slug === 'demo-active-nlp')!
    assert.equal(nlp.primaryAccount?.accountId, 'acc-1')
    assert.equal(nlp.overallBestAccount?.accountId, 'acc-2')
    // Lower-is-better: primary 0.418 vs OpenSOTA 0.405 -> behind (+0.013); overall 0.412 -> behind (+0.007)
    assert.equal(nlp.primarySotaComparison.status, 'behind')
    assert.equal(nlp.overallSotaComparison.status, 'behind')

    const gold = evaluated.find((x) => x.comp.slug === 'demo-gold-tabular')!
    assert.equal(gold.primaryAccount?.accountId, 'acc-1')
    assert.equal(gold.overallBestAccount?.accountId, 'acc-1')
    assert.equal(gold.primarySotaComparison.status, 'beat')
    assert.equal(gold.overallSotaComparison.status, 'beat')

    const kpi = computeKpiSummary(evaluated, SYNTHETIC_SNAPSHOT.competitions.length)
    assert.equal(kpi.primaryOfficialMedals.gold, 1)
    assert.equal(kpi.overallOfficialMedals.gold, 1)
    assert.equal(kpi.primarySurpassedSota, 1)
    assert.equal(kpi.primaryWithSota, 2)
    assert.equal(kpi.overallSurpassedSota, 1)
    assert.equal(kpi.overallWithSota, 2)

    assert.equal(formatAccountShortName('alpha', 6), 'alpha')
    assert.equal(formatAccountShortName('demo-peer-2', 6), 'demo…')
    assert.equal(formatAccountShortName('jane doe', 6), 'jane')
    assert.equal(formatCompactScore(124913), '124,913')
    assert.equal(formatCompactScore(33.62821), '33.628')
    assert.equal(formatCompactSignedDelta(-0.01612), '-0.0161')
    assert.equal(formatCompactSignedDelta(0.00297), '+0.00297')
  })
})

describe('v0.6.2 RSI Docker indexing, onlyRunning filter & status bar tooltip', () => {
  test('includes rsiDockerCount > 0 in onlyRunning filter, summary counts, and status-bar tooltip', () => {
    const nowMs = Date.parse('2026-12-09T12:30:00Z')
    const snapWithDocker: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      optimization: {
        enabled: true,
        sampledAt: nowMs,
        gpuPool: {
          ok: true,
          sampledAt: nowMs,
          activeLeaseCount: 0,
          leases: [],
          unmatchedLeases: []
        },
        orcaItems: {
          ok: true,
          botName: 'rsi-kaggle',
          items: []
        },
        ledger: { ok: true, bySlug: {} },
        rsiDockerAvailable: true,
        rsiDockerContainers: [
          {
            containerName: 'demo-active-nlp-v862-a',
            imageTag: 'v8.6.2',
            statusText: 'Up 28 minutes',
            competition: 'demo-active-nlp',
            stage: 'workers',
            round: 1
          },
          {
            containerName: 'hungry_booth',
            imageTag: 'v8.6.2',
            statusText: 'Up 12 seconds',
            competition: null
          }
        ]
      }
    }

    const summary = computeOptimizationSummary(snapWithDocker.optimization, snapWithDocker.competitions)
    assert.equal(summary.rsiDockerAvailable, true)
    assert.equal(summary.rsiDockerCount, 2)
    assert.equal(summary.rsiDockerCompCount, 1)

    const idx = buildOptimizationIndex(snapWithDocker.optimization, snapWithDocker.competitions)
    const nlpOpt = idx.get('demo-active-nlp')!
    assert.equal(nlpOpt.hasActiveRsiDocker, true)
    assert.equal(nlpOpt.rsiDockerCount, 1)
    assert.equal(nlpOpt.isRunning, true)

    const onlyRunningList = filterAndEvaluateCompetitions(
      snapWithDocker.competitions,
      { ...DEFAULT_FILTERS, onlyRunning: true },
      nowMs,
      snapWithDocker.optimization,
      'acc-1'
    )
    assert.deepEqual(
      onlyRunningList.map((c) => c.comp.slug),
      ['demo-active-nlp']
    )

    const bar = buildStatusBarSummary(snapWithDocker, 'summary', 'primary', '', DEFAULT_UI_FILTERS, nowMs)
    assert.equal(bar.visible, true)
    assert.ok(bar.tooltip.length <= 256, `tooltip too long: ${bar.tooltip.length}`)
    assert.match(bar.tooltip, /RSI Docker: 2 在跑/)
    assert.match(bar.tooltip, /demo-active-nlp/)

    // Zero running containers when Docker probe is available
    const snapZero: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      optimization: {
        enabled: true,
        sampledAt: nowMs,
        gpuPool: { ok: true, sampledAt: nowMs, activeLeaseCount: 0, leases: [], unmatchedLeases: [] },
        orcaItems: { ok: true, botName: 'rsi-kaggle', items: [] },
        ledger: { ok: true, bySlug: {} },
        rsiDockerAvailable: true,
        rsiDockerContainers: []
      }
    }
    const barZero = buildStatusBarSummary(snapZero, 'summary', 'primary', '', DEFAULT_UI_FILTERS, nowMs)
    assert.match(barZero.tooltip, /RSI Docker: 0/)
  })
})

describe('v0.8.2 front-tie ranking & roundInfo preservation in scoring', () => {
  test('preserves front-tie rank across tied accounts and retains optional roundInfo on evaluated competition', () => {
    const baseComp = SYNTHETIC_SNAPSHOT.competitions[0]
    const tiedComp: CompetitionRecord = {
      ...baseComp,
      roundInfo: {
        roundLabel: 'Round 2',
        leaderboardResetAt: '2026-11-20T13:05:34Z',
        resetNote: 'Round 2 reset',
        resetEvidenceUrl: 'https://www.kaggle.com/competitions/demo/discussion/1'
      },
      accounts: {
        'acc-1': {
          ...baseComp.accounts['acc-1'],
          public: {
            ...baseComp.accounts['acc-1'].public,
            bestScore: 0.9123,
            rank: {
              rank: 42,
              total: 1000,
              score: 0.9123,
              rankedAt: '2026-12-10T00:00:00Z',
              source: 'same_score_best'
            },
            medal: 'silver'
          }
        },
        'acc-2': {
          ...baseComp.accounts['acc-2'],
          public: {
            ...baseComp.accounts['acc-2'].public,
            bestScore: 0.9123,
            rank: {
              rank: 42,
              total: 1000,
              score: 0.9123,
              rankedAt: '2026-12-10T00:00:00Z',
              source: 'same_score_best'
            },
            medal: 'silver'
          }
        }
      }
    }

    const ev = evaluateCompetition(tiedComp, 'public', 'all', Date.parse('2026-12-10T12:00:00Z'), 'acc-1')
    assert.equal(ev.bestAccount?.rank, 42)
    assert.equal(ev.overallBestAccount?.rank, 42)
    assert.equal(ev.overallBestTiedNames.length, 1)
    assert.deepEqual(
      ev.participatingAccounts.map((a) => a.rank),
      [42, 42]
    )
    assert.equal(ev.comp.roundInfo?.roundLabel, 'Round 2')
  })
})

describe('v0.8.3 daily submission quota resolution & perspective focus', () => {
  test('resolves sparse defaults, official entries, limit overrides, and rejects closed/non-LB/invalid limits', () => {
    const baseComp = SYNTHETIC_SNAPSHOT.competitions[0]
    const activeComp = {
      ...baseComp,
      status: 'active' as const,
      hasLeaderboard: true,
      dailyQuota: {
        limit: 5,
        resetAt: '2026-12-16T00:00:00Z',
        accounts: {
          'acc-1': {
            remaining: 3,
            used: 2,
            source: 'official+subs' as const,
            checkedAt: '2026-12-15T00:01:00Z'
          },
          'acc-special': {
            remaining: 1,
            used: 9,
            limit: 10,
            source: 'official' as const,
            checkedAt: '2026-12-15T00:02:00Z'
          }
        }
      }
    }

    // Matching account returns stored entry
    const q1 = resolveCompetitionDailyQuota(activeComp, 'acc-1')
    assert.deepEqual(q1, {
      remaining: 3,
      used: 2,
      limit: 5,
      source: 'official+subs',
      checkedAt: '2026-12-15T00:01:00Z',
      resetAt: '2026-12-16T00:00:00Z'
    })

    // Per-account limit override respected
    const qSpecial = resolveCompetitionDailyQuota(activeComp, 'acc-special')
    assert.equal(qSpecial?.limit, 10)
    assert.equal(qSpecial?.remaining, 1)
    assert.equal(qSpecial?.used, 9)

    // Omitted sparse account (zero submissions / unchecked) resolves to full quota
    const qSparse = resolveCompetitionDailyQuota(activeComp, 'acc-unseen')
    assert.deepEqual(qSparse, {
      remaining: 5,
      used: 0,
      limit: 5,
      source: 'estimated',
      checkedAt: null,
      resetAt: '2026-12-16T00:00:00Z'
    })

    // Closed, isClosed, non-LB, missing dailyQuota, or limit <= 0 all return null
    assert.equal(resolveCompetitionDailyQuota({ ...activeComp, status: 'closed' }, 'acc-1'), null)
    assert.equal(resolveCompetitionDailyQuota({ ...activeComp, isClosed: true }, 'acc-1'), null)
    assert.equal(resolveCompetitionDailyQuota({ ...activeComp, hasLeaderboard: false }, 'acc-1'), null)
    assert.equal(resolveCompetitionDailyQuota({ ...activeComp, dailyQuota: null }, 'acc-1'), null)
    assert.equal(
      resolveCompetitionDailyQuota(
        { ...activeComp, dailyQuota: { limit: 0, resetAt: '2026-12-16T00:00:00Z' } },
        'acc-1'
      ),
      null
    )
  })

  test('focuses strictly on primary account in default/all/non-test views and switches for explicit single account', () => {
    const accounts = SYNTHETIC_SNAPSHOT.accounts
    const primary = accounts[0]
    const peer = accounts[1]

    assert.deepEqual(resolveFocusedDailyQuotaAccount('all', accounts, primary), {
      accountId: primary.id,
      accountName: primary.name
    })
    assert.deepEqual(resolveFocusedDailyQuotaAccount('non-test', accounts, primary), {
      accountId: primary.id,
      accountName: primary.name
    })
    assert.deepEqual(resolveFocusedDailyQuotaAccount(null, accounts, primary), {
      accountId: primary.id,
      accountName: primary.name
    })
    assert.deepEqual(resolveFocusedDailyQuotaAccount(peer.id, accounts, primary), {
      accountId: peer.id,
      accountName: peer.name
    })

    // Tone check including limit=1 & limit=2 full boundary
    assert.equal(getDailyQuotaTone({ remaining: 0, limit: 5 }), 'empty')
    assert.equal(getDailyQuotaTone({ remaining: 2, limit: 5 }), 'low')
    assert.equal(getDailyQuotaTone({ remaining: 1, limit: 2 }), 'low')
    assert.equal(getDailyQuotaTone({ remaining: 2, limit: 2 }), 'full')
    assert.equal(getDailyQuotaTone({ remaining: 1, limit: 1 }), 'full')
    assert.equal(getDailyQuotaTone({ remaining: 3, limit: 5 }), 'full')
  })
})

describe('v0.8.4 OpenSOTA KPI denominator alignment & comparable count breakdown', () => {
  test('uses filtered total as denominator (4 / 14), compact comparable subtext, and full non-comparable tooltip', () => {
    const display = buildSotaKpiDisplay(
      {
        matchedCompetitions: 14,
        surpassedSota: 4,
        withSota: 9,
        primarySurpassedSota: 4,
        primaryWithSota: 9,
        overallSurpassedSota: 5,
        overallWithSota: 10,
        top1: 1,
        top5: 2,
        top10: 4
      },
      { useOverallSota: false, isExplicitOtherSingle: false }
    )

    assert.equal(display.beatCount, 4)
    assert.equal(display.comparableCount, 9)
    assert.equal(display.totalCount, 14)
    assert.equal(display.nonComparableCount, 5)
    assert.equal(display.mainText, '4 / 14')
    assert.equal(display.subText, '可比 9 · Top10% 4场')
    assert.match(
      display.tooltip,
      /共 14 场：4 场超 OpenSOTA · 9 场可对比（其余 5 场缺我方提交或暂无 OpenSOTA 基准）/
    )
    assert.match(display.tooltip, /主 4\/14\(可比9\) · 全 5\/14\(可比10\)/)
    assert.match(display.tooltip, /Top1%: 1 · Top5%: 2 · Top10%: 4/)

    // Overall perspective uses overall beat/comparable while keeping total=14
    const overallDisplay = buildSotaKpiDisplay(
      {
        matchedCompetitions: 14,
        surpassedSota: 4,
        withSota: 9,
        primarySurpassedSota: 4,
        primaryWithSota: 9,
        overallSurpassedSota: 5,
        overallWithSota: 10,
        top1: 1,
        top5: 2,
        top10: 4
      },
      { useOverallSota: true, isExplicitOtherSingle: false }
    )
    assert.equal(overallDisplay.mainText, '5 / 14')
    assert.equal(overallDisplay.subText, '可比 10 · Top10% 4场')
    assert.match(overallDisplay.tooltip, /共 14 场：5 场超 OpenSOTA · 10 场可对比（其余 4 场缺我方提交或暂无 OpenSOTA 基准）/)
  })

  test('renders clean all-comparable, zero-comparable, and empty total=0 boundaries', () => {
    const allComparable = buildSotaKpiDisplay({
      matchedCompetitions: 4,
      surpassedSota: 2,
      withSota: 4,
      primarySurpassedSota: 2,
      primaryWithSota: 4,
      overallSurpassedSota: 3,
      overallWithSota: 4,
      top1: 1,
      top5: 1,
      top10: 2
    })
    assert.equal(allComparable.mainText, '2 / 4')
    assert.equal(allComparable.subText, '全可比 · Top10% 2场')
    assert.equal(allComparable.nonComparableCount, 0)
    assert.match(allComparable.tooltip, /共 4 场：2 场超 OpenSOTA · 全部 4 场可对比/)
    assert.equal(allComparable.tooltip.includes('其余'), false)

    const zeroComparable = buildSotaKpiDisplay({
      matchedCompetitions: 5,
      surpassedSota: 0,
      withSota: 0,
      primarySurpassedSota: 0,
      primaryWithSota: 0,
      overallSurpassedSota: 0,
      overallWithSota: 0,
      top1: 0,
      top5: 0,
      top10: 1
    })
    assert.equal(zeroComparable.mainText, '0 / 5')
    assert.equal(zeroComparable.subText, '可比 0 · Top10% 1场')
    assert.match(zeroComparable.tooltip, /其余 5 场缺我方提交或暂无 OpenSOTA 基准/)

    const emptyTotal = buildSotaKpiDisplay({
      matchedCompetitions: 0,
      surpassedSota: 0,
      withSota: 0,
      primarySurpassedSota: 0,
      primaryWithSota: 0,
      overallSurpassedSota: 0,
      overallWithSota: 0,
      top1: 0,
      top5: 0,
      top10: 0
    })
    assert.equal(emptyTotal.mainText, '0 / 0')
    assert.equal(emptyTotal.subText, 'Top10% 0场')
    assert.match(emptyTotal.tooltip, /当前筛选共 0 场：暂无可对比比赛/)
  })
})

describe('v1.0.1 4PD 15-competition alias rules (Novartis / SiClink / MeDiTwin-MESOGEOS & non-collision)', () => {
  const FOUR_PD_15_COMPETITIONS: ReadonlyArray<{ slug: string; title: string }> = [
    // Closed (4)
    { slug: 'one-dollar', title: 'One Dollar' },
    {
      slug: 'enveda-CASMI26-molecule-id-mass-spectra',
      title: 'Enveda CASMI 2026 - Molecule ID From Mass Spectra'
    },
    {
      slug: 'climx-main-track',
      title: 'ClimX: Extreme-aware climate model emulation'
    },
    {
      slug: 'rogii-2-wellbore-curve-tracing',
      title: 'ROGII Wellbore curves recognition'
    },
    // Active (11)
    { slug: 'name-that-llm', title: 'Name That LLM' },
    { slug: 'neurips-2026-smart-buildings', title: 'Smart Buildings Competition' },
    {
      slug: 'google-verifiable-quantum-circuit-compilation',
      title: 'Google Quantum AI - Verifiable Quantum Circuit Compilation'
    },
    {
      slug: 'low-cost-motor-imagery-decoding-for-rehab',
      title: 'Low Cost Motor Imagery Decoding for Rehab (Single Subject)'
    },
    {
      slug: 'low-cost-motor-imagery-decoding-for-rehab-cross-subject',
      title: 'Low Cost Motor Imagery Decoding for Rehab (Cross Subject)'
    },
    { slug: 'squares-in-squares', title: 'Squares in Squares' },
    {
      slug: 'siclink-mouse-visual-reconstruction-bci-challenge',
      title: 'SiClink Mouse Visual Reconstruction BCI Competition'
    },
    {
      slug: 'mesogeos-plus-one',
      title: 'MeDiTwin: Extending the modalities of the MESOGEOS model'
    },
    {
      slug: 'novartis-breastcancer',
      title: 'Novartis - Breast Cancer Progression Prediction'
    },
    { slug: 'santa-2026', title: 'Santa 2026 - The Elf Calculator' },
    { slug: 'generalist-gaming-agent', title: 'Generalist Gaming Agent' }
  ]

  const FOUR_PD_15_SLUGS = FOUR_PD_15_COMPETITIONS.map((c) => c.slug)

  test('matches siclink-mouse-visual-reconstruction-bci-challenge across case, separators & short aliases', () => {
    const expected = 'siclink-mouse-visual-reconstruction-bci-challenge'
    const samples = [
      'siclink-mouse-visual-reconstruction-bci-challenge',
      'SiClink-Mouse-Visual-Reconstruction-BCI-Challenge',
      'siclink_mouse_visual_reconstruction_bci_challenge',
      'SiClink Mouse Visual Reconstruction BCI Competition',
      'siclink-v2-gpu0',
      'SICLINK baseline a100',
      'mouse-visual-reconstruction-exp3',
      'mouse_visual_reconstruction_r1',
      'Mouse Visual Reconstruction sprint',
      'bci-challenge-fold5',
      'bci_challenge_v1',
      'BCI Challenge decoder',
      'BCI Competition eval'
    ]
    for (const sample of samples) {
      assert.equal(
        matchCompetitionSlugFromText(sample, FOUR_PD_15_SLUGS),
        expected,
        `expected ${sample} to match ${expected}`
      )
    }
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi\nbody notes',
        '[P1 · rsi] SiClink Mouse Visual Reconstruction BCI Competition',
        FOUR_PD_15_SLUGS
      ),
      expected
    )
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi | comp: siclink-mouse-visual-reconstruction-bci-challenge\nbody',
        '[P1] Generic BCI run',
        FOUR_PD_15_SLUGS
      ),
      expected
    )
  })

  test('matches mesogeos-plus-one across case, separators & MeDiTwin/MESOGEOS aliases', () => {
    const expected = 'mesogeos-plus-one'
    const samples = [
      'mesogeos-plus-one',
      'MESOGEOS-PLUS-ONE',
      'mesogeos_plus_one_r2',
      'MESOGEOS Plus One',
      'mesogeos-gpu2-a100',
      'MESOGEOS wildfire baseline',
      'meditwin-v3-gpu0',
      'MeDiTwin: Extending the modalities of the MESOGEOS model',
      'MeDiTwin multimodal fusion'
    ]
    for (const sample of samples) {
      assert.equal(
        matchCompetitionSlugFromText(sample, FOUR_PD_15_SLUGS),
        expected,
        `expected ${sample} to match ${expected}`
      )
    }
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi\nbody notes',
        '[P1 · rsi] MeDiTwin multimodal sprint',
        FOUR_PD_15_SLUGS
      ),
      expected
    )
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi | comp: mesogeos-plus-one\nbody',
        '[P1] Generic wildfire model',
        FOUR_PD_15_SLUGS
      ),
      expected
    )
  })

  test('matches novartis-breastcancer across case, separators & breast-cancer aliases without false positives', () => {
    const expected = 'novartis-breastcancer'
    const samples = [
      'novartis-breastcancer',
      'Novartis-BreastCancer',
      'novartis_breastcancer_v2',
      'novartis',
      'NOVARTIS-gpu0-a100',
      'breastcancer',
      'breastcancer_exp3',
      'breast-cancer',
      'breast_cancer_fold5',
      'Novartis Breast Cancer',
      'Novartis - Breast Cancer Progression Prediction',
      'Breast Cancer Progression baseline'
    ]
    for (const sample of samples) {
      assert.equal(
        matchCompetitionSlugFromText(sample, FOUR_PD_15_SLUGS),
        expected,
        `expected ${sample} to match ${expected}`
      )
    }
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi\nbody notes',
        '[P1 · novartis] Novartis Breast Cancer survival sprint',
        FOUR_PD_15_SLUGS
      ),
      expected
    )
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi | comp: novartis-breastcancer\nbody',
        '[P1] Generic survival model',
        FOUR_PD_15_SLUGS
      ),
      expected
    )
    // Framework track without explicit comp: stays unbound even if title mentions Novartis
    assert.equal(
      matchCompetitionSlugForItem(
        'priority: P1 | track: rsi2\nframework refactor',
        '[P1 · rsi2] Evaluate Novartis & Santa export guard',
        FOUR_PD_15_SLUGS
      ),
      null
    )
    // Unrelated cancer / medical & embedded-substring strings must NOT falsely bind to novartis-breastcancer
    for (const neg of [
      'lung-cancer-detection',
      'cancer-prediction-v1',
      'breast-ultrasound-seg',
      'nonovartis',
      'mybreastcancerous',
      'breast-cancerous',
      'xnovartis-breastcancerx'
    ]) {
      assert.equal(
        matchCompetitionSlugFromText(neg, FOUR_PD_15_SLUGS),
        null,
        `expected ${neg} NOT to match novartis-breastcancer`
      )
    }
  })

  test('covers all 15 4PD competitions without cross-competition alias collisions', () => {
    const ruleSlugs = new Set(COMPETITION_ALIAS_RULES.map((r) => r.slug))
    assert.equal(FOUR_PD_15_COMPETITIONS.length, 15)

    // Every 4PD competition has a rule and matches itself cleanly by both slug and Kaggle title
    for (const comp of FOUR_PD_15_COMPETITIONS) {
      assert.equal(ruleSlugs.has(comp.slug), true, `missing alias rule for ${comp.slug}`)
      assert.equal(
        matchCompetitionSlugFromText(comp.slug, FOUR_PD_15_SLUGS),
        comp.slug,
        `slug mismatch for ${comp.slug}`
      )
      assert.equal(
        matchCompetitionSlugFromText(comp.title, FOUR_PD_15_SLUGS),
        comp.slug,
        `title mismatch for ${comp.slug} (${comp.title})`
      )
    }

    // Every alias of every rule maps back strictly to its own slug
    for (const rule of COMPETITION_ALIAS_RULES) {
      for (const alias of rule.aliases) {
        const probeText = rule.requireAlso
          ? `${alias} ${rule.requireAlso.join(' ')}`
          : alias
        assert.equal(
          matchCompetitionSlugFromText(probeText, FOUR_PD_15_SLUGS),
          rule.slug,
          `alias "${alias}" (probe "${probeText}") collided instead of matching ${rule.slug}`
        )
      }
    }

    // Removed legacy 4PD competitions & unrelated strings do not falsely collide with any 4PD rule
    const non4pdSamples = [
      'gemma-4-developer-agent',
      'memecoins-pump-or-dump',
      'misconception-detection-in-k-12-student-math-workings',
      'obscura',
      'soil-grain-size-from-photos',
      'the-3lc-low-light-detection-challenge',
      'unrelated-cpu-benchmark-job'
    ]
    for (const sample of non4pdSamples) {
      assert.equal(
        matchCompetitionSlugFromText(sample, FOUR_PD_15_SLUGS),
        null,
        `unexpected false match for "${sample}"`
      )
    }
  })
})

describe('v1.0.0 unified board pure scoring: rank_min, Novartis tie, enveda guard, prize, baseline win/loss, URL safety & CV grouping', () => {
  test('buildKaggleCompetitionUrl validates safe Kaggle slugs (including mixed-case) and rejects injection', () => {
    assert.equal(
      buildKaggleCompetitionUrl('novartis-breastcancer'),
      'https://www.kaggle.com/competitions/novartis-breastcancer'
    )
    assert.equal(
      buildKaggleCompetitionUrl('enveda-CASMI26-molecule-id-mass-spectra'),
      'https://www.kaggle.com/competitions/enveda-CASMI26-molecule-id-mass-spectra'
    )
    assert.equal(buildKaggleCompetitionUrl('../evil'), null)
    assert.equal(buildKaggleCompetitionUrl('slug?x=1'), null)
    assert.equal(buildKaggleCompetitionUrl('javascript:alert(1)'), null)
    assert.equal(buildKaggleCompetitionUrl('slug" onclick="x'), null)
    assert.equal(buildKaggleCompetitionUrl(''), null)
  })

  test('normalizePrizeDisplay reads native prize fields cleanly and never fabricates missing prizes', () => {
    assert.deepEqual(normalizePrizeDisplay({ prize: '$150,000', prizeUsd: 150000 }), {
      kind: 'money',
      text: '$150K',
      usd: 150000
    })
    assert.deepEqual(normalizePrizeDisplay({ prize: '$2,100' }), {
      kind: 'money',
      text: '$2.1K',
      usd: 2100
    })
    assert.deepEqual(normalizePrizeDisplay({ reward_text: '$650' }), {
      kind: 'money',
      text: '$650',
      usd: 650
    })
    assert.equal(normalizePrizeDisplay({ prize: 'Knowledge' }), null)
    assert.equal(normalizePrizeDisplay({}), null)
  })

  test('computeBaselineOutcome enforces plain win/loss semantics and never emits + on minimize loss', () => {
    const santaLoss = computeBaselineOutcome(124177, 124161, 'lower')
    assert.equal(santaLoss.kind, 'close')
    assert.equal(santaLoss.tileMain, '差 16')
    assert.equal(santaLoss.tileMain.includes('+'), false)

    const santaWin = computeBaselineOutcome(124100, 124161, 'lower')
    assert.equal(santaWin.kind, 'win')
    assert.match(santaWin.tileMain, /^超 \+/)

    const tie = computeBaselineOutcome(0.71, 0.71, 'higher')
    assert.equal(tie.kind, 'tie')
    assert.equal(tie.tileMain, '打平')

    const pending = computeBaselineOutcome(null, 0.71, 'higher', { pendingCount: 2 })
    assert.equal(pending.kind, 'pending')
    assert.equal(pending.tileMain, '计分中')
  })

  test('Novartis tie-cluster aligns rank_min=#7 with baseline while preserving rawRank=#692, and enveda unselected private is NOT mislabeled as tie', () => {
    const novartisFair = resolveFairRank(
      { rank: 692, rankMin: 7, total: 2489, percent: 27.8, percentMin: 0.2812, bestScore: 0.71 },
      { score: 0.71, projectedRankMin: 7, projectedTotal: 2489, projectedPercent: 0.2811 },
      2489
    )
    assert.equal(novartisFair.rankMin, 7)
    assert.equal(novartisFair.rawRank, 692)
    assert.equal(novartisFair.isTiedCluster, true)

    const cutoffs = {
      board: 'public' as const,
      total: 2489,
      capturedAt: null,
      gold: { tier: 'gold' as const, rank: 14, score: 0.71, displayScore: '0.71' },
      silver: { tier: 'silver' as const, rank: 124, score: 0.71, displayScore: '0.71' },
      bronze: { tier: 'bronze' as const, rank: 248, score: 0.71, displayScore: '0.71' }
    }
    const tie = detectTieCluster({
      isOfficialMedal: true,
      direction: 'higher',
      bestScore: 0.71,
      fairRank: novartisFair,
      cutoffs
    })
    assert.ok(tie)
    assert.equal(tie?.startRank, 7)
    assert.equal(tie?.endRank, 692)

    const medal = computePersonalMedalStatus({
      isOfficialMedal: true,
      isClosed: false,
      direction: 'higher',
      bestScore: 0.71,
      fairRank: novartisFair,
      cutoffs,
      tieCluster: tie
    })
    assert.equal(medal.kind, 'tie')
    assert.equal(medal.text, '并列#7 · 顺位#692 (需>0.71)')

    const nonMedal = computePersonalMedalStatus({
      isOfficialMedal: false,
      isClosed: false,
      direction: 'higher',
      bestScore: 0.8978,
      fairRank: { rankMin: 78, rawRank: 78, total: 165, percentMin: 47.27, rawPercent: 47.27, isTiedCluster: false },
      cutoffs: null,
      tieCluster: null
    })
    assert.equal(nonMedal.kind, 'no-official')
    assert.equal(nonMedal.text, '⚪ 无官方牌 · Top 47.3%')

    const envedaFair = resolveRsiCompetitionFairRank(
      {
        slug: 'enveda-CASMI26-molecule-id-mass-spectra',
        title: 'Enveda CASMI 2026',
        direction: 'maximize',
        competition_status: 'closed',
        is_expired: true,
        team_count: 7275,
        count: 10,
        main_best_private_score: 0.4,
        main_best_private_rank: 2740,
        main_best_private_rank_min: 101,
        main_best_private_percent_min: 1.3883
      },
      'private'
    )
    assert.equal(envedaFair.isTiedCluster, false)
    assert.equal(envedaFair.rankMin, 2740)
    assert.equal(pctToBarPos(0), 100)
    assert.equal(pctToBarPos(25), 50)
    assert.equal(pctToBarPos(100), 0)
  })

  test('CV-scheme auto-grouping, empty-score hiding (preserving running/pending), and competition partition work cleanly', () => {
    const exps = [
      { id: '1', competition: 'santa-2026', title: 'r1', status: 'submitted', cv_score: 124177, cv_scheme: '1000/1000 exact', public_score: 124177, account_role: 'main' },
      { id: '2', competition: 'santa-2026', title: 'r2', status: 'completed', cv_score: 124190, cv_scheme: '1000/1000 exact', account_role: 'unknown' },
      { id: '3', competition: 'santa-2026', title: 'r3', status: 'completed', cv_score: 124250, cv_scheme: 'projected proxy', account_role: 'unknown' },
      { id: '4', competition: 'santa-2026', title: 'r4', status: 'local', account_role: 'unknown' },
      { id: '5', competition: 'santa-2026', title: 'r5', status: 'running', account_role: 'unknown' },
      { id: '6', competition: 'santa-2026', title: 'r6-test', status: 'submitted', cv_score: 124000, public_score: 124000, account_role: 'test', account: 'maqiancheng93' }
    ]
    assert.equal(isEmptyScoreExperiment(exps[3]), true)
    assert.equal(isEmptyScoreExperiment(exps[4]), false)
    assert.equal(classifyExperimentCvScheme(exps[0]).key, 'exact_1000')
    assert.equal(classifyExperimentCvScheme(exps[2]).key, 'projected')

    const compMap = new Map([
      ['santa-2026', { slug: 'santa-2026', title: 'Santa 2026', direction: 'minimize', competition_status: 'active', is_expired: false, count: 5 }]
    ])
    const hidden = filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, hideEmpty: true }, compMap)
    assert.equal(hidden.hiddenEmptyCount, 1)
    assert.equal(hidden.visible.length, 4)

    const shown = filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, hideEmpty: false }, compMap)
    assert.equal(shown.hiddenEmptyCount, 0)
    assert.equal(shown.visible.length, 5)

    const buckets = groupExperimentsByCvScheme(hidden.visible.slice(0, 3))
    assert.equal(buckets.length, 2)
    assert.equal(buckets[0].key, 'exact_1000')
    assert.equal(buckets[0].experiments.length, 2)
    assert.equal(buckets[1].key, 'projected')

    const evals = SYNTHETIC_SNAPSHOT.competitions.map((c) => evaluateCompetition(c, 'all', 'auto', Date.parse('2026-12-09T00:00:00Z')))
    const parts = partitionCompetitionsForBoard(evals)
    assert.ok(parts.officialActive.length >= 1)
    assert.ok(parts.closed.length >= 1)
    assert.equal(parts.officialActive.length + parts.nonMedalActive.length + parts.closed.length, evals.length)
  })

  test('Codex blind-review regressions: gold/silver tie boundaries, closed public vs final private awards, Unicode CV schemes, token-delimited live Docker & unknown direction', () => {
    // P1 #4 & #5: closed competition on public board NEVER claims 终榜金牌; final private uses official rawRank (#15 silver, NOT 终榜金牌)
    const cutoffs2489 = {
      board: 'private' as const,
      total: 2489,
      capturedAt: null,
      gold: { tier: 'gold' as const, rank: 14, score: 0.90, displayScore: '0.90' },
      silver: { tier: 'silver' as const, rank: 124, score: 0.85, displayScore: '0.85' },
      bronze: { tier: 'bronze' as const, rank: 248, score: 0.80, displayScore: '0.80' }
    }
    const tiedGoldBoundary = resolveFairRank(
      { rank: 14, rawRank: 15, rankMin: 14, total: 2489, percent: 0.6, percentMin: 0.56, bestScore: 0.90 },
      null,
      2489
    )
    assert.equal(tiedGoldBoundary.isTiedCluster, true)
    assert.equal(tiedGoldBoundary.rawRank, 15)
    assert.equal(tiedGoldBoundary.rankMin, 14)

    const goldTie = detectTieCluster({
      isOfficialMedal: true,
      direction: 'higher',
      bestScore: 0.90,
      fairRank: tiedGoldBoundary,
      cutoffs: cutoffs2489
    })
    assert.ok(goldTie, 'gold boundary crossing (#14 vs #15) must be detected as tie cluster')

    const finalPrivateMedal = computePersonalMedalStatus({
      isOfficialMedal: true,
      isClosed: true,
      activeBoard: 'private',
      direction: 'higher',
      bestScore: 0.90,
      fairRank: tiedGoldBoundary,
      cutoffs: cutoffs2489,
      tieCluster: goldTie
    })
    assert.equal(finalPrivateMedal.kind, 'silver')
    assert.match(finalPrivateMedal.text, /终榜银牌/)
    assert.equal(finalPrivateMedal.text.includes('终榜金牌'), false)

    const closedPublicFallback = computePersonalMedalStatus({
      isOfficialMedal: true,
      isClosed: true,
      activeBoard: 'public',
      direction: 'higher',
      bestScore: 0.95,
      fairRank: { rankMin: 5, rawRank: 5, total: 2489, percentMin: 0.2, rawPercent: 0.2, isTiedCluster: false },
      cutoffs: cutoffs2489,
      tieCluster: null
    })
    assert.equal(closedPublicFallback.text, '🥇 公榜金牌位')
    assert.equal(closedPublicFallback.text.includes('终榜'), false)

    // P1 #6: Unicode CV schemes do not collapse to custom__, and explicit cv_scheme beats title narrative
    const c1 = classifyExperimentCvScheme({ competition: 'demo', cv_score: 0.8, cv_scheme: '随机留出', title: 'run 1' })
    const c2 = classifyExperimentCvScheme({ competition: 'demo', cv_score: 0.81, cv_scheme: '时间切分', title: 'run 2' })
    assert.notEqual(c1.key, c2.key)
    const v2MentioningV4 = classifyExperimentCvScheme({
      competition: 'name-that-llm',
      cv_score: 0.72,
      cv_scheme: 'v2 frozen pointwise',
      title: 'compare with v4-sparse baseline'
    })
    assert.equal(v2MentioningV4.key, 'v2_old')

    // P1 #7: failed empty alpha/r1 must NOT match Docker rsi-beta-r10
    const dockers = [{ container_name: 'rsi-beta-r10', competition: 'beta', status: 'Up 5m' }]
    const failedEmpty = { id: 'f1', run_id: 'r1', competition: 'alpha', title: 'bad', status: 'failed' }
    assert.equal(isEmptyScoreExperiment(failedEmpty, dockers, true), true)

    // P2 #14: unknown direction must NOT assume higher-is-better
    const unknownDirOut = computeBaselineOutcome(0.95, 0.90, null)
    assert.equal(unknownDirOut.kind, 'none')
    assert.equal(unknownDirOut.tileSub, '方向未知')
  })

  test('v1.0.1 Novartis live baseline (0.71 vs Open SOTA 0.72, maximize): strictly lagging by 0.01, never beaten, and binds GPU/Item/Docker/Ledger cleanly', () => {
    // 1. Baseline outcome across both 'maximize' and 'higher' direction spellings
    for (const dir of ['maximize', 'higher'] as const) {
      const out = computeBaselineOutcome(0.71, 0.72, dir)
      assert.equal(out.kind, 'close')
      assert.notEqual(out.kind, 'win')
      assert.notEqual(out.kind, 'tie')
      assert.equal(out.tileMain, '差 1.4%')
      assert.equal(out.tileSub, '差 0.01')
      assert.ok(out.advantageDelta !== null && Math.abs(out.advantageDelta - -0.01) < 1e-12)
    }

    // 2. compareWithSota + evaluateCompetition + computeKpiSummary never count 0.71 vs 0.72 as beaten
    const primaryAcc = SYNTHETIC_SNAPSHOT.accounts.find((a) => !a.isTest)!
    const novartisComp = {
      ...SYNTHETIC_SNAPSHOT.competitions[0],
      slug: 'novartis-breastcancer',
      title: 'Novartis - Breast Cancer Progression Prediction',
      direction: 'higher' as const,
      status: 'active' as const,
      awardsMedals: true,
      teamCount: 2877,
      accounts: {
        [primaryAcc.id]: {
          ...SYNTHETIC_SNAPSHOT.competitions[0].accounts[primaryAcc.id],
          public: {
            bestScore: 0.71,
            bestAt: '2026-12-20T07:27:03Z',
            submissionCount: 1,
            rank: {
              rank: 901,
              rankMin: 90,
              percentMin: 3.1067,
              total: 2877,
              score: 0.71,
              rankedAt: '2026-12-22T11:11:38Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: null
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 1,
            rank: null,
            medal: null,
            unofficialMedal: null
          }
        }
      },
      openSota: {
        public: {
          board: 'public' as const,
          score: 0.72,
          title: 'Breasts and Hope.',
          url: 'https://www.kaggle.com/code/prvsiyan/breasts-and-hope',
          author: 'prvsiyan',
          source: 'kaggle_code_list_score',
          discoveredAt: '2026-12-22T12:17:00Z',
          projectedRankMin: 1,
          projectedTotal: 2896,
          projectedPercent: 0.0345
        },
        private: null
      }
    }

    const sotaCmp = compareWithSota(novartisComp, 'public', 0.71)
    assert.equal(sotaCmp.status, 'behind')
    assert.equal(sotaCmp.surpassed, false)
    assert.equal(sotaCmp.tied, false)
    assert.ok(sotaCmp.delta !== null && Math.abs(sotaCmp.delta - -0.01) < 1e-12)
    assert.ok(sotaCmp.advantageDelta !== null && Math.abs(sotaCmp.advantageDelta - -0.01) < 1e-12)

    const ev = evaluateCompetition(
      novartisComp,
      'public',
      primaryAcc.id,
      Date.parse('2026-12-22T13:00:00Z'),
      primaryAcc.id
    )
    assert.equal(ev.sotaComparison.status, 'behind')
    assert.equal(ev.sotaComparison.surpassed, false)
    assert.equal(ev.primarySotaComparison.status, 'behind')
    assert.equal(ev.primarySotaComparison.surpassed, false)
    const kpi = computeKpiSummary([ev], 1)
    assert.equal(kpi.surpassedSota, 0)
    assert.equal(kpi.withSota, 1)
    assert.equal(kpi.primarySurpassedSota, 0)
    assert.equal(kpi.primaryWithSota, 1)

    // 3. Optimization index & summary bind GPU lease, Orca item, Docker containers, and ledger cleanly with 1:1 count parity
    const nvOptimization = {
        enabled: true,
        gpuPool: {
          ok: true,
          activeLeaseCount: 1,
          leases: [
            { server: 'gpu3', gpuIndex: 2, gpuModel: 'A100', taskName: 'item560-novartis-cox-v2', utilPercent: 95 }
          ],
          unmatchedLeases: []
        },
        orcaItems: {
          ok: true,
          botName: 'rsi-kaggle',
          items: [
            { number: 560, status: 'in_progress', title: '[P1 · novartis] Novartis Breast Cancer冲银牌', activeWorkers: 1 }
          ]
        },
        ledger: {
          ok: true,
          bySlug: {
            'novartis-breastcancer': [
              { ts: '2026-12-20T07:27:03Z', status: 'complete', summary: 'Cox blend 0.71', cvScore: 0.651077 }
            ]
          }
        },
        rsiDockerAvailable: true,
        rsiDockerContainers: [
          { containerName: 'breast-cancer-rsi-v10-gpu2', imageTag: 'rsi-auto:v10', statusText: 'Up 15m', competition: null },
          { containerName: 'run-nv-2', imageTag: 'rsi-auto:v10', statusText: 'Up 5m', competition: 'breastcancer' }
        ]
    }
    const optIndex = buildOptimizationIndex(nvOptimization, [novartisComp])
    const optSummary = computeOptimizationSummary(nvOptimization, [novartisComp])
    const nvOpt = optIndex.get('novartis-breastcancer')
    assert.ok(nvOpt)
    assert.equal(nvOpt.gpu?.count, 1)
    assert.equal(nvOpt.items.length, 1)
    assert.equal(nvOpt.items[0].number, 560)
    assert.equal(nvOpt.ledger.length, 1)
    assert.equal(nvOpt.rsiDockerContainers.length, 2)
    assert.equal(optIndex.size, 1)
    assert.equal(optSummary.rsiDockerCount, 2)
    assert.equal(optSummary.rsiDockerCompCount, 1)
  })
})

describe('v1.1.0 Option 3: strategy version scoreboard, version-grouped anti-miscomparison delta & runtime filters', () => {
  test('computes direction-aware best version highlight for maximize and minimize competitions', () => {
    const maxExps = [
      { id: '1', competition: 'rogii', title: 'W7A', status: 'complete', strategy_version: 'v10·simple', cv_score: 0.8981, cv_scheme: 'v1 selection' },
      { id: '2', competition: 'rogii', title: 'W5', status: 'complete', strategy_version: 'v10·classic', cv_score: 0.8927, cv_scheme: 'v1 selection' },
      { id: '3', competition: 'rogii', title: 'W4c', status: 'complete', strategy_version: 'v9.5', cv_score: 0.8335, cv_scheme: 'v1 selection' }
    ]
    const maxSum = summarizeCompetitionStrategyVersions(maxExps, { direction: 'maximize' })
    assert.deepEqual(
      maxSum.map((v) => [v.label, v.bestScore, v.isBest]),
      [
        ['v10·simple', 0.8981, true],
        ['v10·classic', 0.8927, false],
        ['v9.5', 0.8335, false]
      ]
    )

    const minExps = [
      { id: 's1', competition: 'santa-2026', title: 'Simple', status: 'complete', strategy_version: 'v10·simple', cv_score: 124124, cv_scheme: '1000/1000 exact' },
      { id: 's2', competition: 'santa-2026', title: 'Classic', status: 'complete', strategy_version: 'v10·classic', cv_score: 124177, cv_scheme: '1000/1000 exact' },
      { id: 's3', competition: 'santa-2026', title: 'Legacy', status: 'complete', strategy_version: 'v9.5', cv_score: 124310, cv_scheme: '1000/1000 exact' }
    ]
    const minSum = summarizeCompetitionStrategyVersions(minExps, { direction: 'minimize' })
    assert.deepEqual(
      minSum.map((v) => [v.label, v.bestScore, v.isBest]),
      [
        ['v10·simple', 124124, true],
        ['v10·classic', 124177, false],
        ['v9.5', 124310, false]
      ]
    )
  })

  test('groupExperimentsByVersion computes same-CV semantic deltas and strictly refuses cross-CV subtraction', () => {
    // Same CV maximize & cross-CV guard
    const rogiiExps = [
      {
        id: 'r1',
        competition: 'rogii',
        title: 'W7A-v3',
        status: 'complete',
        strategy_version: 'v10·simple',
        docker_image: 'rsi-auto:v10.0.0-py313-pi110',
        docker_short: 'v10.0-pi110',
        cv_score: 0.8981,
        public_score: 0.8843,
        cv_scheme: 'v1 selection',
        timestamp: '2026-12-22T12:00:00Z'
      },
      {
        id: 'r2',
        competition: 'rogii',
        title: 'W4c',
        status: 'complete',
        strategy_version: 'v9.5',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2',
        docker_short: 'v9.5.2',
        cv_score: 0.8335,
        public_score: 0.8049,
        cv_scheme: 'v1 selection',
        timestamp: '2026-12-17T12:00:00Z'
      },
      {
        id: 'r3',
        competition: 'rogii',
        title: 'Legacy v8.6',
        status: 'complete',
        strategy_version: 'v8.6',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-v8.6.5',
        docker_short: 'v8.6.5',
        cv_score: 0.791,
        cv_scheme: '5-fold GroupKFold',
        timestamp: '2026-12-10T12:00:00Z'
      }
    ]

    const groups = groupExperimentsByVersion(rogiiExps, { direction: 'maximize' })
    assert.equal(groups.length, 3)
    assert.equal(groups[0].strategyLabel, 'v10·simple')
    assert.equal(groups[0].delta.kind, 'better')
    assert.equal(groups[0].delta.text, '↑ +0.0646 vs v9.5')
    // v9.5 (v1 selection) vs v8.6 (GroupKFold non-comparable): MUST NOT subtract
    assert.equal(groups[1].strategyLabel, 'v9.5')
    assert.equal(groups[1].delta.kind, 'incomparable')
    assert.equal(groups[1].delta.text, '口径不同')
    // Oldest block
    assert.equal(groups[2].strategyLabel, 'v8.6')
    assert.equal(groups[2].delta.kind, 'baseline')
    assert.equal(groups[2].delta.text, '基线代际')

    // Minimize direction: lower score is BETTER
    const santaExps = [
      {
        id: 'sa1',
        competition: 'santa-2026',
        title: 'v10 simple',
        status: 'complete',
        strategy_version: 'v10·simple',
        docker_short: 'v10.0-pi110',
        cv_score: 124124,
        cv_scheme: '1000/1000 exact',
        timestamp: '2026-12-22T15:00:00Z'
      },
      {
        id: 'sa2',
        competition: 'santa-2026',
        title: 'v9.5',
        status: 'complete',
        strategy_version: 'v9.5',
        docker_short: 'v9.5.2',
        cv_score: 124177,
        cv_scheme: '1000/1000 exact',
        timestamp: '2026-12-18T15:00:00Z'
      }
    ]
    const santaGroups = groupExperimentsByVersion(santaExps, { direction: 'minimize' })
    assert.equal(santaGroups[0].delta.kind, 'better')
    assert.equal(santaGroups[0].delta.text, '↓ -53 vs v9.5')
  })

  test('filterExperiments filters by strategyVersion, dockerImage, missing markers, and runtime metadata search', () => {
    const compMap = new Map([
      ['rogii', { slug: 'rogii', title: 'ROGII', direction: 'maximize', count: 3, is_expired: false }]
    ])
    const exps = [
      {
        id: 'a',
        competition: 'rogii',
        title: 'Run A',
        status: 'complete',
        strategy_version: 'v10·simple',
        docker_image: 'rsi-auto:v10.0.0-py313-pi110',
        docker_short: 'v10.0-pi110',
        code_sha: 'd7ba870',
        cv_score: 0.89
      },
      {
        id: 'b',
        competition: 'rogii',
        title: 'Run B',
        status: 'complete',
        strategy_version: 'v10·classic',
        cv_score: 0.88
      },
      {
        id: 'c',
        competition: 'rogii',
        title: 'Run C',
        status: 'complete',
        cv_score: 0.81
      }
    ]

    assert.deepEqual(
      filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, strategyVersion: 'v10·simple' }, compMap).visible.map((e) => e.id),
      ['a']
    )
    assert.deepEqual(
      filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, strategyVersion: STRATEGY_UNLABELED_KEY }, compMap).visible.map((e) => e.id),
      ['c']
    )
    assert.deepEqual(
      filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, dockerImage: 'v10.0-pi110' }, compMap).visible.map((e) => e.id),
      ['a']
    )
    assert.deepEqual(
      filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, dockerImage: DOCKER_UNRECORDED_KEY }, compMap).visible.map((e) => e.id),
      ['b', 'c']
    )
    assert.deepEqual(
      filterExperiments(exps, { ...DEFAULT_EXPERIMENT_FILTERS, search: 'd7ba870' }, compMap).visible.map((e) => e.id),
      ['a']
    )
  })
})

describe('v1.1.0 Codex blind-review regressions (P1 #1-#5 in scoring)', () => {
  test('P1 #2: refuses cross-CV subtraction between distinct 10-fold protocols and truncated custom schemes', () => {
    const exps = [
      {
        id: 't1',
        competition: 'c1',
        title: 'Temporal',
        status: 'complete',
        strategy_version: 'v10·simple',
        docker_image: 'rsi-auto:v10.0.0-py313-pi110',
        docker_short: 'v10.0-pi110',
        cv_score: 0.91,
        cv_scheme: '10-fold temporal split',
        timestamp: '2026-12-22T12:00:00Z'
      },
      {
        id: 't2',
        competition: 'c1',
        title: 'Random',
        status: 'complete',
        strategy_version: 'v9.5',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2',
        docker_short: 'v9.5.2',
        cv_score: 0.95,
        cv_scheme: '10-fold random split',
        timestamp: '2026-12-20T12:00:00Z'
      }
    ]
    const groups = groupExperimentsByVersion(exps, { direction: 'maximize' })
    assert.equal(groups[0].delta.kind, 'incomparable')
    assert.equal(groups[0].delta.text, '口径不同')

    // Truncated custom scheme must also refuse subtraction
    const truncExps = [
      { ...exps[0], cv_scheme: 'custom very long protocol description…' },
      { ...exps[1], cv_scheme: 'custom very long protocol description…' }
    ]
    const truncGroups = groupExperimentsByVersion(truncExps, { direction: 'maximize' })
    assert.equal(truncGroups[0].delta.kind, 'incomparable')
    assert.equal(truncGroups[0].delta.text, '口径不同')
  })

  test('P1 #3: excludes cv_uncomp from scoreboard winner and suppresses highlight when no common basis exists', () => {
    // Comparable CV (1.0) MUST beat uncomparable audit CV (2.0)
    const auditVsReal = [
      { id: '1', competition: 'c1', title: 'Real', status: 'complete', strategy_version: 'v10·simple', cv_score: 1.0, cv_scheme: 'v1 selection' },
      { id: '2', competition: 'c1', title: 'Audit', status: 'complete', strategy_version: 'v9.5', cv_score: 2.0, cv_scheme: 'smoke audit' }
    ]
    const res1 = summarizeCompetitionStrategyVersions(auditVsReal, { direction: 'maximize' })
    assert.equal(res1.find((v) => v.label === 'v10·simple')?.isBest, true)
    assert.equal(res1.find((v) => v.label === 'v9.5')?.isBest, false)

    // Disjoint bases (only CV vs only public LB) -> suppress highlight on both
    const disjoint = [
      { id: '1', competition: 'c1', title: 'CV only', status: 'complete', strategy_version: 'v10·simple', cv_score: 0.9, cv_scheme: 'v1 selection' },
      { id: '2', competition: 'c1', title: 'LB only', status: 'complete', strategy_version: 'v9.5', public_score: 0.95 }
    ]
    const res2 = summarizeCompetitionStrategyVersions(disjoint, { direction: 'maximize' })
    assert.equal(res2.every((v) => v.isBest === false), true)
  })

  test('P1 #5: live-first display ordering preserves true historical predecessor deltas', () => {
    const liveDockers = [
      { container_name: 'run-v95-live', competition: 'rogii', status: 'Up 5m', image: 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2' }
    ]
    const exps = [
      {
        id: 'new-done',
        run_id: 'run-v10-done',
        competition: 'rogii',
        title: 'v10 finished',
        status: 'complete',
        strategy_version: 'v10·simple',
        docker_image: 'rsi-auto:v10.0.0-py313-pi110',
        docker_short: 'v10.0-pi110',
        cv_score: 0.9,
        cv_scheme: 'v1 selection',
        timestamp: '2026-12-22T12:00:00Z'
      },
      {
        id: 'mid-live',
        run_id: 'run-v95-live',
        competition: 'rogii',
        title: 'v9.5 still running',
        status: 'running',
        strategy_version: 'v9.5',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2',
        docker_short: 'v9.5.2',
        cv_score: 0.85,
        cv_scheme: 'v1 selection',
        timestamp: '2026-12-20T12:00:00Z'
      },
      {
        id: 'old-base',
        run_id: 'run-v86-old',
        competition: 'rogii',
        title: 'v8.6 baseline',
        status: 'complete',
        strategy_version: 'v8.6',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-v8.6.5',
        docker_short: 'v8.6.5',
        cv_score: 0.8,
        cv_scheme: 'v1 selection',
        timestamp: '2026-12-10T12:00:00Z'
      }
    ]
    const groups = groupExperimentsByVersion(exps, { direction: 'maximize' }, liveDockers, true)
    // Display order: live v9.5 bubbles to index 0, then v10·simple, then v8.6
    assert.deepEqual(groups.map((g) => g.strategyLabel), ['v9.5', 'v10·simple', 'v8.6'])
    // Historical deltas preserved: v9.5 compares vs v8.6 (+0.05), v10·simple compares vs v9.5 (+0.05), v8.6 is 基线代际
    assert.equal(groups[0].delta.text, '↑ +0.0500 vs v8.6')
    assert.equal(groups[1].delta.text, '↑ +0.0500 vs v9.5')
    assert.equal(groups[2].delta.text, '基线代际')
  })
})
