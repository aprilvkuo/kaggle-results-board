# Kaggle Results Board (`aprilvkuo.kaggle-results-board`)

Standalone Orca sidebar & status-bar plugin (`ui: "components"`, `trusted-worker`) that reads Kaggle competition results, medals, real Kaggle account summaries, and open-source SOTA comparisons **strictly read-only** from a remote `kaggle_dashboard` SQLite database over SSH.

## Highlights

- **Non-anonymized real accounts (strictly read-only)**: Connects over SSH (default priority `gpu3_ali` -> `gpu3`) and runs a pure Python 3 standard-library reader opening `dashboard.db` with `file:...?mode=ro` + `PRAGMA query_only = ON` + `PRAGMA busy_timeout = 5000`. Never touches `/api/public/dashboard` anonymization, never writes to `dashboard.db`, and never modifies `kaggle_dashboard`.
- **1:1 Parity with `kaggle_dashboard` (`kaggle.egguo.com`)**:
  - Exact integer-floor Kaggle Progression medal thresholds (Gold / Silver / Bronze) separated into Official (`awards_medals=1`) and Unofficial equivalents (`awards_medals=0`).
  - Public LB tied-rank normalization (`same_score_best`) and Private LB final-settlement snapshot validation (`deadline <= ranked_at <= now`).
  - Smart board mode (`auto`: prefers settled Private LB for closed competitions, falls back to Public LB) plus explicit `Public LB` / `Private LB` views.
  - Open-source SOTA plausibility validation (`SCORE_EPSILON = 1e-8`) against complete Public LB leaders, projected rank/percentile, and delta comparison (`超 SOTA` / `距 SOTA`).
- **High-Density Native Orca Components UI**:
  - Top KPI cards: Official Gold/Silver/Bronze (+ unofficial note), Top 1% / 5% / 10% distribution, Active/Closed/Matched counts, SOTA lead ratio, and live sync timestamp.
  - Collapsible **Real Account Overview**: per-account medals, Top 1%/5%/10%, best rank/percentile, participated count, and one-click filter.
  - **4D Orthogonal Filters**: Competition Group (e.g. `4pd 榜单 v0`), Official Medals (`all`/`yes`/`no`), Leaderboard Format (`all`/`yes`/`no` paper tracks), Phase (`all`/`active`/`closed`), plus Real Account, Board Mode, Keyword Search, Sort, and One-Click Reset.
  - Per-competition cards with expandable multi-account comparison `<Table>`, SOTA notebook links, and direct Kaggle competition links.
  - Compact bottom status bar summary (`🥇x 🥈y 🥉z · T10:n`) with click-to-open panel and graceful stale-cache fallback on SSH outages.

## Minimal Permissions & Privacy

- Execution profile: `trusted-worker` (required to run local `ssh` probes to your configured host aliases).
- Capabilities: **`settings:own` only** (zero extra host capabilities requested).
- No passwords, API keys, cookies, or real Kaggle account names are stored in this repository, default settings, tests, or logs.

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

## Installation

```bash
orca plugin install https://github.com/aprilvkuo/kaggle-results-board.git
```

Orca will inspect the plugin manifest and exit with code `3` (`approval_required`), displaying the `trusted-worker` execution profile, `settings:own` capability, and approval fingerprint (`ap1-...`). Review the grants and re-run with `--approve <fingerprint>` to install.

## Development & Verification

```bash
orca plugin validate .
orca plugin inspect . --json
orca plugin test .
orca plugin check . --json
```
