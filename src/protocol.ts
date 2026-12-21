import type {
  KaggleBoardSnapshot,
  PluginSettings,
  RsiExperimentsSnapshot,
  StatusBarSummary,
  UiFilterState
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Fetch the latest read-only Kaggle results snapshot (Tab 1 shard, < 180 KiB). */
    'kaggle.snapshot': {
      input?: { force?: boolean }
      output: KaggleBoardSnapshot
    }
    /** Fetch the latest read-only RSI experiments snapshot (Tab 2 shard, < 180 KiB). */
    'kaggle.experimentsSnapshot': {
      input?: { force?: boolean }
      output: RsiExperimentsSnapshot
    }
    /** Read current plugin settings. */
    'kaggle.settings': {
      output: PluginSettings
    }
    /** Sync active panel UI filters to the worker for live status bar calculation & local persistence. */
    'kaggle.setFilters': {
      input?: Partial<UiFilterState> & {
        accountScope?: string
        selectedAccount?: string | null
      }
      output: {
        ok: true
        filters: UiFilterState
        statusBar: StatusBarSummary
      }
    }
  }
  interface PluginPanelEvents {
    /** Pushed to open panels whenever a new Tab 1 results snapshot is collected. */
    'kaggle.updated': KaggleBoardSnapshot
    /** Pushed to open panels whenever a new Tab 2 experiments snapshot is collected. */
    'kaggle.experimentsUpdated': RsiExperimentsSnapshot
  }
}
