import type { KaggleBoardSnapshot, PluginSettings } from './types'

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
  }
  interface PluginPanelEvents {
    /** Pushed to open panels whenever a new snapshot is collected. */
    'kaggle.updated': KaggleBoardSnapshot
  }
}
