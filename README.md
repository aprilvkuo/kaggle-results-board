# Kaggle Results Board (`aprilvkuo.kaggle-results-board`)

Standalone Orca sidebar & status-bar plugin (`ui: "html"`, `trusted-worker`) that reads Kaggle competition results, medals, medal cutoffs & gaps, real Kaggle account summaries, per-competition time-series iterations, and open-source SOTA comparisons **strictly read-only** from a remote `kaggle_dashboard` SQLite database over SSH.

## Highlights (`v0.3.0`)

- **Default Sorting: Official Medals First + Approaching Deadline (`official-deadline`)**:
  - Active competitions always precede closed competitions; within each phase, official-medal competitions (`awardsMedals === true`) always precede non-official ones; active groups sort by deadline ascending (soonest deadline first) and closed groups sort by deadline descending (most recently ended first), with missing deadlines placed last and tie-broken by best percentile then title.
  - Preserves all previous sort options (`percent`, `rank`, `medal`, `iterations`, `deadline`, `score`, `recent`) and stores UI preferences under versioned key `krb_ui_prefs_v3`.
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
| `refreshIntervalSec` | `300` | Silent background refresh interval in seconds (`0` disables polling). |
| `sshTimeoutSec` | `12` | Per-host SSH connect & query timeout in seconds. |
| `statusBarMode` | `summary` | `summary`, `errors-only`, or `off`. |
| `dbUsername` | `""` | Optional `dashboard.db` username (defaults to primary active admin). |
| `defaultAccountScope` | `primary` | Default focus: `primary` (first non-test account), `non-test`, or `all`. |
| `defaultAccount` | `""` | Optional account name or ID override when `defaultAccountScope=primary`. |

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
