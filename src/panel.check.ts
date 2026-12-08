import { defineCheck } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import type { KaggleBoardSnapshot } from './types'

const STALE_SNAPSHOT: KaggleBoardSnapshot = {
  ...SYNTHETIC_SNAPSHOT,
  ok: false,
  stale: true,
  error: 'gpu3_ali: SSH 连接或只读查询超时 | gpu3: Connection refused'
}

export default defineCheck({
  primaryFocusedDefault: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT }
  },
  allAccountsOverviewExpanded: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT },
    persisted: {
      plugin: {
        'filter.accountScope': 'all',
        'ui.accountsOverviewOpen': true
      }
    }
  },
  filtered4pdOfficial: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT },
    persisted: {
      plugin: {
        'filter.groupId': 'grp-4pd',
        'filter.officialMedal': 'yes',
        'filter.hasLeaderboard': 'yes'
      }
    }
  },
  peerAccountPublicBoard: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT },
    persisted: {
      plugin: {
        'filter.accountScope': 'acc-2',
        'filter.boardMode': 'public'
      }
    }
  },
  noLeaderboardPapersAllAccounts: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT },
    persisted: {
      plugin: {
        'filter.accountScope': 'all',
        'filter.hasLeaderboard': 'no'
      }
    }
  },
  staleCacheDegraded: {
    requests: { 'kaggle.snapshot': () => STALE_SNAPSHOT }
  }
})
