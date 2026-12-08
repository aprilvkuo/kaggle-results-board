import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import { DEFAULT_FILTERS, filterAndEvaluateCompetitions } from './scoring'
import type { KaggleBoardSnapshot, SortKey } from './types'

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

  test('uses versioned krb_ui_prefs_v3 defaulting to official-deadline & collapsed advanced area', () => {
    assert.equal(panelApp.PREFS_STORAGE_KEY, 'krb_ui_prefs_v3')
    assert.equal(panelApp.DEFAULT_PREFS.sortBy, 'official-deadline')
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

    // Legacy v2 key must be ignored so v0.3.0 defaults apply immediately
    const initial = panelApp.loadPrefs(fakeStorage)
    assert.equal(initial.sortBy, 'official-deadline')
    assert.equal(initial.advancedOpen, false)

    // Saving under v3 persists cleanly
    panelApp.savePrefs({ ...initial, sortBy: 'iterations', advancedOpen: true }, fakeStorage)
    const reloaded = panelApp.loadPrefs(fakeStorage)
    assert.equal(reloaded.sortBy, 'iterations')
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
    assert.match(html, /我的成绩/)
    assert.match(html, /开源 OpenSOTA/)
    assert.match(html, /全账号最好/)
    assert.match(html, /✓ 当前最强/)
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

  test('passes strict offline CSP, minimal capability, and zero inline-handler audit', () => {
    const indexHtml = readFileSync(resolve(ROOT, 'panel/index.html'), 'utf-8')
    const stylesCss = readFileSync(resolve(ROOT, 'panel/styles.css'), 'utf-8')
    const appJs = readFileSync(resolve(ROOT, 'panel/app.js'), 'utf-8')
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'orca-plugin.json'), 'utf-8')) as {
      version: string
      capabilities: Array<{ kind: string }>
      contributes: { panels: Array<{ ui: string; entry: string }> }
    }

    assert.equal(manifest.version, '0.3.1')
    assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }])
    assert.equal(manifest.contributes.panels[0].ui, 'html')
    assert.equal(manifest.contributes.panels[0].entry, 'panel/index.html')

    // No inline <script> body, no inline event attributes, no external CDN URLs
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(indexHtml), false)
    assert.equal(/\bon(?:click|change|input|load|error)=/i.test(indexHtml), false)
    assert.equal(/@import\s+url\s*\(\s*["']?https?:/i.test(stylesCss), false)
    assert.equal(/https?:\/\/(?:cdn|fonts\.googleapis|unpkg|jsdelivr|cdnjs)/i.test(indexHtml + stylesCss + appJs), false)
  })
})
