import type { KaggleBoardSnapshot } from './types'

const NOW = 1_765_000_000_000

export const SYNTHETIC_SNAPSHOT: KaggleBoardSnapshot = {
  ok: true,
  stale: false,
  error: null,
  collectedAt: NOW,
  lastAttemptAt: NOW,
  durationMs: 145,
  connectedVia: 'gpu3_ali',
  attemptedTargets: ['gpu3_ali'],
  dashboardUrl: 'https://kaggle.egguo.com',
  refreshIntervalSec: 300,
  dbLastRefreshAt: '2026-12-08T12:00:00+00:00',
  workspaceUser: 'demo-admin',
  privateAvailable: true,
  defaultAccountScope: 'primary',
  defaultAccount: '',
  accounts: [
    {
      id: 'acc-1',
      name: 'demo-primary',
      teamName: 'Demo Alpha',
      isTest: false,
      createdAt: '2026-10-20T00:00:00Z'
    },
    {
      id: 'acc-2',
      name: 'demo-peer-2',
      teamName: 'Demo Beta',
      isTest: false,
      createdAt: '2026-11-10T00:00:00Z'
    },
    {
      id: 'acc-3',
      name: 'demo-test-3',
      teamName: 'Demo Lab',
      isTest: true,
      createdAt: '2026-11-15T00:00:00Z'
    }
  ],
  groups: [
    {
      id: 'grp-4pd',
      name: '4pd 榜单 v0',
      slugs: ['demo-gold-tabular', 'demo-active-nlp']
    }
  ],
  competitions: [
    {
      slug: 'demo-gold-tabular',
      title: 'Demo Official Gold Tabular Challenge',
      url: 'https://www.kaggle.com/competitions/demo-gold-tabular',
      metric: 'AUC',
      direction: 'higher',
      deadline: '2026-11-01T23:59:00Z',
      teamCount: 2500,
      status: 'closed',
      awardsMedals: true,
      hasLeaderboard: true,
      groupIds: ['grp-4pd'],
      groupNames: ['4pd 榜单 v0'],
      accounts: {
        'acc-1': {
          accountId: 'acc-1',
          accountName: 'demo-primary',
          teamName: 'Demo Alpha',
          isTest: false,
          public: {
            bestScore: 0.9412,
            bestAt: '2026-10-31T10:00:00Z',
            submissionCount: 18,
            scoredSubmissionCount: 6,
            rank: {
              rank: 25,
              total: 2500,
              score: 0.9412,
              rankedAt: '2026-11-01T20:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: 'silver',
            unofficialMedal: null,
            iterations: [
              {
                at: '2026-10-20T08:00:00Z',
                ref: '1001',
                score: 0.891,
                rank: 620,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-23T11:30:00Z',
                ref: '1002',
                score: 0.918,
                rank: 210,
                total: 2500,
                rankEstimated: true,
                collapsedCount: 1
              },
              {
                at: '2026-10-26T15:00:00Z',
                ref: '1004',
                score: 0.915,
                rank: 255,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-29T09:15:00Z',
                ref: '1005',
                score: 0.934,
                rank: 72,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-31T10:00:00Z',
                ref: '1006',
                score: 0.9412,
                rank: 25,
                total: 2500,
                rankEstimated: false
              }
            ]
          },
          private: {
            bestScore: 0.9488,
            bestAt: '2026-11-02T01:00:00Z',
            submissionCount: 18,
            scoredSubmissionCount: 5,
            rank: {
              rank: 12,
              total: 2500,
              score: 0.9488,
              rankedAt: '2026-11-02T01:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: 'gold',
            unofficialMedal: null,
            iterations: [
              {
                at: '2026-10-20T08:00:00Z',
                ref: '1001',
                score: 0.895,
                rank: 540,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-23T11:30:00Z',
                ref: '1002',
                score: 0.925,
                rank: 148,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-29T09:15:00Z',
                ref: '1005',
                score: 0.941,
                rank: 42,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-31T10:00:00Z',
                ref: '1006',
                score: 0.9488,
                rank: 12,
                total: 2500,
                rankEstimated: false
              },
              {
                at: '2026-11-01T18:00:00Z',
                ref: '1007',
                score: 0.9462,
                rank: 19,
                total: 2500,
                rankEstimated: true
              }
            ]
          },
          lastSyncAt: '2026-12-08T12:00:00Z',
          syncError: null
        },
        'acc-2': {
          accountId: 'acc-2',
          accountName: 'demo-peer-2',
          teamName: 'Demo Beta',
          isTest: false,
          public: {
            bestScore: 0.935,
            bestAt: '2026-10-30T08:00:00Z',
            submissionCount: 9,
            scoredSubmissionCount: 2,
            rank: {
              rank: 88,
              total: 2500,
              score: 0.935,
              rankedAt: '2026-11-01T20:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: 'silver',
            unofficialMedal: null,
            iterations: [
              {
                at: '2026-10-24T08:00:00Z',
                ref: '2001',
                score: 0.912,
                rank: 290,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-30T08:00:00Z',
                ref: '2002',
                score: 0.935,
                rank: 88,
                total: 2500,
                rankEstimated: false
              }
            ]
          },
          private: {
            bestScore: 0.939,
            bestAt: '2026-11-02T01:00:00Z',
            submissionCount: 9,
            scoredSubmissionCount: 2,
            rank: {
              rank: 64,
              total: 2500,
              score: 0.939,
              rankedAt: '2026-11-02T01:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: 'silver',
            unofficialMedal: null,
            iterations: [
              {
                at: '2026-10-24T08:00:00Z',
                ref: '2001',
                score: 0.919,
                rank: 230,
                total: 2500,
                rankEstimated: true
              },
              {
                at: '2026-10-30T08:00:00Z',
                ref: '2002',
                score: 0.939,
                rank: 64,
                total: 2500,
                rankEstimated: false
              }
            ]
          },
          lastSyncAt: '2026-12-08T12:00:00Z',
          syncError: null
        }
      },
      openSota: {
        public: {
          board: 'public',
          score: 0.938,
          title: 'Public Baseline Ensemble',
          url: 'https://www.kaggle.com/code/demo/public-baseline',
          author: 'demo-author',
          source: 'kaggle_code_list_score',
          discoveredAt: '2026-10-28T00:00:00Z',
          projectedRankMin: 40,
          projectedTotal: 2500,
          projectedPercent: 1.599
        },
        private: {
          board: 'private',
          score: 0.942,
          title: 'Private Open Baseline',
          url: 'https://www.kaggle.com/code/demo/private-baseline',
          author: 'demo-author',
          source: 'kaggle_code_list_score',
          discoveredAt: '2026-11-03T00:00:00Z',
          projectedRankMin: 35,
          projectedTotal: 2500,
          projectedPercent: 1.399
        }
      },
      leader: {
        public: {
          board: 'public',
          score: 0.955,
          displayScore: '0.955',
          capturedAt: '2026-11-01T20:00:00Z',
          total: 2500
        },
        private: {
          board: 'private',
          score: 0.961,
          displayScore: '0.961',
          capturedAt: '2026-11-02T01:00:00Z',
          total: 2500
        }
      },
      medalCutoffs: {
        public: {
          board: 'public',
          total: 2500,
          capturedAt: '2026-11-01T20:00:00Z',
          gold: { tier: 'gold', rank: 15, score: 0.945, displayScore: '0.945' },
          silver: { tier: 'silver', rank: 125, score: 0.93, displayScore: '0.93' },
          bronze: { tier: 'bronze', rank: 250, score: 0.916, displayScore: '0.916' }
        },
        private: {
          board: 'private',
          total: 2500,
          capturedAt: '2026-11-02T01:00:00Z',
          gold: { tier: 'gold', rank: 15, score: 0.947, displayScore: '0.947' },
          silver: { tier: 'silver', rank: 125, score: 0.932, displayScore: '0.932' },
          bronze: { tier: 'bronze', rank: 250, score: 0.918, displayScore: '0.918' }
        }
      },
      lastUpdatedAt: '2026-12-08T12:00:00Z'
    },
    {
      slug: 'demo-active-nlp',
      title: 'Demo Active NLP Reasoning Benchmark',
      url: 'https://www.kaggle.com/competitions/demo-active-nlp',
      metric: 'RMSE',
      direction: 'lower',
      deadline: '2027-01-15T23:59:00Z',
      teamCount: 800,
      status: 'active',
      awardsMedals: false,
      hasLeaderboard: true,
      groupIds: ['grp-4pd'],
      groupNames: ['4pd 榜单 v0'],
      accounts: {
        'acc-1': {
          accountId: 'acc-1',
          accountName: 'demo-primary',
          teamName: 'Demo Alpha',
          isTest: false,
          public: {
            bestScore: 0.418,
            bestAt: '2026-12-08T08:00:00Z',
            submissionCount: 5,
            scoredSubmissionCount: 5,
            rank: {
              rank: 38,
              total: 800,
              score: 0.418,
              rankedAt: '2026-12-08T10:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: 'silver',
            iterations: [
              {
                at: '2026-11-28T06:00:00Z',
                ref: '3001',
                score: 0.512,
                rank: 320,
                total: 800,
                rankEstimated: true
              },
              {
                at: '2026-12-02T12:00:00Z',
                ref: '3002',
                score: 0.455,
                rank: 120,
                total: 800,
                rankEstimated: true
              },
              {
                at: '2026-12-04T10:00:00Z',
                ref: '3002b',
                score: 0.35,
                anomalous: true
              },
              {
                at: '2026-12-05T15:30:00Z',
                ref: '3003',
                score: 0.461,
                rank: 145,
                total: 800,
                rankEstimated: true
              },
              {
                at: '2026-12-08T08:00:00Z',
                ref: '3004',
                score: 0.418,
                rank: 38,
                total: 800,
                rankEstimated: false
              }
            ]
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 0,
            rank: null,
            medal: null,
            unofficialMedal: null
          },
          lastSyncAt: '2026-12-08T10:00:00Z',
          syncError: null
        },
        'acc-2': {
          accountId: 'acc-2',
          accountName: 'demo-peer-2',
          teamName: 'Demo Beta',
          isTest: false,
          public: {
            bestScore: 0.412,
            bestAt: '2026-12-08T09:30:00Z',
            submissionCount: 6,
            scoredSubmissionCount: 2,
            rank: {
              rank: 30,
              total: 800,
              score: 0.412,
              rankedAt: '2026-12-08T10:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: 'silver',
            iterations: [
              {
                at: '2026-12-01T09:00:00Z',
                ref: '3101',
                score: 0.448,
                rank: 102,
                total: 800,
                rankEstimated: true
              },
              {
                at: '2026-12-08T09:30:00Z',
                ref: '3102',
                score: 0.412,
                rank: 30,
                total: 800,
                rankEstimated: false
              }
            ]
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 0,
            rank: null,
            medal: null,
            unofficialMedal: null
          },
          lastSyncAt: '2026-12-08T10:00:00Z',
          syncError: null
        },
        'acc-3': {
          accountId: 'acc-3',
          accountName: 'demo-test-3',
          teamName: 'Demo Lab',
          isTest: true,
          public: {
            bestScore: 0.435,
            bestAt: '2026-12-07T14:00:00Z',
            submissionCount: 3,
            scoredSubmissionCount: 1,
            rank: {
              rank: 65,
              total: 800,
              score: 0.435,
              rankedAt: '2026-12-08T10:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: 'bronze',
            iterations: [
              {
                at: '2026-12-07T14:00:00Z',
                ref: '3201',
                score: 0.435,
                rank: 65,
                total: 800,
                rankEstimated: false
              }
            ]
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 0,
            rank: null,
            medal: null,
            unofficialMedal: null
          },
          lastSyncAt: '2026-12-08T10:00:00Z',
          syncError: null
        }
      },
      openSota: {
        public: {
          board: 'public',
          score: 0.405,
          title: 'Stronger Open RMSE Solution',
          url: 'https://www.kaggle.com/code/demo/open-rmse',
          author: 'demo-author-2',
          source: 'kaggle_code_list_score',
          discoveredAt: '2026-12-07T00:00:00Z',
          projectedRankMin: 18,
          projectedTotal: 800,
          projectedPercent: 2.247
        },
        private: null
      },
      leader: {
        public: {
          board: 'public',
          score: 0.381,
          displayScore: '0.381',
          capturedAt: '2026-12-08T10:00:00Z',
          total: 800
        },
        private: null
      },
      medalCutoffs: {
        public: {
          board: 'public',
          total: 800,
          capturedAt: '2026-12-08T10:00:00Z',
          gold: { tier: 'gold', rank: 11, score: 0.398, displayScore: '0.398' },
          silver: { tier: 'silver', rank: 50, score: 0.425, displayScore: '0.425' },
          bronze: { tier: 'bronze', rank: 100, score: 0.449, displayScore: '0.449' }
        },
        private: null
      },
      lastUpdatedAt: '2026-12-08T10:00:00Z'
    },
    {
      slug: 'demo-single-shot',
      title: 'Demo Single Submission Vision Sprint',
      url: 'https://www.kaggle.com/competitions/demo-single-shot',
      metric: 'F1',
      direction: 'higher',
      deadline: '2027-02-10T23:59:00Z',
      teamCount: 400,
      status: 'active',
      awardsMedals: true,
      hasLeaderboard: true,
      groupIds: [],
      groupNames: [],
      accounts: {
        'acc-1': {
          accountId: 'acc-1',
          accountName: 'demo-primary',
          teamName: 'Demo Alpha',
          isTest: false,
          public: {
            bestScore: 0.712,
            bestAt: '2026-12-06T12:00:00Z',
            submissionCount: 1,
            scoredSubmissionCount: 1,
            rank: {
              rank: 120,
              total: 400,
              score: 0.712,
              rankedAt: '2026-12-06T12:00:00Z',
              source: 'kaggle_leaderboard'
            },
            medal: null,
            unofficialMedal: null,
            iterations: [
              {
                at: '2026-12-06T12:00:00Z',
                ref: '4001',
                score: 0.712,
                rank: 120,
                total: 400,
                rankEstimated: false
              }
            ]
          },
          private: {
            bestScore: null,
            bestAt: null,
            submissionCount: 0,
            rank: null,
            medal: null,
            unofficialMedal: null
          },
          lastSyncAt: '2026-12-08T10:00:00Z',
          syncError: null
        }
      },
      openSota: { public: null, private: null },
      leader: { public: null, private: null },
      medalCutoffs: {
        public: {
          board: 'public',
          total: 400,
          capturedAt: '2026-12-08T10:00:00Z',
          gold: { tier: 'gold', rank: 10, score: 0.85, displayScore: '0.85' },
          silver: { tier: 'silver', rank: 50, score: 0.785, displayScore: '0.785' },
          bronze: { tier: 'bronze', rank: 100, score: 0.73, displayScore: '0.73' }
        },
        private: null
      },
      lastUpdatedAt: '2026-12-06T12:00:00Z'
    },
    {
      slug: 'demo-paper-track',
      title: 'Demo No-LB Research Paper Track',
      url: 'https://www.kaggle.com/competitions/demo-paper-track',
      metric: null,
      direction: null,
      deadline: '2027-02-01T23:59:00Z',
      teamCount: 120,
      status: 'active',
      awardsMedals: false,
      hasLeaderboard: false,
      groupIds: [],
      groupNames: [],
      accounts: {},
      openSota: { public: null, private: null },
      leader: { public: null, private: null },
      lastUpdatedAt: '2026-12-05T08:00:00Z'
    }
  ]
}
