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
  loaded: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT }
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
  accountFiltered: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT },
    persisted: {
      plugin: {
        'filter.accountId': 'acc-2',
        'filter.boardMode': 'public'
      }
    }
  },
  noLeaderboardPapers: {
    requests: { 'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT },
    persisted: {
      plugin: {
        'filter.hasLeaderboard': 'no'
      }
    }
  },
  staleCacheDegraded: {
    requests: { 'kaggle.snapshot': () => STALE_SNAPSHOT }
  }
})
