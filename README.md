# Kaggle Results Board (`aprilvkuo.kaggle-results-board`)

Standalone Orca sidebar & status-bar plugin (`ui: "components"`, `trusted-worker`) that reads Kaggle competition results, medals, medal cutoffs & gaps, real Kaggle account summaries, per-competition time-series iterations, and open-source SOTA comparisons **strictly read-only** from a remote `kaggle_dashboard` SQLite database over SSH.

## Highlights (`v0.2.0`)

- **Primary-Account Focus by Default (Zero Hardcoding) + All-Accounts Best Comparison**:
  - Automatically resolves the primary non-test Kaggle account (`is_test = 0`, earliest active account in workspace order) without hardcoding any real account name, while offering optional `defaultAccountScope` (`primary` / `non-test` / `all`) and `defaultAccount` overrides in Orca Plugin Settings.
  - Top KPI cards, bottom status bar (`<account> · 🥇x 🥈y 🥉z · T10:n`), and competition cards stay 100% consistent with the active perspective, with a one-click toggle between Primary Account and All Accounts.
  - In single-account focus, every competition card also surfaces the **All-Accounts Best** comparison (either `✓ 当前已是全账号最好` or the best peer's real account name, score, rank, and lead margin).
- **Gold / Silver / Bronze Medal Cutoffs & Distance on Card Front**:
  - Extracts exact `medalCutoffs` (Gold / Silver / Bronze cutoff ranks and leaderboard scores) from `open_leaderboards` using Kaggle Progression integer-floor thresholds (distinguishing Official `奖牌线` vs Unofficial `等值牌线`).
  - Displays current medal-zone margin or exact score/rank gap to the next medal tier right on each card front.
- **Per-Competition Time-Series Iterations & Visual Sparklines**:
  - Extracts chronologically ordered per-account score/rank trajectories from `submissions` + `ranks` + `open_leaderboards` (strictly read-only), deduplicating consecutive identical snapshots while always retaining the first record, every change/personal-best breakthrough, and the latest record.
  - Every competition card front displays a direction-normalized Unicode sparkline (`▁▂▄▆█`, where higher bars always mean better performance), initial → best score/rank deltas, change & personal-best counts, and date span.
  - Expandable **Time Iteration Trajectory** drawer per competition supports toggling between all compressed checkpoints and personal-best breakthroughs (`★ 新高`), alongside an expandable **All Accounts Comparison** drawer.
- **Calibration Parity & Safeguards**:
  - Score-first comparison among ranked accounts on the same competition/board prevents stale smaller-team-count snapshots from outranking newer higher scores.
  - Authoritative official leaderboard score (`ranks.score`) takes precedence over anomalous/rescored public submissions or unselected private submissions; non-leaderboard historical outliers are clearly flagged in the trajectory table without distorting current score, SOTA comparison, medal gap, or sparkline.
- **4D Orthogonal Filters + Quick-Filter Chips**:
  - One-tap quick chips (`仅主账号`, `4PD 榜单`, `官方有牌`, `仅有 LB`, `进行中`) plus full 4D orthogonal selects (Competition Group, Official Medals, Leaderboard Format, Phase), Real Account selector, Board Mode, Keyword Search, Sort (including Iteration Activity & Recent Iteration), and collapsible Real Account Overview (collapsed by default).

## Minimal Permissions & Privacy

- Execution profile: `trusted-worker` (required to run local `ssh` probes to your configured host aliases).
- Capabilities: **`settings:own` only** (zero extra host capabilities requested).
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
