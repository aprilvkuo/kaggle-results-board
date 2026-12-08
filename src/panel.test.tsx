import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { SYNTHETIC_SNAPSHOT } from './fixtures'

describe('Kaggle Results Board components panel (v0.2.0)', () => {
  test('focuses primary non-test account by default, shows medal cutoffs, overall-best comparison, sparklines & trajectories', async () => {
    const host = mockHost({
      requests: {
        'kaggle.snapshot': () => SYNTHETIC_SNAPSHOT
      }
    })

    const view = await mount(panel, { host })

    // Default first-screen focuses primary account (demo-primary), NOT paper track without participation
    assert.ok(view.find({ text: /当前视角：主账号 demo-primary/ }))
    assert.ok(view.find({ text: /🥇1 🥈0 🥉0/ }))
    assert.ok(view.find({ text: /1%: 1 · 5%: 2 · 10%: 2/ }))
    assert.ok(view.find({ text: 'Demo Official Gold Tabular Challenge' }))
    assert.ok(view.find({ text: 'Demo Active NLP Reasoning Benchmark' }))
    assert.ok(view.find({ text: 'Demo Single Submission Vision Sprint' }))
    assert.equal(view.find({ text: 'Demo No-LB Research Paper Track' }), null)

    // Single-account focus: overall-best comparison on card front
    assert.ok(view.find({ text: /✓ 当前已是全账号最好/ }))
    assert.ok(view.find({ text: /demo-peer-2 · 0\.412 \(#30\/800, Top 3\.8%\)/ }))

    // Medal cutoffs & current distance on card front
    assert.ok(view.find({ text: /奖牌线 🥇#15\(0\.947\) 🥈#125\(0\.932\) 🥉#250\(0\.918\)/ }))
    assert.ok(view.find({ text: /已在金区/ }))
    assert.ok(view.find({ text: /等值牌线 🥇#11\(0\.398\) 🥈#50\(0\.425\) 🥉#100\(0\.449\)/ }))
    assert.ok(view.find({ text: /距金 -0\.02 \/ 27名/ }))
    assert.ok(view.find({ text: /距铜 \+0\.018 \/ 20名/ }))

    // Card front shows sparkline + delta progression + anomaly note + single-record message
    assert.ok(view.find({ text: /0\.895 → 0\.9488/ }))
    assert.ok(view.find({ text: /0\.512 → 0\.418/ }))
    assert.ok(view.find({ text: /含1条非榜分/ }))
    assert.ok(view.find({ text: /仅 1 条记录/ }))

    // Expand time-series iteration trajectory and toggle "仅看新高递进 ★"
    await view.press({ text: '时间迭代轨迹 (5)' })
    assert.ok(view.find({ text: /时间迭代轨迹（demo-primary · Private LB/ }))
    assert.ok(view.find({ text: '仅看新高递进 ★ (4)' }))
    await view.press({ text: '仅看新高递进 ★ (4)' })
    await view.press({ text: '收起轨迹' })
    assert.equal(view.find({ text: /时间迭代轨迹（demo-primary · Private LB/ }), null)

    // Expand multi-account comparison drawer
    await view.press({ text: '全部账号对比 (2)' })
    assert.ok(view.find({ text: /全部参赛账号对比/ }))
    await view.press({ text: '收起对比' })
    assert.equal(view.find({ text: /全部参赛账号对比/ }), null)

    // One-click switch to all accounts reveals No-LB paper track
    await view.press({ text: '切换全部账号' })
    assert.ok(view.find({ text: /当前视角：全部账号/ }))
    assert.ok(view.find({ text: 'Demo No-LB Research Paper Track' }))
    assert.ok(view.find({ text: /无 LB 论文赛 · 暂无分数迭代/ }))

    // One-click return to primary account
    await view.press({ text: '仅看主账号 (demo-primary)' })
    assert.ok(view.find({ text: /当前视角：主账号 demo-primary/ }))
    assert.equal(view.find({ text: 'Demo No-LB Research Paper Track' }), null)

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
