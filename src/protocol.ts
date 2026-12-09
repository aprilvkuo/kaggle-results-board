import type {
  KaggleBoardSnapshot,
  PluginSettings,
  StatusBarSummary,
  UiFilterState
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Fetch the latest read-only Kaggle results snapshot (or cached snapshot if fresh). */
    'kaggle.snapshot': {
      input?: { force?: boolean }
      output: KaggleBoardSnapshot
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
    /** Pushed to open panels whenever a new snapshot is collected. */
    'kaggle.updated': KaggleBoardSnapshot
  }
}
