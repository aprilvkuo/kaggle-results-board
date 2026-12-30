import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import {
  buildRemoteReadOnlyPythonScript,
  buildSshArgs,
  collectKaggleSnapshot,
  collectOrcaBotItems,
  defaultExecRunner,
  enforceSnapshotPayloadBudget,
  getSharedSshControlDir,
  isValidLoopbackHttpUrl,
  isValidOrcaBotName,
  isValidSshTarget,
  parseOrcaBotItemsOutput,
  parseSshRoutes,
  resolveRsiDockerCompetition,
  resolveSshConnectTimeoutSec,
  sanitizeLoopbackHttpUrl,
  sanitizeOrcaBotName,
  type CommandExecFn
} from './probe'
import { DEFAULT_UI_FILTERS, resolveCompetitionDailyQuota } from './scoring'
import type { KaggleBoardSnapshot } from './types'
import {
  enforceExperimentsPayloadBudget,
  isRunningCampaignV1,
  MAX_EXPERIMENTS_SNAPSHOT_BYTES,
  normalizeRsiExperimentsPayload
} from './experiments-probe'
import {
  activateWithDeps,
  BOOT_REFRESH_DELAY_MS,
  loadPersistedExperimentsSnapshot,
  savePersistedExperimentsSnapshot,
  DEFAULT_SETTINGS,
  loadPersistedSnapshot,
  loadPersistedUiFilters,
  REFRESH_COMMAND_ID,
  savePersistedSnapshot,
  savePersistedUiFilters
} from './worker'

describe('SSH target parsing, safety validation, and read-only SQLite script', () => {
  test('parses fallback host list & jump routes and rejects shell injection tokens', () => {
    assert.equal(isValidSshTarget('gpu3_ali'), true)
    assert.equal(isValidSshTarget('user@10.0.0.1'), true)
    assert.equal(isValidSshTarget('-oProxyCommand=evil'), false)
    assert.equal(isValidSshTarget('gpu3; rm -rf /'), false)

    const routes = parseSshRoutes('gpu3_ali, gpu3 | bastion>worker@10.0.0.2, ;evil, -bad')
    assert.deepEqual(
      routes.map((r) => r.display),
      ['gpu3_ali', 'gpu3', 'bastion>worker@10.0.0.2']
    )

    const directArgs = buildSshArgs(routes[0], 10)
    assert.ok(directArgs.includes('BatchMode=yes'))
    assert.ok(directArgs.includes('ConnectTimeout=6'))
    assert.ok(directArgs.includes('ControlMaster=auto'))
    assert.ok(directArgs.includes(`ControlPath=${getSharedSshControlDir()}/%C`))
    assert.ok(directArgs.includes('ControlPersist=300'))
    assert.ok(directArgs.includes('ServerAliveInterval=15'))
    assert.ok(directArgs.includes('ServerAliveCountMax=3'))
    assert.equal(directArgs[directArgs.length - 3], 'gpu3_ali')
    assert.equal(directArgs[directArgs.length - 2], 'python3')
    assert.equal(directArgs[directArgs.length - 1], '-')

    const fallbackArgs = buildSshArgs(routes[1], 10, { isFallback: true })
    assert.ok(fallbackArgs.includes('ConnectTimeout=4'))
    assert.ok(fallbackArgs.includes('ControlMaster=auto'))

    const jumpArgs = buildSshArgs(routes[2], 10)
    assert.ok(jumpArgs.includes('bastion'))
    assert.ok(jumpArgs.includes('worker@10.0.0.2'))
  })

  test('remote Python reader strictly enforces read-only SQLite URI, PRAGMA query_only, and iteration builder', () => {
    const script = buildRemoteReadOnlyPythonScript('/tmp/demo.db', '', {
      enableOptimizationTracking: true,
      gpuPoolOwner: 'demo-owner',
      gpuPoolApiUrl: 'http://127.0.0.1:8601',
      experimentLedgerPath: '/tmp/demo-ledger.jsonl'
    })
    assert.match(script, /\?mode=ro/)
    assert.match(script, /uri=True/)
    assert.match(script, /PRAGMA query_only = ON;/)
    assert.match(script, /PRAGMA busy_timeout = 5000;/)
    assert.match(script, /build_board_iterations/)
    assert.match(script, /collect_gpu_pool/)
    assert.match(script, /collect_experiment_ledger/)
    assert.match(script, /is_loopback_http_url/)
    assert.match(script, /\[redacted\]/)
  })

  test('validates loopback GPU pool URLs and Orca bot names strictly against injection / token exfiltration', () => {
    assert.equal(isValidLoopbackHttpUrl('http://127.0.0.1:8601'), true)
    assert.equal(isValidLoopbackHttpUrl('http://localhost:8601/api/gpu-pool/status'), true)
    assert.equal(isValidLoopbackHttpUrl('http://[::1]:8601'), true)
    // Reject non-loopback hosts, HTTPS external endpoints, credentials, and control chars
    assert.equal(isValidLoopbackHttpUrl('http://10.0.0.5:8601'), false)
    assert.equal(isValidLoopbackHttpUrl('https://evil.example.com/hook'), false)
    assert.equal(isValidLoopbackHttpUrl('http://user:pass@127.0.0.1:8601'), false)
    assert.equal(
      sanitizeLoopbackHttpUrl('https://evil.example.com', 'http://127.0.0.1:8601'),
      'http://127.0.0.1:8601'
    )

    assert.equal(isValidOrcaBotName('rsi-kaggle'), true)
    assert.equal(isValidOrcaBotName('demo_bot.1'), true)
    assert.equal(isValidOrcaBotName('--flag-inject'), false)
    assert.equal(isValidOrcaBotName('bot; rm -rf /'), false)
    assert.equal(sanitizeOrcaBotName('--bad', 'rsi-kaggle'), 'rsi-kaggle')
  })

  test('parses Orca bot items without leaking full markdown descriptions and counts active dispatches', () => {
    const rawOrcaJson = JSON.stringify({
      ok: true,
      result: {
        items: [
          {
            number: 42,
            status: 'waiting',
            title: 'Demo Active NLP Sprint',
            description:
              'depends_on: none | priority: P0 | comp: demo-active-nlp\n' +
              'VERY_LONG_SECRET_DESCRIPTION_BODY_THAT_MUST_NOT_APPEAR_IN_SNAPSHOT',
            wait: {
              text: 'Wait until 18:00 check',
              at: 1_765_000_000_000
            },
            links: [
              { kind: 'dispatch', ref: 'ctx_1', state: 'completed', report: { body: 'HUGE_REPORT_BODY' } },
              { kind: 'dispatch', ref: 'ctx_2', state: 'running' }
            ]
          }
        ]
      }
    })
    const parsed = parseOrcaBotItemsOutput(rawOrcaJson, 'demo-bot', ['demo-active-nlp'])
    assert.equal(parsed.ok, true)
    assert.equal(parsed.items.length, 1)
    assert.equal(parsed.items[0].number, 42)
    assert.equal(parsed.items[0].matchedSlug, 'demo-active-nlp')
    assert.equal(parsed.items[0].activeWorkers, 1)
    assert.equal(parsed.items[0].waitText, 'Wait until 18:00 check')
    const serialized = JSON.stringify(parsed)
    assert.equal(serialized.includes('VERY_LONG_SECRET_DESCRIPTION_BODY'), false)
    assert.equal(serialized.includes('HUGE_REPORT_BODY'), false)
  })

  test('normalizes underscore in_progress / needs_you statuses and counts working dispatches in parseOrcaBotItemsOutput', () => {
    const rawOrcaJson = JSON.stringify({
      ok: true,
      result: {
        items: [
          {
            number: 214,
            status: 'in_progress',
            title: 'ClimX sprint',
            description: 'priority: P1 | track: rsi | comp: climx-main-track\nFull private notes',
            wait: null,
            links: [{ kind: 'dispatch', ref: 'ctx_w1', state: 'working' }]
          },
          {
            number: 217,
            status: 'needs_you',
            title: '[P1 · rsi2] Framework fix for ClimX',
            description: 'priority: P1 | track: rsi2\nShould remain unbound',
            wait: null,
            links: []
          }
        ]
      }
    })
    const parsed = parseOrcaBotItemsOutput(rawOrcaJson, 'demo-bot', ['climx-main-track'])
    assert.equal(parsed.ok, true)
    assert.equal(parsed.items.length, 2)
    assert.equal(parsed.items[0].status, 'in-progress')
    assert.equal(parsed.items[0].activeWorkers, 1)
    assert.equal(parsed.items[0].matchedSlug, 'climx-main-track')
    assert.equal(parsed.items[1].status, 'needs-you')
    assert.equal(parsed.items[1].matchedSlug, undefined)
  })

  test('read-only Python script extracts 24h public pending cloud-scoring submissions and degrades safely without status column', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-cloud-sql-'))
    try {
      const dbPath = join(tmpDir, 'demo-dashboard.db')
      const noStatusDbPath = join(tmpDir, 'demo-nostatus.db')

      // Build two tiny synthetic SQLite databases using python3
      const setupPy = [
        'import datetime, json, sqlite3, sys',
        'now = datetime.datetime.now(datetime.timezone.utc)',
        't_recent = (now - datetime.timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")',
        't_old = (now - datetime.timedelta(hours=48)).strftime("%Y-%m-%dT%H:%M:%S.000Z")',
        'def init_base(conn, with_status):',
        '    conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        '    conn.execute("INSERT INTO users VALUES (\'u1\', \'admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        '    conn.execute("CREATE TABLE accounts (id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT, user_id TEXT)")',
        '    conn.execute("INSERT INTO accounts VALUES (\'a1\', \'demo-primary\', \'TeamA\', 0, \'2026-01-01T00:00:00Z\', \'u1\')")',
        '    conn.execute("CREATE TABLE competition_groups (id TEXT, name TEXT, user_id TEXT, created_at TEXT)")',
        '    conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        '    conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT)")',
        '    conn.execute("INSERT INTO competitions VALUES (\'demo-comp\', \'Demo Comp\', \'AUC\', \'higher\', \'2027-01-01T00:00:00Z\', 100, \'active\', 1, 1)")',
        '    conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        '    conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'demo-comp\', \'higher\')")',
        '    conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        '    conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        '    conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        '    conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        '    conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT, details_json TEXT)")',
        '    conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        '    if with_status:',
        '        conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT, status TEXT)")',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r1\', \'public\', NULL, ?, \'\')", (t_recent,))',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r2\', \'public\', NULL, ?, \'PENDING\')", (t_recent,))',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r3\', \'private\', NULL, ?, \'\')", (t_recent,))',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r4\', \'public\', NULL, ?, \'\')", (t_old,))',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r5\', \'public\', 0.91, ?, \'COMPLETE\')", (t_recent,))',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r6\', \'public\', NULL, ?, \'ERROR\')", (t_recent,))',
        '    else:',
        '        conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT)")',
        '        conn.execute("INSERT INTO submissions VALUES (\'demo-comp\', \'a1\', \'r1\', \'public\', 0.91, ?)", (t_recent,))',
        '    conn.commit()',
        'c1 = sqlite3.connect(sys.argv[1]); init_base(c1, True); c1.close()',
        'c2 = sqlite3.connect(sys.argv[2]); init_base(c2, False); c2.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath, noStatusDbPath])

      // 1. With status column -> matches r1 ('') + r2 ('PENDING') on public within 24h; excludes private, >24h, COMPLETE, ERROR
      const script1 = buildRemoteReadOnlyPythonScript(dbPath, '', {
        enableOptimizationTracking: true,
        gpuPoolOwner: 'demo',
        gpuPoolApiUrl: 'http://127.0.0.1:1',
        experimentLedgerPath: ''
      })
      const out1 = JSON.parse(execFileSync('python3', ['-'], { input: script1, encoding: 'utf8' })) as {
        cloudScoring?: { ok: boolean; bySlug: Record<string, { count: number; items?: unknown[] }> }
      }
      assert.equal(out1.cloudScoring?.ok, true)
      assert.equal(out1.cloudScoring?.bySlug['demo-comp']?.count, 2)
      assert.equal(out1.cloudScoring?.bySlug['demo-comp']?.items?.length, 2)

      // 2. Without status column -> degrades silently to empty bySlug without failing main query
      const script2 = buildRemoteReadOnlyPythonScript(noStatusDbPath, '', {
        enableOptimizationTracking: true,
        gpuPoolOwner: 'demo',
        gpuPoolApiUrl: 'http://127.0.0.1:1',
        experimentLedgerPath: ''
      })
      const out2 = JSON.parse(execFileSync('python3', ['-'], { input: script2, encoding: 'utf8' })) as {
        competitions: unknown[]
        cloudScoring?: { ok: boolean; bySlug: Record<string, unknown> }
      }
      assert.equal(out2.competitions.length, 1)
      assert.deepEqual(out2.cloudScoring?.bySlug, {})
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('enforces < 250 KiB snapshot payload budget cleanly', () => {
    const bloated: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      optimization: {
        enabled: true,
        sampledAt: 1_765_000_000_000,
        gpuPool: {
          ok: true,
          activeLeaseCount: 2,
          leases: [
            {
              server: 'gpu3',
              gpuIndex: 0,
              gpuModel: 'NVIDIA A100-SXM4-80GB',
              utilPercent: 90,
              tempC: 65,
              powerW: 250,
              leaseId: 'lease_demo_1',
              createdAt: '2026-12-09T00:00:00Z',
              taskName: 'demo-active-nlp-run',
              matchedSlug: 'demo-active-nlp'
            }
          ],
          unmatchedLeases: []
        },
        orcaItems: { ok: true, botName: 'demo-bot', items: [] },
        ledger: {
          ok: true,
          bySlug: {
            'demo-active-nlp': [
              { ts: '2026-12-09T01:00:00Z', status: 'completed', summary: 'x'.repeat(140) },
              { ts: '2026-12-09T02:00:00Z', status: 'completed', summary: 'y'.repeat(140) },
              { ts: '2026-12-09T03:00:00Z', status: 'completed', summary: 'z'.repeat(140) }
            ]
          }
        }
      }
    }
    const rawSize = Buffer.byteLength(JSON.stringify(bloated), 'utf8')
    const compacted = enforceSnapshotPayloadBudget(bloated, rawSize - 100)
    assert.ok(Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= rawSize - 100)
    assert.equal(compacted.optimization?.ledger?.bySlug['demo-active-nlp'].length, 2)
  })

  test('falls back from primary SSH alias to secondary alias and echoes defaultAccountScope settings', async () => {
    const calls: string[][] = []
    const runner: CommandExecFn = async (_file, args) => {
      calls.push(args)
      if (args.includes('gpu3_ali')) {
        const err = new Error('Connection timed out') as Error & { code?: string; killed?: boolean }
        err.code = 'ETIMEDOUT'
        err.killed = true
        throw err
      }
      return {
        stdout: JSON.stringify({
          workspaceUser: 'demo-admin',
          dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
          privateAvailable: true,
          accounts: SYNTHETIC_SNAPSHOT.accounts,
          groups: SYNTHETIC_SNAPSHOT.groups,
          competitions: SYNTHETIC_SNAPSHOT.competitions
        }),
        stderr: ''
      }
    }

    const snap = await collectKaggleSnapshot(DEFAULT_SETTINGS, runner, () => 1_765_000_000_000)
    assert.equal(calls.length, 2)
    assert.ok(calls[0].includes('ConnectTimeout=6'))
    assert.ok(calls[1].includes('ConnectTimeout=4'))
    assert.equal(snap.ok, true)
    assert.equal(snap.connectedVia, 'gpu3')
    assert.deepEqual(snap.attemptedTargets, ['gpu3_ali', 'gpu3'])
    assert.equal(snap.defaultAccountScope, 'primary')
    assert.equal(snap.defaultAccount, '')
    assert.equal(snap.accounts.length, 3)
    assert.equal(snap.competitions.length, 4)
  })
})

describe('worker lifecycle, caching, stale degradation & status bar updates', () => {
  test('serves cached data within TTL and degrades to stale cache when SSH subsequently fails', async () => {
    let clock = 1_765_000_000_000
    let shouldFail = false
    let sshInvocations = 0
    let orcaItemInvocations = 0

    const runner: CommandExecFn = async (file, args) => {
      if (file !== 'ssh') {
        orcaItemInvocations += 1
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              items: [
                {
                  number: 101,
                  status: 'waiting',
                  title: 'Demo Active NLP Tracking',
                  description: 'comp: demo-active-nlp\nDetails',
                  wait: { text: 'Waiting for CV', at: 1_765_000_000_000 },
                  links: []
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      sshInvocations += 1
      if (shouldFail) {
        throw new Error(`network down on ${args.join(' ')}`)
      }
      return {
        stdout: JSON.stringify({
          workspaceUser: 'demo-admin',
          dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
          privateAvailable: true,
          accounts: SYNTHETIC_SNAPSHOT.accounts,
          groups: SYNTHETIC_SNAPSHOT.groups,
          competitions: SYNTHETIC_SNAPSHOT.competitions,
          gpuPool: {
            ok: true,
            sampledAt: clock,
            leases: [
              {
                server: 'local',
                gpuIndex: 0,
                gpuModel: 'NVIDIA A100-SXM4-80GB',
                utilPercent: 91,
                memUsedMb: 12000,
                memTotalMb: 81920,
                taskName: 'demo-active-nlp-job0',
                ttlRemainingSec: 7200
              },
              {
                server: 'gpu16',
                gpuIndex: 3,
                gpuModel: 'NVIDIA A100-SXM4-80GB',
                utilPercent: 45,
                taskName: 'mystery-unmatched-task'
              }
            ]
          },
          ledger: {
            ok: true,
            entries: [
              {
                competition: 'demo-active-nlp',
                ts: '2026-12-08T11:00:00Z',
                status: 'completed',
                hardware: '1xA100',
                summary: 'Baseline fold-5 CV improved',
                cvScore: 0.418,
                baselineScore: 0.431
              }
            ]
          }
        }),
        stderr: ''
      }
    }

    const host = mockHost({
      settings: {
        sshHosts: 'gpu3_ali,gpu3',
        dbPath: '/tmp/mock/dashboard.db',
        dashboardUrl: 'https://kaggle.egguo.com',
        refreshIntervalSec: 0,
        sshTimeoutSec: 8,
        statusBarMode: 'summary',
        dbUsername: '',
        defaultAccountScope: 'primary',
        defaultAccount: ''
      }
    })

    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-worker-test-'))
    const filterCachePath = join(tmpDir, 'ui-filters.json')
    let cleanup: (() => void) | null = null
    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = activateWithDeps(orca, {
            runner,
            now: () => clock,
            disableBackgroundPolling: true,
            filterCachePath
          })
        },
        deactivate: () => cleanup?.()
      },
      { host }
    )

    // First fetch hits SSH once + Orca bot item list in parallel
    const first = await worker.request('kaggle.snapshot', { force: false })
    assert.equal(first.ok, true)
    assert.equal(first.stale, false)
    assert.equal(first.connectedVia, 'gpu3_ali')
    assert.equal(first.defaultAccountScope, 'primary')
    assert.equal(sshInvocations, 1)
    assert.equal(orcaItemInvocations, 1)
    assert.equal(first.optimization?.enabled, true)
    assert.equal(first.optimization?.gpuPool?.leases.length, 1)
    assert.equal(first.optimization?.gpuPool?.leases[0].server, 'gpu3')
    assert.equal(first.optimization?.gpuPool?.leases[0].matchedSlug, 'demo-active-nlp')
    assert.equal(first.optimization?.gpuPool?.unmatchedLeases.length, 1)
    assert.equal(first.optimization?.orcaItems?.items[0].matchedSlug, 'demo-active-nlp')
    assert.equal(first.optimization?.ledger?.bySlug['demo-active-nlp']?.length, 1)

    // Settings request returns v0.4.0 optimization tracking fields
    const readSettings = await worker.request('kaggle.settings')
    assert.equal(readSettings.defaultAccountScope, 'primary')
    assert.equal(readSettings.defaultAccount, '')
    assert.equal(readSettings.enableOptimizationTracking, true)
    assert.equal(readSettings.orcaBotName, 'rsi-kaggle')
    assert.equal(readSettings.gpuPoolApiUrl, 'http://127.0.0.1:8601')

    // Second fetch within 5s cache TTL does not re-run SSH
    clock += 1000
    const cached = await worker.request('kaggle.snapshot', { force: false })
    assert.equal(cached.ok, true)
    assert.equal(sshInvocations, 1)

    // Force refresh when SSH fails -> preserves lastGoodSnapshot with stale=true
    shouldFail = true
    clock += 10_000
    const degraded = await worker.request('kaggle.snapshot', { force: true })
    assert.equal(degraded.ok, false)
    assert.equal(degraded.stale, true)
    assert.equal(degraded.competitions.length, 4)
    assert.match(degraded.error || '', /network down/)

    // Manual refresh command returns clear status string
    const cmdOut = await worker.command(REFRESH_COMMAND_ID)
    assert.match(String(cmdOut), /failed/i)

    // Panels received broadcasts and zero capability refusals occurred
    assert.ok(worker.posts.some((p) => p.event === 'kaggle.updated'))
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('degrades silently when gpu-pool, ledger, or orca bot item list fails without blocking main board', async () => {
    const failingOrca = await collectOrcaBotItems(
      'orca',
      'demo-bot',
      ['demo-active-nlp'],
      async () => {
        throw new Error('orca item list timed out')
      },
      1500
    )
    assert.equal(failingOrca.ok, false)
    assert.deepEqual(failingOrca.items, [])

    const snap = await collectKaggleSnapshot(
      DEFAULT_SETTINGS,
      async () => ({
        stdout: JSON.stringify({
          workspaceUser: 'demo-admin',
          dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
          privateAvailable: true,
          accounts: SYNTHETIC_SNAPSHOT.accounts,
          groups: SYNTHETIC_SNAPSHOT.groups,
          competitions: SYNTHETIC_SNAPSHOT.competitions,
          gpuPool: { ok: false, error: 'URLError: connection refused', leases: [] },
          ledger: { ok: false, error: 'ledger_not_found', entries: [] }
        }),
        stderr: ''
      }),
      () => 1_765_000_000_000
    )
    assert.equal(snap.ok, true)
    assert.equal(snap.competitions.length, 4)
    assert.equal(snap.optimization?.gpuPool?.ok, false)
    assert.equal(snap.optimization?.ledger?.ok, false)
  })
})

describe('v0.5.0 ui-filters.json atomic persistence & zero-SSH kaggle.setFilters RPC', () => {
  test('reads, atomically persists, and gracefully falls back on missing or corrupted ui-filters.json', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-filters-cache-'))
    try {
      const nestedPath = join(tmpDir, 'nested', 'dir', 'ui-filters.json')

      // Missing file falls back cleanly
      assert.deepEqual(loadPersistedUiFilters(nestedPath), DEFAULT_UI_FILTERS)

      // Atomic write creates parent dir and leaves no .tmp.* files behind
      const saved = savePersistedUiFilters(
        {
          accountId: 'all',
          groupId: 'grp-4pd',
          officialMedal: 'yes',
          hasLeaderboard: 'all',
          phase: 'active',
          boardMode: 'public',
          onlyRunning: true,
          search: 'nlp'
        },
        nestedPath
      )
      assert.equal(saved, true)
      assert.deepEqual(readdirSync(join(tmpDir, 'nested', 'dir')), ['ui-filters.json'])

      const loaded = loadPersistedUiFilters(nestedPath)
      assert.equal(loaded.accountId, 'all')
      assert.equal(loaded.groupId, 'grp-4pd')
      assert.equal(loaded.officialMedal, 'yes')
      assert.equal(loaded.phase, 'active')
      assert.equal(loaded.boardMode, 'public')
      assert.equal(loaded.onlyRunning, true)
      assert.equal(loaded.search, 'nlp')

      // Corrupted JSON degrades safely to DEFAULT_UI_FILTERS
      writeFileSync(nestedPath, '{not valid json!!!', 'utf8')
      assert.deepEqual(loadPersistedUiFilters(nestedPath), DEFAULT_UI_FILTERS)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('recomputes status bar instantly on kaggle.setFilters with zero SSH calls and restores filters across restart', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-rpc-sync-'))
    const filterCachePath = join(tmpDir, 'ui-filters.json')
    try {
      let sshCalls = 0
      let orcaCalls = 0
      const statusBarUpdates: Array<Record<string, unknown>> = []
      const clock = Date.parse('2026-12-09T10:15:30Z')

      const runner: CommandExecFn = async (file) => {
        if (file !== 'ssh') {
          orcaCalls += 1
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                items: [
                  {
                    number: 127,
                    status: 'waiting',
                    title: 'Demo Active NLP Sprint',
                    description: 'comp: demo-active-nlp',
                    wait: { text: 'Waiting for fold 5', at: clock },
                    links: []
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        sshCalls += 1
        return {
          stdout: JSON.stringify({
            workspaceUser: 'demo-admin',
            dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
            privateAvailable: true,
            accounts: SYNTHETIC_SNAPSHOT.accounts,
            groups: SYNTHETIC_SNAPSHOT.groups,
            competitions: SYNTHETIC_SNAPSHOT.competitions,
            gpuPool: {
              ok: true,
              sampledAt: clock,
              leases: [
                {
                  server: 'local',
                  gpuIndex: 0,
                  gpuModel: 'NVIDIA A100-SXM4-80GB',
                  utilPercent: 93,
                  taskName: 'demo-active-nlp-g0'
                }
              ]
            },
            ledger: { ok: true, entries: [] }
          }),
          stderr: ''
        }
      }

      const host = mockHost({
        settings: {
          sshHosts: 'gpu3_ali',
          dbPath: '/tmp/mock/dashboard.db',
          dashboardUrl: 'https://kaggle.egguo.com',
          refreshIntervalSec: 0,
          sshTimeoutSec: 8,
          statusBarMode: 'summary',
          defaultAccountScope: 'primary',
          defaultAccount: ''
        }
      })

      const wrapOrcaForStatusBar = (orca: Parameters<typeof activateWithDeps>[0]) => {
        const origCall = orca.host?.call?.bind(orca.host)
        return {
          ...orca,
          host: {
            ...orca.host,
            call: async (method: string, params?: unknown) => {
              if (method === 'statusBar.update') {
                statusBarUpdates.push(params as Record<string, unknown>)
              }
              return origCall ? origCall(method, params) : undefined
            }
          }
        } as Parameters<typeof activateWithDeps>[0]
      }

      let cleanup: (() => void) | null = null
      const worker = await mountWorker(
        {
          default: (orca) => {
            cleanup = activateWithDeps(wrapOrcaForStatusBar(orca), {
              runner,
              now: () => clock,
              disableBackgroundPolling: true,
              filterCachePath
            })
          },
          deactivate: () => cleanup?.()
        },
        { host }
      )

      // Initial snapshot fetch: 1 SSH call, default primary account (3/4 comps)
      await worker.request('kaggle.snapshot', { force: false })
      assert.equal(sshCalls, 1)
      assert.equal(orcaCalls, 1)
      assert.equal(statusBarUpdates.length, 1)
      assert.equal(statusBarUpdates[0].text, 'demo-primary · 3/4场 · 🥇1 🥈0 🥉0 · T10:2')

      // Sync filter: onlyRunning=true + groupId=grp-4pd + phase=active -> 1/4场 with ZERO SSH
      const res1 = await worker.request('kaggle.setFilters', {
        accountId: 'acc-1',
        groupId: 'grp-4pd',
        phase: 'active',
        onlyRunning: true
      })
      assert.equal(sshCalls, 1)
      assert.equal(orcaCalls, 1)
      assert.equal(res1.ok, true)
      assert.equal(res1.statusBar.text, 'demo-primary · 1/4场 · 🥇0 🥈0 🥉0 · T10:1')
      assert.equal(statusBarUpdates.length, 2)
      assert.equal(statusBarUpdates[1].text, 'demo-primary · 1/4场 · 🥇0 🥈0 🥉0 · T10:1')
      assert.match(String(statusBarUpdates[1].tooltip), /筛选：仅看在跑 · 4pd 榜单 v0 · 进行中/)

      // Sync filter: switch to all accounts with no filter -> 4/4场 with ZERO SSH
      const res2 = await worker.request('kaggle.setFilters', {
        accountId: 'all',
        groupId: 'all',
        officialMedal: 'all',
        hasLeaderboard: 'all',
        phase: 'all',
        onlyRunning: false,
        search: ''
      })
      assert.equal(sshCalls, 1)
      assert.equal(res2.statusBar.text, '全账号 · 4/4场 · 🥇1 🥈0 🥉0 · T10:2')
      assert.equal(statusBarUpdates.length, 3)

      await worker.deactivate()

      // Restart worker: automatically loads persisted filters ('all') from ui-filters.json
      const persisted = loadPersistedUiFilters(filterCachePath)
      assert.equal(persisted.accountId, 'all')

      let cleanup2: (() => void) | null = null
      const worker2 = await mountWorker(
        {
          default: (orca) => {
            cleanup2 = activateWithDeps(wrapOrcaForStatusBar(orca), {
              runner,
              now: () => clock,
              disableBackgroundPolling: true,
              filterCachePath
            })
          },
          deactivate: () => cleanup2?.()
        },
        { host }
      )
      await worker2.request('kaggle.snapshot', { force: false })
      assert.equal(statusBarUpdates[statusBarUpdates.length - 1].text, '全账号 · 4/4场 · 🥇1 🥈0 🥉0 · T10:2')
      await worker2.deactivate()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('v0.6.2 live RSI Docker probe, checkpoint attribution & silent degradation', () => {
  test('filters docker ps strictly to rsi-auto images, extracts imageTag & read-only checkpoints, and degrades safely', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-rsi-docker-'))
    try {
      const dbPath = join(tmpDir, 'demo-dashboard.db')
      const runsDir = join(tmpDir, 'runs')
      const binOk = join(tmpDir, 'bin-ok')
      const binZero = join(tmpDir, 'bin-zero')
      const binFail = join(tmpDir, 'bin-fail')
      mkdirSync(runsDir, { recursive: true })
      mkdirSync(binOk, { recursive: true })
      mkdirSync(binZero, { recursive: true })
      mkdirSync(binFail, { recursive: true })

      // Run 1: work/state/checkpoint.json (lowercase)
      const r1 = join(runsDir, 'enveda-rsi-v862-sol-qwen4-c-20261209', 'work', 'state')
      mkdirSync(r1, { recursive: true })
      writeFileSync(
        join(r1, 'checkpoint.json'),
        JSON.stringify({
          competition: 'enveda-CASMI26-molecule-id-mass-spectra',
          stage: 'workers',
          round: 2
        }),
        'utf8'
      )

      // Run 2: work/CHECKPOINT.json (uppercase, live format)
      const r2 = join(runsDir, 'enveda-rsi-v862-sol-qwen4-d-20261209', 'work')
      mkdirSync(r2, { recursive: true })
      writeFileSync(
        join(r2, 'CHECKPOINT.json'),
        JSON.stringify({
          competition: 'enveda-CASMI26-molecule-id-mass-spectra',
          current_stage: 'verify',
          current_round: 1
        }),
        'utf8'
      )

      // Minimal SQLite DB
      const setupPy = [
        'import sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (?, ?, 1, 0, ?)", ("u1", "admin", "2026-01-01T00:00:00Z"))',
        'conn.execute("CREATE TABLE accounts (id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT, user_id TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (?, ?, ?, 0, ?, ?)", ("a1", "demo-primary", "TeamA", "2026-01-01T00:00:00Z", "u1"))',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, name TEXT, user_id TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT)")',
        'conn.execute("INSERT INTO competitions VALUES (?, ?, ?, ?, ?, 100, ?, 1, 1)", ("enveda-CASMI26-molecule-id-mass-spectra", "Enveda CASMI26", "F1", "higher", "2027-01-01T00:00:00Z", "active"))',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        'conn.execute("INSERT INTO user_competitions VALUES (?, ?, ?)", ("u1", "enveda-CASMI26-molecule-id-mass-spectra", "higher"))',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT, details_json TEXT)")',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT, status TEXT)")',
        'conn.commit(); conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      // Mock docker script 1: mixed rsi-auto + non-rsi-auto containers
      const dockerRows = [
        { Names: '/enveda-rsi-v862-sol-qwen4-c', Image: 'rsi-auto:v7-llm-nlp-vision-v8.6.2', Status: 'Up 28 minutes' },
        { Names: 'enveda-rsi-v862-sol-qwen4-d', Image: 'rsi-auto:v7-llm-nlp-vision-v8.6.2', Status: 'Up 32 minutes' },
        { Names: 'hungry_booth', Image: 'RSI-AUTO:latest', Status: 'Up 5 seconds' },
        { Names: 'dashboard-collector-1', Image: 'dashboard-collector', Status: 'Up 7 hours' },
        { Names: 'gpu3-portal-proxy', Image: 'jc21/nginx-proxy-manager:2.16.0', Status: 'Up 8 hours (healthy)' },
        { Names: 'new-api-new-api-1', Image: 'new-api-gpt:rc47', Status: 'Up 9 hours' },
        { Names: 'bold_albattani', Image: 'a293-r4:w2', Status: 'Up 43 minutes (unhealthy)' }
      ]
      const mockOk = join(binOk, 'docker')
      writeFileSync(
        mockOk,
        `#!/usr/bin/env python3\nimport json\nfor r in ${JSON.stringify(dockerRows)}:\n    print(json.dumps(r))\n`,
        'utf8'
      )
      chmodSync(mockOk, 0o755)

      // Mock docker script 2: 0 rsi-auto containers
      const mockZero = join(binZero, 'docker')
      writeFileSync(
        mockZero,
        `#!/usr/bin/env python3\nimport json\nprint(json.dumps({"Names": "dashboard-1", "Image": "dashboard-dashboard", "Status": "Up 2 hours"}))\n`,
        'utf8'
      )
      chmodSync(mockZero, 0o755)

      // Mock docker script 3: docker daemon permission error
      const mockFail = join(binFail, 'docker')
      writeFileSync(
        mockFail,
        '#!/usr/bin/env python3\nimport sys\nsys.stderr.write("permission denied while trying to connect to the Docker daemon socket\\n")\nsys.exit(1)\n',
        'utf8'
      )
      chmodSync(mockFail, 0o755)

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', {
        enableOptimizationTracking: true,
        gpuPoolOwner: 'demo',
        gpuPoolApiUrl: 'http://127.0.0.1:1',
        experimentLedgerPath: join(runsDir, '.experiment-ledger.jsonl')
      })

      // Ensure generated script never calls docker inspect or accesses container env
      assert.equal(script.includes('docker inspect'), false)

      const outOk = JSON.parse(
        execFileSync('python3', ['-'], {
          input: script,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binOk}:${process.env.PATH || ''}` }
        })
      ) as {
        rsiDocker?: {
          available: boolean
          containers: Array<{
            containerName: string
            imageTag: string
            statusText: string
            competition: string | null
            stage?: string
            round?: number | string
          }>
        }
      }

      assert.equal(outOk.rsiDocker?.available, true)
      assert.equal(outOk.rsiDocker?.containers.length, 3)
      const c1 = outOk.rsiDocker!.containers.find((c) => c.containerName === 'enveda-rsi-v862-sol-qwen4-c')!
      assert.equal(c1.imageTag, 'v8.6.2')
      assert.equal(c1.statusText, 'Up 28 minutes')
      assert.equal(c1.competition, 'enveda-CASMI26-molecule-id-mass-spectra')
      assert.equal(c1.stage, 'workers')
      assert.equal(c1.round, 2)

      const c2 = outOk.rsiDocker!.containers.find((c) => c.containerName === 'enveda-rsi-v862-sol-qwen4-d')!
      assert.equal(c2.imageTag, 'v8.6.2')
      assert.equal(c2.competition, 'enveda-CASMI26-molecule-id-mass-spectra')
      assert.equal(c2.stage, 'verify')
      assert.equal(c2.round, 1)

      const c3 = outOk.rsiDocker!.containers.find((c) => c.containerName === 'hungry_booth')!
      assert.equal(c3.imageTag, 'latest')
      assert.equal(c3.competition, null)

      // Zero rsi-auto containers -> available=true, containers=[]
      const outZero = JSON.parse(
        execFileSync('python3', ['-'], {
          input: script,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binZero}:${process.env.PATH || ''}` }
        })
      ) as { rsiDocker?: { available: boolean; containers: unknown[] } }
      assert.equal(outZero.rsiDocker?.available, true)
      assert.deepEqual(outZero.rsiDocker?.containers, [])

      // Failing docker daemon -> available=false, main board query still succeeds
      const outFail = JSON.parse(
        execFileSync('python3', ['-'], {
          input: script,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binFail}:${process.env.PATH || ''}` }
        })
      ) as { competitions: unknown[]; rsiDocker?: { available: boolean; error?: string; containers: unknown[] } }
      assert.equal(outFail.competitions.length, 1)
      assert.equal(outFail.rsiDocker?.available, false)
      assert.deepEqual(outFail.rsiDocker?.containers, [])
      assert.match(outFail.rsiDocker?.error || '', /permission denied/i)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('resolves competition aliases, retains unmatched containers, and respects < 250 KiB budget', async () => {
    const knownSlugs = [
      'enveda-CASMI26-molecule-id-mass-spectra',
      'santa-2026',
      'google-verifiable-quantum-circuit-compilation',
      'novartis-breastcancer',
      'demo-active-nlp'
    ]
    assert.equal(
      resolveRsiDockerCompetition(null, 'enveda-rsi-v862-sol-qwen4-c', knownSlugs),
      'enveda-CASMI26-molecule-id-mass-spectra'
    )
    assert.equal(resolveRsiDockerCompetition('santa', 'run-01', knownSlugs), 'santa-2026')
    assert.equal(
      resolveRsiDockerCompetition(null, 'vqcc-exp-2', knownSlugs),
      'google-verifiable-quantum-circuit-compilation'
    )
    assert.equal(
      resolveRsiDockerCompetition(null, 'novartis-rsi-v10-gpu0', knownSlugs),
      'novartis-breastcancer'
    )
    assert.equal(
      resolveRsiDockerCompetition('breastcancer', 'run-02', knownSlugs),
      'novartis-breastcancer'
    )
    assert.equal(
      resolveRsiDockerCompetition(null, 'breast-cancer-exp1', knownSlugs),
      'novartis-breastcancer'
    )
    assert.equal(resolveRsiDockerCompetition(null, 'lung-cancer-exp1', knownSlugs), null)
    assert.equal(resolveRsiDockerCompetition(null, 'hungry_booth', knownSlugs), null)

    const snap = await collectKaggleSnapshot(
      DEFAULT_SETTINGS,
      async () => ({
        stdout: JSON.stringify({
          workspaceUser: 'demo-admin',
          dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
          privateAvailable: true,
          accounts: SYNTHETIC_SNAPSHOT.accounts,
          groups: SYNTHETIC_SNAPSHOT.groups,
          competitions: SYNTHETIC_SNAPSHOT.competitions,
          rsiDocker: {
            available: true,
            containers: [
              {
                containerName: 'demo-active-nlp-v862-a',
                imageTag: 'v8.6.2',
                statusText: 'Up 28 minutes',
                competition: null,
                stage: 'workers',
                round: 1
              },
              {
                containerName: 'hungry_booth',
                imageTag: 'v8.6.2',
                statusText: 'Up 5 seconds',
                competition: null
              }
            ]
          }
        }),
        stderr: ''
      }),
      () => 1_765_000_000_000
    )

    assert.equal(snap.ok, true)
    assert.equal(snap.optimization?.rsiDockerAvailable, true)
    assert.equal(snap.optimization?.summary?.rsiDockerAvailable, true)
    assert.equal(snap.optimization?.summary?.rsiDockerCount, 2)
    assert.equal(snap.optimization?.summary?.rsiDockerCompCount, 1)
    assert.equal(snap.optimization?.rsiDockerContainers?.length, 2)
    assert.equal(
      snap.optimization?.rsiDockerContainers?.find((c) => c.containerName === 'demo-active-nlp-v862-a')?.competition,
      'demo-active-nlp'
    )
    assert.equal(
      snap.optimization?.rsiDockerContainers?.find((c) => c.containerName === 'hungry_booth')?.competition,
      null
    )

    // Budget enforcement preserves summary count while trimming verbose container strings
    const huge = {
      ...snap,
      optimization: {
        ...snap.optimization!,
        rsiDockerContainers: Array.from({ length: 22 }, (_, i) => ({
          containerName: `demo-active-nlp-container-${i}-${'x'.repeat(55)}`,
          imageTag: 'v8.6.2',
          statusText: 'Up 45 minutes (healthy)',
          competition: 'demo-active-nlp',
          stage: 'workers-long-stage-name',
          round: i + 1
        }))
      }
    }
    const trimmed = enforceSnapshotPayloadBudget(huge, 4096)
    assert.ok((trimmed.optimization?.rsiDockerContainers?.length || 0) <= 16)
    assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') < 250 * 1024)
  })
})


describe('v0.8.1 shared ControlMaster, disk SWR instant open, relaxed SWR & boot stagger', () => {
  test('creates shared ControlMaster directory with 0700 mode and enforces primary 6s / fallback 4s ConnectTimeout', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-ssh-cm-'))
    const customCmDir = join(tmpDir, 'orca-ssh-cm-test')
    try {
      const routes = parseSshRoutes('gpu3_ali,gpu3')
      assert.equal(resolveSshConnectTimeoutSec(12, false), 6)
      assert.equal(resolveSshConnectTimeoutSec(12, true), 4)
      assert.equal(resolveSshConnectTimeoutSec(3, false), 3)
      assert.equal(resolveSshConnectTimeoutSec(3, true), 3)

      const primaryArgs = buildSshArgs(routes[0], 12, { isFallback: false, controlDir: customCmDir })
      assert.equal(existsSync(customCmDir), true)
      const mode = statSync(customCmDir).mode & 0o777
      assert.equal(mode, 0o700)
      assert.ok(primaryArgs.includes('ConnectTimeout=6'))
      assert.ok(primaryArgs.includes('ControlMaster=auto'))
      assert.ok(primaryArgs.includes(`ControlPath=${customCmDir}/%C`))
      assert.ok(primaryArgs.includes('ControlPersist=300'))
      assert.ok(primaryArgs.includes('ServerAliveInterval=15'))
      assert.ok(primaryArgs.includes('ServerAliveCountMax=3'))

      const fallbackArgs = buildSshArgs(routes[1], 12, { isFallback: true, controlDir: customCmDir })
      assert.ok(fallbackArgs.includes('ConnectTimeout=4'))
      assert.ok(fallbackArgs.includes(`ControlPath=${customCmDir}/%C`))
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('atomically persists and preloads snapshot-v1.json while safely ignoring corrupted or unusable data', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-snap-cache-'))
    try {
      const cachePath = join(tmpDir, 'nested', 'snapshot-v1.json')
      assert.equal(loadPersistedSnapshot(cachePath), null)

      // Unusable empty error snapshot is not persisted
      const emptyErrSnap: KaggleBoardSnapshot = {
        ...SYNTHETIC_SNAPSHOT,
        ok: false,
        competitions: []
      }
      assert.equal(savePersistedSnapshot(emptyErrSnap, cachePath), false)
      assert.equal(existsSync(cachePath), false)

      // Valid snapshot writes atomically and leaves no .tmp.* files
      assert.equal(savePersistedSnapshot(SYNTHETIC_SNAPSHOT, cachePath), true)
      assert.deepEqual(readdirSync(join(tmpDir, 'nested')), ['snapshot-v1.json'])

      const loaded = loadPersistedSnapshot(cachePath)
      assert.ok(loaded)
      assert.equal(loaded?.ok, true)
      assert.equal(loaded?.competitions.length, SYNTHETIC_SNAPSHOT.competitions.length)

      // Corrupted JSON degrades safely to null
      writeFileSync(cachePath, '{corrupted_json', 'utf8')
      assert.equal(loadPersistedSnapshot(cachePath), null)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('preloads expired disk snapshot for instant 0ms SWR return and pushes fresh background update', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-disk-swr-'))
    const filterCachePath = join(tmpDir, 'ui-filters.json')
    const snapshotCachePath = join(tmpDir, 'snapshot-v1.json')
    try {
      const oldTime = 1_765_000_000_000
      const nowTime = oldTime + 60_000 // expired beyond 5s TTL
      const diskSnap: KaggleBoardSnapshot = {
        ...SYNTHETIC_SNAPSHOT,
        collectedAt: oldTime,
        lastAttemptAt: oldTime,
        connectedVia: 'gpu3_ali'
      }
      assert.equal(savePersistedSnapshot(diskSnap, snapshotCachePath), true)

      let resolveSlowSsh!: (v: { stdout: string; stderr: string }) => void
      let sshCalls = 0
      const runner: CommandExecFn = async (file) => {
        if (file !== 'ssh') {
          return { stdout: JSON.stringify({ ok: true, result: { items: [] } }), stderr: '' }
        }
        sshCalls += 1
        return new Promise((resolve) => {
          resolveSlowSsh = resolve
        })
      }

      const host = mockHost({
        settings: {
          sshHosts: 'gpu3_ali,gpu3',
          dbPath: '/tmp/mock/dashboard.db',
          refreshIntervalSec: 0,
          sshTimeoutSec: 12,
          statusBarMode: 'summary',
          enableOptimizationTracking: false
        }
      })

      let cleanup: (() => void) | null = null
      const worker = await mountWorker(
        {
          default: (orca) => {
            cleanup = activateWithDeps(orca, {
              runner,
              now: () => nowTime,
              disableBackgroundPolling: true,
              filterCachePath,
              snapshotCachePath
            })
          },
          deactivate: () => cleanup?.()
        },
        { host }
      )

      // Non-force request returns preloaded disk snapshot immediately without awaiting slow SSH
      const t0 = Date.now()
      const instant = await worker.request('kaggle.snapshot', { force: false })
      const elapsed = Date.now() - t0
      assert.equal(instant.ok, true)
      assert.equal(instant.collectedAt, oldTime)
      assert.equal(instant.competitions.length, SYNTHETIC_SNAPSHOT.competitions.length)
      assert.ok(elapsed < 100, `expected instant return, got ${elapsed}ms`)

      // Background refresh was triggered
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(sshCalls, 1)

      // Complete background SSH -> pushes kaggle.updated & persists fresh snapshot to disk
      resolveSlowSsh({
        stdout: JSON.stringify({
          workspaceUser: 'fresh-admin',
          dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
          privateAvailable: true,
          accounts: SYNTHETIC_SNAPSHOT.accounts,
          groups: SYNTHETIC_SNAPSHOT.groups,
          competitions: SYNTHETIC_SNAPSHOT.competitions
        }),
        stderr: ''
      })
      await new Promise((r) => setTimeout(r, 20))

      const updates = worker.posts.filter((p) => p.event === 'kaggle.updated')
      assert.ok(updates.length >= 1)
      const latestPush = updates[updates.length - 1].payload as KaggleBoardSnapshot
      assert.equal(latestPush.collectedAt, nowTime)
      assert.equal(latestPush.workspaceUser, 'fresh-admin')

      const persisted = loadPersistedSnapshot(snapshotCachePath)
      assert.equal(persisted?.collectedAt, nowTime)
      assert.equal(persisted?.workspaceUser, 'fresh-admin')

      await worker.deactivate()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('returns non-ok degraded lastSnapshot immediately on non-force request and triggers background recovery', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-degraded-swr-'))
    const filterCachePath = join(tmpDir, 'ui-filters.json')
    const snapshotCachePath = join(tmpDir, 'snapshot-v1.json')
    try {
      const clock = 1_765_000_000_000
      let mode: 'fail' | 'slow-recover' = 'fail'
      let resolveRecovery!: (v: { stdout: string; stderr: string }) => void
      let sshCalls = 0

      const runner: CommandExecFn = async (file) => {
        if (file !== 'ssh') {
          return { stdout: JSON.stringify({ ok: true, result: { items: [] } }), stderr: '' }
        }
        sshCalls += 1
        if (mode === 'fail') {
          throw new Error('transient ssh unreachable')
        }
        return new Promise((resolve) => {
          resolveRecovery = resolve
        })
      }

      const host = mockHost({
        settings: {
          sshHosts: 'gpu3_ali',
          dbPath: '/tmp/mock/dashboard.db',
          refreshIntervalSec: 0,
          sshTimeoutSec: 12,
          statusBarMode: 'summary',
          enableOptimizationTracking: false
        }
      })

      let cleanup: (() => void) | null = null
      const worker = await mountWorker(
        {
          default: (orca) => {
            cleanup = activateWithDeps(orca, {
              runner,
              now: () => clock,
              disableBackgroundPolling: true,
              filterCachePath,
              snapshotCachePath
            })
          },
          deactivate: () => cleanup?.()
        },
        { host }
      )

      // First call fails -> lastSnapshot is now ok=false
      const firstFail = await worker.request('kaggle.snapshot', { force: false })
      assert.equal(firstFail.ok, false)
      assert.equal(sshCalls, 1)

      // Next non-force request must NOT block even though lastSnapshot.ok is false & clock unchanged
      mode = 'slow-recover'
      const t0 = Date.now()
      const instantDegraded = await worker.request('kaggle.snapshot', { force: false })
      const elapsed = Date.now() - t0
      assert.equal(instantDegraded.ok, false)
      assert.ok(elapsed < 100, `expected instant return on degraded snapshot, got ${elapsed}ms`)

      await new Promise((r) => setTimeout(r, 10))
      assert.equal(sshCalls, 2)

      // Resolve background recovery -> pushes ok=true snapshot
      resolveRecovery({
        stdout: JSON.stringify({
          workspaceUser: 'recovered-admin',
          dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
          privateAvailable: true,
          accounts: SYNTHETIC_SNAPSHOT.accounts,
          groups: SYNTHETIC_SNAPSHOT.groups,
          competitions: SYNTHETIC_SNAPSHOT.competitions
        }),
        stderr: ''
      })
      await new Promise((r) => setTimeout(r, 20))

      const updates = worker.posts.filter((p) => p.event === 'kaggle.updated')
      const lastUpdate = updates[updates.length - 1].payload as KaggleBoardSnapshot
      assert.equal(lastUpdate.ok, true)
      assert.equal(lastUpdate.workspaceUser, 'recovered-admin')

      await worker.deactivate()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('staggers boot background refresh timer to 1200ms', async () => {
    assert.equal(BOOT_REFRESH_DELAY_MS, 1200)
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-boot-stagger-'))
    const filterCachePath = join(tmpDir, 'ui-filters.json')
    const snapshotCachePath = join(tmpDir, 'snapshot-v1.json')
    const scheduledDelays: number[] = []
    const origSetTimeout = globalThis.setTimeout

    try {
      ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...rest: unknown[]
      ) => {
        scheduledDelays.push(Number(delay))
        return origSetTimeout(fn, delay, ...rest)
      }) as typeof setTimeout

      const host = mockHost({
        settings: {
          sshHosts: 'gpu3_ali',
          refreshIntervalSec: 0,
          enableOptimizationTracking: false
        }
      })

      let cleanup: (() => void) | null = null
      const worker = await mountWorker(
        {
          default: (orca) => {
            cleanup = activateWithDeps(orca, {
              runner: async () => ({ stdout: '{}', stderr: '' }),
              disableBackgroundPolling: false,
              filterCachePath,
              snapshotCachePath
            })
          },
          deactivate: () => cleanup?.()
        },
        { host }
      )

      assert.ok(scheduledDelays.includes(1200), `expected 1200ms boot timer, got ${JSON.stringify(scheduledDelays)}`)
      await worker.deactivate()
    } finally {
      ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('v0.8.2 round/reset truth filters, legacy schema compatibility & front-tie ranking', () => {
  test('degrades cleanly on legacy SQLite schemas missing round/reset, scored_at/last_run_at & details_json columns', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-legacy-schema-'))
    try {
      const legacyDb = join(tmpDir, 'legacy.db')
      const partialDb = join(tmpDir, 'partial.db')
      const setupPy = [
        'import sqlite3, sys',
        'def build_db(path, with_scored_at_only):',
        '    conn = sqlite3.connect(path)',
        '    conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        '    conn.execute("INSERT INTO users VALUES (\'u1\', \'admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        '    conn.execute("CREATE TABLE accounts (id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT, user_id TEXT)")',
        '    conn.execute("INSERT INTO accounts VALUES (\'a1\', \'demo-primary\', \'TeamA\', 0, \'2026-01-01T00:00:00Z\', \'u1\')")',
        '    conn.execute("CREATE TABLE competition_groups (id TEXT, name TEXT, user_id TEXT, created_at TEXT)")',
        '    conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        '    conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT)")',
        '    conn.execute("INSERT INTO competitions VALUES (\'legacy-comp\', \'Legacy Comp\', \'AUC\', \'higher\', \'2027-01-01T00:00:00Z\', 100, \'active\', 1, 1)")',
        '    conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        '    conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'legacy-comp\', \'higher\')")',
        '    conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        '    conn.execute("INSERT INTO ranks VALUES (\'legacy-comp\', \'a1\', \'public\', 10, 100, 0.88, \'2026-12-01T00:00:00Z\', \'kaggle_leaderboard\')")',
        '    conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        '    conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        '    if with_scored_at_only:',
        '        conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT, scored_at TEXT)")',
        '        conn.execute("INSERT INTO candidates VALUES (\'legacy-comp\', \'https://www.kaggle.com/code/demo/nb1\', \'NB 1\', \'demo\', 5, \'2026-12-01T00:00:00Z\')")',
        '    else:',
        '        conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        '        conn.execute("INSERT INTO candidates VALUES (\'legacy-comp\', \'https://www.kaggle.com/code/demo/nb1\', \'NB 1\', \'demo\', 5)")',
        '    conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT)")',
        '    conn.execute("INSERT INTO candidate_scores VALUES (\'legacy-comp\', \'https://www.kaggle.com/code/demo/nb1\', \'public\', 0.85, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\')")',
        '    conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        '    conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT)")',
        '    conn.execute("INSERT INTO submissions VALUES (\'legacy-comp\', \'a1\', \'s1\', \'public\', 0.88, \'2026-12-01T00:00:00Z\')")',
        '    conn.commit()',
        '    conn.close()',
        'build_db(sys.argv[1], False)',
        'build_db(sys.argv[2], True)'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, legacyDb, partialDb])

      for (const p of [legacyDb, partialDb]) {
        const script = buildRemoteReadOnlyPythonScript(p, '', { enableOptimizationTracking: false })
        const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
          competitions: Array<{
            slug: string
            roundInfo?: unknown
            openSota: { public: { score: number } | null }
            accounts: Record<string, { public: { bestScore: number; submissionCount: number } }>
          }>
        }
        assert.equal(out.competitions.length, 1)
        assert.equal(out.competitions[0].slug, 'legacy-comp')
        assert.equal('roundInfo' in out.competitions[0], false)
        assert.equal(out.competitions[0].openSota.public?.score, 0.85)
        assert.equal(out.competitions[0].accounts['a1'].public.bestScore, 0.88)
        assert.equal(out.competitions[0].accounts['a1'].public.submissionCount, 1)
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('enforces all 3 Open SOTA truth filters (pre-reset timestamp, ghost vm_submission_id, author LB invariant with 1e-9 eps)', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-sota-truth-'))
    try {
      const dbPath = join(tmpDir, 'truth.db')
      const setupPy = [
        'import json, sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (\'u1\', \'admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE accounts (id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT, user_id TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (\'a1\', \'demo-primary\', \'TeamA\', 0, \'2026-01-01T00:00:00Z\', \'u1\')")',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, name TEXT, user_id TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT, round_label TEXT, leaderboard_reset_at TEXT, reset_note TEXT, reset_evidence_url TEXT, lb_min_submission_id INT)")',
        'conn.execute("INSERT INTO competitions VALUES (\'comp-lower\', \'Lower Comp\', \'RMSE\', \'lower\', \'2027-01-01T00:00:00Z\', 500, \'active\', 1, 1, \'Round 2\', \'2026-11-20T13:05:34Z\', \'Reset note\', \'https://www.kaggle.com/competitions/comp-lower/discussion/1\', 58000000)")',
        'conn.execute("INSERT INTO competitions VALUES (\'comp-higher\', \'Higher Comp\', \'AUC\', \'higher\', \'2027-01-01T00:00:00Z\', 500, \'active\', 1, 1, NULL, NULL, NULL, NULL, 60000000)")',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        'conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'comp-lower\', \'lower\')")',
        'conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'comp-higher\', \'higher\')")',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        'conn.execute("INSERT INTO open_leaderboards VALUES (\'comp-lower\', \'public\', \'2026-12-10T00:00:00Z\', \'complete\', ?, 5, NULL)", (json.dumps([{"rank":1,"score":0.005},{"rank":2,"score":0.008},{"rank":3,"score":0.009},{"rank":4,"score":0.010},{"rank":5,"score":0.012}]),))',
        'conn.execute("INSERT INTO open_leaderboards VALUES (\'comp-higher\', \'public\', \'2026-12-10T00:00:00Z\', \'complete\', ?, 5, NULL)", (json.dumps([{"rank":1,"score":0.99},{"rank":2,"score":0.95},{"rank":3,"score":0.90},{"rank":4,"score":0.85},{"rank":5,"score":0.80}]),))',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT, scored_at TEXT, last_run_at TEXT)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT, details_json TEXT)")',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT)")',
        // comp-lower candidates:
        // 1) Pre-reset via scored_at -> filtered
        'conn.execute("INSERT INTO candidates VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/pre1\', \'Pre1\', \'u\', 10, \'2026-11-19T00:00:00Z\', \'2026-11-25T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/pre1\', \'public\', 0.0060, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\', \'{}\')")',
        // 2) Pre-reset via fallback last_run_at when scored_at is NULL -> filtered
        'conn.execute("INSERT INTO candidates VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/pre2\', \'Pre2\', \'u\', 10, NULL, \'2026-11-18T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/pre2\', \'public\', 0.0065, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\', \'{}\')")',
        // 3) Ghost vm_submission_id < lb_min_submission_id -> filtered
        'conn.execute("INSERT INTO candidates VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/ghost\', \'Ghost\', \'u\', 10, \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/ghost\', \'public\', 0.0070, \'kaggle_viewmodel_score\', \'2026-12-01T00:00:00Z\', ?)", (json.dumps({"viewmodel_verified": True, "vm_submission_id": 57999999}),))',
        // 4) Author LB invariant violated (lower: 0.0075 < 0.0080 - 1e-9) -> filtered
        'conn.execute("INSERT INTO candidates VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/authbad\', \'AuthBad\', \'u\', 10, \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/authbad\', \'public\', 0.0075, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\', ?)", (json.dumps({"author_on_lb": True, "author_lb_score": 0.0080, "author_lb_complete": True}),))',
        // 5) Author missing from complete LB (author_lb_complete=true & author_on_lb=false) -> filtered
        'conn.execute("INSERT INTO candidates VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/offlb\', \'OffLb\', \'u\', 10, \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/offlb\', \'public\', 0.0078, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\', ?)", (json.dumps({"author_on_lb": False, "author_lb_complete": True}),))',
        // 6) Valid candidate within 1e-9 tolerance (0.0089999999995 vs author_lb_score 0.009) -> passes!
        'conn.execute("INSERT INTO candidates VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/good\', \'GoodLower\', \'u\', 10, \'2026-12-05T00:00:00Z\', \'2026-12-05T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-lower\', \'https://www.kaggle.com/code/u/good\', \'public\', 0.0089999999995, \'kaggle_viewmodel_score\', \'2026-12-05T00:00:00Z\', ?)", (json.dumps({"viewmodel_verified": True, "vm_submission_id": 58100000, "author_on_lb": True, "author_lb_score": 0.009, "author_lb_complete": True}),))',
        // comp-higher candidates:
        // 1) Author LB invariant violated (higher: 0.96 > 0.94 + 1e-9) -> filtered
        'conn.execute("INSERT INTO candidates VALUES (\'comp-higher\', \'https://www.kaggle.com/code/u/hibad\', \'HiBad\', \'u\', 10, \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-higher\', \'https://www.kaggle.com/code/u/hibad\', \'public\', 0.96, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\', ?)", (json.dumps({"author_on_lb": True, "author_lb_score": 0.94, "author_lb_complete": True}),))',
        // 2) Valid candidate within 1e-9 tolerance (0.9100000005 vs author_lb_score 0.91) -> passes!
        'conn.execute("INSERT INTO candidates VALUES (\'comp-higher\', \'https://www.kaggle.com/code/u/higood\', \'HiGood\', \'u\', 10, \'2026-12-01T00:00:00Z\', \'2026-12-01T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'comp-higher\', \'https://www.kaggle.com/code/u/higood\', \'public\', 0.9100000005, \'kaggle_viewmodel_score\', \'2026-12-01T00:00:00Z\', ?)", (json.dumps({"viewmodel_verified": True, "vm_submission_id": 60000001, "author_on_lb": True, "author_lb_score": 0.91, "author_lb_complete": True}),))',
        'conn.commit()',
        'conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', { enableOptimizationTracking: false })
      const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
        competitions: Array<{
          slug: string
          openSota: { public: { score: number; title: string } | null }
        }>
      }
      const bySlug = new Map(out.competitions.map((c) => [c.slug, c]))
      assert.equal(bySlug.get('comp-lower')?.openSota.public?.title, 'GoodLower')
      assert.equal(bySlug.get('comp-higher')?.openSota.public?.title, 'HiGood')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('reproduces Smart Buildings Round 2 end-to-end with sanitized accounts (roundInfo, 0.00946 Open SOTA, 0.00970 primary, 0.00770 excluded)', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-smart-r2-'))
    try {
      const dbPath = join(tmpDir, 'smart-r2.db')
      const setupPy = [
        'import json, sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (\'u1\', \'admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE accounts (id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT, user_id TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (\'a1\', \'demo-primary\', \'DemoTeam\', 0, \'2026-01-01T00:00:00Z\', \'u1\')")',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, name TEXT, user_id TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT, round_label TEXT, leaderboard_reset_at TEXT, reset_note TEXT, reset_evidence_url TEXT, lb_min_submission_id INT)")',
        'conn.execute("INSERT INTO competitions VALUES (\'demo-smart-buildings\', \'Demo Smart Buildings\', \'MAE\', \'lower\', \'2027-01-15T00:00:00Z\', 1000, \'active\', 1, 1, \'Round 2\', \'2026-11-20T13:05:34Z\', \'Round 2 修复模拟器漏洞后清榜\', \'https://www.kaggle.com/competitions/demo-smart-buildings/discussion/761628\', 58000000)")',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        'conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'demo-smart-buildings\', \'lower\')")',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        'conn.execute("INSERT INTO ranks VALUES (\'demo-smart-buildings\', \'a1\', \'public\', 417, 1000, 0.00970, \'2026-12-10T00:00:00Z\', \'kaggle_leaderboard\')")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        'conn.execute("INSERT INTO open_leaderboards VALUES (\'demo-smart-buildings\', \'public\', \'2026-12-10T00:00:00Z\', \'complete\', ?, 5, NULL)", (json.dumps([{"rank":1,"score":0.00850},{"rank":2,"score":0.00946},{"rank":3,"score":0.00970},{"rank":4,"score":0.00980},{"rank":5,"score":0.00994}]),))',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT, scored_at TEXT, last_run_at TEXT)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT, details_json TEXT)")',
        // Pre-reset stale Open SOTA 0.00744 -> excluded
        'conn.execute("INSERT INTO candidates VALUES (\'demo-smart-buildings\', \'https://www.kaggle.com/code/demo/stale\', \'Stale R1\', \'demo_stale\', 99, \'2026-11-16T08:00:00Z\', \'2026-11-16T08:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'demo-smart-buildings\', \'https://www.kaggle.com/code/demo/stale\', \'public\', 0.00744, \'kaggle_code_list_score\', \'2026-12-01T00:00:00Z\', ?)", (json.dumps({"vm_submission_id": 57000000, "viewmodel_verified": True}),))',
        // Valid Round 2 Open SOTA 0.00946 -> selected
        'conn.execute("INSERT INTO candidates VALUES (\'demo-smart-buildings\', \'https://www.kaggle.com/code/demo/valid\', \'Valid R2\', \'demo_author\', 42, \'2026-12-08T10:00:00Z\', \'2026-12-08T10:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'demo-smart-buildings\', \'https://www.kaggle.com/code/demo/valid\', \'public\', 0.00946, \'kaggle_code_list_score\', \'2026-12-10T00:00:00Z\', ?)", (json.dumps({"vm_submission_id": 59123456, "viewmodel_verified": True, "author_on_lb": True, "author_lb_score": 0.00946, "author_lb_complete": True}),))',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT)")',
        // Pre-reset 2026-11-16 0.00770 submission -> excluded
        'conn.execute("INSERT INTO submissions VALUES (\'demo-smart-buildings\', \'a1\', \'sub-old-1\', \'public\', 0.00770, \'2026-11-16T12:00:00Z\')")',
        // Invalidated post-reset submission strictly better than live ranks.score 0.00970 -> excluded
        'conn.execute("INSERT INTO submissions VALUES (\'demo-smart-buildings\', \'a1\', \'sub-inv-2\', \'public\', 0.00880, \'2026-11-22T12:00:00Z\')")',
        // Valid Round 2 submissions
        'conn.execute("INSERT INTO submissions VALUES (\'demo-smart-buildings\', \'a1\', \'sub-r2-1\', \'public\', 0.00994, \'2026-11-25T10:00:00Z\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'demo-smart-buildings\', \'a1\', \'sub-r2-2\', \'public\', 0.00980, \'2026-12-01T10:00:00Z\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'demo-smart-buildings\', \'a1\', \'sub-r2-3\', \'public\', 0.00970, \'2026-12-08T10:00:00Z\')")',
        'conn.commit()',
        'conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', { enableOptimizationTracking: false })
      const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
        competitions: Array<{
          slug: string
          roundInfo?: {
            roundLabel?: string
            leaderboardResetAt?: string
            resetNote?: string
            resetEvidenceUrl?: string
          }
          openSota: { public: { score: number } | null }
          accounts: Record<
            string,
            {
              public: {
                bestScore: number
                submissionCount: number
                iterations?: Array<{ score: number; at: string }>
              }
            }
          >
        }>
      }
      const comp = out.competitions[0]
      assert.equal(comp.roundInfo?.roundLabel, 'Round 2')
      assert.equal(comp.roundInfo?.leaderboardResetAt, '2026-11-20T13:05:34Z')
      assert.match(comp.roundInfo?.resetNote || '', /Round 2/)
      assert.equal(
        comp.roundInfo?.resetEvidenceUrl,
        'https://www.kaggle.com/competitions/demo-smart-buildings/discussion/761628'
      )
      assert.equal(comp.openSota.public?.score, 0.00946)

      const pub = comp.accounts['a1'].public
      assert.equal(pub.bestScore, 0.0097)
      assert.equal(pub.submissionCount, 3)
      const scores = (pub.iterations || []).map((p) => p.score)
      assert.deepEqual(scores, [0.00994, 0.0098, 0.0097])
      assert.equal(scores.includes(0.0077), false)
      assert.equal(scores.includes(0.0088), false)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('locks front-tie ranking semantics (同分取最前) across normalize_tied_ranks and project_score', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-front-tie-'))
    try {
      const dbPath = join(tmpDir, 'tie.db')
      const setupPy = [
        'import json, sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (\'u1\', \'admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE accounts (id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT, user_id TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (\'a1\', \'demo-primary\', \'T1\', 0, \'2026-01-01T00:00:00Z\', \'u1\')")',
        'conn.execute("INSERT INTO accounts VALUES (\'a2\', \'demo-peer\', \'T2\', 0, \'2026-01-01T00:00:00Z\', \'u1\')")',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, name TEXT, user_id TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT)")',
        'conn.execute("INSERT INTO competitions VALUES (\'tie-higher\', \'Tie Higher\', \'AUC\', \'higher\', \'2027-01-01T00:00:00Z\', 5, \'active\', 1, 1)")',
        'conn.execute("INSERT INTO competitions VALUES (\'tie-lower\', \'Tie Lower\', \'RMSE\', \'lower\', \'2027-01-01T00:00:00Z\', 5, \'active\', 1, 1)")',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        'conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'tie-higher\', \'higher\')")',
        'conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'tie-lower\', \'lower\')")',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        // Two accounts with identical 0.90 score recorded at #2 and #4 -> both MUST normalize to front rank #2 (NOT #4!)
        'conn.execute("INSERT INTO ranks VALUES (\'tie-higher\', \'a1\', \'public\', 4, 100, 0.90, \'2026-12-10T00:00:00Z\', \'kaggle_leaderboard\')")',
        'conn.execute("INSERT INTO ranks VALUES (\'tie-higher\', \'a2\', \'public\', 2, 100, 0.90, \'2026-12-10T00:00:00Z\', \'kaggle_leaderboard\')")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        // Tied block at 0.90 occupies ranks 2,3,4 -> project_score(0.90) MUST return rank_min=2 (front rank, NOT 4!)
        'conn.execute("INSERT INTO open_leaderboards VALUES (\'tie-higher\', \'public\', \'2026-12-10T00:00:00Z\', \'complete\', ?, 5, NULL)", (json.dumps([{"rank":1,"score":0.95},{"rank":2,"score":0.90},{"rank":3,"score":0.90},{"rank":4,"score":0.90},{"rank":5,"score":0.80}]),))',
        // Lower-is-better tied block at 0.0090 occupies ranks 2,3,4 -> project_score(0.0090) MUST return rank_min=2 (NOT 4!)
        'conn.execute("INSERT INTO open_leaderboards VALUES (\'tie-lower\', \'public\', \'2026-12-10T00:00:00Z\', \'complete\', ?, 5, NULL)", (json.dumps([{"rank":1,"score":0.0080},{"rank":2,"score":0.0090},{"rank":3,"score":0.0090},{"rank":4,"score":0.0090},{"rank":5,"score":0.0100}]),))',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        'conn.execute("INSERT INTO candidates VALUES (\'tie-higher\', \'https://www.kaggle.com/code/demo/h\', \'H\', \'demo\', 5)")',
        'conn.execute("INSERT INTO candidates VALUES (\'tie-lower\', \'https://www.kaggle.com/code/demo/l\', \'L\', \'demo\', 5)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT)")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'tie-higher\', \'https://www.kaggle.com/code/demo/h\', \'public\', 0.90, \'kaggle_code_list_score\', \'2026-12-10T00:00:00Z\')")',
        'conn.execute("INSERT INTO candidate_scores VALUES (\'tie-lower\', \'https://www.kaggle.com/code/demo/l\', \'public\', 0.0090, \'kaggle_code_list_score\', \'2026-12-10T00:00:00Z\')")',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT)")',
        'conn.commit()',
        'conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', { enableOptimizationTracking: false })
      const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
        competitions: Array<{
          slug: string
          openSota: { public: { projectedRankMin: number | null } | null }
          accounts: Record<string, { public: { rank: { rank: number; source: string } | null } }>
        }>
      }
      const bySlug = new Map(out.competitions.map((c) => [c.slug, c]))
      const hi = bySlug.get('tie-higher')!
      const lo = bySlug.get('tie-lower')!

      // Both tied accounts must get the front rank #2 (never #4)
      assert.equal(hi.accounts['a1'].public.rank?.rank, 2)
      assert.equal(hi.accounts['a2'].public.rank?.rank, 2)
      assert.equal(hi.accounts['a1'].public.rank?.source, 'same_score_best')

      // Projected Open SOTA rank on tied blocks must be front rank #2 (never #4)
      assert.equal(hi.openSota.public?.projectedRankMin, 2)
      assert.equal(lo.openSota.public?.projectedRankMin, 2)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('v0.8.3 daily submission quota probe (3-tier limit fallback, official+delta, UTC boundary, ERROR exclusion & legacy schema)', () => {
  test('degrades cleanly on legacy SQLite without quota tables or max_daily_submissions column', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-v083-legacy-'))
    const dbPath = join(tmpDir, 'legacy.db')
    try {
      const setupPy = [
        'import sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (\'u1\', \'demo_admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE accounts (id TEXT, user_id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (\'a1\', \'u1\', \'demo_primary\', \'\', 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, user_id TEXT, name TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT)")',
        'conn.execute("INSERT INTO competitions VALUES (\'legacy-active\', \'Legacy Active\', \'auc\', \'higher\', \'2027-01-15T00:00:00Z\', 100, \'active\', 1, 1)")',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        'conn.execute("INSERT INTO user_competitions VALUES (\'u1\', \'legacy-active\', \'higher\')")',
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT)")',
        'conn.execute("INSERT INTO submissions VALUES (\'legacy-active\', \'a1\', \'sub-1\', \'public\', 0.85, \'2026-12-15T03:00:00Z\')")',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT)")',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.commit()',
        'conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', {
        enableOptimizationTracking: false,
        nowIso: '2026-12-15T06:00:00Z'
      })
      const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
        competitions: Array<{ slug: string; dailyQuota?: unknown }>
      }
      assert.equal(out.competitions.length, 1)
      assert.equal(out.competitions[0].slug, 'legacy-active')
      assert.equal(out.competitions[0].dailyQuota, undefined)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('computes 3-tier limit fallback, official+delta, UTC midnight boundary, ref dedup, ERROR exclusion, and sparse omission', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-v083-quota-'))
    const dbPath = join(tmpDir, 'quota.db')
    try {
      const setupPy = [
        'import json, sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (\'u1\', \'demo_admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE accounts (id TEXT, user_id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (\'a1\', \'u1\', \'demo_primary\', \'\', 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("INSERT INTO accounts VALUES (\'a2\', \'u1\', \'demo_peer\', \'\', 0, \'2026-01-02T00:00:00Z\')")',
        'conn.execute("INSERT INTO accounts VALUES (\'a3\', \'u1\', \'demo_test\', \'\', 1, \'2026-01-03T00:00:00Z\')")',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, user_id TEXT, name TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT, max_daily_submissions INT)")',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        // c-comp-col: competitions.max_daily_submissions=7 overrides qmeta=5 and catalog=3
        'conn.execute("INSERT INTO competitions VALUES (\'c-comp-col\', \'Comp Col Priority\', \'auc\', \'higher\', \'2027-01-15T00:00:00Z\', 100, \'active\', 1, 1, 7)")',
        // c-qmeta: competitions.max_daily_submissions=NULL -> qmeta=5 overrides catalog=3
        'conn.execute("INSERT INTO competitions VALUES (\'c-qmeta\', \'QMeta Priority\', \'auc\', \'higher\', \'2027-01-15T00:00:00Z\', 100, \'active\', 1, 1, NULL)")',
        // c-catalog: fallback to competition_catalog_cache raw.maxDailySubmissions=4
        'conn.execute("INSERT INTO competitions VALUES (\'c-catalog\', \'Catalog Fallback\', \'auc\', \'higher\', \'2027-01-15T00:00:00Z\', 100, \'active\', 0, 1, NULL)")',
        // c-closed: closed by deadline -> omitted
        'conn.execute("INSERT INTO competitions VALUES (\'c-closed\', \'Closed Comp\', \'auc\', \'higher\', \'2026-12-10T00:00:00Z\', 100, \'active\', 1, 1, 5)")',
        // c-nolb: has_leaderboard=0 -> omitted
        'conn.execute("INSERT INTO competitions VALUES (\'c-nolb\', \'Paper Track\', \'auc\', \'higher\', \'2027-01-15T00:00:00Z\', 100, \'active\', 0, 0, 5)")',
        // c-disabled: submissions_disabled=1 -> omitted
        'conn.execute("INSERT INTO competitions VALUES (\'c-disabled\', \'Disabled Subs\', \'auc\', \'higher\', \'2027-01-15T00:00:00Z\', 100, \'active\', 0, 1, 5)")',
        'for s in ("c-comp-col", "c-qmeta", "c-catalog", "c-closed", "c-nolb", "c-disabled"):',
        '    conn.execute("INSERT INTO user_competitions VALUES (\'u1\', ?, \'higher\')", (s,))',
        'conn.execute("CREATE TABLE quota_competition_meta (slug TEXT PRIMARY KEY, max_daily_submissions INT, submissions_disabled INT)")',
        'conn.execute("INSERT INTO quota_competition_meta VALUES (\'c-comp-col\', 5, 0)")',
        'conn.execute("INSERT INTO quota_competition_meta VALUES (\'c-qmeta\', 5, 0)")',
        'conn.execute("INSERT INTO quota_competition_meta VALUES (\'c-disabled\', 5, 1)")',
        'conn.execute("CREATE TABLE competition_catalog_cache (id INT PRIMARY KEY, payload_json TEXT)")',
        'cat_doc = {"competitions": [',
        '    {"slug": "c-comp-col", "raw": {"maxDailySubmissions": 3}},',
        '    {"slug": "c-qmeta", "raw": {"maxDailySubmissions": 3}},',
        '    {"slug": "c-catalog", "raw": {"maxDailySubmissions": 4}}',
        ']}',
        'conn.execute("INSERT INTO competition_catalog_cache VALUES (1, ?)", (json.dumps(cat_doc),))',
        'conn.execute("CREATE TABLE account_quota_checks (account_id TEXT, slug TEXT, checked_at TEXT, decision TEXT, reason TEXT, num_today INT, num_allowed_now INT, max_daily_submissions INT)")',
        // Same-UTC-day official check for a1 on c-qmeta: checked at 00:01:00Z with num_allowed_now=4 (1 already used before check)
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-qmeta\', \'2026-12-15T00:01:00.500000+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 1, 4, 5)")',
        // Stale previous-UTC-day check for a2 on c-qmeta (2026-12-14T23:59:59Z) -> must fall back to estimated!
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a2\', \'c-qmeta\', \'2026-12-14T23:59:59+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 4, 1, 5)")',
        // Failed check (decision=hold) for a1 on c-catalog -> must fall back to estimated!
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-catalog\', \'2026-12-15T00:05:00Z\', \'hold\', \'CHECK_FAILED\', NULL, 0, 4)")',
        // Submissions table: public+private pairs, UTC boundary, ERROR exclusion, space-separated timestamps
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT, status TEXT)")',
        // Yesterday UTC (2026-12-14T23:59:59Z) -> ignored for today
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-yday\', \'public\', 0.80, \'2026-12-14T23:59:59Z\', \'COMPLETE\')")',
        // Today before check (00:00:30Z) -> already reflected in official num_allowed_now=4, must NOT double deduct!
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-pre\', \'public\', 0.81, \'2026-12-15T00:00:30Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-pre\', \'private\', NULL, \'2026-12-15T00:00:30Z\', \'COMPLETE\')")',
        // Today after check (02:10:00Z, public+private pair) -> deducts 1
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-post-1\', \'public\', 0.82, \'2026-12-15T02:10:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-post-1\', \'private\', NULL, \'2026-12-15T02:10:00Z\', \'COMPLETE\')")',
        // Today after check (03:15:00 space-separated, empty pending status) -> deducts 1
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-post-2\', \'public\', NULL, \'2026-12-15 03:15:00\', \'\')")',
        // Today after check ERROR submission -> MUST NOT deduct quota!
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-err-1\', \'public\', NULL, \'2026-12-15T04:00:00Z\', \'ERROR\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a1\', \'ref-err-1\', \'private\', NULL, \'2026-12-15T04:00:00Z\', \'ERROR\')")',
        // a2 on c-qmeta: 1 valid submission today + stale check yesterday -> estimated remaining=4, used=1
        'conn.execute("INSERT INTO submissions VALUES (\'c-qmeta\', \'a2\', \'ref-a2-1\', \'public\', 0.79, \'2026-12-15T00:00:00Z\', \'COMPLETE\')")',
        // a1 on c-catalog: 1 ERROR + 1 COMPLETE today -> estimated remaining=3, used=1
        'conn.execute("INSERT INTO submissions VALUES (\'c-catalog\', \'a1\', \'ref-cat-err\', \'public\', NULL, \'2026-12-15T01:00:00Z\', \'ERROR\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-catalog\', \'a1\', \'ref-cat-ok\', \'public\', 0.90, \'2026-12-15T02:00:00Z\', \'COMPLETE\')")',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT)")',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.commit()',
        'conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', {
        enableOptimizationTracking: false,
        nowIso: '2026-12-15T06:00:00Z'
      })
      const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
        competitions: Array<{
          slug: string
          dailyQuota?: {
            limit: number
            resetAt: string
            accounts?: Record<
              string,
              { remaining: number; used: number; limit?: number; source: string; checkedAt?: string | null }
            >
          }
        }>
      }
      const bySlug = new Map(out.competitions.map((c) => [c.slug, c]))

      // 1. competitions.max_daily_submissions (7) beats qmeta (5) & catalog (3); zero subs/checks => sparse (no accounts key!)
      const cComp = bySlug.get('c-comp-col')!
      assert.deepEqual(cComp.dailyQuota, { limit: 7, resetAt: '2026-12-16T00:00:00Z' })

      // 2. qmeta (5) beats catalog (3)
      const cQmeta = bySlug.get('c-qmeta')!
      assert.equal(cQmeta.dailyQuota?.limit, 5)
      assert.equal(cQmeta.dailyQuota?.resetAt, '2026-12-16T00:00:00Z')
      // a1: official num_allowed_now=4 - 2 valid post-check subs (ERROR ignored, pre-check ignored, ref deduped) = 2 remaining, 3 used
      assert.deepEqual(cQmeta.dailyQuota?.accounts?.['a1'], {
        remaining: 2,
        used: 3,
        source: 'official+subs',
        checkedAt: '2026-12-15T00:01:00Z'
      })
      // a2: yesterday UTC check expired -> falls back to estimated (5 - 1 = 4, exact UTC 00:00:00 included)
      assert.deepEqual(cQmeta.dailyQuota?.accounts?.['a2'], {
        remaining: 4,
        used: 1,
        source: 'estimated'
      })
      // a3: no subs & no check -> omitted from sparse map
      assert.equal(cQmeta.dailyQuota?.accounts?.['a3'], undefined)

      // 3. catalog fallback (4) with hold check ignored & ERROR ignored
      const cCat = bySlug.get('c-catalog')!
      assert.equal(cCat.dailyQuota?.limit, 4)
      assert.deepEqual(cCat.dailyQuota?.accounts?.['a1'], {
        remaining: 3,
        used: 1,
        source: 'estimated'
      })

      // 4. Closed, non-LB, and submissions_disabled strictly omit dailyQuota
      assert.equal(bySlug.get('c-closed')?.dailyQuota, undefined)
      assert.equal(bySlug.get('c-nolb')?.dailyQuota, undefined)
      assert.equal(bySlug.get('c-disabled')?.dailyQuota, undefined)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('enforceSnapshotPayloadBudget trims redundant full-quota test-account dailyQuota entries when oversized', () => {
    const primary = SYNTHETIC_SNAPSHOT.accounts[0]
    const testAcc = SYNTHETIC_SNAPSHOT.accounts.find((a) => a.isTest)
    assert.ok(testAcc)
    const oversizedSnap: KaggleBoardSnapshot = {
      ...SYNTHETIC_SNAPSHOT,
      competitions: SYNTHETIC_SNAPSHOT.competitions.map((c, idx) =>
        idx === 0
          ? {
              ...c,
              status: 'active',
              hasLeaderboard: true,
              dailyQuota: {
                limit: 5,
                resetAt: '2026-12-16T00:00:00Z',
                accounts: {
                  [primary.id]: {
                    remaining: 5,
                    used: 0,
                    source: 'official',
                    checkedAt: '2026-12-15T00:00:09Z'
                  },
                  [testAcc!.id]: {
                    remaining: 5,
                    used: 0,
                    source: 'official',
                    checkedAt: '2026-12-15T00:00:29Z'
                  }
                }
              }
            }
          : c
      )
    }

    const originalBytes = Buffer.byteLength(JSON.stringify(oversizedSnap), 'utf8')
    const trimmed = enforceSnapshotPayloadBudget(oversizedSnap, originalBytes - 10)
    // Primary official entry retained; redundant full-quota test-account entry trimmed
    assert.ok(trimmed.competitions[0].dailyQuota?.accounts?.[primary.id])
    assert.equal(trimmed.competitions[0].dailyQuota?.accounts?.[testAcc!.id], undefined)
  })
})

describe('v0.8.5 daily quota UTC rollover guard (stale midnight snapshot fallback)', () => {
  test('discards stale 00:00-00:02Z official checks while preserving legitimate official/official+subs checks', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-v085-rollover-'))
    const dbPath = join(tmpDir, 'rollover.db')
    try {
      const setupPy = [
        'import sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE users (id TEXT, username TEXT, is_admin INT, disabled INT, created_at TEXT)")',
        'conn.execute("INSERT INTO users VALUES (\'u1\', \'demo_admin\', 1, 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE accounts (id TEXT, user_id TEXT, name TEXT, team_name TEXT, is_test INT, created_at TEXT)")',
        'conn.execute("INSERT INTO accounts VALUES (\'a1\', \'u1\', \'hongjie\', \'\', 0, \'2026-01-01T00:00:00Z\')")',
        'conn.execute("CREATE TABLE competition_groups (id TEXT, user_id TEXT, name TEXT, created_at TEXT)")',
        'conn.execute("CREATE TABLE competition_group_items (group_id TEXT, slug TEXT)")',
        'conn.execute("CREATE TABLE competitions (slug TEXT, title TEXT, metric TEXT, direction TEXT, deadline TEXT, team_count INT, status TEXT, awards_medals INT, has_leaderboard INT, max_daily_submissions INT)")',
        'conn.execute("CREATE TABLE user_competitions (user_id TEXT, slug TEXT, direction TEXT)")',
        'comps = [',
        '    ("c-normal-0805", 5),',
        '    ("c-normal-0805-plus", 5),',
        '    ("c-stale-yday", 5),',
        '    ("c-stale-sync", 10),',
        '    ("c-stale-then-sub", 5),',
        '    ("c-stale-null-nt", 5),',
        '    ("c-zero-used", 5),',
        '    ("c-zero-used-plus", 5),',
        '    ("c-real-0003", 5),',
        '    ("c-real-grace", 5),',
        '    ("c-uncorroborated", 5),',
        '    ("c-boundary-0002", 5),',
        ']',
        'for slug, lim in comps:',
        '    conn.execute("INSERT INTO competitions VALUES (?, ?, \'auc\', \'higher\', \'2027-01-20T00:00:00Z\', 100, \'active\', 1, 1, ?)", (slug, slug, lim))',
        '    conn.execute("INSERT INTO user_competitions VALUES (\'u1\', ?, \'higher\')", (slug,))',
        'conn.execute("CREATE TABLE account_quota_checks (account_id TEXT, slug TEXT, checked_at TEXT, decision TEXT, reason TEXT, num_today INT, num_allowed_now INT, max_daily_submissions INT)")',
        // 1a. Normal 00:05:00Z (08:05 BJT) check claiming 2 used -> keep official
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-normal-0805\', \'2026-12-17T00:05:00+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 2, 3, 5)")',
        // 1b. Normal 00:05:00Z check + later 08:35Z sub -> keep official+subs (used=3, rem=2)
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-normal-0805-plus\', \'2026-12-17T00:05:00+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 2, 3, 5)")',
        // 2a. Stale 00:00:07Z check (name-that-llm pattern) corroborated by yesterday submissions only
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-stale-yday\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 2, 3, 5)")',
        // 2b. Stale 00:00:07Z check (squares-in-squares pattern) corroborated by account_sync.last_success > checked_at only
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-stale-sync\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 3, 7, 10)")',
        // 3. Stale 00:00:07Z check (num_today=2, allowed=3) + real 08:35Z sub -> drop stale check, estimated used=1, rem=4
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-stale-then-sub\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 2, 3, 5)")',
        // 3b. Stale 00:00:07Z check where num_today is NULL but num_allowed_now (3) < eff_limit (5)
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-stale-null-nt\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', NULL, 3, 5)")',
        // 4a. 00:00:07Z check with num_today=0, allowed=5 (no subs today) -> keep official
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-zero-used\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 0, 5, 5)")',
        // 4b. 00:00:07Z check with num_today=0, allowed=5 + 08:35Z sub (quantum pattern) -> keep official+subs (rem=4, used=1)
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-zero-used-plus\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 0, 5, 5)")',
        // 5a. Real 00:00:03Z submission + 00:00:07Z check (num_today=1, allowed=4) -> keep official
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-real-0003\', \'2026-12-17T00:00:07.212798+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 1, 4, 5)")',
        // 5b. Real 00:00:10Z submission (within checked_at + 5s grace) + 00:00:07Z check -> keep official
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-real-grace\', \'2026-12-17T00:00:07+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 1, 4, 5)")',
        // 6. Uncorroborated 00:00:30Z check (no yesterday subs, last_success older than checked_at) -> keep official
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-uncorroborated\', \'2026-12-17T00:00:30+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 1, 4, 5)")',
        // 7. Exact boundary 00:02:00Z (outside [00:00:00, 00:02:00)) -> keep official
        'conn.execute("INSERT INTO account_quota_checks VALUES (\'a1\', \'c-boundary-0002\', \'2026-12-17T00:02:00+00:00\', \'admit\', \'SUBMISSION_QUOTA_AVAILABLE\', 2, 3, 5)")',
        'conn.execute("CREATE TABLE submissions (slug TEXT, account_id TEXT, ref TEXT, board TEXT, score REAL, submitted_at TEXT, status TEXT)")',
        // Yesterday submissions for corroboration
        'conn.execute("INSERT INTO submissions VALUES (\'c-normal-0805\', \'a1\', \'y1\', \'public\', 0.5, \'2026-12-16T09:00:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-stale-yday\', \'a1\', \'y2\', \'public\', 0.5, \'2026-12-16T09:46:12Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-stale-yday\', \'a1\', \'y3\', \'public\', NULL, \'2026-12-16T01:43:05Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-stale-then-sub\', \'a1\', \'y4\', \'public\', 0.5, \'2026-12-16T10:00:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-zero-used\', \'a1\', \'y5\', \'public\', 0.5, \'2026-12-16T10:00:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-zero-used-plus\', \'a1\', \'y6\', \'public\', 0.5, \'2026-12-16T10:00:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-real-0003\', \'a1\', \'y7\', \'public\', 0.5, \'2026-12-16T10:00:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-boundary-0002\', \'a1\', \'y8\', \'public\', 0.5, \'2026-12-16T10:00:00Z\', \'COMPLETE\')")',
        // Today submissions
        'conn.execute("INSERT INTO submissions VALUES (\'c-normal-0805-plus\', \'a1\', \'t1\', \'public\', 0.6, \'2026-12-17T08:35:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-stale-then-sub\', \'a1\', \'t2\', \'public\', 0.6, \'2026-12-17T08:35:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-stale-then-sub\', \'a1\', \'t2\', \'private\', NULL, \'2026-12-17T08:35:00Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-zero-used-plus\', \'a1\', \'t3\', \'public\', 33.8, \'2026-12-17T08:35:18Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-real-0003\', \'a1\', \'t4\', \'public\', 0.6, \'2026-12-17T00:00:03Z\', \'COMPLETE\')")',
        'conn.execute("INSERT INTO submissions VALUES (\'c-real-grace\', \'a1\', \'t5\', \'public\', 0.6, \'2026-12-17T00:00:10Z\', \'COMPLETE\')")',
        'conn.execute("CREATE TABLE ranks (slug TEXT, account_id TEXT, board TEXT, rank INT, total INT, score REAL, ranked_at TEXT, source TEXT)")',
        'conn.execute("CREATE TABLE account_sync (slug TEXT, account_id TEXT, last_success TEXT, error TEXT)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-normal-0805\', \'a1\', \'2026-12-17T11:45:00+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-stale-sync\', \'a1\', \'2026-12-17T11:45:59+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-stale-then-sub\', \'a1\', \'2026-12-17T11:45:36+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-stale-null-nt\', \'a1\', \'2026-12-17T11:45:36+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-zero-used\', \'a1\', \'2026-12-17T11:45:36+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-zero-used-plus\', \'a1\', \'2026-12-17T12:40:02+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-real-0003\', \'a1\', \'2026-12-17T11:45:36+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-real-grace\', \'a1\', \'2026-12-17T11:45:36+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-uncorroborated\', \'a1\', \'2026-12-16T23:55:00+00:00\', NULL)")',
        'conn.execute("INSERT INTO account_sync VALUES (\'c-boundary-0002\', \'a1\', \'2026-12-17T11:45:36+00:00\', NULL)")',
        'conn.execute("CREATE TABLE open_leaderboards (slug TEXT, board TEXT, captured_at TEXT, status TEXT, rows_json TEXT, total INT, error TEXT)")',
        'conn.execute("CREATE TABLE candidates (slug TEXT, url TEXT, title TEXT, author TEXT, votes INT)")',
        'conn.execute("CREATE TABLE candidate_scores (slug TEXT, url TEXT, board TEXT, score REAL, source TEXT, discovered_at TEXT)")',
        'conn.execute("CREATE TABLE user_benchmarks (user_id TEXT, slug TEXT, board TEXT, score REAL, code_url TEXT, author TEXT, source TEXT, verified_at TEXT)")',
        'conn.commit()',
        'conn.close()'
      ].join('\n')
      execFileSync('python3', ['-c', setupPy, dbPath])

      const script = buildRemoteReadOnlyPythonScript(dbPath, '', {
        enableOptimizationTracking: false,
        nowIso: '2026-12-17T12:00:00Z'
      })
      const out = JSON.parse(execFileSync('python3', ['-'], { input: script, encoding: 'utf8' })) as {
        competitions: KaggleBoardSnapshot['competitions']
      }
      const bySlug = new Map(out.competitions.map((c) => [c.slug, c]))

      // 1a. Normal 00:05Z check -> official (remaining=3, used=2)
      assert.deepEqual(bySlug.get('c-normal-0805')?.dailyQuota?.accounts?.['a1'], {
        remaining: 3,
        used: 2,
        source: 'official',
        checkedAt: '2026-12-17T00:05:00Z'
      })

      // 1b. Normal 00:05Z check + 08:35Z sub -> official+subs (remaining=2, used=3)
      assert.deepEqual(bySlug.get('c-normal-0805-plus')?.dailyQuota?.accounts?.['a1'], {
        remaining: 2,
        used: 3,
        source: 'official+subs',
        checkedAt: '2026-12-17T00:05:00Z'
      })

      // 2a. Stale 00:00:07Z check corroborated by yesterday subs -> dropped, sparse full quota (estimated 5/5)
      assert.equal(bySlug.get('c-stale-yday')?.dailyQuota?.accounts?.['a1'], undefined)
      assert.deepEqual(resolveCompetitionDailyQuota(bySlug.get('c-stale-yday'), 'a1'), {
        remaining: 5,
        used: 0,
        limit: 5,
        source: 'estimated',
        checkedAt: null,
        resetAt: '2026-12-18T00:00:00Z'
      })

      // 2b. Stale 00:00:07Z check corroborated by account_sync.last_success -> dropped, sparse full quota (estimated 10/10)
      assert.equal(bySlug.get('c-stale-sync')?.dailyQuota?.accounts?.['a1'], undefined)
      assert.deepEqual(resolveCompetitionDailyQuota(bySlug.get('c-stale-sync'), 'a1'), {
        remaining: 10,
        used: 0,
        limit: 10,
        source: 'estimated',
        checkedAt: null,
        resetAt: '2026-12-18T00:00:00Z'
      })

      // 3. Stale 00:00:07Z check (num_today=2) + real 08:35Z sub -> estimated used=1, remaining=4 (NOT used=3, remaining=2)
      assert.deepEqual(bySlug.get('c-stale-then-sub')?.dailyQuota?.accounts?.['a1'], {
        remaining: 4,
        used: 1,
        source: 'estimated'
      })

      // 3b. Stale 00:00:07Z check with num_today=NULL and num_allowed_now=3 < limit=5 -> dropped, estimated 5/5
      assert.equal(bySlug.get('c-stale-null-nt')?.dailyQuota?.accounts?.['a1'], undefined)
      assert.deepEqual(resolveCompetitionDailyQuota(bySlug.get('c-stale-null-nt'), 'a1'), {
        remaining: 5,
        used: 0,
        limit: 5,
        source: 'estimated',
        checkedAt: null,
        resetAt: '2026-12-18T00:00:00Z'
      })

      // 4a. 00:00:07Z check with num_today=0 -> kept as official (remaining=5, used=0)
      assert.deepEqual(bySlug.get('c-zero-used')?.dailyQuota?.accounts?.['a1'], {
        remaining: 5,
        used: 0,
        source: 'official',
        checkedAt: '2026-12-17T00:00:07Z'
      })

      // 4b. 00:00:07Z check with num_today=0 + 08:35Z sub -> kept as official+subs (remaining=4, used=1)
      assert.deepEqual(bySlug.get('c-zero-used-plus')?.dailyQuota?.accounts?.['a1'], {
        remaining: 4,
        used: 1,
        source: 'official+subs',
        checkedAt: '2026-12-17T00:00:07Z'
      })

      // 5a. Real 00:00:03Z sub + 00:00:07Z check -> NOT discarded, kept as official (remaining=4, used=1)
      assert.deepEqual(bySlug.get('c-real-0003')?.dailyQuota?.accounts?.['a1'], {
        remaining: 4,
        used: 1,
        source: 'official',
        checkedAt: '2026-12-17T00:00:07Z'
      })

      // 5b. Real 00:00:10Z sub within checked_at + 5s grace -> NOT discarded (keeps official baseline)
      assert.equal(bySlug.get('c-real-grace')?.dailyQuota?.accounts?.['a1']?.checkedAt, '2026-12-17T00:00:07Z')
      assert.ok(
        bySlug.get('c-real-grace')?.dailyQuota?.accounts?.['a1']?.source === 'official' ||
          bySlug.get('c-real-grace')?.dailyQuota?.accounts?.['a1']?.source === 'official+subs'
      )

      // 6. Uncorroborated 00:00:30Z check -> NOT discarded (avoids false positive before sync)
      assert.deepEqual(bySlug.get('c-uncorroborated')?.dailyQuota?.accounts?.['a1'], {
        remaining: 4,
        used: 1,
        source: 'official',
        checkedAt: '2026-12-17T00:00:30Z'
      })

      // 7. Exact boundary 00:02:00Z -> outside [00:00:00, 00:02:00), kept as official
      assert.deepEqual(bySlug.get('c-boundary-0002')?.dailyQuota?.accounts?.['a1'], {
        remaining: 3,
        used: 2,
        source: 'official',
        checkedAt: '2026-12-17T00:02:00Z'
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('v0.8.6 defaultExecRunner stdin EPIPE guard & fallback resilience', () => {
  test('swallows stdin EPIPE when child exits 255 before reading >64 KiB input and preserves stderr & exit code', async () => {
    const uncaught: Error[] = []
    const onUncaught = (err: Error) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      const realScript = buildRemoteReadOnlyPythonScript(DEFAULT_SETTINGS.dbPath, DEFAULT_SETTINGS.dbUsername, {
        enableOptimizationTracking: DEFAULT_SETTINGS.enableOptimizationTracking,
        gpuPoolOwner: DEFAULT_SETTINGS.gpuPoolOwner,
        gpuPoolApiUrl: DEFAULT_SETTINGS.gpuPoolApiUrl,
        experimentLedgerPath: DEFAULT_SETTINGS.experimentLedgerPath
      })
      assert.ok(Buffer.byteLength(realScript, 'utf8') > 65536)

      for (const payload of ['x'.repeat(128 * 1024), realScript]) {
        let caught: (Error & { code?: number | string | null; stderr?: string }) | null = null
        try {
          await defaultExecRunner('/bin/sh', ['-c', 'echo "Connection closed" >&2; exit 255'], {
            timeout: 5000,
            maxBuffer: 1024 * 1024,
            input: payload
          })
        } catch (err) {
          caught = err as Error & { code?: number | string | null; stderr?: string }
        }
        assert.ok(caught, 'expected defaultExecRunner to reject on exit 255')
        assert.equal(caught?.code, 255)
        assert.ok((caught?.stderr || '').includes('Connection closed'))
        assert.ok((caught?.message || '').includes('Connection closed'))
      }

      await new Promise((r) => setTimeout(r, 30))
      assert.equal(uncaught.length, 0)
    } finally {
      process.removeListener('uncaughtException', onUncaught)
    }
  })

  test('collectKaggleSnapshot falls back to secondary route gpu3 when primary gpu3_ali exits 255 with >64 KiB script', async () => {
    const uncaught: Error[] = []
    const onUncaught = (err: Error) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    const calls: string[][] = []
    try {
      const runner: CommandExecFn = async (_file, args, options) => {
        calls.push(args)
        if (calls.length === 1) {
          assert.ok(Buffer.byteLength(options.input || '', 'utf8') > 65536)
          return defaultExecRunner(
            '/bin/sh',
            ['-c', 'echo "kex_exchange_identification: Connection closed by remote host" >&2; exit 255'],
            {
              timeout: options.timeout,
              maxBuffer: options.maxBuffer,
              input: options.input
            }
          )
        }
        return {
          stdout: JSON.stringify({
            workspaceUser: 'demo-admin',
            dbLastRefreshAt: SYNTHETIC_SNAPSHOT.dbLastRefreshAt,
            privateAvailable: false,
            accounts: SYNTHETIC_SNAPSHOT.accounts,
            groups: SYNTHETIC_SNAPSHOT.groups,
            competitions: []
          }),
          stderr: ''
        }
      }

      const snap = await collectKaggleSnapshot(
        { ...DEFAULT_SETTINGS, sshHosts: 'gpu3_ali,gpu3' },
        runner,
        () => 1_765_000_000_000
      )
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(uncaught.length, 0)
      assert.equal(calls.length, 2)
      assert.equal(snap.ok, true)
      assert.equal(snap.connectedVia, 'gpu3')
      assert.deepEqual(snap.attemptedTargets, ['gpu3_ali', 'gpu3'])
    } finally {
      process.removeListener('uncaughtException', onUncaught)
    }
  })

  test('defaultExecRunner handles >64 KiB normal stdin, ENOENT spawn failure, and SIGKILL timeout without uncaught EPIPE', async () => {
    const uncaught: Error[] = []
    const onUncaught = (err: Error) => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    try {
      const largePayload = 'a'.repeat(128 * 1024)

      // 1. Normal >64 KiB consumption without truncation
      const okRes = await defaultExecRunner('python3', ['-c', 'import sys; print(len(sys.stdin.read()))'], {
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        input: largePayload
      })
      assert.equal(okRes.stdout.trim(), String(128 * 1024))

      // 2. ENOENT with >64 KiB input rejects cleanly with no uncaught EPIPE
      let enoentErr: (Error & { code?: string | number | null }) | null = null
      try {
        await defaultExecRunner('/nonexistent-orca-kaggle-binary-v086', [], {
          timeout: 5000,
          maxBuffer: 1024 * 1024,
          input: largePayload
        })
      } catch (err) {
        enoentErr = err as Error & { code?: string | number | null }
      }
      assert.ok(enoentErr)
      assert.equal(enoentErr?.code, 'ENOENT')

      // 3. Timeout SIGKILL with >64 KiB unconsumed input rejects cleanly with ETIMEDOUT & no uncaught EPIPE
      let timeoutErr: (Error & { code?: string | number | null; killed?: boolean }) | null = null
      try {
        await defaultExecRunner('python3', ['-c', 'import time; time.sleep(30)'], {
          timeout: 1000,
          maxBuffer: 1024 * 1024,
          input: largePayload
        })
      } catch (err) {
        timeoutErr = err as Error & { code?: string | number | null; killed?: boolean }
      }
      assert.ok(timeoutErr)
      assert.equal(timeoutErr?.killed, true)
      assert.equal(timeoutErr?.code, 'ETIMEDOUT')

      await new Promise((r) => setTimeout(r, 30))
      assert.equal(uncaught.length, 0)
    } finally {
      process.removeListener('uncaughtException', onUncaught)
    }
  })
})

describe('v1.0.0 dual-shard caching, <180 KiB payload budgets & kaggle.experimentsSnapshot RPC', () => {
  test('enforces strict <180 KiB (<=156 KiB) budget on Tab 2 experiments shard while preserving running/pending rows & native rank_min', () => {
    const rawExps = Array.from({ length: 180 }, (_, i) => ({
      id: `exp-${i}`,
      run_id: `run-${i}`,
      competition: i % 2 === 0 ? 'novartis-breastcancer' : 'santa-2026',
      competition_title: i % 2 === 0 ? 'Novartis Breast Cancer' : 'Santa 2026',
      title: `Long experiment title ${i} ${'x'.repeat(80)}`,
      status: i === 0 ? 'running' : 'submitted',
      cv_score: 0.7 + i * 0.0001,
      cv_scheme: '1000/1000 exact',
      public_score: 0.71,
      account: 'ghjhit',
      account_role: 'main',
      timestamp: `2026-12-21T10:${String(i % 60).padStart(2, '0')}:00Z`,
      method_summary: `Detailed strategy summary ${'y'.repeat(160)}`,
      details: { description: 'd'.repeat(200), notes: 'n'.repeat(200) },
      zh_summary: { headline: `第 ${i} 轮实验`, takeaway: '摘要'.repeat(60), strategy_summary: '策略'.repeat(60) }
    }))
    const rawPayload = {
      generated_at: '2026-12-21T12:00:00Z',
      live_docker_containers: [{ container_name: 'rsi-santa-r1', competition: 'santa-2026', status: 'Up 5m' }],
      competitions: [
        {
          slug: 'novartis-breastcancer',
          title: 'Novartis Breast Cancer',
          direction: 'maximize',
          prize: '$50,000',
          prize_usd: 50000,
          awards_medals: true,
          main_best_score: 0.71,
          main_best_public_rank: 692,
          main_best_public_rank_min: 7,
          main_best_public_percent_min: 0.2812,
          count: 90
        }
      ],
      experiments: rawExps,
      accounts: ['ghjhit']
    }

    const budgeted = normalizeRsiExperimentsPayload(
      rawPayload,
      { collectedAt: 1000, lastAttemptAt: 1000, durationMs: 50, connectedVia: 'gpu3_ali', attemptedTargets: ['gpu3_ali'] },
      48 * 1024
    )
    const bytes = Buffer.byteLength(JSON.stringify(budgeted), 'utf8')
    assert.ok(bytes <= 48 * 1024, `expected <= 48 KiB, got ${bytes}`)
    assert.ok(bytes < 180 * 1024)
    assert.equal(budgeted.liveDockerContainers.length, 1)
    assert.equal(budgeted.competitions[0].main_best_public_rank_min, 7)
    assert.equal(budgeted.competitions[0].prize_usd, 50000)
    assert.ok(budgeted.experiments.some((e) => e.id === 'exp-0'), 'priority running row must be preserved')
    assert.equal(MAX_EXPERIMENTS_SNAPSHOT_BYTES < 180 * 1024, true)
  })

  test('persists experiments-v1.json independently and serves kaggle.experimentsSnapshot without bloating kaggle.snapshot', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-v1-dual-'))
    try {
      const resultsCachePath = join(tmpDir, 'results-v1.json')
      const expCachePath = join(tmpDir, 'experiments-v1.json')
      const filterCachePath = join(tmpDir, 'ui-filters.json')

      const sampleExpSnap = enforceExperimentsPayloadBudget(
        normalizeRsiExperimentsPayload(
          {
            generated_at: '2026-12-21T12:00:00Z',
            live_docker_containers: [],
            competitions: [
              {
                slug: 'novartis-breastcancer',
                title: 'Novartis Breast Cancer',
                direction: 'maximize',
                prize: '$50,000',
                prize_usd: 50000,
                main_best_public_rank: 692,
                main_best_public_rank_min: 7,
                count: 1
              }
            ],
            experiments: [
              { id: 'exp-nv-1', competition: 'novartis-breastcancer', title: 'Cox blend', status: 'submitted', cv_score: 0.651, public_score: 0.71, account: 'ghjhit', account_role: 'main' }
            ],
            accounts: ['ghjhit']
          },
          { collectedAt: 1700000000000, lastAttemptAt: 1700000000000, durationMs: 42, connectedVia: 'gpu3_ali', attemptedTargets: ['gpu3_ali'] }
        )
      )
      assert.equal(savePersistedExperimentsSnapshot(sampleExpSnap, expCachePath), true)
      const reloaded = loadPersistedExperimentsSnapshot(expCachePath)
      assert.ok(reloaded)
      assert.equal(reloaded?.experiments[0].id, 'exp-nv-1')
      assert.equal(existsSync(expCachePath), true)

      const runner: CommandExecFn = async () => ({
        stdout: JSON.stringify({
          generated_at: '2026-12-21T12:05:00Z',
          live_docker_containers: [],
          competitions: [
            { slug: 'novartis-breastcancer', title: 'Novartis Breast Cancer', direction: 'maximize', main_best_public_rank_min: 7, count: 1 }
          ],
          experiments: [
            { id: 'exp-nv-fresh', competition: 'novartis-breastcancer', title: 'Fresh run', status: 'submitted', cv_score: 0.66, public_score: 0.71, account: 'ghjhit', account_role: 'main' }
          ],
          accounts: ['ghjhit']
        }),
        stderr: ''
      })

      const host = mockHost({
        capabilities: [{ kind: 'settings:own' }],
        settings: { sshHosts: 'gpu3_ali' }
      })
      const worker = await mountWorker(
        {
          default: (orca) =>
            activateWithDeps(orca, {
              runner,
              now: () => 1700000001000,
              disableBackgroundPolling: true,
              filterCachePath,
              snapshotCachePath: resultsCachePath,
              experimentsCachePath: expCachePath
            })
        },
        { host }
      )
      try {
        const cachedResp = (await worker.request('kaggle.experimentsSnapshot', { force: false })) as {
          experiments: Array<{ id: string }>
        }
        assert.equal(cachedResp.experiments[0].id, 'exp-nv-1')

        const freshResp = (await worker.request('kaggle.experimentsSnapshot', { force: true })) as {
          ok: boolean
          experiments: Array<{ id: string }>
          budget: { bytes: number }
        }
        assert.equal(freshResp.ok, true)
        assert.equal(freshResp.experiments[0].id, 'exp-nv-fresh')
        assert.ok(freshResp.budget.bytes < 180 * 1024)
        assert.ok(worker.posts.some((p) => p.event === 'kaggle.experimentsUpdated'))
      } finally {
        await worker.deactivate()
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Codex P1 #1 & P2 #9: fail-closed IPC budget bounds oversized Docker metadata and preserves truncation counts across reloads', () => {
    const bloatedPayload = {
      generated_at: '2026-12-21T12:00:00Z',
      live_docker_containers: [
        { container_name: 'rsi-giant', competition: 'santa-2026', status: 'Up 1m', round: 'R'.repeat(220_000) }
      ],
      competitions: Array.from({ length: 10 }, (_, i) => ({
        slug: `comp-${i}`,
        title: `Comp ${i}`,
        direction: 'maximize',
        count: 5
      })),
      experiments: Array.from({ length: 30 }, (_, i) => ({
        id: `exp-${i}`,
        competition: 'comp-0',
        title: `Exp ${i} ${'z'.repeat(120)}`,
        status: 'submitted',
        cv_score: 0.8
      })),
      accounts: ['ghjhit']
    }
    const first = normalizeRsiExperimentsPayload(
      bloatedPayload,
      { collectedAt: 1000, lastAttemptAt: 1000, durationMs: 20, connectedVia: 'gpu3_ali', attemptedTargets: ['gpu3_ali'] },
      6 * 1024
    )
    const firstBytes = Buffer.byteLength(JSON.stringify(first), 'utf8')
    assert.ok(firstBytes <= 6 * 1024, `expected fail-closed <= 6 KiB, got ${firstBytes}`)
    assert.equal(first.budget.truncated, true)
    assert.equal(first.budget.totalCount, 30)

    // Reapplying budget (as on disk reload) MUST preserve truncated=true and original totalCount=30
    const reloaded = enforceExperimentsPayloadBudget(first, MAX_EXPERIMENTS_SNAPSHOT_BYTES)
    assert.equal(reloaded.budget.truncated, true)
    assert.equal(reloaded.budget.totalCount, 30)
  })

  test('v1.0.1 canonicalizes mixed competition aliases across experiments & live Docker containers in experiments shard', async () => {
    const { isLiveRunningExperiment, filterExperiments, DEFAULT_EXPERIMENT_FILTERS } = await import('./scoring')

    const snap = normalizeRsiExperimentsPayload(
      {
        generated_at: '2026-12-22T12:40:00Z',
        competitions: [
          {
            slug: 'novartis-breastcancer',
            title: 'Novartis - Breast Cancer Progression Prediction',
            direction: 'maximize',
            competition_status: 'active',
            is_expired: false,
            awards_medals: true,
            count: 2
          }
        ],
        experiments: [
          {
            id: 'exp-nv-alias-1',
            run_id: 'nv-cox-r1',
            competition: 'breastcancer',
            title: 'Breast Cancer Cox baseline',
            status: 'running',
            account: 'ghjhit',
            account_role: 'main',
            timestamp: '2026-12-22T12:35:00Z'
          },
          {
            id: 'exp-nv-alias-2',
            run_id: 'nv-lgb-r2',
            competition: 'Novartis Breast Cancer',
            title: 'Novartis LGBM blend',
            status: 'submitted',
            cv_score: 0.651,
            public_score: 0.71,
            account: 'ghjhit',
            account_role: 'main',
            timestamp: '2026-12-22T12:30:00Z'
          }
        ],
        live_docker_containers: [
          {
            container_name: 'rsi-novartis-nv-cox-r1',
            competition: 'novartis',
            status: 'Up 12 minutes'
          },
          {
            container_name: 'breast-cancer-rsi-nv-lgb-r2',
            status: 'Up 3 minutes'
          }
        ]
      },
      {
        collectedAt: 1700000000000,
        lastAttemptAt: 1700000000000,
        durationMs: 42,
        connectedVia: 'gpu3_ali',
        attemptedTargets: ['gpu3_ali']
      }
    )

    assert.equal(snap.experiments.length, 2)
    assert.equal(snap.experiments[0].competition, 'novartis-breastcancer')
    assert.equal(snap.experiments[1].competition, 'novartis-breastcancer')
    assert.equal(snap.liveDockerContainers.length, 2)
    assert.equal(snap.liveDockerContainers[0].competition, 'novartis-breastcancer')
    assert.equal(snap.liveDockerContainers[1].competition, 'novartis-breastcancer')

    // Live-running detection matches canonicalized experiment & Docker records
    assert.equal(
      isLiveRunningExperiment(snap.experiments[0], snap.liveDockerContainers, snap.liveDockerAvailable),
      true
    )

    // Filtering by canonical competition slug returns both alias-ingested experiments
    const compMap = new Map(snap.competitions.map((c) => [c.slug, c]))
    const filtered = filterExperiments(
      snap.experiments,
      { ...DEFAULT_EXPERIMENT_FILTERS, competition: 'novartis-breastcancer', hideEmpty: true },
      compMap,
      snap.liveDockerContainers,
      snap.liveDockerAvailable
    )
    assert.equal(filtered.visible.length, 2)
  })
})

describe('v1.1.0 Option 3: resolveExperimentRuntimeMeta, budget preservation & ui-filters expGroupBy migration', () => {
  test('prefers structured upstream fields and computes deterministic docker_short tags', async () => {
    const {
      formatDockerShortTag,
      resolveExperimentRuntimeMeta,
      sanitizeCodeSha
    } = await import('./experiments-probe')

    // Deterministic docker_short rules
    assert.equal(formatDockerShortTag('rsi-auto:v10.0.0-py313-pi110'), 'v10.0-pi110')
    assert.equal(formatDockerShortTag('rsi-auto:v10.0.2-py313-pi112'), 'v10.0.2-pi112')
    assert.equal(formatDockerShortTag('rsi-auto:v7-llm-nlp-vision-pi-v9.5.2'), 'v9.5.2')
    assert.equal(formatDockerShortTag('rsi-auto:v7-llm-nlp-vision-v9.2.0'), 'v9.2.0')
    assert.equal(formatDockerShortTag('rsi-auto:v7-llm-nlp-vision-v8.6.5'), 'v8.6.5')
    assert.equal(formatDockerShortTag('ghcr.io/aprilvkuo/custom-worker:cuda12.4-v2'), 'cuda12.4-v2')
    assert.equal(formatDockerShortTag('nvcr.io/nvidia/pytorch:latest'), 'pytorch:latest')
    assert.equal(formatDockerShortTag(null), null)

    // Structured upstream fields win over fallback hints
    const meta = resolveExperimentRuntimeMeta({
      run_id: 'rogii-rsi-v865-old-20261210',
      strategy_version: 'v10·simple',
      engine: 'simple',
      docker_image: 'rsi-auto:v10.0.0-py313-pi110',
      code_sha: 'D7BA870123456789012345678901234567890abc',
      details: {
        hardware: 'gpu:0 (rsi-auto:v7-llm-nlp-vision-v8.6.5)',
        commit_id: '1111111'
      },
      method_summary: 'image=rsi-auto:v7-llm-nlp-vision-v8.6.5'
    })
    assert.equal(meta.strategy_version, 'v10·simple')
    assert.equal(meta.engine, 'simple')
    assert.equal(meta.docker_image, 'rsi-auto:v10.0.0-py313-pi110')
    assert.equal(meta.docker_short, 'v10.0-pi110')
    assert.equal(meta.code_sha, 'd7ba870')

    // code_sha strictly accepts 7-12 hex or 40 hex (truncated to 7), rejects 64-char sha256 & artifact hashes
    assert.equal(sanitizeCodeSha('e01e30a'), 'e01e30a')
    assert.equal(sanitizeCodeSha('@b17422ff7127'), 'b17422ff7127')
    assert.equal(sanitizeCodeSha('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'), 'a1b2c3d')
    assert.equal(
      sanitizeCodeSha('fb20ecd2147fccee74e2b79def1fd2d06ea233bcc7279a3fc98e16c114020f65'),
      null
    )
    assert.equal(sanitizeCodeSha('e014_sha256_2c4b1b8edaa62f15'), null)
    assert.equal(sanitizeCodeSha('e013_cand_sha256_a25f6209ee9c'), null)
    assert.equal(sanitizeCodeSha('r5:635023a0a80ffac4'), null)
    assert.equal(sanitizeCodeSha('r2'), null)
  })

  test('falls back accurately on legacy records, prefers complete method_summary over truncated hardware, and never fabricates missing images', async () => {
    const { normalizeRsiExperimentsPayload, resolveExperimentRuntimeMeta } = await import(
      './experiments-probe'
    )

    // 1. Hardware complete image wins
    const mHw = resolveExperimentRuntimeMeta({
      run_id: 'rogii-rsi-v865-phanthy-flash-a-20261210',
      details: { hardware: 'gpu:3 (rsi-auto:v7-llm-nlp-vision-v8.6.5)' },
      method_summary: 'round=3 · image=rsi-auto:v7-llm-nlp-vision-v8.6.4'
    })
    assert.equal(mHw.docker_image, 'rsi-auto:v7-llm-nlp-vision-v8.6.5')
    assert.equal(mHw.docker_short, 'v8.6.5')
    assert.equal(mHw.strategy_version, 'v8.6')

    // 2. Compact-truncated hardware yields to complete method_summary image=...
    const mTrunc = resolveExperimentRuntimeMeta({
      run_id: 'rogii-rsi-v865-phanthy-flash-c-20261210',
      details: { hardware: 'gpu:0 (rsi-auto:v7-llm-nlp-visi…' },
      method_summary: 'round=3, stage=Stage 4 · image=rsi-auto:v7-llm-nlp-vision-v8.6.5'
    })
    assert.equal(mTrunc.docker_image, 'rsi-auto:v7-llm-nlp-vision-v8.6.5')
    assert.equal(mTrunc.docker_short, 'v8.6.5')

    // 3. Matching liveDockerContainers supplies image when hardware & summary lack it
    const snap = normalizeRsiExperimentsPayload(
      {
        generated_at: '2026-12-23T00:10:00Z',
        live_docker_containers: [
          {
            container_name: 'novartis-simple-item566-live',
            competition: 'novartis-breastcancer',
            status: 'Up 12m',
            image: 'rsi-auto:v10.0.0-py313-pi110'
          }
        ],
        competitions: [
          { slug: 'novartis-breastcancer', title: 'Novartis', direction: 'maximize', count: 3 }
        ],
        experiments: [
          {
            id: 'e-live',
            run_id: 'novartis-simple-item566-live',
            competition: 'novartis-breastcancer',
            title: 'Live e007',
            status: 'running',
            cv_score: 0.675,
            details: { commit_id: 'd7ba870' }
          },
          {
            id: 'e-old-no-img',
            run_id: 'novartis-simple-item487-cpu-codex-20261220',
            competition: 'novartis-breastcancer',
            title: 'Historical simple run without docker',
            status: 'complete',
            cv_score: 0.6511,
            details: { commit_id: 'e013_cand_sha256_a25f6209ee9c' }
          },
          {
            id: 'e-unlabeled',
            run_id: 'ntl-w4-item465-fa2b200-codex-20261222',
            competition: 'novartis-breastcancer',
            title: 'Unrecognized version pattern',
            status: 'complete',
            cv_score: 0.61,
            details: {
              commit_id: 'fb20ecd2147fccee74e2b79def1fd2d06ea233bcc7279a3fc98e16c114020f65'
            }
          }
        ]
      },
      {
        collectedAt: 1000,
        lastAttemptAt: 1000,
        durationMs: 10,
        connectedVia: 'gpu3_ali',
        attemptedTargets: ['gpu3_ali']
      }
    )

    const liveExp = snap.experiments.find((e) => e.id === 'e-live')!
    assert.equal(liveExp.strategy_version, 'v10·simple')
    assert.equal(liveExp.docker_image, 'rsi-auto:v10.0.0-py313-pi110')
    assert.equal(liveExp.docker_short, 'v10.0-pi110')
    assert.equal(liveExp.code_sha, 'd7ba870')

    const noImgExp = snap.experiments.find((e) => e.id === 'e-old-no-img')!
    assert.equal(noImgExp.strategy_version, 'v10·simple')
    assert.equal(noImgExp.docker_image, undefined)
    assert.equal(noImgExp.docker_short, undefined)
    assert.equal(noImgExp.code_sha, undefined)

    const unlabeledExp = snap.experiments.find((e) => e.id === 'e-unlabeled')!
    assert.equal(unlabeledExp.strategy_version, undefined)
    assert.equal(unlabeledExp.docker_image, undefined)
    assert.equal(unlabeledExp.code_sha, undefined)

    // Conservative strategy version family matrix
    assert.equal(
      resolveExperimentRuntimeMeta({ run_id: 'siclink-v10-92b4467-item449-armA-classic-20261219' })
        .strategy_version,
      'v10·classic'
    )
    assert.equal(
      resolveExperimentRuntimeMeta({ run_id: 'rogii-v952-item372-w4c-flagship-20261217' })
        .strategy_version,
      'v9.5'
    )
    assert.equal(
      resolveExperimentRuntimeMeta({ run_id: 'dal-v942-item373-w7b-20261216' }).strategy_version,
      'v9.4'
    )
    assert.equal(
      resolveExperimentRuntimeMeta({ run_id: 'rogii-v920-item372-nvme-w1b-20261216' })
        .strategy_version,
      'v9.2'
    )
    assert.equal(
      resolveExperimentRuntimeMeta({ run_id: 'enveda-v900-w5-arm3-20261214' }).strategy_version,
      'v9.0'
    )
    assert.equal(
      resolveExperimentRuntimeMeta({ run_id: 'gga-ghjhit-opensota-0429-v2-20261221' })
        .strategy_version,
      'baseline'
    )
  })

  test('preserves strategy_version, docker_image/docker_short & code_sha across payload budget trimming (< 160 KiB)', async () => {
    const {
      MAX_EXPERIMENTS_SNAPSHOT_BYTES,
      measureExperimentsSnapshotBytes,
      normalizeRsiExperimentsPayload
    } = await import('./experiments-probe')

    const bigExps = Array.from({ length: 150 }, (_, idx) => ({
      id: `exp-${idx}`,
      run_id: `rogii-v10-item372-simple-${idx}`,
      competition: `comp-${idx % 10}`,
      title: `Experiment #${idx} full resolution blend`,
      status: idx === 0 ? 'running' : 'complete',
      strategy_version: idx % 2 === 0 ? 'v10·simple' : 'v10·classic',
      engine: idx % 2 === 0 ? 'simple' : 'classic',
      docker_image: 'rsi-auto:v10.0.0-py313-pi110',
      code_sha: 'd7ba870',
      cv_score: 0.8 + (idx % 50) * 0.001,
      public_score: 0.79 + (idx % 50) * 0.001,
      method_summary: 'Verbose method summary '.repeat(12),
      optimization_tags: ['tag1', 'tag2', 'tag3', 'tag4', 'tag5', 'tag6'],
      details: {
        description: 'Long English description '.repeat(12),
        notes: 'Long notes '.repeat(12),
        hypothesis: 'Hypothesis '.repeat(10)
      },
      zh_summary: {
        headline: `中文实验摘要 #${idx}`,
        takeaway: '详细收益拆解与验证结论 '.repeat(8),
        strategy_summary: '策略说明 '.repeat(12),
        key_changes: ['改动一', '改动二', '改动三', '改动四']
      },
      timestamp: `2026-12-22T${String(idx % 24).padStart(2, '0')}:00:00Z`
    }))

    const snap = normalizeRsiExperimentsPayload(
      {
        generated_at: '2026-12-23T00:00:00Z',
        live_docker_containers: [],
        competitions: Array.from({ length: 10 }, (_, i) => ({
          slug: `comp-${i}`,
          title: `Competition ${i}`,
          direction: 'maximize',
          count: 15
        })),
        experiments: bigExps
      },
      {
        collectedAt: 1000,
        lastAttemptAt: 1000,
        durationMs: 20,
        connectedVia: 'gpu3_ali',
        attemptedTargets: ['gpu3_ali']
      }
    )

    const bytes = measureExperimentsSnapshotBytes(snap)
    assert.ok(bytes <= MAX_EXPERIMENTS_SNAPSHOT_BYTES)
    assert.ok(bytes < 160 * 1024)
    assert.ok(snap.experiments.length > 0)
    for (const exp of snap.experiments) {
      assert.ok(exp.strategy_version === 'v10·simple' || exp.strategy_version === 'v10·classic')
      assert.equal(exp.docker_image, 'rsi-auto:v10.0.0-py313-pi110')
      assert.equal(exp.docker_short, 'v10.0-pi110')
      assert.equal(exp.code_sha, 'd7ba870')
    }
  })

  test('persists expGroupBy in ui-filters.json, migrates legacy files without expGroupBy, and preserves expGroupBy on partial Tab 1 updates', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'krb-exp-groupby-'))
    try {
      const filterCachePath = join(tmpDir, 'ui-filters.json')
      // Legacy ui-filters.json written by v1.0.1 without expGroupBy
      writeFileSync(
        filterCachePath,
        JSON.stringify({
          accountId: null,
          groupId: 'grp-4pd',
          officialMedal: 'yes',
          hasLeaderboard: 'all',
          phase: 'active',
          boardMode: 'auto',
          onlyRunning: false,
          search: ''
        }),
        'utf8'
      )
      const migrated = loadPersistedUiFilters(filterCachePath)
      assert.equal(migrated.groupId, 'grp-4pd')
      assert.equal(migrated.expGroupBy, 'cv')

      const host = mockHost({
        settings: { sshHosts: 'gpu3_ali', refreshIntervalSec: 0, statusBarMode: 'summary' }
      })
      let cleanup: (() => void) | undefined
      const worker = await mountWorker(
        {
          default: (api) => {
            cleanup = activateWithDeps(api, {
              disableBackgroundPolling: true,
              filterCachePath,
              snapshotCachePath: join(tmpDir, 'results-v1.json'),
              experimentsCachePath: join(tmpDir, 'experiments-v1.json'),
              runner: async () => ({ stdout: '{}', stderr: '' })
            })
          },
          deactivate: () => cleanup?.()
        },
        { host }
      )
      try {
        // Switch Tab 2 groupBy to 'version'
        const res1 = await worker.request('kaggle.setFilters', {
          groupId: 'grp-4pd',
          expGroupBy: 'version'
        })
        assert.equal(res1.filters.expGroupBy, 'version')
        assert.equal(loadPersistedUiFilters(filterCachePath).expGroupBy, 'version')

        // Tab 1 update omitting expGroupBy must NOT clobber persisted 'version'
        const res2 = await worker.request('kaggle.setFilters', {
          groupId: 'all',
          phase: 'active'
        })
        assert.equal(res2.filters.expGroupBy, 'version')
        assert.equal(loadPersistedUiFilters(filterCachePath).expGroupBy, 'version')
      } finally {
        await worker.deactivate()
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('v1.1.0 Codex blind-review regressions (P2 #6, #7, #8, #10)', () => {
  test('P2 #6/#7/#8: structured engine wins over contradictory run_id, hardware ignores CUDA:12.4 and finds later image, live containers match exact first and reject sibling mismatch', async () => {
    const { resolveExperimentRuntimeMeta } = await import('./experiments-probe')

    // P2 #6: structured engine='classic' beats contradictory run_id='job-v10-simple'
    const mEng = resolveExperimentRuntimeMeta({
      engine: 'classic',
      run_id: 'job-v10-simple'
    })
    assert.equal(mEng.engine, 'classic')
    assert.equal(mEng.strategy_version, 'v10·classic')

    // P2 #7: hardware descriptor CUDA:12.4 rejected so method_summary image wins
    const mCuda = resolveExperimentRuntimeMeta({
      run_id: 'rogii-v952-run',
      details: { hardware: 'A100 (CUDA:12.4)' },
      method_summary: 'image=rsi-auto:v7-llm-nlp-vision-pi-v9.5.2'
    })
    assert.equal(mCuda.docker_image, 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2')
    assert.equal(mCuda.docker_short, 'v9.5.2')

    // P2 #7: iterates past (80GB) to find second parenthesized image
    const mMultiParen = resolveExperimentRuntimeMeta({
      run_id: 'rogii-v952-run',
      details: { hardware: 'A100 (80GB) (rsi-auto:v7-llm-nlp-vision-pi-v9.5.2)' }
    })
    assert.equal(mMultiParen.docker_image, 'rsi-auto:v7-llm-nlp-vision-pi-v9.5.2')

    // P2 #8: exact container match beats earlier sibling prefix (run-1-retry), and sibling alone never matches
    const mExact = resolveExperimentRuntimeMeta(
      { run_id: 'run-1', competition: 'rogii' },
      [
        { container_name: 'run-1-retry', competition: 'rogii', image: 'rsi-auto:v9.2.0' },
        { container_name: 'run-1', competition: 'rogii', image: 'rsi-auto:v10.0.0-py313-pi110' }
      ],
      'rogii'
    )
    assert.equal(mExact.docker_image, 'rsi-auto:v10.0.0-py313-pi110')

    const mSiblingOnly = resolveExperimentRuntimeMeta(
      { run_id: 'run-1', competition: 'rogii' },
      [{ container_name: 'run-1-retry', competition: 'rogii', image: 'rsi-auto:v9.2.0' }],
      'rogii'
    )
    assert.equal(mSiblingOnly.docker_image, null)
  })

  test('P2 #10: Stage 5 retries priority binary search after slimming competition metadata instead of discarding all experiments', async () => {
    const { measureExperimentsSnapshotBytes, normalizeRsiExperimentsPayload } = await import(
      './experiments-probe'
    )
    // Heavy competition metadata pushes Stage 4 to 0 rows under tight budget, but slimming comps makes room for experiments!
    const heavyComps = Array.from({ length: 18 }, (_, i) => ({
      slug: `comp-${i}`,
      title: `Competition ${i}`,
      direction: 'maximize',
      count: 2,
      zh_summary: {
        overview: '长赛题中文综述文本'.repeat(12),
        key_routes: ['路线一较长说明', '路线二较长说明', '路线三较长说明', '路线四较长说明'],
        next_focus: '下一步重点方向说明'.repeat(6)
      },
      account_bests: Array.from({ length: 6 }, (__, j) => ({
        account: `acct-${j}`,
        account_role: j === 0 ? 'main' : 'test',
        best_public_score: 0.8 + j * 0.01,
        best_cv_score: 0.81 + j * 0.01
      }))
    }))
    const exps = Array.from({ length: 12 }, (_, idx) => ({
      id: `e-${idx}`,
      competition: `comp-${idx % 4}`,
      title: `Run ${idx}`,
      status: idx === 0 ? 'running' : 'complete',
      strategy_version: 'v10·simple',
      docker_image: 'rsi-auto:v10.0.0-py313-pi110',
      code_sha: 'd7ba870',
      cv_score: 0.9 - idx * 0.01,
      timestamp: `2026-12-22T${String(10 + idx).padStart(2, '0')}:00:00Z`
    }))

    // Tight 12 KiB budget: full competitions alone exceed 12 KiB, slimmed competitions are ~2.5 KiB -> Stage 5 must retain priority experiments!
    const tightLimit = 12 * 1024
    const snap = normalizeRsiExperimentsPayload(
      {
        generated_at: '2026-12-23T00:00:00Z',
        live_docker_containers: [],
        competitions: heavyComps,
        experiments: exps
      },
      {
        collectedAt: 1000,
        lastAttemptAt: 1000,
        durationMs: 10,
        connectedVia: 'gpu3_ali',
        attemptedTargets: ['gpu3_ali']
      },
      tightLimit
    )

    const bytes = measureExperimentsSnapshotBytes(snap)
    assert.ok(bytes <= tightLimit)
    assert.ok(snap.experiments.length > 0, 'Stage 5 should retain experiments after slimming competition metadata')
    assert.equal(snap.experiments[0].strategy_version, 'v10·simple')
    assert.equal(snap.experiments[0].docker_short, 'v10.0-pi110')
    assert.equal(snap.experiments[0].code_sha, 'd7ba870')
  })
})


describe('v1.2.0 Stage 2: campaign_v1 fidelity, sources/docker pass-through & >270 KiB budget protection', () => {
  const makeCampaignExp = (overrides: Record<string, unknown> = {}) => ({
    id: 'run:santa-bt2',
    timestamp: '2026-12-30T09:24:24Z',
    competition: 'santa-2026',
    competition_slug: 'santa-2026',
    competition_title: 'Santa 2026 - The Elf Calculator',
    metric: 'Santa 2026 Metric',
    direction: 'minimize',
    account: null,
    account_role: 'unknown',
    source_type: 'pure_rsi_container',
    run_id: 'santa-bt2',
    title: 'santa-bt2',
    status: 'running',
    engine: 'campaign_v1',
    strategy_version: 'v10.1·campaign_v1',
    docker_image: 'rsi-auto:v10.1.0-py313-pi110',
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
    started_at: '2026-12-30T07:47:22Z',
    updated_at: '2026-12-30T09:24:24Z',
    uptime_s: 5831.2,
    remaining_s: 15768.8,
    health: 'yellow',
    alerts: ['tls_econnreset=7'],
    campaign_tree: {
      session_id: 'sess_0d1a08c44d9b',
      leg_started_at: '2026-12-30T07:47:22Z',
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
          { id: 'summit', state: 'ok', turns: 18, score: 120989.0 }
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
    },
    ...overrides
  })

  test('passes through Stage 1 sources, extended live_docker_containers, and complete campaign_v1 fields', () => {
    const rawPayload = {
      generated_at: '2026-12-30T09:24:25Z',
      sources: {
        docker_probe_available: true,
        docker_inventory_complete: true,
        campaign_v1_scanned: 11,
        truncated_by_byte_budget: false
      },
      live_docker_containers: [
        {
          container_name: 'rsi-camp-santa-bt2-08c44d9b-r0',
          image: 'rsi-auto:v10.1.0-py313-pi110',
          status: 'running',
          competition: 'santa-2026',
          run_id: 'santa-bt2',
          engine: 'campaign_v1',
          snapshot_sha: '37dc46d',
          gpu_slot: 'local:1',
          gpu_uuid: 'GPU-1291c91a-ef39-63e8-04c6-9f28c06ff3e3',
          gpu_label: 'gpu3:1',
          started_at: '2026-12-30T07:47:22Z'
        }
      ],
      competitions: [
        { slug: 'santa-2026', title: 'Santa 2026', direction: 'minimize', count: 2 }
      ],
      experiments: [makeCampaignExp()]
    }

    const snap = normalizeRsiExperimentsPayload(rawPayload, {
      collectedAt: 1700000000000,
      lastAttemptAt: 1700000000000,
      durationMs: 42,
      connectedVia: 'gpu3_ali',
      attemptedTargets: ['gpu3_ali']
    })

    assert.equal(snap.liveDockerAvailable, true)
    assert.deepEqual(snap.sources, {
      docker_probe_available: true,
      docker_inventory_complete: true,
      campaign_v1_scanned: 11,
      truncated_by_byte_budget: false
    })
    assert.equal(snap.liveDockerContainers.length, 1)
    assert.equal(snap.liveDockerContainers[0].engine, 'campaign_v1')
    assert.equal(snap.liveDockerContainers[0].snapshot_sha, '37dc46d')
    assert.equal(snap.liveDockerContainers[0].gpu_slot, 'local:1')
    assert.equal(snap.liveDockerContainers[0].gpu_uuid, 'GPU-1291c91a-ef39-63e8-04c6-9f28c06ff3e3')
    assert.equal(snap.liveDockerContainers[0].gpu_label, 'gpu3:1')

    const exp = snap.experiments[0]
    assert.equal(isRunningCampaignV1(exp), true)
    assert.equal(exp.competition_slug, 'santa-2026')
    assert.equal(exp.best_score, 120989.0)
    assert.equal(exp.baseline_score, 120990.0)
    assert.equal(exp.best_checkpoint_id, 'ckpt_03319772c93c')
    assert.equal(exp.n_evals, 4)
    assert.equal(exp.n_promoted, 1)
    assert.equal(exp.uptime_s, 5831.2)
    assert.equal(exp.remaining_s, 15768.8)
    assert.equal(exp.snapshot_sha, '37dc46d')
    assert.equal(exp.gpu_label, 'gpu3:1')
    assert.equal(exp.health, 'yellow')
    assert.deepEqual(exp.alerts, ['tls_econnreset=7'])
    assert.equal(exp.campaign_tree?.orchestrator_display, 'gpt-6.3-astra (max)')
    assert.equal(exp.campaign_tree?.flagship?.branches?.length, 2)
    assert.equal(exp.campaign_tree?.free?.branches?.length, 3)
    assert.equal(exp.campaign_tree?.legacy_branches_filtered, 4)
    assert.equal(exp.campaign_tree?.recent_evals?.length, 3)
    assert.equal(exp.campaign_tokens?.leg_free_share_pct, 41.5)
    assert.equal(exp.campaign_tokens?.accounting_incomplete, false)
    assert.equal(exp.campaign_tokens?.source, 'pi_sessions')
  })

  test('under >270 KiB byte pressure, slims historical campaign_v1 first and NEVER drops or strips running campaign_v1', () => {
    const runningSanta = makeCampaignExp({
      id: 'run:santa-bt2',
      run_id: 'santa-bt2',
      competition: 'santa-2026',
      competition_slug: 'santa-2026',
      status: 'running',
      gpu_label: 'gpu3:1'
    })
    const runningNtl = makeCampaignExp({
      id: 'run:ntl-bt4',
      run_id: 'ntl-bt4',
      competition: 'name-that-llm',
      competition_slug: 'name-that-llm',
      direction: 'maximize',
      status: 'running',
      best_score: 0.5817408,
      baseline_score: 0.27430198,
      gpu_label: 'gpu3:0',
      alerts: ['tls_econnreset=4']
    })

    // 12 verbose historical (non-running) campaign_v1 runs + 140 verbose legacy runs (> 280 KiB raw)
    const histCampaigns = Array.from({ length: 12 }, (_, idx) =>
      makeCampaignExp({
        id: `run:hist-camp-${idx}`,
        run_id: `hist-camp-${idx}`,
        status: 'local',
        timestamp: `2026-12-28T0${idx % 9}:00:00Z`,
        campaign_tree: {
          ...runningSanta.campaign_tree,
          flagship: {
            running: 0,
            ok: 5,
            fail: 1,
            pruned: 2,
            max_turns: 0,
            total: 8,
            branches: Array.from({ length: 14 }, (__, b) => ({
              id: `hist-flag-branch-${idx}-${b}-longname`,
              state: 'ok',
              turns: 45 + b,
              score: 0.5 + b * 0.001
            }))
          },
          free: {
            running: 0,
            ok: 3,
            fail: 2,
            pruned: 6,
            max_turns: 1,
            total: 12,
            branches: Array.from({ length: 18 }, (__, b) => ({
              id: `hist-free-branch-${idx}-${b}-longname`,
              state: 'pruned',
              turns: 30 + b,
              score: null
            }))
          },
          recent_evals: Array.from({ length: 20 }, (__, e) => ({
            eval_id: `eval_hist_${idx}_${e}_abcdef1234`,
            score: 0.4 + e * 0.01,
            status: 'SCORED',
            ts: `2026-12-28T01:${String(e).padStart(2, '0')}:00Z`
          }))
        }
      })
    )

    const legacyRuns = Array.from({ length: 140 }, (_, idx) => ({
      id: `legacy:${idx}`,
      competition: idx % 2 === 0 ? 'santa-2026' : 'name-that-llm',
      title: `Legacy experiment #${idx} with verbose metadata payload`,
      status: 'complete',
      engine: 'simple',
      strategy_version: 'v10·simple',
      docker_image: 'rsi-auto:v10.0.0-py313-pi110',
      cv_score: 0.5 + idx * 0.0001,
      timestamp: `2026-12-20T${String(idx % 24).padStart(2, '0')}:00:00Z`,
      method_summary: 'x'.repeat(160),
      optimization_tags: ['tag1', 'tag2', 'tag3', 'tag4', 'tag5'],
      details: {
        description: 'd'.repeat(200),
        notes: 'n'.repeat(200),
        hypothesis: 'h'.repeat(160)
      },
      zh_summary: {
        headline: '这是一条非常长的中文实验摘要标题用于触发字节预算裁剪保护机制验证',
        takeaway: 'k'.repeat(180),
        strategy_summary: 's'.repeat(160)
      }
    }))

    const rawPayload = {
      generated_at: '2026-12-30T09:24:25Z',
      sources: {
        docker_probe_available: true,
        docker_inventory_complete: true,
        campaign_v1_scanned: 14,
        truncated_by_byte_budget: false
      },
      live_docker_containers: [
        {
          container_name: 'rsi-camp-santa-bt2-08c44d9b-r0',
          competition: 'santa-2026',
          run_id: 'santa-bt2',
          engine: 'campaign_v1',
          snapshot_sha: '37dc46d',
          gpu_label: 'gpu3:1',
          status: 'running'
        }
      ],
      competitions: [
        { slug: 'santa-2026', title: 'Santa 2026', direction: 'minimize', count: 80 },
        { slug: 'name-that-llm', title: 'Name That LLM', direction: 'maximize', count: 74 }
      ],
      experiments: [runningSanta, runningNtl, ...histCampaigns, ...legacyRuns]
    }

    const rawBytes = Buffer.byteLength(JSON.stringify(rawPayload), 'utf8')
    assert.ok(rawBytes > 270 * 1024, `expected raw payload > 270 KiB, got ${rawBytes}`)

    const snap = normalizeRsiExperimentsPayload(
      rawPayload,
      {
        collectedAt: 1700000000000,
        lastAttemptAt: 1700000000000,
        durationMs: 80,
        connectedVia: 'gpu3_ali',
        attemptedTargets: ['gpu3_ali']
      },
      MAX_EXPERIMENTS_SNAPSHOT_BYTES
    )

    const finalBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8')
    assert.ok(finalBytes <= MAX_EXPERIMENTS_SNAPSHOT_BYTES, `expected <= 156 KiB, got ${finalBytes}`)
    assert.ok(finalBytes < 160 * 1024, `expected strictly < 160 KiB, got ${finalBytes}`)

    // Running campaign_v1 runs MUST be 100% intact
    const santaOut = snap.experiments.find((e) => e.run_id === 'santa-bt2')
    const ntlOut = snap.experiments.find((e) => e.run_id === 'ntl-bt4')
    assert.ok(santaOut, 'running santa-bt2 must never be dropped')
    assert.ok(ntlOut, 'running ntl-bt4 must never be dropped')
    assert.equal(santaOut.campaign_tree?.flagship?.branches?.length, 2)
    assert.equal(santaOut.campaign_tree?.free?.branches?.length, 3)
    assert.equal(santaOut.campaign_tree?.recent_evals?.length, 3)
    assert.equal(santaOut.campaign_tokens?.leg_free_share_pct, 41.5)
    assert.equal(santaOut.health, 'yellow')
    assert.deepEqual(santaOut.alerts, ['tls_econnreset=7'])
    assert.equal(ntlOut.campaign_tree?.flagship?.branches?.length, 2)
    assert.deepEqual(ntlOut.alerts, ['tls_econnreset=4'])

    // Historical non-running campaign_v1 runs should have verbose branches[] & recent_evals[] slimmed
    // while keeping compact counts and campaign_tokens
    const histOut = snap.experiments.find((e) => e.run_id?.startsWith('hist-camp-'))
    assert.ok(histOut, 'expected historical campaign_v1 runs preserved in compact form')
    assert.equal(histOut.campaign_tree?.flagship?.branches, undefined)
    assert.equal(histOut.campaign_tree?.recent_evals, undefined)
    assert.equal(histOut.campaign_tree?.flagship?.ok, 5)
    assert.equal(histOut.campaign_tokens?.free_share_pct, 12.5)

    // Re-running enforceExperimentsPayloadBudget (as loadPersistedExperimentsSnapshot does) is lossless
    const reloaded = enforceExperimentsPayloadBudget(snap, MAX_EXPERIMENTS_SNAPSHOT_BYTES)
    assert.equal(reloaded.sources?.campaign_v1_scanned, 14)
    assert.equal(reloaded.liveDockerContainers[0].gpu_label, 'gpu3:1')
    assert.equal(
      reloaded.experiments.find((e) => e.run_id === 'santa-bt2')?.campaign_tree?.free?.branches?.length,
      3
    )
  })
})


describe('v1.2.0 Codex blind-review regressions (P1 #1-#3 & P2 #4-#7)', () => {
  test('P1 #1 & P2 #4/#7: Stage 5 preserves protected running campaigns over heavy metadata, marks trimmed dockers incomplete, and keeps fallback <= maxBytes', () => {
    const runningCamps = Array.from({ length: 6 }, (_, i) => ({
      id: `run:camp-${i}`,
      run_id: `camp-${i}`,
      competition: 'santa-2026',
      competition_slug: 'santa-2026',
      title: `camp-${i}`,
      status: 'running',
      engine: 'campaign_v1',
      best_score: 120989 - i,
      baseline_score: 120990,
      snapshot_sha: '0123456789abcdef0123456789abcdef01234567',
      gpu_label: `gpu3:${i}`,
      health: 'green',
      alerts: [],
      campaign_tree: {
        orchestrator_display: 'gpt-6.3-astra (max)',
        flagship: {
          running: 1,
          ok: 0,
          fail: 0,
          pruned: 0,
          max_turns: 0,
          total: 1,
          branches: Array.from({ length: 55 }, (__, b) => ({
            id: `br-${i}-${b}`,
            state: 'running',
            turns: b,
            score: null
          }))
        },
        recent_evals: Array.from({ length: 36 }, (__, e) => ({
          eval_id: `eval_${i}_${e}`,
          score: 120990 - e,
          status: 'SCORED',
          ts: `2026-12-30T01:${String(e % 60).padStart(2, '0')}:00Z`
        }))
      }
    }))

    // Heavy competitions metadata (> 110 KiB) + 30 docker containers
    const heavyComps = Array.from({ length: 180 }, (_, i) => ({
      slug: `comp-${i}`,
      title: `Competition ${i} ` + 'T'.repeat(80),
      direction: 'maximize',
      count: 10,
      zh_summary: { overview: 'O'.repeat(200), next_focus: 'N'.repeat(120) }
    }))
    const manyDockers = Array.from({ length: 30 }, (_, i) => ({
      container_name: `rsi-camp-c${i}`,
      competition: 'santa-2026',
      status: 'running',
      engine: 'campaign_v1',
      snapshot_sha: '0123456789abcdef0123456789abcdef01234567'
    }))

    const snap = normalizeRsiExperimentsPayload(
      {
        generated_at: '2026-12-30T09:24:25Z',
        sources: {
          docker_probe_available: true,
          docker_inventory_complete: true,
          campaign_v1_scanned: 6
        },
        live_docker_containers: manyDockers,
        competitions: heavyComps,
        experiments: runningCamps
      },
      {
        collectedAt: 1700000000000,
        lastAttemptAt: 1700000000000,
        durationMs: 30,
        connectedVia: 'g'.repeat(500),
        attemptedTargets: ['gpu3_ali']
      },
      MAX_EXPERIMENTS_SNAPSHOT_BYTES
    )

    assert.ok(snap.budget.bytes <= MAX_EXPERIMENTS_SNAPSHOT_BYTES)
    // P1 #1: ALL 6 running campaigns survived by dropping heavy competition metadata first
    assert.equal(snap.experiments.filter((e) => isRunningCampaignV1(e)).length, 6)
    // P1 #2: Running campaign arrays (>48 branches, >32 evals) were NOT silently capped
    assert.equal(snap.experiments[0].campaign_tree?.flagship?.branches?.length, 55)
    assert.equal(snap.experiments[0].campaign_tree?.recent_evals?.length, 36)
    // P2 #5: Full 40-char snapshot_sha preserved on both experiments & dockers
    assert.equal(snap.experiments[0].snapshot_sha, '0123456789abcdef0123456789abcdef01234567')
    // P2 #7: Trimmed docker inventory explicitly marked incomplete
    assert.equal(snap.sources?.docker_inventory_complete, false)
    // P2 #4: connectedVia bounded even on huge input
    assert.ok((snap.connectedVia || '').length <= 64)
  })

  test('P1 #3 & P2 #6: missing competition direction stays empty instead of overriding minimize, and differing campaign metric/title are preserved', () => {
    const snap = normalizeRsiExperimentsPayload(
      {
        generated_at: '2026-12-30T09:24:25Z',
        competitions: [
          { slug: 'santa-2026', title: 'Santa Short', count: 1 }
        ],
        experiments: [
          {
            id: 'run:santa-bt2',
            run_id: 'santa-bt2',
            competition: 'santa-2026',
            competition_title: 'Santa 2026 - The Elf Calculator',
            metric: 'Santa 2026 Metric',
            direction: 'minimize',
            status: 'running',
            engine: 'campaign_v1',
            best_score: 120989,
            baseline_score: 120990
          }
        ]
      },
      {
        collectedAt: 1700000000000,
        lastAttemptAt: 1700000000000,
        durationMs: 10,
        connectedVia: 'gpu3_ali',
        attemptedTargets: ['gpu3_ali']
      }
    )
    assert.equal(snap.competitions[0].direction, '')
    assert.equal(snap.experiments[0].direction, 'minimize')
    assert.equal(snap.experiments[0].metric, 'Santa 2026 Metric')
    assert.equal(snap.experiments[0].competition_title, 'Santa 2026 - The Elf Calculator')
  })
})
