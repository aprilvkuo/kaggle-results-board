import { assert, describe, test } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import {
  buildStatusBarSummary,
  computeAccountSummaries,
  computeKpiSummary,
  DEFAULT_FILTERS,
  evaluateCompetition,
  filterAndEvaluateCompetitions,
  medalForRank,
  medalThresholds,
  resolveActiveBoard
} from './scoring'
import type { CompetitionRecord } from './types'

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

describe('board priority, best account selection & SOTA comparison', () => {
  test('auto mode prefers final private rank for closed competitions and public for active', () => {
    const [closedComp, activeComp] = SYNTHETIC_SNAPSHOT.competitions
    assert.equal(resolveActiveBoard(closedComp, 'auto'), 'private')
    assert.equal(resolveActiveBoard(closedComp, 'public'), 'public')
    assert.equal(resolveActiveBoard(activeComp, 'auto'), 'public')
    assert.equal(resolveActiveBoard(activeComp, 'private'), 'private')
  })

  test('picks best real account, calculates Top 1%/5%/10%, and compares against open SOTA', () => {
    const [closedComp, activeComp] = SYNTHETIC_SNAPSHOT.competitions

    const closedEval = evaluateCompetition(closedComp, 'auto')
    assert.equal(closedEval.activeBoard, 'private')
    assert.equal(closedEval.bestAccount?.accountName, 'demo-acc-1')
    assert.equal(closedEval.bestAccount?.rank, 12)
    assert.equal(closedEval.bestAccount?.medal, 'gold')
    assert.equal(closedEval.top1, true)
    assert.equal(closedEval.top5, true)
    assert.equal(closedEval.top10, true)
    assert.equal(closedEval.sotaComparison?.surpassed, true)
    assert.equal(closedEval.participatingAccounts.length, 2)

    const activeEval = evaluateCompetition(activeComp, 'auto')
    assert.equal(activeEval.activeBoard, 'public')
    assert.equal(activeEval.bestAccount?.accountName, 'demo-acc-2')
    assert.equal(activeEval.bestAccount?.rank, 30)
    assert.equal(activeEval.bestAccount?.medal, null)
    assert.equal(activeEval.bestAccount?.unofficialMedal, 'silver')
    assert.equal(activeEval.top1, false)
    assert.equal(activeEval.top5, true)
    assert.equal(activeEval.top10, true)
    // Lower-is-better RMSE: 0.412 vs open SOTA 0.405 -> behind SOTA
    assert.equal(activeEval.sotaComparison?.surpassed, false)
  })

  test('prefers non-test account on exact rank and score tie', () => {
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
            rank: { rank: 10, total: 500, score: 0.5, rankedAt: '2026-12-08T01:00:00Z', source: 'same_score_best' },
            medal: null,
            unofficialMedal: 'gold'
          },
          private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null },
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
            rank: { rank: 10, total: 500, score: 0.5, rankedAt: '2026-12-08T01:00:00Z', source: 'same_score_best' },
            medal: null,
            unofficialMedal: 'gold'
          },
          private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null },
          lastSyncAt: null,
          syncError: null
        }
      }
    }
    const evaluated = evaluateCompetition(tiedComp, 'public')
    assert.equal(evaluated.bestAccount?.accountName, 'demo-prod-z')
  })
})

describe('4D orthogonal filters, account summaries, KPI & status bar', () => {
  test('supports orthogonal combinations of group, officialMedal, hasLeaderboard, phase, account, search, and sort', () => {
    const comps = SYNTHETIC_SNAPSHOT.competitions

    const all = filterAndEvaluateCompetitions(comps, DEFAULT_FILTERS)
    assert.equal(all.length, 3)
    assert.equal(all[0].comp.slug, 'demo-gold-tabular')

    const group4pd = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      groupId: 'grp-4pd'
    })
    assert.equal(group4pd.length, 2)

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

    const byAccount = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      accountId: 'acc-2'
    })
    assert.equal(byAccount.length, 2)
    assert.equal(byAccount[0].bestAccount?.accountName, 'demo-acc-2')

    const bySearch = filterAndEvaluateCompetitions(comps, {
      ...DEFAULT_FILTERS,
      search: 'demo-test-3'
    })
    assert.deepEqual(
      bySearch.map((x) => x.comp.slug),
      ['demo-active-nlp']
    )
  })

  test('computes KPI totals and per-account summaries accurately', () => {
    const evaluated = filterAndEvaluateCompetitions(
      SYNTHETIC_SNAPSHOT.competitions,
      DEFAULT_FILTERS
    )
    const kpi = computeKpiSummary(evaluated, SYNTHETIC_SNAPSHOT.competitions.length)
    assert.equal(kpi.totalCompetitions, 3)
    assert.equal(kpi.matchedCompetitions, 3)
    assert.equal(kpi.activeCount, 2)
    assert.equal(kpi.closedCount, 1)
    assert.equal(kpi.officialMedals.gold, 1)
    assert.equal(kpi.unofficialMedals.silver, 1)
    assert.equal(kpi.top1, 1)
    assert.equal(kpi.top5, 2)
    assert.equal(kpi.top10, 2)
    assert.equal(kpi.surpassedSota, 1)

    const accountRows = computeAccountSummaries(
      SYNTHETIC_SNAPSHOT.competitions,
      SYNTHETIC_SNAPSHOT.accounts,
      DEFAULT_FILTERS
    )
    assert.equal(accountRows.length, 3)
    assert.equal(accountRows[0].accountName, 'demo-acc-1')
    assert.equal(accountRows[0].officialMedals.gold, 1)
    assert.equal(accountRows[0].top1, 1)
    assert.equal(accountRows[1].accountName, 'demo-acc-2')
    assert.equal(accountRows[1].officialMedals.silver, 1)
    assert.equal(accountRows[1].unofficialMedals.silver, 1)
    assert.equal(accountRows[1].participated, 2)
  })

  test('formats status bar for summary, stale fallback, errors-only, and off modes', () => {
    const okSummary = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'summary')
    assert.equal(okSummary.visible, true)
    assert.equal(okSummary.tone, 'success')
    assert.match(okSummary.text, /🥇1 🥈0 🥉0/)
    assert.match(okSummary.text, /T10:2/)

    const staleSummary = buildStatusBarSummary(
      { ...SYNTHETIC_SNAPSHOT, ok: false, stale: true, error: 'timeout' },
      'summary'
    )
    assert.equal(staleSummary.tone, 'warning')
    assert.match(staleSummary.text, /^⚠ /)

    const errorsOnlyOk = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'errors-only')
    assert.equal(errorsOnlyOk.visible, false)

    const errorsOnlyFail = buildStatusBarSummary(
      { ...SYNTHETIC_SNAPSHOT, ok: false, stale: true, error: 'ssh timeout' },
      'errors-only'
    )
    assert.equal(errorsOnlyFail.visible, true)
    assert.equal(errorsOnlyFail.tone, 'warning')

    const offSummary = buildStatusBarSummary(SYNTHETIC_SNAPSHOT, 'off')
    assert.equal(offSummary.visible, false)
  })
})
