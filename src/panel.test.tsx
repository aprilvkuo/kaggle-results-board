import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { SYNTHETIC_SNAPSHOT } from './fixtures'

describe('Kaggle Results Board components panel', () => {
  test('renders KPI summary, real accounts, competition cards, multi-account detail toggle, and account filter', async () => {
    const host = mockHost({
      requests: {
        'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT
      }
    })

    const view = await mount(panel, { host })

    // Verify top KPI & real account overview rendered
    assert.ok(view.find({ text: /🥇1 🥈0 🥉0/ }))
    assert.ok(view.find({ text: /1%: 1 · 5%: 2 · 10%: 2/ }))
    assert.ok(view.find({ text: 'demo-acc-1' }))
    assert.ok(view.find({ text: 'demo-acc-2' }))
    assert.ok(view.find({ text: 'Demo Official Gold Tabular Challenge' }))
    assert.ok(view.find({ text: 'Demo Active NLP Reasoning Benchmark' }))

    // Expand multi-account details for the first competition
    await view.press({ text: '多账号明细 (2)' })
    assert.ok(view.find({ text: /参赛真实账号明细/ }))

    // Collapse it back
    await view.press({ text: '收起明细' })
    assert.equal(view.find({ text: /参赛真实账号明细/ }), null)

    // Filter by clicking account quick-filter button (first row is demo-acc-1)
    await view.press({ text: '按账号筛选' })
    assert.ok(view.find({ text: '已筛选' }))
    assert.ok(view.find({ text: '一键重置筛选' }))
    assert.equal(view.find({ text: 'Demo No-LB Research Paper Track' }), null)

    // Reset all filters restores full list
    await view.press({ text: '一键重置筛选' })
    assert.ok(view.find({ text: 'Demo No-LB Research Paper Track' }))

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('displays stale cache degradation callout with retry button when SSH fails after caching', async () => {
    let calls = 0
    const host = mockHost({
      requests: {
        'kaggle.snapshot': () => {
          calls += 1
          if (calls === 1) {
            return {
              ...SYNTHETIC_SNAPSHOT,
              ok: false,
              stale: true,
              error: 'gpu3_ali: SSH 连接或只读查询超时'
            }
          }
          return SYNTHETIC_SNAPSHOT
        }
      }
    })

    const view = await mount(panel, { host })
    assert.ok(view.find({ text: /已保留上次有效缓存视图/ }))
    assert.ok(view.find({ text: 'Demo Official Gold Tabular Challenge' }))

    // Retry recovers healthy state
    await view.press({ text: '重试连接' })
    assert.equal(view.find({ text: /已保留上次有效缓存视图/ }), null)
    assert.equal(calls, 2)

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })
})
