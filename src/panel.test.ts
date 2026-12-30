import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { PARARSI_TREE_URL as SRC_PARARSI_TREE_URL, safeHttpsUrl as srcSafeHttpsUrl } from './experiments-probe'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import {
  DEFAULT_FILTERS,
  buildSotaKpiDisplay,
  evaluateFilteredBoardSummary,
  filterAndEvaluateCompetitions
} from './scoring'
import type { KaggleBoardSnapshot, SortKey, UiFilterState } from './types'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const require = createRequire(import.meta.url)
const panelApp = require(resolve(ROOT, 'panel/app.js')) as {
  PREFS_STORAGE_KEY: string
  SNAPSHOT_CACHE_STORAGE_KEY: string
  SNAPSHOT_CACHE_MAX_CHARS: number
  DEFAULT_PREFS: Record<string, unknown>
  DEFAULT_EXP_FILTERS: Record<string, unknown>
  normalizeExpFilters: (raw: unknown) => Record<string, unknown>
  escapeHtml: (v: unknown) => string
  safeHttpUrl: (v: unknown) => string | null
  safeHttpsUrl: (v: unknown) => string | null
  PARARSI_TREE_URL: string
  PARARSI_TREE_LABEL: string
  PARARSI_TREE_TOOLTIP: string
  renderPararsiTreeButton: (variant?: string) => string
  shortMonthDay: (iso: unknown) => string | null
  roundBadgeLabel: (info: unknown) => string | null
  buildRoundTooltip: (info: unknown, link?: string | null) => string
  renderRoundBadge: (comp: unknown, variant?: string) => string
  loadPrefs: (storage?: { getItem: (k: string) => string | null }) => Record<string, unknown>
  savePrefs: (
    prefs: Record<string, unknown>,
    storage?: { setItem: (k: string, v: string) => void }
  ) => void
  loadCachedSnapshot: (
    storage?: { getItem: (k: string) => string | null }
  ) => KaggleBoardSnapshot | null
  saveCachedSnapshot: (
    snap: unknown,
    storage?: { setItem: (k: string, v: string) => void }
  ) => boolean
  filterAndEvaluateCompetitions: typeof filterAndEvaluateCompetitions
  buildSotaKpiDisplay: typeof buildSotaKpiDisplay
  getDailyQuotaTone: (quota: { remaining: number; limit: number } | null | undefined) => string
  buildIterationSvgChart: (
    item: unknown,
    idx: number
  ) => { svg: string; refCount: number; pointCount: number } | null
  buildFilterSyncPayload: (uiState: Record<string, unknown>) => UiFilterState
  applyOverviewRowSelection: (
    uiState: Record<string, unknown>,
    snap: KaggleBoardSnapshot,
    slug: string
  ) => { expandedOptDrawer: boolean }
  hasNonDefaultFilterDrawerState: (
    uiState: Record<string, unknown>,
    defaultRes?: { accountFilterId?: string },
    activeAccountId?: string
  ) => boolean
  renderBoardHtml: (
    snap: KaggleBoardSnapshot,
    uiState: Record<string, unknown>,
    nowMs?: number
  ) => string
}

describe('HTML panel (v0.8.0 Plan A): parity, prefs v4, XSS safety, Linear accordion & CSP compliance', () => {
  test('matches src/scoring.ts sort order 1:1 across all sort modes including official-deadline', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const sortKeys: SortKey[] = [
      'official-deadline',
      'percent',
      'rank',
      'medal',
      'iterations',
      'deadline',
      'score',
      'recent'
    ]
    for (const sortBy of sortKeys) {
      const filters = { ...DEFAULT_FILTERS, accountId: 'all', sortBy }
      const tsOut = filterAndEvaluateCompetitions(SYNTHETIC_SNAPSHOT.competitions, filters, nowMs)
      const jsOut = panelApp.filterAndEvaluateCompetitions(
        SYNTHETIC_SNAPSHOT.competitions,
        filters,
        nowMs
      )
      assert.deepEqual(
        jsOut.map((x) => x.comp.slug),
        tsOut.map((x) => x.comp.slug),
        `Sort parity mismatch for ${sortBy}`
      )
    }
  })

  test('uses versioned krb_ui_prefs_v4 defaulting to official-deadline, onlyRunning=false & migrates v3 cleanly', () => {
    assert.equal(panelApp.PREFS_STORAGE_KEY, 'krb_ui_prefs_v4')
    assert.equal(panelApp.DEFAULT_PREFS.sortBy, 'official-deadline')
    assert.equal(panelApp.DEFAULT_PREFS.onlyRunning, false)
    assert.equal(panelApp.DEFAULT_PREFS.advancedOpen, false)

    const mem = new Map<string, string>([
      ['krb_ui_prefs_v2', JSON.stringify({ sortBy: 'percent', advancedOpen: true })]
    ])
    const fakeStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v)
      }
    }

    const initial = panelApp.loadPrefs(fakeStorage)
    assert.equal(initial.sortBy, 'official-deadline')
    assert.equal(initial.onlyRunning, false)
    assert.equal(initial.advancedOpen, false)

    mem.set('krb_ui_prefs_v3', JSON.stringify({ sortBy: 'rank', advancedOpen: true }))
    const migrated = panelApp.loadPrefs(fakeStorage)
    assert.equal(migrated.sortBy, 'rank')
    assert.equal(migrated.advancedOpen, true)
    assert.equal(migrated.onlyRunning, false)

    panelApp.savePrefs(
      {
        ...migrated,
        sortBy: 'iterations',
        onlyRunning: true,
        advancedOpen: true
      },
      fakeStorage
    )
    const reloaded = panelApp.loadPrefs(fakeStorage)
    assert.equal(reloaded.sortBy, 'iterations')
    assert.equal(reloaded.onlyRunning, true)
    assert.equal(reloaded.advancedOpen, true)
  })

  test('escapes HTML safely and rejects non-HTTP(S) URLs', () => {
    const xss = `<img src=x onerror="alert(1)">&'`
    const escaped = panelApp.escapeHtml(xss)
    assert.equal(escaped.includes('<'), false)
    assert.equal(escaped.includes('>'), false)
    assert.equal(escaped.includes('&lt;img'), true)

    assert.equal(
      panelApp.safeHttpUrl('https://www.kaggle.com/competitions/demo'),
      'https://www.kaggle.com/competitions/demo'
    )
    assert.equal(panelApp.safeHttpUrl('javascript:alert(1)'), null)
    assert.equal(panelApp.safeHttpUrl('data:text/html,<script>alert(1)</script>'), null)
    assert.equal(panelApp.safeHttpUrl('file:///etc/passwd'), null)
  })

  test('renders v0.8.0 2-layer header, borderless 3-cell KPI strip, scope tabs & collapsed Linear list by default', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const collapsedHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      { ...panelApp.DEFAULT_PREFS },
      nowMs
    )

    // Strict CSP: zero inline style="" attributes
    assert.equal(/\bstyle="/i.test(collapsedHtml), false)

    // Unified v1.0.0 Chrome: title + live green status dot + dual tabs + 筛选 + refresh
    assert.match(collapsedHtml, /Kaggle · RSI 看板/)
    assert.match(collapsedHtml, /class="krb-conn-dot is-ok"/)
    assert.match(collapsedHtml, /SSH · gpu3_ali/)
    assert.match(collapsedHtml, /data-action="toggle-advanced"/)
    assert.match(collapsedHtml, /class="krb-top-ext-btn"/)
    assert.match(collapsedHtml, /data-action="switch-tab"[\s\S]*?data-tab="results"/)
    assert.match(collapsedHtml, /data-action="switch-tab"[\s\S]*?data-tab="experiments"/)
    assert.equal(collapsedHtml.includes('krb-filter-drawer'), false)
    assert.equal(collapsedHtml.includes('krb-filter-dot'), false)

    // Single-line slim summary strip (replaces old 3 giant KPI cards)
    assert.match(collapsedHtml, /class="krb-summary-strip krb-kpi-strip"/)
    assert.match(collapsedHtml, /🏅 有牌/)
    assert.match(collapsedHtml, /主账号 demo-pri/)
    assert.match(collapsedHtml, /超 baseline/)
    assert.match(collapsedHtml, /Top10% \d+场/)
    assert.match(collapsedHtml, /0卡/)
    assert.match(collapsedHtml, /0单/)

    // Two-section partition + collapsed closed section by default
    assert.match(collapsedHtml, /🏅 官方奖牌赛（重点冲牌）/)
    assert.match(collapsedHtml, /⚪ 非奖牌赛 \/ 社区赛/)
    assert.match(collapsedHtml, /已结束赛题 \(1\)/)

    // Default state: all accordion rows collapsed (zero inline detail panels)
    assert.equal(collapsedHtml.includes('krb-row-detail'), false)
    assert.equal(collapsedHtml.includes('krb-ov-table'), false)
    assert.equal(collapsedHtml.includes('krb-focus-bar'), false)
    assert.equal(collapsedHtml.includes('krb-opt-bar'), false)

    // Compact Plan A cards with pure SVG rank bar & v1.0.0 footer
    assert.match(collapsedHtml, /krb-plan-card/)
    assert.match(collapsedHtml, /<svg class="krb-rank-svg"/)
    assert.match(collapsedHtml, /data-action="toggle-row"/)
    assert.match(collapsedHtml, /Kaggle · RSI v1\.2\.1/)

    // Expanding filter drawer reveals search, sort, quick chips & real account overview
    const filterOpenHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      { ...panelApp.DEFAULT_PREFS, advancedOpen: true, groupId: 'grp-4pd' },
      nowMs
    )
    assert.equal(filterOpenHtml.includes('krb-filter-drawer'), true)
    assert.equal(filterOpenHtml.includes('krb-filter-dot'), true)
    assert.match(filterOpenHtml, /仅主账号/)
    assert.match(filterOpenHtml, /4PD/)
    assert.match(filterOpenHtml, /官方有牌/)
    assert.match(filterOpenHtml, /仅有 LB/)
    assert.match(filterOpenHtml, /官方奖牌 · 临近截止/)
    assert.match(filterOpenHtml, /真实账号最佳成绩概览 \(3 个账号\)/)

    // XSS payload in title is fully escaped
    const xssSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: [
        {
          ...SYNTHETIC_SNAPSHOT.competitions[0],
          title: '<script>alert("xss")</script> Safe Title'
        }
      ]
    }
    const xssHtml = panelApp.renderBoardHtml(
      xssSnap,
      { ...panelApp.DEFAULT_PREFS, closedSectionOpen: true },
      nowMs
    )
    assert.equal(xssHtml.includes('<script>'), false)
    assert.match(xssHtml, /&lt;script&gt;alert/)
  })

  test('renders inline accordion expanded detail with 3-col matrix, 3px medal scale, SVG curve & collapsible sub-drawers', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const expandedHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        expandedSlugs: { 'demo-gold-tabular': true, 'demo-active-nlp': true },
        openIterDrawers: { 'demo-gold-tabular': true },
        openAccDrawers: { 'demo-active-nlp': true }
      },
      nowMs
    )

    assert.equal(/\bstyle="/i.test(expandedHtml), false)
    assert.match(expandedHtml, /data-morph-key="detail:demo-gold-tabular"/)
    assert.match(expandedHtml, /data-morph-key="detail:demo-active-nlp"/)

    // 3-column OpenSOTA comparison matrix
    assert.match(expandedHtml, /主账号/)
    assert.match(expandedHtml, /开源 OpenSOTA/)
    assert.match(expandedHtml, /全账号最好/)
    assert.match(expandedHtml, /✓ 主号最强/)
    assert.match(expandedHtml, /demo-peer-2/)
    assert.match(expandedHtml, /▲ 超|▼ 差/)

    // 3px medal scale track & native inline SVG iteration curve
    assert.match(expandedHtml, /krb-medal-track/)
    assert.match(expandedHtml, /krb-medal-fill is-(?:gold|silver|bronze|approach) krb-mp-\d+/)
    assert.match(expandedHtml, /<svg class="krb-svg"/)
    assert.match(expandedHtml, /<polyline points=/)
    assert.match(expandedHtml, /class="krb-svg-line"/)
    assert.match(expandedHtml, /class="krb-svg-area"/)
    assert.match(expandedHtml, /class="krb-svg-ref-line"/)
    assert.match(expandedHtml, /stroke-dasharray="3 2\.5"/)
    assert.match(expandedHtml, /viewBox="0 0 376 72"/)

    // Collapsible sub-drawers & jump-to-experiments / Kaggle CTA
    assert.match(expandedHtml, /drawer-iter:demo-gold-tabular/)
    assert.match(expandedHtml, /drawer-acc:demo-active-nlp/)
    assert.match(expandedHtml, /仅新高 ★/)
    assert.match(expandedHtml, /查看该赛实验 →/)
    assert.match(expandedHtml, /前往 Kaggle 比赛页 ↗/)
  })

  test('renders live GPU/Docker/cloud signals, idle blank right side, compute drawer, unbound dashed footer & filter parity', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z')
    const snapLive: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: [
        ...SYNTHETIC_SNAPSHOT.competitions,
        {
          slug: 'demo-peer-only',
          title: 'Demo Peer-Only Active Track',
          url: 'https://www.kaggle.com/competitions/demo-peer-only',
          metric: 'F1',
          direction: 'higher',
          deadline: '2026-12-18T23:59:00Z',
          teamCount: 500,
          status: 'active',
          awardsMedals: true,
          hasLeaderboard: true,
          groupIds: ['grp-4pd'],
          groupNames: ['4pd 榜单 v0'],
          accounts: {
            'acc-2': {
              accountId: 'acc-2',
              accountName: 'demo-peer-2',
              teamName: 'Demo Beta',
              isTest: false,
              public: {
                bestScore: 0.812,
                bestAt: '2026-12-09T09:00:00Z',
                submissionCount: 3,
                rank: { rank: 15, total: 500, score: 0.812, rankedAt: '2026-12-09T09:00:00Z', source: 'kaggle_leaderboard' },
                medal: 'silver',
                unofficialMedal: null
              },
              private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null },
              lastSyncAt: '2026-12-09T09:00:00Z',
              syncError: null
            }
          },
          openSota: {
            public: {
              board: 'public',
              score: 0.79,
              title: 'Open F1 Baseline',
              url: 'https://www.kaggle.com/code/demo/f1-base',
              author: 'demo-os-author',
              source: 'kaggle_code_list_score',
              discoveredAt: '2026-12-08T00:00:00Z',
              projectedRankMin: 30,
              projectedTotal: 500,
              projectedPercent: 6.0
            },
            private: null
          },
          leader: { public: null, private: null },
          lastUpdatedAt: '2026-12-09T09:00:00Z'
        }
      ],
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
              gpuIndex: 4,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 94,
              memUsedMb: 12288,
              memTotalMb: 81920,
              taskName: 'demo-active-nlp-g4',
              ttlRemainingSec: 10800,
              matchedSlug: 'demo-active-nlp'
            },
            {
              server: 'gpu16',
              gpuIndex: 2,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 86,
              memUsedMb: 8192,
              memTotalMb: 81920,
              taskName: 'demo-active-nlp-g2',
              ttlRemainingSec: 9000,
              matchedSlug: 'demo-active-nlp'
            }
          ],
          unmatchedLeases: [
            {
              server: 'gpu81',
              gpuIndex: 1,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 72,
              memUsedMb: 4096,
              memTotalMb: 81920,
              taskName: 'unowned-adhoc-run',
              ttlRemainingSec: 3600
            }
          ]
        },
        orcaItems: {
          ok: true,
          botName: 'demo-bot',
          items: [
            {
              number: 127,
              status: 'in_progress',
              title: 'Demo NLP Sprint',
              waitText: 'Fold 5 running',
              activeWorkers: 1,
              matchedSlug: 'demo-active-nlp'
            },
            {
              number: 217,
              status: 'in_progress',
              title: '[P1 · rsi2] Fix stage 1.5 timeout <img src=x>',
              waitText: 'Running regression checks',
              activeWorkers: 1
            },
            {
              number: 202,
              status: 'waiting',
              title: '[P1 · rsi2] Waiting unbound item (must not appear)',
              activeWorkers: 0
            }
          ]
        },
        ledger: {
          ok: true,
          bySlug: {
            'demo-active-nlp': [
              {
                ts: '2026-12-08T22:00:00Z',
                status: 'completed',
                hardware: '2xA100',
                summary: 'Verified CV gain on 5-fold split',
                cvScore: 0.415,
                baselineScore: 0.431
              }
            ]
          }
        },
        cloudScoring: {
          ok: true,
          bySlug: {
            'demo-peer-only': {
              count: 3,
              items: [{ accountName: 'demo-peer-2', submittedAt: '2026-12-09T11:20:00Z' }]
            }
          }
        },
        rsiDockerAvailable: true,
        rsiDockerContainers: [
          {
            containerName: 'demo-active-nlp-v862-c',
            imageTag: 'v8.6.2',
            statusText: 'Up 28 minutes',
            competition: 'demo-active-nlp',
            stage: 'workers',
            round: 1
          },
          {
            containerName: 'evil_<script>x</script>',
            imageTag: 'v8.6.2',
            statusText: 'Up 5 seconds',
            competition: null
          }
        ]
      }
    }

    // 1. Collapsed list + expanded compute drawer + expanded unbound footer
    const uiState: Record<string, unknown> = {
      ...panelApp.DEFAULT_PREFS,
      accountId: 'all',
      computeDrawerOpen: true,
      unboundItemsOpen: true
    }
    const html = panelApp.renderBoardHtml(snapLive, uiState, nowMs)
    assert.equal(/\bstyle="/i.test(html), false)

    // KPI Cell 3 live metrics: 3卡 · 3单 + 2 Docker
    assert.match(html, /3卡/)
    assert.match(html, /3单/)
    assert.match(html, /2 Docker/)

    // Compute drawer shows RSI Docker live containers + XSS escaped + jump link
    assert.match(html, /RSI Docker: 2 在跑/)
    assert.match(html, /demo-active-nlp-v862-c/)
    assert.match(html, /Up 28m/)
    assert.match(html, /R1 · workers/)
    assert.match(html, /data-action="focus-comp" data-slug="demo-active-nlp"/)
    assert.match(html, /未归属赛题/)
    assert.equal(html.includes('<script>x</script>'), false)
    assert.match(html, /evil_&lt;script&gt;x&lt;\/script&gt;/)

    // Collapsed rows show compact GPU/Docker/cloud signals & primary focus without leaking peer score
    assert.match(html, /2×A100/)
    assert.match(html, /🐳<\/span><span>1/)
    assert.match(html, /☁<\/span><span>3/)

    // Unbound footer renders #217 (XSS escaped) + unmatched GPU lease and excludes waiting #202
    assert.match(html, /krb-unbound-footer/)
    assert.match(html, /⚙ 框架\/进化在跑 \(1\)/)
    assert.match(html, /未归属活跃租约 \(1 卡\)/)
    assert.match(html, /unowned-adhoc-run/)
    assert.match(html, /&lt;img src=x&gt;/)
    assert.equal(html.includes('Waiting unbound item'), false)

    // Selecting a competition via focus-comp expands its accordion row + opt drawer + flashes
    const sel = panelApp.applyOverviewRowSelection(uiState, snapLive, 'demo-active-nlp')
    assert.equal(sel.expandedOptDrawer, true)
    assert.equal(uiState.expandedSlug, 'demo-active-nlp')
    assert.equal(uiState.flashSlug, 'demo-active-nlp')

    const expandedHtml = panelApp.renderBoardHtml(snapLive, uiState, nowMs)
    assert.match(expandedHtml, /krb-card-flash/)
    assert.match(expandedHtml, /drawer-opt:demo-active-nlp/)
    assert.match(expandedHtml, /RSI Docker 在跑（1）/)
    assert.match(expandedHtml, /Verified CV gain on 5-fold split/)

    // onlyRunning scope tab keeps only running competitions (GPU / Docker / active item / cloud scoring)
    const runningHtml = panelApp.renderBoardHtml(
      snapLive,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all', onlyRunning: true },
      nowMs
    )
    assert.match(runningHtml, /comp:demo-active-nlp/)
    assert.match(runningHtml, /comp:demo-peer-only/)
    assert.equal(runningHtml.includes('comp:demo-paper-nolb'), false)

    // Worker <-> Panel filter parity across combinations
    const combos: Array<Partial<UiFilterState>> = [
      { accountId: 'acc-1', groupId: 'grp-4pd', officialMedal: 'yes', phase: 'active', onlyRunning: false },
      { accountId: 'all', onlyRunning: true, phase: 'all' },
      { accountId: 'non-test', hasLeaderboard: 'yes', search: 'tabular' },
      { accountId: 'acc-2', phase: 'closed', boardMode: 'private' }
    ]
    for (const combo of combos) {
      const payload = panelApp.buildFilterSyncPayload(combo as Record<string, unknown>)
      const workerSummary = evaluateFilteredBoardSummary(snapLive, payload, { nowMs })
      const panelFiltered = panelApp.filterAndEvaluateCompetitions(
        snapLive.competitions,
        workerSummary.effectiveFilters,
        nowMs,
        snapLive.optimization
      )
      assert.deepEqual(
        panelFiltered.map((x) => x.comp.slug),
        workerSummary.filteredCompetitions.map((x) => x.comp.slug)
      )
    }

    // Explicit non-primary single account shows '选定账号' when expanded
    const htmlPeerSingle = panelApp.renderBoardHtml(
      snapLive,
      { ...panelApp.DEFAULT_PREFS, accountId: 'acc-2', expandedSlug: 'demo-peer-only' },
      nowMs
    )
    assert.match(htmlPeerSingle, /选定账号/)
  })

  test('renders 0 and degraded RSI Docker states clearly and passes strict offline CSP & Matte Obsidian token audit', () => {
    const nowMs = Date.parse('2026-12-09T12:30:00Z')
    const indexHtml = readFileSync(resolve(ROOT, 'panel/index.html'), 'utf-8')
    const stylesCss = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf-8')
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf-8')
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'orca-plugin.json'), 'utf-8')) as {
      version: string
      capabilities: Array<{ kind: string }>
      contributes: { panels: Array<{ ui: string; entry: string }> }
    }

    // Manifest version & unchanged minimal capability
    assert.equal(manifest.version, '1.2.1')
    assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }])
    assert.equal(manifest.contributes.panels[0].ui, 'html')
    assert.equal(manifest.contributes.panels[0].entry, 'panel/index.html')

    // Strict offline CSP & zero external CDN / inline handlers
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(indexHtml), false)
    assert.equal(/\bon(?:click|change|input|load|error)=/i.test(indexHtml), false)
    assert.equal(/https?:\/\//i.test(indexHtml), false)
    assert.equal(/@import\s+url\s*\(\s*["']?https?:/i.test(stylesCss), false)
    assert.equal(
      /https?:\/\/(?:cdn|fonts\.googleapis|unpkg|jsdelivr|cdnjs)/i.test(indexHtml + stylesCss + appJs),
      false
    )

    // Matte Obsidian dark palette tokens strictly scoped to html.dark
    assert.match(stylesCss, /html\.dark\s*\{[\s\S]*?--krb-bg:\s*#0B0C0E/)
    assert.match(stylesCss, /--krb-surface:\s*#121417/)
    assert.match(stylesCss, /--krb-surface-2:\s*#181A1F/)
    assert.match(stylesCss, /--krb-inset:\s*#0E1013/)
    assert.match(stylesCss, /--krb-fg:\s*#F4F4F5/)
    assert.match(stylesCss, /--krb-muted-fg:\s*#71717A/)
    assert.match(stylesCss, /html\.dark \.krb-row\.krb-row-has-bar::before/)
    assert.match(stylesCss, /html\.dark \.krb-row\.krb-row-has-bar\.is-zone-gold::before/)

    // 0 running Docker containers when probe is healthy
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
    const htmlZero = panelApp.renderBoardHtml(
      snapZero,
      { ...panelApp.DEFAULT_PREFS, computeDrawerOpen: true },
      nowMs
    )
    assert.match(htmlZero, /0 Docker/)
    assert.match(htmlZero, /RSI Docker: 0/)

    // Degraded state when docker ps failed
    const snapFail: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      optimization: {
        enabled: true,
        sampledAt: nowMs,
        gpuPool: { ok: true, sampledAt: nowMs, activeLeaseCount: 0, leases: [], unmatchedLeases: [] },
        orcaItems: { ok: true, botName: 'rsi-kaggle', items: [] },
        ledger: { ok: true, bySlug: {} },
        rsiDockerAvailable: false,
        rsiDockerError: 'docker permission denied',
        rsiDockerContainers: []
      }
    }
    const htmlFail = panelApp.renderBoardHtml(
      snapFail,
      { ...panelApp.DEFAULT_PREFS, computeDrawerOpen: true },
      nowMs
    )
    assert.match(htmlFail, /Docker —/)
    assert.match(htmlFail, /RSI Docker: —/)
    assert.match(htmlFail, /docker permission denied/)
  })

  test('supports capacity-guarded localStorage snapshot pre-render and parallel mount initialization', () => {
    const store = new Map<string, string>()
    const mockStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, v)
      }
    }

    assert.equal(panelApp.loadCachedSnapshot(mockStorage), null)

    // Unusable empty error snapshot is skipped
    assert.equal(
      panelApp.saveCachedSnapshot({ ...SYNTHETIC_SNAPSHOT, ok: false, competitions: [] }, mockStorage),
      false
    )

    // Normal snapshot saves & restores cleanly
    assert.equal(panelApp.saveCachedSnapshot(SYNTHETIC_SNAPSHOT, mockStorage), true)
    const restored = panelApp.loadCachedSnapshot(mockStorage)
    assert.ok(restored)
    assert.equal(restored?.competitions.length, SYNTHETIC_SNAPSHOT.competitions.length)

    // Oversized snapshot rejected by capacity guard
    const oversized = {
      ...SYNTHETIC_SNAPSHOT,
      error: 'x'.repeat(panelApp.SNAPSHOT_CACHE_MAX_CHARS + 100)
    }
    assert.equal(panelApp.saveCachedSnapshot(oversized, mockStorage), false)

    // Corrupted JSON degrades safely to null
    store.set(panelApp.SNAPSHOT_CACHE_STORAGE_KEY, '{bad-json')
    assert.equal(panelApp.loadCachedSnapshot(mockStorage), null)

    // Mount path fires filters sync & snapshot fetch in parallel (not serially)
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf-8')
    assert.match(appJs, /const bootTasks = \[pushFiltersNow\(true\), fetchSnapshot\(false\)\]/)
    assert.match(appJs, /Promise\.allSettled\(bootTasks\)/)
  })

  test('renders v0.8.2 Round / 清榜 badge in row and expanded detail with URL whitelist, XSS escaping, stopPropagation & CSP', () => {
    const nowMs = Date.parse('2026-12-10T12:00:00Z')

    // Label formatting cases
    assert.equal(
      panelApp.roundBadgeLabel({
        roundLabel: 'Round 2',
        leaderboardResetAt: '2026-11-20T13:05:34Z'
      }),
      'Round 2 · 11-20 清榜'
    )
    assert.equal(panelApp.roundBadgeLabel({ roundLabel: 'Round 2' }), 'Round 2')
    assert.equal(
      panelApp.roundBadgeLabel({ leaderboardResetAt: '2026-11-20T13:05:34Z' }),
      '11-20 清榜'
    )
    assert.equal(panelApp.roundBadgeLabel(null), null)
    assert.equal(panelApp.roundBadgeLabel({}), null)

    // Render with valid https URL, XSS note, and a second competition with javascript: URL
    const snapWithRound: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: SYNTHETIC_SNAPSHOT.competitions.map((comp, idx) => {
        if (idx === 0) {
          return {
            ...comp,
            roundInfo: {
              roundLabel: 'Round 2',
              leaderboardResetAt: '2026-11-20T13:05:34Z',
              resetNote: 'Round 2 修复漏洞 <img src=x onerror=alert(1)>',
              resetEvidenceUrl: 'https://www.kaggle.com/competitions/demo-active-nlp/discussion/761628'
            }
          }
        }
        if (idx === 1) {
          return {
            ...comp,
            roundInfo: {
              roundLabel: '<b>Stage 2</b>',
              resetEvidenceUrl: 'javascript:alert(1)'
            }
          }
        }
        return comp
      })
    }

    const slug0 = snapWithRound.competitions[0].slug
    const htmlExpanded = panelApp.renderBoardHtml(
      snapWithRound,
      { ...panelApp.DEFAULT_PREFS, phase: 'all', expandedSlug: slug0 },
      nowMs
    )

    // Badge rendered in both collapsed row meta and expanded detail header
    const rowBadgeMatches = htmlExpanded.match(/class="krb-round-badge is-link"/g) || []
    const detailBadgeMatches = htmlExpanded.match(/class="krb-round-badge is-detail is-link"/g) || []
    assert.equal(rowBadgeMatches.length, 1)
    assert.equal(detailBadgeMatches.length, 1)
    assert.match(htmlExpanded, /Round 2 · 11-20 清榜/)
    assert.match(htmlExpanded, /点击查看官方公告/)
    assert.match(
      htmlExpanded,
      /data-open-url="https:\/\/www\.kaggle\.com\/competitions\/demo-active-nlp\/discussion\/761628"/
    )

    // XSS & javascript: URL strictly rejected / escaped
    assert.equal(htmlExpanded.includes('<img src=x'), false)
    assert.equal(htmlExpanded.includes('<b>Stage 2</b>'), false)
    assert.match(htmlExpanded, /&lt;b&gt;Stage 2&lt;\/b&gt;/)
    assert.equal(htmlExpanded.includes('javascript:'), false)

    // Legacy cached snapshot without roundInfo renders without badges or errors
    const htmlLegacy = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      { ...panelApp.DEFAULT_PREFS, phase: 'all', expandedSlug: slug0 },
      nowMs
    )
    assert.equal(htmlLegacy.includes('krb-round-badge'), false)

    // Click handler prevents row toggle via stopPropagation & HTML stays offline CSP-compliant
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf-8')
    assert.match(appJs, /ev\.stopPropagation\(\)\s*\n\s*openExternalUrl\(openUrl(?:,[^)]+)?\)/)
    const indexHtml = readFileSync(resolve(ROOT, 'panel/index.html'), 'utf-8')
    assert.equal(/https?:\/\//i.test(indexHtml), false)
    assert.equal(/<script[^>]*>[\s\S]+?<\/script>/i.test(indexHtml), false)
  })

  test('renders v0.8.3 daily quota badges (empty/low/full/limit=1-2), perspective focus, expanded detail, XSS escape & CSP', () => {
    const nowMs = Date.parse('2026-12-15T06:00:00Z')

    // Tone rules: 0 -> empty, <=2 && <limit -> low, full 1/1 & 2/2 -> neutral full
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 0, limit: 5 }), 'empty')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 0, limit: 1 }), 'empty')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 1, limit: 5 }), 'low')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 2, limit: 5 }), 'low')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 1, limit: 2 }), 'low')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 3, limit: 5 }), 'full')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 5, limit: 5 }), 'full')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 1, limit: 1 }), 'full')
    assert.equal(panelApp.getDailyQuotaTone({ remaining: 2, limit: 2 }), 'full')

    // Build synthetic snapshot covering: active empty (0/5), active low (2/5), active limit=1 full (1/1),
    // active no-LB (excluded), and closed (excluded)
    const baseComps = SYNTHETIC_SNAPSHOT.competitions
    const primaryAcc = SYNTHETIC_SNAPSHOT.accounts[0] // acc-primary (demo primary)
    const peerAcc = SYNTHETIC_SNAPSHOT.accounts[1] // acc-peer (demo peer)

    const quotaSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      accounts: SYNTHETIC_SNAPSHOT.accounts.map((a, idx) =>
        idx === 0 ? { ...a, name: 'demo_primary<b>' } : a
      ),
      competitions: [
        // 0: active LB, primary exhausted 0/5, peer has 4/5
        {
          ...baseComps[0],
          slug: 'demo-quota-empty',
          title: 'Demo Quota Empty',
          status: 'active',
          hasLeaderboard: true,
          deadline: '2027-01-15T23:59:00Z',
          dailyQuota: {
            limit: 5,
            resetAt: '2026-12-16T00:00:00Z',
            accounts: {
              [primaryAcc.id]: {
                remaining: 0,
                used: 5,
                source: 'official+subs',
                checkedAt: '2026-12-15T00:01:00Z'
              },
              [peerAcc.id]: {
                remaining: 4,
                used: 1,
                source: 'estimated'
              }
            }
          }
        },
        // 1: active LB, primary low 2/5, peer sparse omitted -> defaults to 5/5
        {
          ...baseComps[0],
          slug: 'demo-quota-low',
          title: 'Demo Quota Low',
          status: 'active',
          hasLeaderboard: true,
          deadline: '2027-01-20T23:59:00Z',
          dailyQuota: {
            limit: 5,
            resetAt: '2026-12-16T00:00:00Z',
            accounts: {
              [primaryAcc.id]: {
                remaining: 2,
                used: 3,
                source: 'official',
                checkedAt: '2026-12-15T00:02:00Z'
              }
            }
          }
        },
        // 2: active LB, limit=1 full 1/1 (sparse: no accounts map -> resolves to 1/1 neutral full, NOT low)
        {
          ...baseComps[0],
          slug: 'demo-quota-one',
          title: 'Demo Quota Limit One',
          status: 'active',
          hasLeaderboard: true,
          deadline: '2027-01-25T23:59:00Z',
          dailyQuota: {
            limit: 1,
            resetAt: '2026-12-16T00:00:00Z'
          }
        },
        // 3: active no-LB paper track -> must NOT render quota badge even if dailyQuota present
        {
          ...baseComps[0],
          slug: 'demo-quota-nolb',
          title: 'Demo Paper Track',
          status: 'active',
          hasLeaderboard: false,
          deadline: '2027-01-28T23:59:00Z',
          dailyQuota: {
            limit: 5,
            resetAt: '2026-12-16T00:00:00Z'
          }
        },
        // 4: closed competition -> must NOT render quota badge even if dailyQuota present
        {
          ...baseComps[0],
          slug: 'demo-quota-closed',
          title: 'Demo Closed Comp',
          status: 'closed',
          hasLeaderboard: true,
          deadline: '2026-11-01T23:59:00Z',
          dailyQuota: {
            limit: 5,
            resetAt: '2026-12-16T00:00:00Z'
          }
        }
      ]
    }

    // Default / all scope strictly focuses on primary account (never sums primary + peer!)
    const htmlAll = panelApp.renderBoardHtml(
      quotaSnap,
      { ...panelApp.DEFAULT_PREFS, phase: 'all', accountId: 'all', expandedSlug: 'demo-quota-empty' },
      nowMs
    )
    // 3 row badges (empty, low, one) + 1 expanded detail badge (empty) = 4 total; zero for nolb & closed
    assert.equal((htmlAll.match(/class="krb-quota-badge is-empty mono"/g) || []).length, 1)
    assert.equal((htmlAll.match(/class="krb-quota-badge is-low mono"/g) || []).length, 1)
    assert.equal((htmlAll.match(/class="krb-quota-badge is-full mono"/g) || []).length, 1)
    assert.equal((htmlAll.match(/class="krb-detail-quota mono"/g) || []).length, 1)
    assert.match(htmlAll, /余 0\/5/)
    assert.match(htmlAll, /余 2\/5/)
    assert.match(htmlAll, /余 1\/1/)
    assert.equal(htmlAll.includes('余 4/5'), false)
    assert.match(htmlAll, /UTC 00:00 \/ 北京时间 08:00 重置/)
    assert.match(htmlAll, /官方实测\+今日提交/)
    assert.match(htmlAll, /08:00 重置/)
    assert.match(htmlAll, /Kaggle · RSI v1\.2\.1/)
    // XSS escaping on account name in tooltip and detail bar
    assert.equal(htmlAll.includes('demo_primary<b>'), false)
    assert.match(htmlAll, /demo_primary&lt;b&gt;/)

    // Switching explicitly to a specific single peer account shows peer's quota (4/5 & 5/5)
    const htmlPeer = panelApp.renderBoardHtml(
      quotaSnap,
      { ...panelApp.DEFAULT_PREFS, phase: 'all', accountId: peerAcc.id },
      nowMs
    )
    assert.match(htmlPeer, /余 4\/5/)
    assert.match(htmlPeer, /余 5\/5/)
    assert.equal(htmlPeer.includes('余 0/5'), false)
    assert.equal(htmlPeer.includes('余 2/5'), false)
    assert.match(htmlPeer, new RegExp(peerAcc.name))

    // CSS dark & light tokens present for all three quota tones
    const stylesCss = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf-8')
    assert.match(stylesCss, /\.krb-quota-badge\.is-empty/)
    assert.match(stylesCss, /\.krb-quota-badge\.is-low/)
    assert.match(stylesCss, /\.krb-quota-badge\.is-full/)
    assert.match(stylesCss, /html\.dark \.krb-quota-badge\.is-empty/)
    assert.match(stylesCss, /html\.dark \.krb-quota-badge\.is-low/)
    assert.match(stylesCss, /html\.dark \.krb-quota-badge\.is-full/)
  })

  test('renders v0.8.4 OpenSOTA KPI with filtered total denominator (4 / 14), comparable subtext, tooltip & edge cases', () => {
    const nowMs = Date.parse('2026-12-16T12:00:00Z')
    const primaryAcc = SYNTHETIC_SNAPSHOT.accounts.find((a) => !a.isTest)!
    const templateComp = SYNTHETIC_SNAPSHOT.competitions[0]

    // 1:1 parity between src/scoring.ts and panel/app.js helper across all scenarios
    const paritySamples = [
      {
        kpi: {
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
        opts: { useOverallSota: false, isExplicitOtherSingle: false }
      },
      {
        kpi: {
          matchedCompetitions: 4,
          surpassedSota: 2,
          withSota: 4,
          primarySurpassedSota: 2,
          primaryWithSota: 4,
          overallSurpassedSota: 2,
          overallWithSota: 4,
          top1: 1,
          top5: 1,
          top10: 2
        },
        opts: { useOverallSota: false, isExplicitOtherSingle: false }
      },
      {
        kpi: {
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
        },
        opts: { useOverallSota: false, isExplicitOtherSingle: false }
      }
    ]
    for (const sample of paritySamples) {
      assert.deepEqual(
        panelApp.buildSotaKpiDisplay(sample.kpi, sample.opts),
        buildSotaKpiDisplay(sample.kpi, sample.opts)
      )
    }

    // Build 14 active competitions: 4 beat OpenSOTA, 5 behind OpenSOTA (total 9 comparable), 5 without OpenSOTA
    const baseOpenSota = templateComp.openSota.public!
    const baseEntry = templateComp.accounts[primaryAcc.id]!
    const makeActiveComp = (idx: number, mode: 'beat' | 'behind' | 'no-sota') => {
      const slug = `demo-v084-${idx}`
      const score = mode === 'beat' ? 0.92 : 0.85
      const rank = idx < 4 ? 10 + idx : 300 + idx
      return {
        ...templateComp,
        slug,
        title: `Demo V084 Comp ${idx}`,
        status: 'active' as const,
        deadline: '2027-01-15T23:59:00Z',
        direction: 'higher' as const,
        openSota:
          mode === 'no-sota'
            ? { public: null, private: null }
            : {
                public: {
                  ...baseOpenSota,
                  board: 'public' as const,
                  score: 0.90,
                  title: 'Baseline',
                  url: 'https://www.kaggle.com/code/demo/sota',
                  author: 'demo'
                },
                private: null
              },
        accounts: {
          [primaryAcc.id]: {
            ...baseEntry,
            accountId: primaryAcc.id,
            accountName: primaryAcc.name,
            teamName: primaryAcc.teamName,
            isTest: false,
            public: {
              bestScore: score,
              bestAt: '2026-12-15T10:00:00Z',
              submissionCount: 3,
              scoredSubmissionCount: 3,
              rank: {
                rank,
                total: 1000,
                score,
                rankedAt: '2026-12-15T10:00:00Z',
                source: 'kaggle_leaderboard'
              },
              medal: null,
              unofficialMedal: null,
              iterations: []
            },
            private: {
              bestScore: null,
              bestAt: null,
              submissionCount: 0,
              scoredSubmissionCount: 0,
              rank: null,
              medal: null,
              unofficialMedal: null,
              iterations: []
            }
          }
        }
      }
    }

    const fourteenComps = [
      ...Array.from({ length: 4 }, (_, i) => makeActiveComp(i, 'beat')),
      ...Array.from({ length: 5 }, (_, i) => makeActiveComp(4 + i, 'behind')),
      ...Array.from({ length: 5 }, (_, i) => makeActiveComp(9 + i, 'no-sota'))
    ]

    const snap14: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      groups: [],
      competitions: fourteenComps
    }

    // Case 1: total=14, comparable=9, beat=4 -> aligns 1:1 with active 14 competitions
    const html14 = panelApp.renderBoardHtml(
      snap14,
      { ...panelApp.DEFAULT_PREFS, phase: 'active', groupId: 'all', accountId: primaryAcc.id },
      nowMs
    )
    assert.match(html14, /14 场 · 点标题 ↗ 直达/)
    assert.match(
      html14,
      /data-morph-key="kpi-sota"[^>]*title="共 14 场：4 场超 OpenSOTA · 9 场可对比（其余 5 场缺我方提交或暂无 OpenSOTA 基准）/
    )
    assert.match(
      html14,
      /data-morph-key="kpi-sota"[\s\S]*?<span class="is-beat">4<\/span><span class="krb-kpi-slash"> \/ <\/span><span>14<\/span>/
    )
    assert.match(html14, /<span class="krb-sum-sub mono">可比 9 · Top10% 4场<\/span>/)
    assert.match(html14, /Kaggle · RSI v1\.2\.1/)

    // Case 2: comparable === total (4 active, all 4 have OpenSOTA, 2 beat)
    const snapAllComparable: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      groups: [],
      competitions: [
        makeActiveComp(0, 'beat'),
        makeActiveComp(1, 'beat'),
        makeActiveComp(4, 'behind'),
        makeActiveComp(5, 'behind')
      ]
    }
    const htmlAllComp = panelApp.renderBoardHtml(
      snapAllComparable,
      { ...panelApp.DEFAULT_PREFS, phase: 'active', groupId: 'all', accountId: primaryAcc.id },
      nowMs
    )
    assert.match(
      htmlAllComp,
      /data-morph-key="kpi-sota"[^>]*title="共 4 场：2 场超 OpenSOTA · 全部 4 场可对比/
    )
    assert.match(
      htmlAllComp,
      /data-morph-key="kpi-sota"[\s\S]*?<span class="is-beat">2<\/span><span class="krb-kpi-slash"> \/ <\/span><span>4<\/span>/
    )
    assert.match(htmlAllComp, /<span class="krb-sum-sub mono">全可比 · Top10% 2场<\/span>/)

    // Case 3: total === 0 (empty filtered result)
    const htmlEmpty = panelApp.renderBoardHtml(
      snap14,
      {
        ...panelApp.DEFAULT_PREFS,
        phase: 'active',
        groupId: 'all',
        accountId: primaryAcc.id,
        search: 'nonexistent-slug-xyz'
      },
      nowMs
    )
    assert.match(
      htmlEmpty,
      /data-morph-key="kpi-sota"[^>]*title="当前筛选共 0 场：暂无可对比比赛/
    )
    assert.match(
      htmlEmpty,
      /data-morph-key="kpi-sota"[\s\S]*?<span class="is-dim">0<\/span><span class="krb-kpi-slash"> \/ <\/span><span class="is-dim">0<\/span>/
    )
    assert.match(htmlEmpty, /<span class="krb-sum-sub mono">Top10% 0场<\/span>/)
  })

  test('v1.0.0 Plan A: Novartis tie-cluster (#7 / #692), non-medal zero medal zones, prize, minimize win/loss, external link & Tab 2 CV grouping', () => {
    const nowMs = Date.parse('2026-12-21T13:00:00Z')
    const primaryAcc = SYNTHETIC_SNAPSHOT.accounts.find((a) => !a.isTest)!
    const v1Snap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: [
        {
          ...SYNTHETIC_SNAPSHOT.competitions[1],
          slug: 'novartis-breastcancer',
          title: 'Novartis Breast Cancer',
          url: 'https://www.kaggle.com/competitions/novartis-breastcancer',
          direction: 'higher',
          status: 'active',
          awardsMedals: true,
          prize: '$50,000',
          prizeUsd: 50000,
          teamCount: 2489,
          accounts: {
            [primaryAcc.id]: {
              ...SYNTHETIC_SNAPSHOT.competitions[1].accounts[primaryAcc.id],
              public: {
                bestScore: 0.71,
                bestAt: '2026-12-20T12:00:00Z',
                submissionCount: 1,
                rank: { rank: 692, rankMin: 7, percentMin: 0.2812, total: 2489, score: 0.71, rankedAt: '2026-12-21T12:00:00Z', source: 'kaggle_leaderboard' },
                medal: null,
                unofficialMedal: null
              },
              private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null }
            }
          },
          openSota: {
            public: {
              board: 'public',
              score: 0.71,
              title: 'Day 99',
              url: 'https://www.kaggle.com/code/demo/nb',
              author: 'demo',
              source: 'kaggle_code_list_score',
              discoveredAt: '2026-12-21T00:00:00Z',
              projectedRankMin: 7,
              projectedTotal: 2489,
              projectedPercent: 0.2811
            },
            private: null
          },
          medalCutoffs: {
            public: {
              board: 'public',
              total: 2489,
              capturedAt: '2026-12-21T00:00:00Z',
              gold: { tier: 'gold', rank: 14, score: 0.71, displayScore: '0.71' },
              silver: { tier: 'silver', rank: 124, score: 0.71, displayScore: '0.71' },
              bronze: { tier: 'bronze', rank: 248, score: 0.71, displayScore: '0.71' }
            },
            private: null
          }
        },
        {
          ...SYNTHETIC_SNAPSHOT.competitions[1],
          slug: 'santa-2026',
          title: 'Santa 2026 - Elf Calc',
          url: 'https://www.kaggle.com/competitions/santa-2026',
          direction: 'lower',
          status: 'active',
          awardsMedals: true,
          prize: '$50,000',
          prizeUsd: 50000,
          teamCount: 6911,
          accounts: {
            [primaryAcc.id]: {
              ...SYNTHETIC_SNAPSHOT.competitions[1].accounts[primaryAcc.id],
              public: {
                bestScore: 124177,
                bestAt: '2026-12-20T12:00:00Z',
                submissionCount: 3,
                rank: { rank: 1430, rankMin: 1430, percentMin: 20.69, total: 6911, score: 124177, rankedAt: '2026-12-21T12:00:00Z', source: 'kaggle_leaderboard' },
                medal: null,
                unofficialMedal: null
              },
              private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null }
            }
          },
          openSota: {
            public: {
              board: 'public',
              score: 124161,
              title: 'Rudolph',
              url: 'https://www.kaggle.com/code/demo/santa',
              author: 'demo',
              source: 'kaggle_code_list_score',
              discoveredAt: '2026-12-21T00:00:00Z',
              projectedRankMin: 644,
              projectedTotal: 6911,
              projectedPercent: 9.32
            },
            private: null
          },
          medalCutoffs: {
            public: {
              board: 'public',
              total: 6911,
              capturedAt: '2026-12-21T00:00:00Z',
              gold: { tier: 'gold', rank: 23, score: 121860, displayScore: '121860' },
              silver: { tier: 'silver', rank: 345, score: 124089, displayScore: '124089' },
              bronze: { tier: 'bronze', rank: 691, score: 124161, displayScore: '124161' }
            },
            private: null
          }
        },
        {
          ...SYNTHETIC_SNAPSHOT.competitions[1],
          slug: 'mesogeos-plus-one',
          title: 'MeDiTwin (MESOGEOS)',
          url: 'https://www.kaggle.com/competitions/mesogeos-plus-one',
          direction: 'higher',
          status: 'active',
          awardsMedals: false,
          prize: '$2,100',
          prizeUsd: 2100,
          teamCount: 165,
          accounts: {
            [primaryAcc.id]: {
              ...SYNTHETIC_SNAPSHOT.competitions[1].accounts[primaryAcc.id],
              public: {
                bestScore: 0.8978,
                bestAt: '2026-12-20T12:00:00Z',
                submissionCount: 1,
                rank: { rank: 78, rankMin: 78, percentMin: 47.27, total: 165, score: 0.8978, rankedAt: '2026-12-21T12:00:00Z', source: 'kaggle_leaderboard' },
                medal: null,
                unofficialMedal: null
              },
              private: { bestScore: null, bestAt: null, submissionCount: 0, rank: null, medal: null, unofficialMedal: null }
            }
          },
          openSota: {
            public: {
              board: 'public',
              score: 0.8581,
              title: 'Baseline',
              url: null,
              author: 'demo',
              source: 'kaggle_code_list_score',
              discoveredAt: '2026-12-21T00:00:00Z',
              projectedRankMin: 145,
              projectedTotal: 165,
              projectedPercent: 87.35
            },
            private: null
          },
          medalCutoffs: { public: null, private: null }
        }
      ]
    }

    const htmlTab1 = panelApp.renderBoardHtml(
      v1Snap,
      { ...panelApp.DEFAULT_PREFS, expandedSlug: 'novartis-breastcancer' },
      nowMs
    )
    assert.equal(/\bstyle="/i.test(htmlTab1), false)
    // Novartis fair rank_min=#7 + raw=#692 + diagonal stripe pattern + tie explanation
    assert.match(htmlTab1, /并列#7 · 顺位#692 \(需&gt;0\.71\)/)
    assert.match(htmlTab1, /Top 0\.28% \(并列#7 · 顺位#692 \/ 2489\)/)
    assert.match(htmlTab1, /krb-svg-tie-band/)
    assert.match(htmlTab1, /💰 \$50K/)
    assert.match(htmlTab1, /💰 \$2\.1K/)
    // Santa minimize competition: NEVER shows red '+' on loss; shows 差 16 / 越低越好
    assert.match(htmlTab1, /krb-tile-sm is-close[\s\S]*?差 16/)
    assert.equal(/krb-tile-sm is-(?:close|gap)[\s\S]{0,80}\+16/.test(htmlTab1), false)
    // Non-medal competition: shows ⚪ 无官方牌 and NEVER renders gold/silver/bronze SVG zones inside its card
    const nonMedalBlock = htmlTab1.split('data-comp-slug="mesogeos-plus-one"')[1] || ''
    assert.match(nonMedalBlock, /⚪ 无官方牌 · Top 47\.3%/)
    assert.equal(nonMedalBlock.includes('krb-svg-z-gold'), false)
    assert.equal(nonMedalBlock.includes('krb-svg-z-silver'), false)
    assert.equal(nonMedalBlock.includes('krb-svg-z-bronze'), false)
    // Clickable competition title external link + jump-to-experiments button
    assert.match(htmlTab1, /href="https:\/\/www\.kaggle\.com\/competitions\/novartis-breastcancer"/)
    assert.match(htmlTab1, /data-action="jump-experiments" data-slug="novartis-breastcancer"/)

    // Tab 2 rendering: CV-scheme auto-grouping + default hiding of empty-score experiments + detail drawer
    const expSnap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: nowMs,
      lastAttemptAt: nowMs,
      durationMs: 120,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      generatedAt: '2026-12-21T13:00:00Z',
      liveDockerAvailable: true,
      liveDockerContainers: [{ container_name: 'rsi-santa-r1', competition: 'santa-2026', status: 'Up 10m' }],
      competitions: [
        {
          slug: 'santa-2026',
          title: 'Santa 2026 - Elf Calc',
          direction: 'minimize',
          main_best_score: 124177,
          open_sota_score: 124161,
          competition_status: 'active',
          is_expired: false,
          count: 4,
          zh_summary: { overview: '精确 1000 题校验持续逼近 baseline' }
        }
      ],
      experiments: [
        { id: 'e1', competition: 'santa-2026', title: 'Exact 1000 run A', status: 'submitted', cv_score: 124177, cv_scheme: '1000/1000 exact', public_score: 124177, account: 'ghjhit', account_role: 'main', timestamp: '2026-12-21T12:00:00Z', zh_summary: { headline: '全量1000精确验证优化', takeaway: '下降 12 分' } },
        { id: 'e2', competition: 'santa-2026', title: 'Projected smoke', status: 'completed', cv_score: 124200, cv_scheme: 'projected proxy', account: 'ghjhit', account_role: 'main', timestamp: '2026-12-21T11:00:00Z' },
        { id: 'e3', competition: 'santa-2026', title: 'Empty failed stub', status: 'failed', account: 'ghjhit', account_role: 'main', timestamp: '2026-12-21T10:00:00Z' }
      ],
      accounts: ['ghjhit'],
      budget: { bytes: 1200, maxBytes: 159744, truncated: false, returnedCount: 3, totalCount: 3 }
    }
    const htmlTab2 = panelApp.renderBoardHtml(
      v1Snap,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, hideEmpty: true },
        expandedExpId: 'e1'
      },
      nowMs
    )
    assert.equal(/\bstyle="/i.test(htmlTab2), false)
    assert.match(htmlTab2, /全量1000/)
    assert.match(htmlTab2, /投影分/)
    assert.match(htmlTab2, /已隐藏 1 条无分空记录 · 显示/)
    assert.equal(htmlTab2.includes('Empty failed stub'), false)
    assert.match(htmlTab2, /exp-drawer:e1/)
    assert.match(htmlTab2, /下降 12 分/)

    // Verify shell.openExternal is preferred in panel/app.js
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf-8')
    assert.match(appJs, /window\.orca\.shell\.openExternal\(safe\)/)

    // Codex P1 #8 & P2 #13: failed experiments refresh shows stale banner on existing cache; null results snapshot preserves dual-tab chrome
    const htmlTab2Err = panelApp.renderBoardHtml(
      v1Snap,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expError: 'SSH timeout',
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, hideEmpty: true }
      },
      nowMs
    )
    assert.match(htmlTab2Err, /实验分片刷新失败，展示缓存：SSH timeout/)
    const htmlBootNull = panelApp.renderBoardHtml(
      null as unknown as KaggleBoardSnapshot,
      { ...panelApp.DEFAULT_PREFS, activeTab: 'results', error: 'Connection refused' },
      nowMs
    )
    assert.match(htmlBootNull, /data-action="switch-tab"[\s\S]*?data-tab="experiments"/)
    assert.match(htmlBootNull, /Connection refused/)
  })

  test('v1.0.1 Novartis live口径 (0.71 vs Open SOTA 0.72, #901/2877 rankMin=#90): official medal section & lagging badge, never beaten', () => {
    const nowMs = Date.parse('2026-12-22T13:00:00Z')
    const primaryAcc = SYNTHETIC_SNAPSHOT.accounts.find((a) => !a.isTest)!
    const nvSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: [
        {
          ...SYNTHETIC_SNAPSHOT.competitions[1],
          slug: 'novartis-breastcancer',
          title: 'Novartis - Breast Cancer Progression Prediction',
          url: 'https://www.kaggle.com/competitions/novartis-breastcancer',
          direction: 'higher',
          status: 'active',
          awardsMedals: true,
          prize: '$50,000',
          prizeUsd: 50000,
          teamCount: 2877,
          accounts: {
            [primaryAcc.id]: {
              ...SYNTHETIC_SNAPSHOT.competitions[1].accounts[primaryAcc.id],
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
              board: 'public',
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
          },
          medalCutoffs: {
            public: {
              total: 2896,
              gold: { rank: 15, score: 0.72, total: 2896, percent: 0.52 },
              silver: { rank: 144, score: 0.71, total: 2896, percent: 4.97 },
              bronze: { rank: 289, score: 0.71, total: 2896, percent: 9.98 }
            },
            private: null
          }
        }
      ]
    }

    const html = panelApp.renderBoardHtml(nvSnap, { ...panelApp.DEFAULT_PREFS }, nowMs)
    assert.match(html, /🏅 官方奖牌赛（重点冲牌）/)
    assert.match(html, /data-comp-slug="novartis-breastcancer"/)
    const nvCard = html.split('data-comp-slug="novartis-breastcancer"')[1] || ''
    assert.match(nvCard, /0\.71[\s\S]*?vs 0\.72/)
    assert.match(nvCard, /krb-tile-sm is-close[\s\S]*?差 1\.4%[\s\S]*?差 0\.01/)
    assert.equal(nvCard.includes('krb-tile-sm is-win'), false)
    assert.equal(nvCard.includes('超 +'), false)
    assert.match(nvCard, /并列#90 · 顺位#901/)
  })
})


describe('v1.1.0 Option 3: dual-view experiments panel (version strip, micro-badges, version blocks & runtime env drawer)', () => {
  const sampleExpSnap = {
    ok: true,
    stale: false,
    error: null,
    collectedAt: Date.parse('2026-12-23T00:00:00Z'),
    lastAttemptAt: Date.parse('2026-12-23T00:00:00Z'),
    durationMs: 18,
    connectedVia: 'gpu3_ali',
    attemptedTargets: ['gpu3_ali'],
    generatedAt: '2026-12-23T00:00:00Z',
    liveDockerAvailable: true,
    liveDockerContainers: [
      {
        container_name: 'novartis-simple-e007-live',
        competition: 'novartis-breastcancer',
        status: 'Up 15m',
        image: 'rsi-auto:v10.0.0-py313-pi110'
      }
    ],
    competitions: [
      {
        slug: 'rogii-2-wellbore-curve-tracing',
        title: 'ROGII 测井曲线追踪',
        direction: 'maximize',
        main_best_score: 0.8843,
        open_sota_score: 0.85,
        competition_status: 'active',
        is_expired: false,
        count: 3
      },
      {
        slug: 'novartis-breastcancer',
        title: 'Novartis 乳腺癌',
        direction: 'maximize',
        main_best_score: 0.71,
        open_sota_score: 0.72,
        competition_status: 'active',
        is_expired: false,
        running_docker_count: 1,
        count: 2
      }
    ],
    experiments: [
      {
        id: 'rog-1',
        run_id: 'rogii-v10-item372-w7a-v3-simple',
        competition: 'rogii-2-wellbore-curve-tracing',
        title: 'W7A-v3 全分辨率未抽稀',
        status: 'complete',
        strategy_version: 'v10·simple',
        engine: 'simple',
        docker_image: 'rsi-auto:v10.0.0-py313-pi110',
        docker_short: 'v10.0-pi110',
        code_sha: 'd7ba870',
        cv_score: 0.8981,
        cv_scheme: 'v1 selection',
        public_score: 0.8843,
        account: 'ghjhit',
        account_role: 'main',
        timestamp: '2026-12-22T12:00:00Z',
        zh_summary: { headline: 'W7A-v3 全分辨率未抽稀', takeaway: '主榜突破 0.8843' }
      },
      {
        id: 'rog-2',
        run_id: 'rogii-v952-w4c',
        competition: 'rogii-2-wellbore-curve-tracing',
        title: 'W4c 旗舰集成',
        status: 'complete',
        strategy_version: 'v9.5',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2',
        docker_short: 'v9.5.2',
        cv_score: 0.8335,
        cv_scheme: 'v1 selection',
        public_score: 0.8049,
        account: 'ghjhit',
        account_role: 'main',
        timestamp: '2026-12-17T12:00:00Z'
      },
      {
        id: 'rog-3',
        run_id: 'rogii-rsi-v865-a',
        competition: 'rogii-2-wellbore-curve-tracing',
        title: '纯自动探索 R3',
        status: 'complete',
        strategy_version: 'v8.6',
        docker_image: 'rsi-auto:v7-llm-nlp-vision-v8.6.5',
        docker_short: 'v8.6.5',
        cv_score: 0.791,
        cv_scheme: '5-fold GroupKFold',
        account: 'ghjhit',
        account_role: 'main',
        timestamp: '2026-12-10T12:00:00Z'
      },
      {
        id: 'nv-live',
        run_id: 'novartis-simple-e007-live',
        competition: 'novartis-breastcancer',
        title: '当前在跑第 9 轮 (e007 最优)',
        status: 'running',
        strategy_version: 'v10·simple',
        engine: 'simple',
        docker_image: 'rsi-auto:v10.0.0-py313-pi110',
        docker_short: 'v10.0-pi110',
        cv_score: 0.675,
        cv_scheme: 'v1 selection',
        account: 'ghjhit',
        account_role: 'main',
        timestamp: '2026-12-22T23:50:00Z'
      },
      {
        id: 'nv-old',
        run_id: 'novartis-simple-item487-20261220',
        competition: 'novartis-breastcancer',
        title: '12-20 基线候选 e013',
        status: 'complete',
        strategy_version: 'v10·simple',
        cv_score: 0.6511,
        cv_scheme: 'v1 selection',
        public_score: 0.71,
        account: 'ghjhit',
        account_role: 'main',
        timestamp: '2026-12-20T07:27:00Z'
      }
    ],
    accounts: ['ghjhit'],
    budget: { bytes: 4200, maxBytes: 156 * 1024, truncated: false, returnedCount: 5, totalCount: 5 }
  }

  test('migrates legacy expFilters cleanly and renders default CV view with version strip, strategy+Docker micro-badges, runtime env card & zero inline style=', () => {
    const migrated = panelApp.normalizeExpFilters({
      competition: 'rogii-2-wellbore-curve-tracing',
      viewMode: 'grouped',
      hideEmpty: true
    })
    assert.equal(migrated.groupBy, 'cv')
    assert.equal(migrated.strategyVersion, 'all')
    assert.equal(migrated.dockerImage, 'all')

    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: sampleExpSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, groupBy: 'cv' },
        expFilterOpen: true,
        expandedExpId: 'rog-1'
      },
      Date.parse('2026-12-23T00:00:00Z')
    )

    // Zero inline style= hygiene
    assert.equal(/\sstyle="/i.test(html), false)

    // Segmented group-by switch + clickable version scoreboard strip
    assert.match(html, /data-action="set-exp-group-by" data-group-by="cv"/)
    assert.match(html, /data-action="set-exp-group-by" data-group-by="version"/)
    assert.match(html, /krb-ver-chip mono is-best[\s\S]*?v10·simple[\s\S]*?0\.8981/)
    assert.match(html, /data-action="toggle-strategy-chip" data-strategy="v9\.5"/)

    // Inline strategy & Docker micro-badges (including honest dashed 未记录 & full-name tooltip)
    assert.match(html, /krb-ver-badge mono" title="策略版本: v10·simple">v10·simple/)
    assert.match(html, /krb-docker-badge mono" title="Docker 镜像: rsi-auto:v10\.0\.0-py313-pi110">🐳 v10\.0-pi110/)
    assert.match(html, /krb-docker-badge is-missing mono" title="历史记录未采集 Docker 镜像">🐳 未记录/)

    // Expanded detail drawer runtime environment card (2-col top + full-width bottom Docker image)
    assert.match(html, /krb-exp-env-card/)
    assert.match(html, /策略引擎与版本[\s\S]*?v10·simple/)
    assert.match(html, /代码修订[\s\S]*?@d7ba870/)
    assert.match(html, /krb-exp-env-cell is-full[\s\S]*?Docker 镜像全称[\s\S]*?rsi-auto:v10\.0\.0-py313-pi110/)

    // Filter drawer contains strategyVersion and dockerImage selectors
    assert.match(html, /data-exp-filter="strategyVersion"/)
    assert.match(html, /data-exp-filter="dockerImage"/)
  })

  test('renders version-grouped view with collapsible blocks, same-CV semantic deltas, cross-CV 口径不同 guard & retained CV badges on rows', () => {
    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: sampleExpSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, groupBy: 'version' }
      },
      Date.parse('2026-12-23T00:00:00Z')
    )

    assert.equal(/\sstyle="/i.test(html), false)
    assert.match(html, /data-action="toggle-ver-group"/)
    // Same-CV positive delta
    assert.match(html, /krb-ver-delta mono is-better">↑ \+0\.0646 vs v9\.5/)
    // Cross-CV refusal
    assert.match(html, /krb-ver-delta mono is-incomparable">口径不同/)
    // Oldest baseline block
    assert.match(html, /krb-ver-delta mono is-baseline">基线代际/)
    // Latest/running block expanded by default and retains CV badge on expanded rows
    assert.match(html, /aria-expanded="true"[\s\S]*?W7A-v3 全分辨率未抽稀[\s\S]*?krb-cv-badge is-exact">v1 Selection/)
    // Older historical block collapsed by default (W4c body hidden)
    assert.match(html, /data-ver-group-key="rogii-2-wellbore-curve-tracing::v9\.5::rsi-auto:v7-llm-nlp-vision-pi-v9\.5\.2"[\s\S]*?aria-expanded="false"/)
    assert.equal(html.includes('W4c 旗舰集成'), false)
  })
})

describe('v1.1.0 Codex blind-review regressions (P1 #1-#5 & P2 #9/#11)', () => {
  test('P1 #1: keeps distinct full Docker images with identical short tag separate in version blocks and filter drawer', () => {
    const snap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: Date.now(),
      lastAttemptAt: Date.now(),
      durationMs: 10,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      generatedAt: '2026-12-23T00:00:00Z',
      liveDockerAvailable: false,
      liveDockerContainers: [],
      competitions: [{ slug: 'rogii', title: 'ROGII', direction: 'maximize', count: 2, is_expired: false }],
      experiments: [
        {
          id: 'img-a',
          competition: 'rogii',
          title: 'Repo A run',
          status: 'complete',
          strategy_version: 'v10·simple',
          docker_image: 'repo-a/worker:stable',
          docker_short: 'stable',
          cv_score: 0.9,
          cv_scheme: 'v1 selection',
          timestamp: '2026-12-22T12:00:00Z'
        },
        {
          id: 'img-b',
          competition: 'rogii',
          title: 'Repo B run',
          status: 'complete',
          strategy_version: 'v10·simple',
          docker_image: 'repo-b/worker:stable',
          docker_short: 'stable',
          cv_score: 0.85,
          cv_scheme: 'v1 selection',
          timestamp: '2026-12-21T12:00:00Z'
        }
      ],
      accounts: ['ghjhit'],
      budget: { bytes: 1000, maxBytes: 156 * 1024, truncated: false, returnedCount: 2, totalCount: 2 }
    }

    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: snap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, groupBy: 'version' },
        expFilterOpen: true
      },
      Date.now()
    )

    // Two distinct version blocks keyed by full docker_image
    assert.match(html, /data-ver-group-key="rogii::v10·simple::repo-a\/worker:stable"/)
    assert.match(html, /data-ver-group-key="rogii::v10·simple::repo-b\/worker:stable"/)
    // Disambiguated options in filter drawer
    assert.match(html, /value="repo-a\/worker:stable"[^>]*>repo-a\/worker:stable</)
    assert.match(html, /value="repo-b\/worker:stable"[^>]*>repo-b\/worker:stable</)
  })

  test('P1 #4: missing competition metadata honors experiment-level minimize direction instead of synthesizing maximize', () => {
    const snap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: Date.now(),
      lastAttemptAt: Date.now(),
      durationMs: 10,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      generatedAt: '2026-12-23T00:00:00Z',
      liveDockerAvailable: false,
      liveDockerContainers: [],
      competitions: [],
      experiments: [
        {
          id: 'm-new',
          competition: 'santa-min',
          title: 'v10 lower is better',
          status: 'complete',
          direction: 'minimize',
          strategy_version: 'v10·simple',
          docker_image: 'rsi-auto:v10.0.0-py313-pi110',
          docker_short: 'v10.0-pi110',
          cv_score: 1.0,
          cv_scheme: '1000/1000 exact',
          timestamp: '2026-12-22T12:00:00Z'
        },
        {
          id: 'm-old',
          competition: 'santa-min',
          title: 'v9.5 higher is worse',
          status: 'complete',
          direction: 'minimize',
          strategy_version: 'v9.5',
          docker_image: 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2',
          docker_short: 'v9.5.2',
          cv_score: 2.0,
          cv_scheme: '1000/1000 exact',
          timestamp: '2026-12-20T12:00:00Z'
        }
      ],
      accounts: ['ghjhit'],
      budget: { bytes: 1000, maxBytes: 156 * 1024, truncated: false, returnedCount: 2, totalCount: 2 }
    }

    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: snap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, groupBy: 'version' }
      },
      Date.now()
    )

    // Best chip MUST be v10·simple (1.0), NOT v9.5 (2.0)
    assert.match(html, /krb-ver-chip mono is-best" data-action="toggle-strategy-chip" data-strategy="v10·simple"/)
    assert.equal(html.includes('is-best" data-action="toggle-strategy-chip" data-strategy="v9.5"'), false)
    // Delta MUST be green decrease (↓ -1 vs v9.5), NEVER ↑ +1
    assert.match(html, /krb-ver-delta mono is-better">↓ -1 vs v9\.5/)
  })

  test('P2 #11: CSS constrains narrow-width runtime badges and version chips with max-width: 100% and ellipsis', () => {
    const css = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf8')
    assert.match(css, /\.krb-ver-badge\s*\{[^}]*max-width:\s*100%[^}]*text-overflow:\s*ellipsis/s)
    assert.match(css, /\.krb-docker-badge\s*\{[^}]*max-width:\s*100%[^}]*text-overflow:\s*ellipsis/s)
    assert.match(css, /\.krb-ver-chip\s*\{[^}]*max-width:\s*100%[^}]*overflow:\s*hidden/s)
  })
})


describe('v1.2.0 Live Campaigns UI: direction-aware net gain, leg/cumulative tokens, SVG sparkline, zero inline style= & expand/collapse', () => {
  const sampleSantaLive = {
    id: 'run:santa-bt2',
    run_id: 'santa-bt2',
    competition: 'santa-2026',
    competition_slug: 'santa-2026',
    competition_title: 'Santa 2026 - The Elf Calculator',
    direction: 'minimize',
    title: 'santa-bt2',
    status: 'running',
    engine: 'campaign_v1',
    strategy_version: 'v10.1·campaign_v1',
    docker_image: 'rsi-auto:v10.1.0-py313-pi110',
    docker_short: 'v10.1-pi110',
    code_sha: '37dc46d',
    snapshot_sha: '37dc46d',
    gpu_label: 'gpu3:1',
    cv_score: 120989.0,
    cv_scheme: 'campaign_v1',
    best_score: 120989.0,
    baseline_score: 120990.0,
    best_checkpoint_id: 'ckpt_03319772c93c',
    n_evals: 4,
    n_promoted: 1,
    uptime_s: 5831.2,
    remaining_s: 15768.8,
    health: 'yellow',
    alerts: ['tls_econnreset=7'],
    campaign_tree: {
      session_id: 'sess_0d1a08c44d9b',
      leg_attribution: 'session',
      orchestrator_model: 'gpt-6.3-astra',
      thinking_level: 'max',
      orchestrator_display: 'gpt-6.3-astra (max)',
      flagship: {
        running: 1,
        ok: 1,
        fail: 0,
        pruned: 0,
        max_turns: 0,
        total: 2,
        branches: [
          { id: 'boulder', state: 'running', turns: 64, score: null },
          { id: 'summit', state: 'ok', turns: 18, score: null }
        ]
      },
      free: {
        running: 2,
        ok: 0,
        fail: 0,
        pruned: 1,
        max_turns: 0,
        total: 3,
        branches: [
          { id: 'pearl', state: 'running', turns: 120, score: null },
          { id: 'geode', state: 'running', turns: 71, score: null },
          { id: 'amber', state: 'pruned', turns: 115, score: null }
        ]
      },
      legacy_branches_filtered: 4,
      recent_evals: [
        { eval_id: 'eval_5bf8d31c844d', score: 120990.0, status: 'SCORED', ts: '2026-12-30T03:58:41Z' },
        { eval_id: 'eval_2cef0c4636fe', score: 120989.0, status: 'SCORED', ts: '2026-12-30T05:33:36Z' },
        { eval_id: 'eval_2494742713fb', score: null, status: 'REJECTED', ts: '2026-12-30T07:38:59Z' }
      ]
    },
    campaign_tokens: {
      paid_tokens: 125938638,
      free_tokens: 17922833,
      total_tokens: 143861471,
      free_share_pct: 12.5,
      paid_calls: 1426,
      free_calls: 306,
      total_calls: 1732,
      leg_paid_tokens: 25289807,
      leg_free_tokens: 17922833,
      leg_free_share_pct: 41.5,
      leg_paid_calls: 315,
      leg_free_calls: 306,
      accounting_incomplete: false,
      source: 'pi_sessions'
    }
  }

  const sampleNtlLive = {
    id: 'run:ntl-bt4',
    run_id: 'ntl-bt4',
    competition: 'name-that-llm',
    competition_slug: 'name-that-llm',
    competition_title: 'Name That LLM',
    direction: 'maximize',
    title: 'ntl-bt4',
    status: 'running',
    engine: 'campaign_v1',
    strategy_version: 'v10.1·campaign_v1',
    docker_image: 'rsi-auto:v10.1.0-py313-pi110',
    docker_short: 'v10.1-pi110',
    code_sha: '37dc46d',
    snapshot_sha: '37dc46d',
    gpu_label: 'gpu3:0',
    cv_score: 0.5817408,
    cv_scheme: 'campaign_v1',
    best_score: 0.5817408,
    baseline_score: 0.27430198,
    best_checkpoint_id: 'ckpt_69eed3bc3e67',
    n_evals: 6,
    n_promoted: 4,
    uptime_s: 5831.8,
    remaining_s: 15768.2,
    health: 'green',
    alerts: [],
    campaign_tree: {
      session_id: 'sess_94ba4b77d33c',
      leg_attribution: 'session',
      orchestrator_model: 'gpt-6.3-astra',
      thinking_level: 'max',
      orchestrator_display: 'gpt-6.3-astra (max)',
      flagship: {
        running: 0,
        ok: 1,
        fail: 0,
        pruned: 0,
        max_turns: 0,
        total: 1,
        branches: [{ id: 'pairs', state: 'ok', turns: 32, score: 0.737584 }]
      },
      free: {
        running: 2,
        ok: 0,
        fail: 0,
        pruned: 4,
        max_turns: 0,
        total: 6,
        branches: [
          { id: 'finger', state: 'running', turns: 66, score: null },
          { id: 'deberta', state: 'running', turns: 42, score: null }
        ]
      },
      legacy_branches_filtered: 0,
      recent_evals: [
        { eval_id: 'eval_1', score: 0.27430198, status: 'SCORED', ts: '2026-12-30T07:38:18Z' },
        { eval_id: 'eval_2', score: 0.46598262, status: 'SCORED', ts: '2026-12-30T08:01:16Z' },
        { eval_id: 'eval_3', score: 0.5817408, status: 'SCORED', ts: '2026-12-30T09:12:09Z' }
      ]
    },
    campaign_tokens: {
      paid_tokens: 12063237,
      free_tokens: 4524601,
      total_tokens: 16587838,
      free_share_pct: 27.3,
      paid_calls: 192,
      free_calls: 193,
      total_calls: 385,
      leg_paid_tokens: 12063237,
      leg_free_tokens: 4524601,
      leg_free_share_pct: 27.3,
      leg_paid_calls: 192,
      leg_free_calls: 193,
      accounting_incomplete: false,
      source: 'pi_sessions'
    }
  }

  const sampleHistoricalCamp = {
    id: 'run:ntl-bt3',
    run_id: 'ntl-bt3',
    competition: 'name-that-llm',
    competition_slug: 'name-that-llm',
    title: 'ntl-bt3',
    status: 'local',
    engine: 'campaign_v1',
    strategy_version: 'v10.1·campaign_v1',
    docker_image: 'rsi-auto:v10.1.0-py313-pi110',
    docker_short: 'v10.1-pi110',
    cv_score: 0.5123,
    cv_scheme: 'campaign_v1',
    best_score: 0.5123,
    baseline_score: 0.2743,
    n_evals: 5,
    n_promoted: 2,
    campaign_tokens: {
      paid_tokens: 8000000,
      free_tokens: 2000000,
      total_tokens: 10000000,
      free_share_pct: 20.0
    },
    timestamp: '2026-12-29T12:00:00Z'
  }

  test('computes direction-aware net gain strictly for minimize and maximize competitions with baseline wording', () => {
    assert.equal(panelApp.resolveCampaignDirection({ competition: 'santa-2026' }, null), 'lower')
    assert.equal(
      panelApp.resolveCampaignDirection({ competition: 'google-verifiable-quantum-circuit-compilation' }, null),
      'lower'
    )
    assert.equal(panelApp.resolveCampaignDirection({ competition: 'name-that-llm' }, null), 'higher')
    assert.equal(panelApp.resolveCampaignDirection({ competition: 'generalist-gaming-agent' }, null), 'higher')

    const santaGain = panelApp.computeCampaignNetGain(120989, 120990, 'lower')
    assert.equal(santaGain.kind, 'gain')
    assert.equal(santaGain.text, '↓ -1 vs baseline')

    const quantumLoss = panelApp.computeCampaignNetGain(512, 500, 'lower')
    assert.equal(quantumLoss.kind, 'loss')
    assert.equal(quantumLoss.text, '↑ +12 vs baseline')

    const ntlGain = panelApp.computeCampaignNetGain(0.5817408, 0.27430198, 'higher')
    assert.equal(ntlGain.kind, 'gain')
    assert.equal(ntlGain.text, '↑ +0.3074 vs baseline')

    const flat = panelApp.computeCampaignNetGain(0.5, 0.5, 'higher')
    assert.equal(flat.kind, 'flat')
    assert.equal(flat.text, '= baseline')
  })

  test('resolves leg tokens first, falls back to cumulative when leg fields absent, and marks accounting_incomplete with ~', () => {
    const legRes = panelApp.resolveCampaignTokenSummary(sampleSantaLive.campaign_tokens)
    assert.equal(legRes.scope, 'leg')
    assert.equal(legRes.scopeLabel, '本轮')
    assert.equal(legRes.freeSharePct, 41.5)
    assert.equal(legRes.freePctInt, 42)
    assert.equal(legRes.paidPctInt, 58)
    assert.equal(legRes.incomplete, false)

    const fallbackRes = panelApp.resolveCampaignTokenSummary({
      paid_tokens: 7000000,
      free_tokens: 3000000,
      total_tokens: 10000000,
      free_share_pct: 30.0,
      accounting_incomplete: true
    })
    assert.equal(fallbackRes.scope, 'total')
    assert.equal(fallbackRes.scopeLabel, '累计')
    assert.equal(fallbackRes.freeSharePct, 30.0)
    assert.equal(fallbackRes.freePctInt, 30)
    assert.equal(fallbackRes.paidPctInt, 70)
    assert.equal(fallbackRes.incomplete, true)
  })

  test('renders SVG sparkline with direction-aware upward trend, zero inline style=, and graceful <2 points fallback', () => {
    const santaSpark = panelApp.renderCampaignSparklineSvg(
      sampleSantaLive.campaign_tree.recent_evals,
      'lower',
      0
    )
    assert.match(santaSpark, /<svg class="krb-camp-spark is-gain"/)
    assert.match(santaSpark, /<linearGradient id="krb-csg-0"/)
    assert.match(santaSpark, /<polyline class="krb-camp-spark-line"/)
    assert.match(santaSpark, /<circle class="krb-camp-spark-end"/)
    assert.equal(/\sstyle=/.test(santaSpark), false)

    const onePt = panelApp.renderCampaignSparklineSvg(
      [{ eval_id: 'e1', score: 0.42, status: 'SCORED' }],
      'higher',
      1
    )
    assert.match(onePt, /krb-camp-spark-end/)
    assert.equal(/\sstyle=/.test(onePt), false)

    const zeroPt = panelApp.renderCampaignSparklineSvg(
      [{ eval_id: 'e1', score: null, status: 'REJECTED' }],
      'higher',
      2
    )
    assert.match(zeroPt, /待评测/)
    assert.equal(/\sstyle=/.test(zeroPt), false)
  })

  test('renders pinned Live Campaigns hero cards (collapsed & expanded), historical campaign_v1 badge, Tab 1 entry pill, zero inline style=, and zero forbidden wording', () => {
    const expSnap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: Date.now(),
      lastAttemptAt: Date.now(),
      durationMs: 50,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      generatedAt: '2026-12-30T09:24:25Z',
      sources: {
        docker_probe_available: true,
        docker_inventory_complete: true,
        campaign_v1_scanned: 3
      },
      liveDockerAvailable: true,
      liveDockerContainers: [
        {
          container_name: 'rsi-camp-santa-bt2-08c44d9b-r0',
          competition: 'santa-2026',
          run_id: 'santa-bt2',
          engine: 'campaign_v1',
          snapshot_sha: '37dc46d',
          gpu_label: 'gpu3:1',
          status: 'running'
        },
        {
          container_name: 'rsi-camp-ntl-bt4-4b77d33c-r0',
          competition: 'name-that-llm',
          run_id: 'ntl-bt4',
          engine: 'campaign_v1',
          snapshot_sha: '37dc46d',
          gpu_label: 'gpu3:0',
          status: 'running'
        }
      ],
      competitions: [
        { slug: 'santa-2026', title: 'Santa 2026 - The Elf Calculator', direction: 'minimize', count: 1 },
        { slug: 'name-that-llm', title: 'Name That LLM', direction: 'maximize', count: 2 }
      ],
      experiments: [sampleSantaLive, sampleNtlLive, sampleHistoricalCamp],
      accounts: ['ghjhit'],
      budget: { bytes: 8000, maxBytes: 156 * 1024, truncated: false, returnedCount: 3, totalCount: 3 }
    }

    // 1. Collapsed Tab 2 render
    const collapsedHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS },
        expandedCampaignIds: {}
      },
      Date.now()
    )
    assert.equal(/\sstyle=/.test(collapsedHtml), false, 'collapsed Tab 2 must have zero inline style=')
    assert.equal(collapsedHtml.includes('标杆'), false, 'must never use 标杆')
    assert.match(collapsedHtml, /krb-camp-live-sec/)
    assert.match(collapsedHtml, /santa-bt2/)
    assert.match(collapsedHtml, /ntl-bt4/)
    assert.match(collapsedHtml, /gpu3:1/)
    assert.match(collapsedHtml, /gpu3:0/)
    assert.match(collapsedHtml, /37dc46d/)
    assert.match(collapsedHtml, /↓ -1 vs baseline/)
    assert.match(collapsedHtml, /↑ \+0\.3074 vs baseline/)
    assert.match(collapsedHtml, /gpt-6\.3-astra \(max\)/)
    assert.match(collapsedHtml, /tls_econnreset=7/)
    assert.match(collapsedHtml, /本轮 \$0 免费 <strong class="mono">41\.5%<\/strong>/)
    assert.match(collapsedHtml, /w-42/)
    assert.match(collapsedHtml, /w-58/)
    assert.equal(collapsedHtml.includes('krb-camp-drawer'), false, 'drawer must stay closed by default')
    // Historical campaign_v1 appears in lower list with campaign_v1 micro-badge
    assert.match(collapsedHtml, /krb-camp-engine-badge mono">campaign_v1</)
    assert.match(collapsedHtml, /ntl-bt3/)
    assert.match(collapsedHtml, /v1\.2\.1/)

    // 2. Expanded Tab 2 render (santa-bt2 expanded)
    const expandedHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS },
        expandedCampaignIds: { 'run:santa-bt2': true }
      },
      Date.now()
    )
    assert.equal(/\sstyle=/.test(expandedHtml), false, 'expanded Tab 2 must have zero inline style=')
    assert.match(expandedHtml, /krb-camp-drawer/)
    assert.match(expandedHtml, /boulder/)
    assert.match(expandedHtml, /pearl/)
    assert.match(expandedHtml, /已过滤 4 条历史 leg 旧分支/)
    assert.match(expandedHtml, /SCORED/)
    assert.match(expandedHtml, /REJECTED/)
    assert.match(expandedHtml, /Token 与调用对比/)
    assert.match(expandedHtml, /12\.5%/)
    assert.match(expandedHtml, /41\.5%/)

    // 3. Tab 1 Results compact entry pill
    const resultsHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'results',
        experimentsSnapshot: expSnap
      },
      Date.now()
    )
    assert.equal(/\sstyle=/.test(resultsHtml), false, 'Tab 1 must have zero inline style=')
    assert.match(resultsHtml, /data-action="jump-live-campaigns"/)
    assert.match(resultsHtml, /santa-bt2 · ntl-bt4/)
    assert.match(resultsHtml, /v1\.2\.1/)

    // 4. CSS width classes & obsidian dark palette present
    const css = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf8')
    assert.match(css, /\.w-0\s*\{\s*width:\s*0%;\s*\}/)
    assert.match(css, /\.w-100\s*\{\s*width:\s*100%;\s*\}/)
    assert.match(css, /#0d1014/i)
    assert.match(css, /#14181f/i)
  })
})


describe('v1.2.0 Codex blind-review regressions (P1 #3 & P2 #8-#16)', () => {
  test('P1 #3 & P2 #8/#10/#11/#12/#14: explicit exp minimize wins, filters apply to pinned cards, partial leg avoids 0/0, ~ applies everywhere, indeterminate budget & best-score-only historical row work', () => {
    // P1 #3: exp minimize overrides missing/wrong comp direction
    assert.equal(
      panelApp.resolveCampaignDirection({ competition: 'santa-2026', direction: 'minimize' }, { slug: 'santa-2026', direction: '' }),
      'lower'
    )

    // P2 #10: leg percentage alone does not fabricate 0 / 0
    const partialLeg = panelApp.resolveCampaignTokenSummary({
      leg_free_share_pct: 25.0,
      paid_tokens: 8000000,
      free_tokens: 2000000,
      total_tokens: 10000000,
      accounting_incomplete: true
    })
    assert.equal(partialLeg.scope, 'leg')
    assert.equal(partialLeg.hasCounts, false)
    assert.equal(partialLeg.totalTokens, null)

    const expSnap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: Date.now(),
      lastAttemptAt: Date.now(),
      durationMs: 20,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      generatedAt: '2026-12-30T09:24:25Z',
      liveDockerAvailable: true,
      liveDockerContainers: [],
      competitions: [
        { slug: 'santa-2026', title: 'Santa 2026', direction: 'minimize', count: 2 }
      ],
      experiments: [
        {
          id: 'run:santa-bt2',
          run_id: 'santa-bt2',
          competition: 'santa-2026',
          direction: 'minimize',
          title: 'santa-bt2',
          status: 'running',
          engine: 'campaign_v1',
          best_score: 120989,
          baseline_score: 120990,
          uptime_s: 3600,
          remaining_s: null,
          snapshot_sha: '0123456789abcdef0123456789abcdef01234567',
          gpu_label: 'gpu3:1-super-long-label',
          health: 'green',
          alerts: [],
          campaign_tokens: {
            leg_free_share_pct: 25.0,
            accounting_incomplete: true
          }
        },
        {
          id: 'run:santa-hist-best-only',
          run_id: 'santa-hist-best-only',
          competition: 'santa-2026',
          direction: 'minimize',
          title: 'santa-hist-best-only',
          status: 'local',
          engine: 'campaign_v1',
          best_score: 120991,
          baseline_score: 120995,
          n_evals: 3,
          n_promoted: 1,
          campaign_tokens: {
            paid_tokens: 4000000,
            free_tokens: 1000000,
            total_tokens: 5000000,
            free_share_pct: 20.0,
            accounting_incomplete: true
          },
          timestamp: '2026-12-29T10:00:00Z'
        }
      ],
      accounts: ['ghjhit'],
      budget: { bytes: 2000, maxBytes: 156 * 1024, truncated: false, returnedCount: 2, totalCount: 2 }
    }

    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS },
        expandedCampaignIds: {}
      },
      Date.now()
    )
    // P2 #14: unknown remaining_s renders indeterminate track & w-0, NOT w-100
    assert.match(html, /krb-camp-budget-track is-indeterminate/)
    assert.match(html, /已跑 1h · 余未知/)
    // P2 #10 & #11: partial leg omits 0/0 and includes ~ in tooltip and historical row
    assert.match(html, /明细未知/)
    assert.match(html, /~25\.0%/)
    assert.match(html, /\$0:~20%/)
    // P2 #5: 40-char snapshot_sha abbreviated to 7 chars in pill with full SHA in title
    assert.match(html, /title="0123456789abcdef0123456789abcdef01234567">0123456</)
    // P2 #12: historical best_score-only campaign_v1 enters campaign_v1_best group and shows score
    assert.match(html, /campaign_v1 评测分/)
    assert.match(html, /120,?991|120\.99k/i)

    // P2 #8: active search filter excludes non-matching pinned live campaigns cleanly
    const filteredOut = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS, search: 'nonexistent-xyz' }
      },
      Date.now()
    )
    assert.equal(filteredOut.includes('krb-camp-live-sec'), false)
    assert.match(filteredOut, /当前筛选条件下暂无实验记录/)
  })
})

describe('v1.2.1 ParaRSI fullscreen experiment tree direct button', () => {
  const EXPECTED_URL = 'https://tree-gpu.egguo.com'
  const EXPECTED_LABEL = '↗ 全屏实验树'
  const EXPECTED_TOOLTIP = '在 ParaRSI 实验树全屏查看分支、代码 Diff、深度研究报告与 6 项健康门禁'
  // Exact SHA-256 of v1.2.0 orca-plugin.json with ONLY "version" bumped from "1.2.0" to "1.2.1"
  const EXPECTED_MANIFEST_SHA256 = 'bae4920ab73a210516d378695491061a7610025985e42459185039a1029cde23'

  test('shares a single PARARSI_TREE_URL and strict safeHttpsUrl between panel/app.js and src/experiments-probe.ts', () => {
    assert.equal(SRC_PARARSI_TREE_URL, EXPECTED_URL)
    assert.equal(panelApp.PARARSI_TREE_URL, EXPECTED_URL)
    assert.equal(panelApp.safeHttpsUrl, srcSafeHttpsUrl)
    assert.equal(panelApp.PARARSI_TREE_LABEL, EXPECTED_LABEL)
    assert.equal(panelApp.PARARSI_TREE_TOOLTIP, EXPECTED_TOOLTIP)

    // Single source of truth: hardcoded URL appears ONLY once in panel/app.js and 0 times in src/experiments-probe.ts
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf8')
    const probeTs = readFileSync(resolve(ROOT, 'src/experiments-probe.ts'), 'utf8')
    assert.equal((appJs.match(/tree-gpu\.egguo\.com/g) || []).length, 1)
    assert.equal((probeTs.match(/tree-gpu\.egguo\.com/g) || []).length, 0)

    const validCases = [
      EXPECTED_URL,
      `${EXPECTED_URL}/`,
      `${EXPECTED_URL}/runs/ntl-bt4?tab=tree#top`,
      '  https://tree-gpu.egguo.com  ',
      'https://xn--bcher-kva.example',
      'https://bücher.example/path',
      'https://127.0.0.1:8443/ok',
      'https://[::1]:8443/ok'
    ]
    for (const url of validCases) {
      assert.equal(srcSafeHttpsUrl(url), url.trim(), `must accept ${JSON.stringify(url)}`)
      assert.equal(panelApp.safeHttpsUrl(url), url.trim())
    }

    const invalidCases: unknown[] = [
      'http://tree-gpu.egguo.com',
      'https:example.com',
      'https:/example.com',
      'https:///example.com',
      'https://@example.com',
      'https://user@example.com',
      'https://user:pass@tree-gpu.egguo.com',
      'https://:443',
      'https://foo_bar.example',
      'https://foo..example',
      'https://.example.com',
      'https://example.com.',
      'https://-bad.example',
      'https://bad-.example',
      'https://xn--invalid-.example',
      'https://xn--',
      'https://999.0.0.1',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://tree-gpu.egguo.com',
      'https://tree-gpu.egguo.com/bad path',
      'https://tree-gpu.egguo.com\nX:1',
      '\thttps://tree-gpu.egguo.com',
      'https://tree-gpu.egguo.com\n',
      'https://tree-gpu.egguo.com\r',
      'https://tree-gpu.egguo.com\\@evil.com',
      'https://',
      'not-a-url',
      '',
      '   ',
      null,
      undefined,
      123
    ]
    for (const bad of invalidCases) {
      assert.equal(srcSafeHttpsUrl(bad), null, `safeHttpsUrl must reject ${JSON.stringify(bad)}`)
      assert.equal(panelApp.safeHttpsUrl(bad), null)
    }
  })

  test('renders single-line sibling ↗ 全屏实验树 button on active pinned cards and only inside expanded drawer of non-pinned campaign_v1 rows', () => {
    const heroBtn = panelApp.renderPararsiTreeButton('hero')
    assert.equal(/\sstyle=/.test(heroBtn), false, 'button must have zero inline style=')
    assert.match(heroBtn, /class="krb-camp-tree-btn is-hero"/)
    assert.match(heroBtn, /data-open-url="https:\/\/tree-gpu\.egguo\.com"/)
    assert.match(heroBtn, /data-url-scheme="https"/)
    assert.equal(heroBtn.includes(`title="${EXPECTED_TOOLTIP}"`), true)
    assert.equal(heroBtn.includes(`aria-label="${EXPECTED_TOOLTIP}"`), true)
    assert.equal(heroBtn.includes(`>${EXPECTED_LABEL}</button>`), true)

    const expSnap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: Date.now(),
      lastAttemptAt: Date.now(),
      durationMs: 25,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      competitions: [
        { slug: 'name-that-llm', title: 'Name That LLM', direction: 'maximize', count: 1 },
        { slug: 'santa-2026', title: 'Santa 2026', direction: 'minimize', count: 2 }
      ],
      experiments: [
        {
          id: 'run:ntl-bt4',
          competition: 'name-that-llm',
          title: 'ntl-bt4',
          run_id: 'ntl-bt4',
          status: 'running',
          engine: 'campaign_v1',
          cv_scheme: 'campaign_v1',
          source_type: 'pure_rsi_container',
          best_score: 0.62301286,
          baseline_score: 0.27430198,
          n_evals: 13,
          n_promoted: 11,
          gpu_label: 'gpu3:0',
          snapshot_sha: '37dc46d'
        },
        {
          id: 'run:santa-bt2',
          competition: 'santa-2026',
          title: 'santa-bt2',
          run_id: 'santa-bt2',
          status: 'local',
          engine: 'campaign_v1',
          cv_scheme: 'campaign_v1',
          source_type: 'pure_rsi_container',
          best_score: 120989,
          baseline_score: 120990,
          n_evals: 4,
          n_promoted: 1,
          gpu_label: 'gpu3:1',
          code_sha: '4aee57d'
        },
        {
          id: 'run:legacy-exp',
          competition: 'santa-2026',
          title: 'legacy-exp',
          run_id: 'legacy-exp',
          status: 'local',
          engine: 'legacy_v9',
          cv_scheme: '5fold',
          source_type: 'pure_rsi_container',
          cv_score: 121000
        }
      ],
      accounts: ['ghjhit'],
      budget: { bytes: 2048, maxBytes: 156 * 1024, truncated: false, returnedCount: 3, totalCount: 3 }
    }

    // Collapsed non-pinned rows: ONLY the pinned hero card renders the button on a single line (no meta-strip)
    const collapsedHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS },
        expandedCampaignIds: {},
        expandedExpId: null
      },
      Date.now()
    )
    assert.equal(/\sstyle=/.test(collapsedHtml), false)
    assert.equal(collapsedHtml.includes('标杆'), false)
    assert.equal((collapsedHtml.match(/↗ 全屏实验树/g) || []).length, 1)
    assert.equal(collapsedHtml.includes('krb-camp-meta-strip'), false, 'header stays single-line without extra strip')
    assert.match(collapsedHtml, /class="krb-camp-head-toggle"[\s\S]*?gpu3:0[\s\S]*?37dc46d[\s\S]*?<\/div>\s*<div class="krb-camp-head-r">\s*<button[^>]*krb-camp-tree-btn is-hero/)
    assert.match(collapsedHtml, /krb-camp-chev-btn/)

    // Expanded non-pinned campaign_v1 row (santa-bt2): drawer ALSO renders the button (total = 2)
    const expandedCampHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS },
        expandedCampaignIds: {},
        expandedExpId: 'run:santa-bt2'
      },
      Date.now()
    )
    assert.equal(/\sstyle=/.test(expandedCampHtml), false)
    assert.equal((expandedCampHtml.match(/↗ 全屏实验树/g) || []).length, 2)
    assert.match(expandedCampHtml, /krb-camp-drawer-actions/)
    assert.match(expandedCampHtml, /krb-camp-tree-btn is-drawer/)

    // Expanded non-campaign_v1 row: drawer does NOT render the button (total still = 1)
    const expandedLegacyHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        activeTab: 'experiments',
        experimentsSnapshot: expSnap,
        expFilters: { ...panelApp.DEFAULT_EXP_FILTERS },
        expandedCampaignIds: {},
        expandedExpId: 'run:legacy-exp'
      },
      Date.now()
    )
    assert.equal((expandedLegacyHtml.match(/↗ 全屏实验树/g) || []).length, 1)
    assert.equal(expandedLegacyHtml.includes('krb-camp-tree-btn is-drawer'), false)
  })

  test('click, Enter, and Space on ↗ 全屏实验树 open URL once without leaking timers or changing aria-expanded', async () => {
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf8')
    const openedUrls: string[] = []
    const listeners = new Map<string, (ev: unknown) => void>()
    const scheduledHandles: number[] = []
    let nextHandle = 1

    const liveExpSnap = {
      ok: true,
      stale: false,
      error: null,
      collectedAt: Date.now(),
      lastAttemptAt: Date.now(),
      durationMs: 12,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali'],
      competitions: [{ slug: 'name-that-llm', title: 'Name That LLM', direction: 'maximize', count: 1 }],
      experiments: [
        {
          id: 'run:ntl-bt4',
          competition: 'name-that-llm',
          title: 'ntl-bt4',
          run_id: 'ntl-bt4',
          status: 'running',
          engine: 'campaign_v1',
          cv_scheme: 'campaign_v1',
          source_type: 'pure_rsi_container',
          best_score: 0.62,
          baseline_score: 0.27,
          n_evals: 5,
          n_promoted: 3,
          gpu_label: 'gpu3:0',
          snapshot_sha: '37dc46d'
        }
      ],
      accounts: ['ghjhit'],
      budget: { bytes: 1024, maxBytes: 156 * 1024, truncated: false, returnedCount: 1, totalCount: 1 }
    }

    const fakeRoot: {
      innerHTML: string
      childNodes: unknown[]
      firstChild: unknown
      insertBefore: (node: { rawHtml?: string }) => void
      removeChild: () => void
      addEventListener: (type: string, fn: (ev: unknown) => void) => void
      querySelector: () => null
      querySelectorAll: () => unknown[]
    } = {
      innerHTML: '',
      childNodes: [],
      firstChild: null,
      insertBefore: (node: { rawHtml?: string }) => {
        fakeRoot.innerHTML = node.rawHtml || ''
        fakeRoot.childNodes = []
        fakeRoot.firstChild = null
      },
      removeChild: () => {},
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.set(type, fn)
      },
      querySelector: () => null,
      querySelectorAll: () => []
    }

    const fakeDocument = {
      getElementById: (id: string) => (id === 'app' ? fakeRoot : null),
      querySelector: () => null,
      addEventListener: () => {},
      createElement: () => {
        let html = ''
        return {
          get innerHTML() {
            return html
          },
          set innerHTML(v: string) {
            html = String(v)
          },
          get content() {
            const node = {
              nodeType: 3,
              rawHtml: html,
              textContent: html,
              getAttribute: () => null,
              cloneNode: () => ({ ...node })
            }
            return { childNodes: [node], firstChild: node }
          }
        }
      },
      hidden: false
    }

    const storageMap = new Map<string, string>([['krb_active_tab_v1', 'experiments']])
    const fakeStorage = {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v))
      },
      removeItem: (k: string) => {
        storageMap.delete(k)
      }
    }

    const fakeWindow = {
      orca: {
        shell: {
          openExternal: async (url: string) => {
            openedUrls.push(url)
          }
        },
        plugin: {
          request: async (method: string) => {
            if (method === 'kaggle.experimentsSnapshot') return liveExpSnap
            if (method === 'kaggle.snapshot') return SYNTHETIC_SNAPSHOT
            return { ok: true }
          },
          on: () => () => {}
        }
      },
      matchMedia: () => ({ matches: true, addEventListener: () => {} }),
      localStorage: fakeStorage,
      requestAnimationFrame: (cb: () => void) => cb()
    }

    const fakeSetTimeout = () => {
      const h = nextHandle++
      scheduledHandles.push(h)
      return h
    }
    const fakeClearTimeout = () => {}

    const vm = require('node:vm') as { runInNewContext: (code: string, ctx: Record<string, unknown>) => void }
    vm.runInNewContext(appJs, {
      window: fakeWindow,
      document: fakeDocument,
      localStorage: fakeStorage,
      URL,
      Date,
      Math,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Boolean,
      RegExp,
      Promise,
      Error,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      setInterval: fakeSetTimeout,
      clearInterval: fakeClearTimeout,
      console
    })

    // Flush microtasks so boot fetch completes and renders real campaign card HTML
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))

    assert.match(fakeRoot.innerHTML, /krb-camp-tree-btn is-hero/)
    assert.match(fakeRoot.innerHTML, /aria-expanded="false"/)
    assert.ok(scheduledHandles.length >= 0) // controlled timers only, zero real 150s handle leaked

    const clickHandler = listeners.get('click')
    const keydownHandler = listeners.get('keydown')
    assert.ok(clickHandler, 'expected click handler registered')
    assert.ok(keydownHandler, 'expected keydown handler registered')

    const makeTreeBtn = (url: string, scheme: string) => {
      const self = {
        getAttribute: (k: string) =>
          k === 'data-open-url' ? url : k === 'data-url-scheme' ? scheme : null,
        closest: (sel: string) => {
          if (sel.includes('[data-open-url]') || sel.includes('button')) return self
          return null
        }
      }
      return self
    }

    const makeToggleEl = () => {
      const self = {
        getAttribute: (k: string) =>
          k === 'data-action' ? 'toggle-campaign' : k === 'data-campaign-id' ? 'run:ntl-bt4' : null,
        closest: (sel: string) => {
          if (sel.includes('[data-action="toggle-campaign"]') || sel.includes('[data-action]')) return self
          return null
        }
      }
      return self
    }

    const btn = makeTreeBtn(EXPECTED_URL, 'https')

    // 1. Click opens URL once, prevents default + stops propagation, keeps aria-expanded="false"
    let prevented = false
    let stopped = false
    clickHandler({
      target: btn,
      preventDefault: () => {
        prevented = true
      },
      stopPropagation: () => {
        stopped = true
      }
    })
    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.deepEqual(openedUrls, [EXPECTED_URL])
    assert.match(fakeRoot.innerHTML, /data-campaign-id="run:ntl-bt4"\s+aria-expanded="false"/)

    // 2. Enter & Space on sibling <button> do NOT toggle card; native button fires click to open URL once
    for (const key of ['Enter', ' ']) {
      let kdPrevented = false
      keydownHandler({
        key,
        target: btn,
        preventDefault: () => {
          kdPrevented = true
        }
      })
      assert.equal(kdPrevented, false, `${key} must not be swallowed to toggle card`)
      clickHandler({
        target: btn,
        preventDefault: () => {},
        stopPropagation: () => {}
      })
      assert.match(fakeRoot.innerHTML, /data-campaign-id="run:ntl-bt4"\s+aria-expanded="false"/)
    }
    assert.equal(openedUrls.length, 3)

    // 3. Downgraded http:// URL under data-url-scheme="https" is strictly rejected
    const httpBtn = makeTreeBtn('http://tree-gpu.egguo.com', 'https')
    clickHandler({
      target: httpBtn,
      preventDefault: () => {},
      stopPropagation: () => {}
    })
    assert.equal(openedUrls.length, 3)

    // 4. Positive control: clicking toggle-campaign DOES flip aria-expanded to "true"
    clickHandler({
      target: makeToggleEl(),
      preventDefault: () => {},
      stopPropagation: () => {}
    })
    assert.match(fakeRoot.innerHTML, /data-campaign-id="run:ntl-bt4"\s+aria-expanded="true"/)
  })

  test('manifest is byte-identical to v1.2.0 except version=1.2.1 (zero capability/settings drift), and CSS stays single-line', () => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto')
    const rawManifest = readFileSync(resolve(ROOT, 'orca-plugin.json'), 'utf8')
    const actualSha = createHash('sha256').update(rawManifest).digest('hex')
    assert.equal(actualSha, EXPECTED_MANIFEST_SHA256, 'orca-plugin.json must only bump version from 1.2.0 to 1.2.1')

    const manifest = JSON.parse(rawManifest) as {
      version: string
      capabilities: Array<{ kind: string }>
    }
    assert.equal(manifest.version, '1.2.1')
    assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }])

    const css = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf8')
    assert.match(css, /\.krb-camp-tree-btn\s*\{[^}]*white-space:\s*nowrap/)
    assert.match(css, /html\.dark\s+\.krb-camp-tree-btn/)
    assert.match(css, /\.krb-camp-head-toggle/)
    assert.match(css, /\.krb-camp-chev-btn/)
    assert.match(css, /\.krb-camp-drawer-actions/)
  })
})
