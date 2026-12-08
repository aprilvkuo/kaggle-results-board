import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { SYNTHETIC_SNAPSHOT } from './fixtures'
import {
  buildRemoteReadOnlyPythonScript,
  buildSshArgs,
  collectKaggleSnapshot,
  isValidSshTarget,
  parseSshRoutes,
  type CommandExecFn
} from './probe'
import { activateWithDeps, DEFAULT_SETTINGS, REFRESH_COMMAND_ID } from './worker'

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
    assert.ok(directArgs.includes('ConnectTimeout=10'))
    assert.equal(directArgs[directArgs.length - 3], 'gpu3_ali')
    assert.equal(directArgs[directArgs.length - 2], 'python3')
    assert.equal(directArgs[directArgs.length - 1], '-')

    const jumpArgs = buildSshArgs(routes[2], 10)
    assert.ok(jumpArgs.includes('bastion'))
    assert.ok(jumpArgs.includes('worker@10.0.0.2'))
  })

  test('remote Python reader strictly enforces read-only SQLite URI, PRAGMA query_only, and iteration builder', () => {
    const script = buildRemoteReadOnlyPythonScript('/tmp/demo.db', '')
    assert.match(script, /\?mode=ro/)
    assert.match(script, /uri=True/)
    assert.match(script, /PRAGMA query_only = ON;/)
    assert.match(script, /PRAGMA busy_timeout = 5000;/)
    assert.match(script, /build_board_iterations/)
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

    const runner: CommandExecFn = async (_file, args) => {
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
          competitions: SYNTHETIC_SNAPSHOT.competitions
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

    let cleanup: (() => void) | null = null
    const worker = await mountWorker(
      {
        default: (orca) => {
          cleanup = activateWithDeps(orca, {
            runner,
            now: () => clock,
            disableBackgroundPolling: true
          })
        },
        deactivate: () => cleanup?.()
      },
      { host }
    )

    // First fetch hits SSH once
    const first = await worker.request('kaggle.snapshot', { force: false })
    assert.equal(first.ok, true)
    assert.equal(first.stale, false)
    assert.equal(first.connectedVia, 'gpu3_ali')
    assert.equal(first.defaultAccountScope, 'primary')
    assert.equal(sshInvocations, 1)

    // Settings request returns new v0.2.0 fields
    const readSettings = await worker.request('kaggle.settings')
    assert.equal(readSettings.defaultAccountScope, 'primary')
    assert.equal(readSettings.defaultAccount, '')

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
  })
})
