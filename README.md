# Kaggle Results Board (`aprilvkuo.kaggle-results-board`)

Standalone Orca sidebar & status-bar plugin (`ui: "html"`, `trusted-worker`) that reads Kaggle competition results, medals, medal cutoffs & gaps, real Kaggle account summaries, per-competition time-series iterations, and open-source SOTA comparisons **strictly read-only** from a remote `kaggle_dashboard` SQLite database over SSH.

## Highlights (`v0.4.0`)

- **Live `gpu-pool` Fleet Status, Bound Orca Items & Experiment Ledger Drawer**:
  - Reuses the single read-only SSH probe to query the remote loopback `gpu-pool` service (`~/.config/gpu-pool/config.json` token strictly in memory, never logged or serialized) and tail-reads `.experiment-ledger.jsonl` (last ~128 KiB / 200 lines), while running local `orca bot item list --bot <name> --json` in parallel via `Promise.all`.
  - Dual-track slug mapping binds active GPU leases (`task_name` → competition slug + compressed machine/GPU index ranges like `12×A100 (gpu3:4,6 · gpu16:2-7 · gpu81:1-4 · 均 92%)`), bound Orca optimization items (`comp:` header tag → title fallback), and latest 2–3 experiment ledger entries per competition, with an expandable fallback bar for any unmatched active leases.
  - Adds a top **仅看在跑** quick-filter pill (persisted in `krb_ui_prefs_v4` with smooth migration from `v3`, orthogonal to all other filters) and a third collapsible card drawer **算力与优化** showing per-GPU metrics (`机卡 / 任务 / Util / 显存 / TTL`), bound Orca item status, and recent experiment ledger entries.
  - Strict `< 250 KiB` snapshot payload budget guard keeps `panels.post` well below Orca's `256 KiB` limit.
- **Default Sorting: Official Medals First + Approaching Deadline (`official-deadline`)**:
  - Active competitions always precede closed competitions; within each phase, official-medal competitions (`awardsMedals === true`) always precede non-official ones; active groups sort by deadline ascending (soonest deadline first) and closed groups sort by deadline descending (most recently ended first), with missing deadlines placed last and tie-broken by best percentile then title.
  - Preserves all previous sort options (`percent`, `rank`, `medal`, `iterations`, `deadline`, `score`, `recent`) and stores UI preferences under versioned key `krb_ui_prefs_v4`.
- **High-Density Offline `ui: "html"` Interface (Zero External CDNs)**:
  - Compact topbar (`● SSH · <host>`, sync time, refresh icon, web link), focused perspective bar, 3-column tabular KPI cards, and single-row quick-filter toolbar expose 2–3 competition cards directly above the fold in Orca's sidebar.
  - 4D orthogonal filter selectors and the Real Accounts Overview collapse by default into `筛选/账号(N)` and expand smoothly on click.
  - Keyed DOM morphing updates cards in-place during silent background SWR refreshes without losing scroll position, search input focus, or open drawers.
  - Automatically adapts to Orca light and dark themes (`--orca-*` variables & `html.dark`), 100% offline CSP-compliant.
- **3-Column OpenSOTA Comparison Matrix**:
  - Every competition card aligns **我的成绩** (score, rank/total, Top%, medal), **开源 OpenSOTA** (SOTA score, projected rank/Top%, high-contrast `▲ 超` / `▼ 差` / `= 平 SOTA` delta badge, author & clickable Notebook link), and **全账号最好** (`✓ 当前最强` or top peer account name & lead margin) side by side.
- **Native Inline SVG Time-Series Iteration Curves**:
  - Renders a crisp direction-normalized inline SVG polyline (up = always better) with gradient area fill, start/personal-best `★`/latest markers, and dashed reference lines for OpenSOTA and next target medal cutoff when in range.
  - Expandable **时间迭代轨迹** (`全部` / `仅新高 ★`) and **全部账号对比** drawers per card, plus exact Gold/Silver/Bronze medal cutoff lines and distance bars.
- **Strict Read-Only SQLite & Calibration Safeguards**:
  - Connects via `file:...?mode=ro` + `PRAGMA query_only = ON;` + `PRAGMA busy_timeout = 5000;` with zero writes to `dashboard.db`.
  - Authoritative `ranks.score` calibration and anomalous submission flagging stay intact.

## Minimal Permissions & Privacy

- Execution profile: `trusted-worker` (required to run local `ssh` probes to your configured host aliases).
- Capabilities: **`settings:own` only** (zero extra host capabilities requested).
- 100% local offline HTML/CSS/JS; zero external CDN requests, fonts, or inline scripts.
- No passwords, API keys, cookies, or real Kaggle account names are stored in this repository, default settings, tests, fixtures, or logs.

## Settings (Orca Plugin Settings)

| Key | Default | Description |
| --- | --- | --- |
| `sshHosts` | `gpu3_ali,gpu3` | Priority-ordered SSH host aliases (comma/pipe separated, supports `jump>target`). |
| `dbPath` | `/mnt/disk2/guohongjie_home/Projects/kaggle_dashboard/data/dashboard.db` | Remote SQLite path opened strictly read-only. |
| `dashboardUrl` | `https://kaggle.egguo.com` | External dashboard URL for the toolbar link. |
| `refreshIntervalSec` | `120` | Silent background refresh interval in seconds (`0` disables polling). |
| `sshTimeoutSec` | `12` | Per-host SSH connect & query timeout in seconds. |
| `statusBarMode` | `summary` | `summary`, `errors-only`, or `off`. |
| `dbUsername` | `""` | Optional `dashboard.db` username (defaults to primary active admin). |
| `defaultAccountScope` | `primary` | Default focus: `primary` (first non-test account), `non-test`, or `all`. |
| `defaultAccount` | `""` | Optional account name or ID override when `defaultAccountScope=primary`. |
| `enableOptimizationTracking` | `true` | Enable read-only `gpu-pool`, Orca item, and experiment ledger tracking. |
| `gpuPoolOwner` | `guohongjie` | Active `gpu-pool` lease owner filter (empty = include all active leases). |
| `gpuPoolApiUrl` | `http://127.0.0.1:8601` | Remote loopback HTTP base URL for `gpu-pool` (token read strictly in memory). |
| `orcaBotName` | `rsi-kaggle` | Local Orca bot name queried via read-only `orca bot item list`. |
| `experimentLedgerPath` | `/mnt/disk2/guohongjie_home/Projects/kaggle-auto/runs/.experiment-ledger.jsonl` | Remote experiment ledger JSONL path (tail read-only). |

## Installation & Upgrade

```bash
orca plugin install https://github.com/aprilvkuo/kaggle-results-board.git
# or upgrade an existing install:
orca plugin update aprilvkuo.kaggle-results-board
```

Orca inspects the manifest and exits with code `3` (`approval_required`) whenever capabilities or UI contributions change, showing the exact diff and approval fingerprint (`ap1-...`). Review the changes and re-run with `--approve <fingerprint>` to apply.

## Development & Verification

```bash
orca plugin validate .
orca plugin inspect . --json
orca plugin test .
orca plugin check . --json
```
