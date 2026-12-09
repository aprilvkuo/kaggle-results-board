import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import {
  DEFAULT_FILTERS,
  evaluateFilteredBoardSummary,
  filterAndEvaluateCompetitions
} from './scoring'
import type { KaggleBoardSnapshot, SortKey, UiFilterState } from './types'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const require = createRequire(import.meta.url)
const panelApp = require(resolve(ROOT, 'panel/app.js')) as {
  PREFS_STORAGE_KEY: string
  DEFAULT_PREFS: Record<string, unknown>
  escapeHtml: (v: unknown) => string
  safeHttpUrl: (v: unknown) => string | null
  loadPrefs: (storage?: { getItem: (k: string) => string | null }) => Record<string, unknown>
  savePrefs: (
    prefs: Record<string, unknown>,
    storage?: { setItem: (k: string, v: string) => void }
  ) => void
  filterAndEvaluateCompetitions: typeof filterAndEvaluateCompetitions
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
  renderBoardHtml: (
    snap: KaggleBoardSnapshot,
    uiState: Record<string, unknown>,
    nowMs?: number
  ) => string
}

describe('HTML panel (v0.3.0): parity, prefs v3, XSS safety, SVG chart & CSP compliance', () => {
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
    assert.equal(panelApp.DEFAULT_PREFS.overviewTableOpen, true)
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

    // Legacy v2 key must be ignored so defaults apply immediately
    const initial = panelApp.loadPrefs(fakeStorage)
    assert.equal(initial.sortBy, 'official-deadline')
    assert.equal(initial.onlyRunning, false)
    assert.equal(initial.advancedOpen, false)

    // Smooth migration from v3 preserves sortBy/advancedOpen while defaulting onlyRunning=false
    mem.set('krb_ui_prefs_v3', JSON.stringify({ sortBy: 'rank', advancedOpen: true }))
    const migrated = panelApp.loadPrefs(fakeStorage)
    assert.equal(migrated.sortBy, 'rank')
    assert.equal(migrated.advancedOpen, true)
    assert.equal(migrated.onlyRunning, false)

    // Saving under v4 persists onlyRunning & overviewTableOpen cleanly
    panelApp.savePrefs(
      {
        ...migrated,
        sortBy: 'iterations',
        onlyRunning: true,
        overviewTableOpen: false,
        advancedOpen: true
      },
      fakeStorage
    )
    const reloaded = panelApp.loadPrefs(fakeStorage)
    assert.equal(reloaded.sortBy, 'iterations')
    assert.equal(reloaded.onlyRunning, true)
    assert.equal(reloaded.overviewTableOpen, false)
    assert.equal(reloaded.advancedOpen, true)
  })

  test('escapes HTML safely and rejects non-HTTP(S) URLs', () => {
    const xss = `<img src=x onerror="alert(1)">&'`
    const escaped = panelApp.escapeHtml(xss)
    assert.equal(escaped.includes('<'), false)
    assert.equal(escaped.includes('>'), false)
    assert.equal(escaped.includes('&lt;img'), true)

    assert.equal(panelApp.safeHttpUrl('https://www.kaggle.com/competitions/demo'), 'https://www.kaggle.com/competitions/demo')
    assert.equal(panelApp.safeHttpUrl('javascript:alert(1)'), null)
    assert.equal(panelApp.safeHttpUrl('data:text/html,<script>alert(1)</script>'), null)
    assert.equal(panelApp.safeHttpUrl('file:///etc/passwd'), null)
  })

  test('renders high-density board HTML with 3-col OpenSOTA matrix, SVG curve, medal cutoffs & drawers', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      {
        ...panelApp.DEFAULT_PREFS,
        openIterDrawers: { 'demo-gold-tabular': true },
        openAccDrawers: { 'demo-active-nlp': true }
      },
      nowMs
    )

    // Topbar, focus bar, 3 KPIs, quick chips
    assert.match(html, /SSH · gpu3_ali/)
    assert.match(html, /demo-primary/)
    assert.match(html, /官方奖牌/)
    assert.match(html, /Top &amp; SOTA/)
    assert.match(html, /赛程命中/)
    assert.match(html, /仅主账号/)
    assert.match(html, /4PD/)
    assert.match(html, /官方奖牌 · 临近截止/)

    // Advanced area collapsed by default
    assert.equal(html.includes('krb-adv-panel'), false)

    // 3-column OpenSOTA comparison matrix & badges
    assert.match(html, /主账号/)
    assert.match(html, /开源 OpenSOTA/)
    assert.match(html, /全账号最好/)
    assert.match(html, /✓ 主号最强/)
    assert.match(html, /demo-peer-2/)
    assert.match(html, /▲ 超|▼ 差/)

    // Native inline SVG iteration curve + reference dashed line
    assert.match(html, /<svg class="krb-svg"/)
    assert.match(html, /<polyline points=/)
    assert.match(html, /stroke-dasharray="3 2\.5"/)
    assert.match(html, /krb-kpi-top-row/)
    assert.match(html, /krb-rank-wrap/)
    assert.match(html, /krb-cell-foot is-stack/)
    assert.match(html, /领先 /)
    assert.match(html, /viewBox="0 0 376 72"/)

    // Expanded drawers render cleanly
    assert.match(html, /drawer-iter:demo-gold-tabular/)
    assert.match(html, /drawer-acc:demo-active-nlp/)
    assert.match(html, /仅新高 ★/)

    // Expanded advanced panel shows 4D filters & real account summary
    const advHtml = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      { ...panelApp.DEFAULT_PREFS, advancedOpen: true },
      nowMs
    )
    assert.equal(advHtml.includes('krb-adv-panel'), true)
    assert.match(advHtml, /真实账号最佳成绩概览 \(3 个账号\)/)

    // XSS payload in title/author is fully escaped
    const xssSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: [
        {
          ...SYNTHETIC_SNAPSHOT.competitions[0],
          title: '<script>alert("xss")</script> Safe Title'
        }
      ]
    }
    const xssHtml = panelApp.renderBoardHtml(xssSnap, panelApp.DEFAULT_PREFS, nowMs)
    assert.equal(xssHtml.includes('<script>'), false)
    assert.match(xssHtml, /&lt;script&gt;alert/)
  })

  test('renders v0.4.0 GPU summary bar, unmatched leases, 0-GPU waiting strip, optimization drawer & onlyRunning filter', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const optSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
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
              status: 'waiting',
              title: 'Demo NLP Sprint',
              waitText: 'Wait for fold-5 eval at 16:45',
              waitAt: nowMs,
              activeWorkers: 1,
              matchedSlug: 'demo-active-nlp'
            },
            {
              number: 5,
              status: 'waiting',
              title: 'Demo Gold Tabular Pivot',
              waitText: '0 GPU waiting for next window',
              waitAt: nowMs,
              activeWorkers: 0,
              matchedSlug: 'demo-gold-tabular'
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
        }
      }
    }

    const html = panelApp.renderBoardHtml(
      optSnap,
      {
        ...panelApp.DEFAULT_PREFS,
        accountId: 'all',
        unmatchedOpen: true,
        openOptDrawers: { 'demo-active-nlp': true }
      },
      nowMs
    )

    // Top runtime summary & unmatched leases (1 active worker on item #127 -> shows running task count)
    assert.match(html, /我方算力 3×A100 · 任务 1 在跑 \(1W\) · 1 等待/)
    assert.match(html, /未归属活跃租约 \(1 张卡\)/)
    assert.match(html, /unowned-adhoc-run/)
    assert.match(html, /仅看在跑 \(2\)/)

    // Card collapsed strips: active GPU card + 0-GPU Waiting card
    assert.match(html, /2×A100 \(gpu3:4 · gpu16:2 · 均 90%\)/)
    assert.match(html, /0 GPU · Waiting/)
    assert.match(html, /0 GPU waiting for next window/)

    // Expanded optimization drawer: GPU table + Orca Item + Experiment ledger
    assert.match(html, /drawer-opt:demo-active-nlp/)
    assert.match(html, /demo-active-nlp-g4/)
    assert.match(html, /⚡ 1 Worker/)
    assert.match(html, /最近实验台账 \(最新 1 条\)/)
    assert.match(html, /Verified CV gain on 5-fold split/)

    // onlyRunning filter keeps only active GPU / active Item competitions
    const filteredHtml = panelApp.renderBoardHtml(
      optSnap,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all', onlyRunning: true },
      nowMs
    )
    assert.match(filteredHtml, /comp:demo-active-nlp/)
    assert.match(filteredHtml, /comp:demo-gold-tabular/)
    assert.equal(filteredHtml.includes('comp:demo-paper-nolb'), false)
  })

  test('renders v0.5.0 collapsible 3-column overview table, card jump/flash linkage & worker filter parity', () => {
    const nowMs = Date.parse('2026-12-09T00:00:00Z')
    const optSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      optimization: {
        enabled: true,
        sampledAt: nowMs,
        gpuPool: {
          ok: true,
          sampledAt: nowMs,
          activeLeaseCount: 2,
          leases: [
            {
              server: 'gpu3',
              gpuIndex: 0,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 94,
              taskName: 'demo-active-nlp-g0',
              matchedSlug: 'demo-active-nlp'
            },
            {
              server: 'gpu16',
              gpuIndex: 1,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 86,
              taskName: 'demo-active-nlp-g1',
              matchedSlug: 'demo-active-nlp'
            }
          ],
          unmatchedLeases: []
        },
        orcaItems: {
          ok: true,
          botName: 'demo-bot',
          items: [
            {
              number: 127,
              status: 'in-progress',
              title: 'Active NLP train',
              waitText: 'Fold 5 running',
              activeWorkers: 1,
              matchedSlug: 'demo-active-nlp'
            },
            {
              number: 5,
              status: 'waiting',
              title: 'Gold tabular waiting',
              waitText: 'Wait for window',
              activeWorkers: 0,
              matchedSlug: 'demo-gold-tabular'
            },
            {
              number: 9,
              status: 'needs-you',
              title: 'Single shot review',
              waitText: 'Need decision',
              activeWorkers: 0,
              matchedSlug: 'demo-single-shot'
            }
          ]
        },
        ledger: { ok: true, bySlug: {} }
      }
    }

    // Default expanded overview table renders 3-column table, counts, GPU badges & item pills
    const openHtml = panelApp.renderBoardHtml(
      optSnap,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all' },
      nowMs
    )
    assert.match(openHtml, /data-morph-key="overview-table"/)
    assert.match(openHtml, /算力 × 榜单总表/)
    assert.match(openHtml, /4\/4 场/)
    assert.match(openHtml, /▾ 收起/)
    assert.match(openHtml, /<table class="krb-ov-table">/)
    assert.match(openHtml, /赛题 \/ 截止/)
    assert.match(openHtml, /主 \/ 全 \/ OS/)
    assert.match(openHtml, /算力 \/ 进度/)
    assert.match(openHtml, /2×A100 · 1W/)
    assert.match(openHtml, /均 90% · 2机/)
    assert.match(openHtml, /⏸ 0卡 · 等/)
    assert.match(openHtml, /⚠ 待拍 · 0卡/)
    assert.match(openHtml, /data-comp-slug="demo-active-nlp"/)
    assert.match(openHtml, /role="button"/)
    assert.match(openHtml, /tabindex="0"/)
    assert.match(openHtml, /Kaggle Board v0\.7\.2/)

    // Collapsed overview table hides <table> and shows expand toggle
    const collapsedHtml = panelApp.renderBoardHtml(
      optSnap,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all', overviewTableOpen: false },
      nowMs
    )
    assert.match(collapsedHtml, /▸ 展开/)
    assert.equal(collapsedHtml.includes('<table class="krb-ov-table">'), false)

    // Empty filtered list hides overview table completely
    const emptyHtml = panelApp.renderBoardHtml(
      optSnap,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all', search: 'nonexistent-comp-xyz' },
      nowMs
    )
    assert.equal(emptyHtml.includes('data-morph-key="overview-table"'), false)
    assert.match(emptyHtml, /当前筛选条件下暂无匹配的比赛/)

    // Clicking a row selects it, flashes card & persists openOptDrawers for competitions with opt data
    const uiState: Record<string, unknown> = {
      ...panelApp.DEFAULT_PREFS,
      accountId: 'all',
      openOptDrawers: {}
    }
    const selWithOpt = panelApp.applyOverviewRowSelection(uiState, optSnap, 'demo-active-nlp')
    assert.equal(selWithOpt.expandedOptDrawer, true)
    assert.equal((uiState.openOptDrawers as Record<string, boolean>)['demo-active-nlp'], true)
    assert.equal(uiState.selectedOverviewSlug, 'demo-active-nlp')
    assert.equal(uiState.flashSlug, 'demo-active-nlp')

    const linkedHtml = panelApp.renderBoardHtml(optSnap, uiState, nowMs)
    assert.match(linkedHtml, /krb-ov-row is-selected/)
    assert.match(linkedHtml, /krb-card-flash/)
    assert.match(linkedHtml, /drawer-opt:demo-active-nlp/)

    // Clicking a row without opt data still selects/flashes cleanly without throwing
    const selNoOpt = panelApp.applyOverviewRowSelection(uiState, optSnap, 'demo-paper-track')
    assert.equal(selNoOpt.expandedOptDrawer, false)
    assert.equal(uiState.flashSlug, 'demo-paper-track')

    // Worker <-> Panel filter parity across multiple combinations
    const combos: Array<Partial<UiFilterState>> = [
      { accountId: 'acc-1', groupId: 'grp-4pd', officialMedal: 'yes', phase: 'active', onlyRunning: false },
      { accountId: 'all', onlyRunning: true, phase: 'all' },
      { accountId: 'non-test', hasLeaderboard: 'yes', search: 'tabular' },
      { accountId: 'acc-2', phase: 'closed', boardMode: 'private' }
    ]
    for (const combo of combos) {
      const payload = panelApp.buildFilterSyncPayload(combo as Record<string, unknown>)
      const workerSummary = evaluateFilteredBoardSummary(optSnap, payload, { nowMs })
      const panelFiltered = panelApp.filterAndEvaluateCompetitions(
        optSnap.competitions,
        workerSummary.effectiveFilters,
        nowMs,
        optSnap.optimization
      )
      assert.deepEqual(
        panelFiltered.map((x) => x.comp.slug),
        workerSummary.filteredCompetitions.map((x) => x.comp.slug)
      )
    }

    // XSS safety in overview table titles & item summaries
    const xssSnap: KaggleBoardSnapshot = {
      ...optSnap,
      competitions: [
        {
          ...optSnap.competitions[0],
          title: '<img src=x onerror=alert(1)> Overview Safe'
        }
      ]
    }
    const xssHtml = panelApp.renderBoardHtml(
      xssSnap,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all' },
      nowMs
    )
    assert.equal(xssHtml.includes('<img src=x'), false)
    assert.match(xssHtml, /&lt;img src=x/)
  })

  test('passes strict offline CSP, minimal capability, fixed-table layout, and zero inline-handler audit', () => {
    const indexHtml = readFileSync(resolve(ROOT, 'panel/index.html'), 'utf-8')
    const stylesCss = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf-8')
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf-8')
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'orca-plugin.json'), 'utf-8')) as {
      version: string
      capabilities: Array<{ kind: string }>
      contributes: { panels: Array<{ ui: string; entry: string }> }
    }

    assert.equal(manifest.version, '0.7.2')
    assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }])
    assert.equal(manifest.contributes.panels[0].ui, 'html')
    assert.equal(manifest.contributes.panels[0].entry, 'panel/index.html')
    assert.match(stylesCss, /\.krb-ov-table[\s\S]*?table-layout:\s*fixed/)

    // No inline <script> body, no inline event attributes, no external CDN URLs
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(indexHtml), false)
    assert.equal(/\bon(?:click|change|input|load|error)=/i.test(indexHtml), false)
    assert.equal(/@import\s+url\s*\(\s*["']?https?:/i.test(stylesCss), false)
    assert.equal(/https?:\/\/(?:cdn|fonts\.googleapis|unpkg|jsdelivr|cdnjs)/i.test(indexHtml + stylesCss + appJs), false)
  })

  test('renders v0.6.0 0-GPU active tasks, cloud scoring badges, unbound footer bar & three-way Primary/Overall/OS table + KPI', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z')
    // Add a competition where primary has NOT submitted while peer HAS submitted
    const snapV06: KaggleBoardSnapshot = {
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
        gpuPool: { ok: true, sampledAt: nowMs, activeLeaseCount: 0, leases: [], unmatchedLeases: [] },
        orcaItems: {
          ok: true,
          botName: 'demo-bot',
          items: [
            {
              number: 214,
              status: 'in_progress',
              title: 'Zero-GPU active worker run',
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
              title: '[P1 · rsi2] Waiting unbound item (must not appear in unbound active bar)',
              activeWorkers: 0
            }
          ]
        },
        ledger: { ok: true, bySlug: {} },
        cloudScoring: {
          ok: true,
          bySlug: {
            'demo-peer-only': {
              count: 3,
              items: [{ accountName: 'demo-peer-2', submittedAt: '2026-12-09T11:20:00Z' }]
            }
          }
        }
      }
    }

    const htmlAll = panelApp.renderBoardHtml(
      snapV06,
      {
        ...panelApp.DEFAULT_PREFS,
        accountId: 'all',
        unboundItemsOpen: true,
        openOptDrawers: { 'demo-peer-only': true }
      },
      nowMs
    )

    // 0 GPU with active tasks & cloud scoring stays live green with rich summary
    assert.match(htmlAll, /krb-opt-bar is-live/)
    assert.match(htmlAll, /GPU 0卡 · 任务 2 在跑 \(2W\) · 云端 3 单/)
    assert.match(htmlAll, /2任务·2W/)
    assert.match(htmlAll, /☁3单/)
    assert.match(htmlAll, /▶ 1W · 0卡/)
    assert.match(htmlAll, /☁ 3单计分/)

    // Unbound active footer renders #217 (XSS escaped) and excludes waiting #202
    assert.match(htmlAll, /⚙ 框架\/进化在跑 \(1\)/)
    assert.match(htmlAll, /#217/)
    assert.match(htmlAll, /&lt;img src=x&gt;/)
    assert.equal(htmlAll.includes('Waiting unbound item'), false)

    // Three-way table rows: primary=overall -> 主=全优, primary unsubmitted -> 主 未交 + 全 with short name, OS anchor
    assert.match(htmlAll, /主=全优/)
    assert.match(htmlAll, /未交/)
    assert.match(htmlAll, /\(demo…\)/)
    assert.match(htmlAll, /krb-ov-tkey is-os">OS<\/span>/)
    assert.match(htmlAll, /0\.79/)

    // KPI distinguishes Primary vs Overall medals & SOTA beats (primary: 🥇1🥈0, overall: 🥇1🥈1; SOTA: 主1/2 · 全2/3)
    assert.match(htmlAll, /<span class="krb-kpi-tag is-pri">主<\/span>🥇1 🥈0 🥉0/)
    assert.match(htmlAll, /<span class="krb-kpi-tag is-all">全<\/span>🥇1 🥈1 🥉0/)
    assert.match(htmlAll, /超SOTA 主1\/2 · 全2\/3/)

    // Card Col 1 stays anchored to primary account even under 'all' scope; explicit non-primary single account shows '选定账号'
    assert.match(htmlAll, /主账号/)
    assert.match(htmlAll, /☁ 云端计分中 \(3 单 · 近24h Public\)/)

    const htmlPeerSingle = panelApp.renderBoardHtml(
      snapV06,
      { ...panelApp.DEFAULT_PREFS, accountId: 'acc-2' },
      nowMs
    )
    assert.match(htmlPeerSingle, /选定账号/)
  })

  test('renders v0.7.0 dark minimal UI tokens, Plausible row bars, 3px medal scale & zero inline styles', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z')
    const stylesCss = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf-8')

    // Matte Obsidian dark palette tokens & Tremor/Plausible/Linear primitives
    assert.match(stylesCss, /html\.dark\s*\{[\s\S]*?--krb-bg:\s*#0B0C0E/)
    assert.match(stylesCss, /--krb-surface:\s*#121417/)
    assert.match(stylesCss, /--krb-surface-2:\s*#17191D/)
    assert.match(stylesCss, /--krb-fg:\s*#F4F4F5/)
    assert.match(stylesCss, /--krb-muted-fg:\s*#71717A/)
    assert.match(stylesCss, /html\.dark \.krb-ov-row\.krb-ov-has-bar/)
    assert.match(stylesCss, /html\.dark \.krb-ov-row\.is-zone-gold/)
    assert.match(stylesCss, /html\.dark \.krb-chip\.is-active/)
    assert.match(stylesCss, /html\.dark \.krb-matrix/)

    const html = panelApp.renderBoardHtml(
      SYNTHETIC_SNAPSHOT,
      { ...panelApp.DEFAULT_PREFS, accountId: 'all' },
      nowMs
    )

    // Strict CSP: zero inline style="" attributes in rendered panel HTML
    assert.equal(/\bstyle="/i.test(html), false)

    // Plausible row progress classes & 3px medal scale track & refined SVG classes
    assert.match(html, /krb-ov-has-bar/)
    assert.match(html, /is-zone-gold/)
    assert.match(html, /krb-ov-p-\d+/)
    assert.match(html, /krb-medal-track/)
    assert.match(html, /krb-medal-fill is-(?:gold|silver|bronze|approach) krb-mp-\d+/)
    assert.match(html, /class="krb-svg-line"/)
    assert.match(html, /class="krb-svg-area"/)
    assert.match(html, /class="krb-svg-ref-line"/)
    assert.match(html, /Kaggle Board v0\.7\.2/)
  })

})

describe('v0.7.1 RSI Docker 420px UI rendering, Matte Obsidian dark styles, degradation & XSS safety', () => {
  test('renders top RSI Docker pill/drawer, overview Docker×N badges, card opt drawer, 0/degraded states, zero inline styles & XSS escaping', () => {
    const nowMs = Date.parse('2026-12-09T12:30:00Z')
    const stylesCss = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf8')
    assert.match(stylesCss, /html\.dark \.krb-docker-bar/)
    assert.match(stylesCss, /html\.dark \.krb-ov-hdr-docker/)
    assert.match(stylesCss, /html\.dark \.krb-ov-gpu\.is-docker/)

    const snapDocker: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      optimization: {
        enabled: true,
        sampledAt: nowMs,
        gpuPool: {
          ok: true,
          sampledAt: nowMs,
          activeLeaseCount: 2,
          leases: [
            {
              server: 'gpu3',
              gpuIndex: 0,
              gpuModel: 'NVIDIA GeForce RTX 5090',
              utilPercent: 88,
              taskName: 'demo-active-nlp-a',
              matchedSlug: 'demo-active-nlp'
            },
            {
              server: 'gpu3',
              gpuIndex: 1,
              gpuModel: 'NVIDIA GeForce RTX 5090',
              utilPercent: 92,
              taskName: 'demo-active-nlp-b',
              matchedSlug: 'demo-active-nlp'
            }
          ],
          unmatchedLeases: []
        },
        orcaItems: { ok: true, botName: 'rsi-kaggle', items: [] },
        ledger: { ok: true, bySlug: {} },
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
            containerName: 'demo-active-nlp-v862-d',
            imageTag: 'v8.6.2',
            statusText: 'Up 32 minutes',
            competition: 'demo-active-nlp',
            stage: 'verify',
            round: 2
          },
          {
            containerName: 'demo-gold-tabular-cpu-1',
            imageTag: 'v8.6.1',
            statusText: 'Up 2 hours',
            competition: 'demo-gold-tabular',
            stage: 'plan',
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

    const htmlOpen = panelApp.renderBoardHtml(
      snapDocker,
      {
        ...panelApp.DEFAULT_PREFS,
        rsiDockerOpen: true,
        openOptDrawers: { 'demo-active-nlp': true }
      },
      nowMs
    )

    // Strict CSP: zero inline style="" attributes
    assert.equal(/\bstyle="/i.test(htmlOpen), false)

    // Top summary interactive pill & expanded global drawer
    assert.match(htmlOpen, /RSI Docker: 4 在跑/)
    assert.match(htmlOpen, /data-action="toggle-rsi-docker"/)
    assert.match(htmlOpen, /demo-active-nlp-v862-c/)
    assert.match(htmlOpen, /v8\.6\.2/)
    assert.match(htmlOpen, /Up 28m/)
    assert.match(htmlOpen, /R1 · workers/)
    assert.match(htmlOpen, /data-action="focus-comp" data-slug="demo-active-nlp"/)
    assert.match(htmlOpen, /未归属赛题/)
    // XSS escaping
    assert.equal(htmlOpen.includes('<script>x</script>'), false)
    assert.match(htmlOpen, /evil_&lt;script&gt;x&lt;\/script&gt;/)

    // Overview table header + right column (with GPU vs 0 GPU)
    assert.match(htmlOpen, /krb-ov-hdr-docker[^>]*>Docker×4<\/span>/)
    assert.match(htmlOpen, /Docker×2 · 2卡/)
    assert.match(htmlOpen, /Docker×1 · 0卡/)

    // Card collapsed compute strip + 3rd optimization drawer
    assert.match(htmlOpen, /RSI Docker 在跑（2）/)
    assert.match(htmlOpen, /Kaggle Board v0\.7\.2/)

    // 0 running containers when probe is healthy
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
    const htmlZero = panelApp.renderBoardHtml(snapZero, { ...panelApp.DEFAULT_PREFS }, nowMs)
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
    const htmlFail = panelApp.renderBoardHtml(snapFail, { ...panelApp.DEFAULT_PREFS }, nowMs)
    assert.match(htmlFail, /RSI Docker: —/)
    assert.match(htmlFail, /docker permission denied/)

    // Offline CSP compliance: no external http(s) script/stylesheet links in panel/index.html
    const indexHtml = readFileSync(resolve(ROOT, 'panel/index.html'), 'utf8')
    assert.equal(/https?:\/\//i.test(indexHtml), false)
  })
})
