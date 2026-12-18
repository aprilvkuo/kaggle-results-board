# Kaggle Results Board (`aprilvkuo.kaggle-results-board`)

Standalone Orca sidebar & status-bar plugin (`ui: "html"`, `trusted-worker`) that reads Kaggle competition results, medals, medal cutoffs & gaps, real Kaggle account summaries, per-competition time-series iterations, and open-source SOTA comparisons **strictly read-only** from a remote `kaggle_dashboard` SQLite database over SSH.

## Highlights (`v0.8.7`)

- **4PD 14-Competition Sync & Alias Coverage (`SiClink` / `MeDiTwin-MESOGEOS`)**:
  - Adds built-in `COMPETITION_ALIAS_RULES` for the newly added 4PD competitions `siclink-mouse-visual-reconstruction-bci-challenge` (`siclink`, `mouse-visual-reconstruction`, `bci-challenge`, `bci-competition`) and `mesogeos-plus-one` (`mesogeos-plus-one`, `mesogeos`, `meditwin`), achieving full 14/14 non-colliding alias coverage across the updated `4pd 榜单 v0` group (11 active / 3 closed).
  - Enhances multi-word alias matching in `hasTokenMatch` to accept hyphen, underscore, and whitespace separators interchangeably across competition titles, GPU lease task names, Docker containers, and Orca items.
  - Zero new permissions or settings (`capabilities: [{ "kind": "settings:own" }]`, seamless no-approval upgrade).

## Highlights (`v0.8.6`)

- **Worker `write EPIPE` Crash Fix & Resilient Multi-Route SSH Fallback**:
  - Registers an unconditional `child.stdin.on('error', ...)` guard in `defaultExecRunner`, switches to `try/catch`-wrapped `child.stdin.end(input, 'utf8')`, and safely destroys `child.stdin` on `SIGKILL` timeout.
  - Prevents unhandled `Error: write EPIPE at WriteWrap.onWriteComplete` worker crashes when the `> 64 KiB` read-only Python probe script is piped to a fast-exiting primary SSH route (e.g., `ssh gpu3_ali` exiting `255`), preserving `stderr` and exit code so `collectKaggleSnapshot` falls back cleanly to the next configured host (`gpu3`).
  - Zero new permissions or settings (`capabilities: [{ "kind": "settings:own" }]`, seamless no-approval upgrade).

## Highlights (`v0.8.5`)

- **Daily Quota UTC Rollover Guard (Stale Midnight Snapshot Fallback)**:
  - Protects against host clock skew during the UTC `00:00:00Z–00:02:00Z` (`ROLLOVER_GUARD_SECONDS = 120`) boundary where an early official `account_quota_checks` probe captures yesterday's used quota before Kaggle resets.
  - When a check inside `[day_start, day_start + 120s)` claims today's usage `> 0` (`num_today > 0` or `num_allowed_now < eff_limit`), has zero valid submissions in `[day_start, checked_dt + 5s]`, and is corroborated by either `account_sync.last_success > checked_dt` or yesterday's valid submissions (`[day_start - 1d, day_start)`), the collector discards that stale baseline and falls back to same-UTC-day `estimated` quota from `submissions` (preventing both stale unused deductions like `3/5` instead of `5/5` and over-counting when a real submission lands later in the day).
  - Preserves existing `official` / `official+subs` behavior outside the rollover window, when `num_today == 0`, when real `[day_start, checked_dt + 5s]` submissions exist, or when uncorroborated; zero new permissions or settings (`capabilities: [{ "kind": "settings:own" }]`, seamless no-approval upgrade) and payload budget stays `< 216 KiB`.

## Highlights (`v0.8.4`)

- **OpenSOTA KPI Denominator Alignment & Comparable Clarity**:
  - Changes the `超 OpenSOTA` KPI card primary ratio from `beat / comparable` to **`beat / total`** (e.g. `4 / 14`), aligning 1:1 with the active filtered competition count (`进行中 (14)`, `在跑 (N)`, `全部 (M)`), with `0 / 0` when zero competitions match.
  - Displays a compact single-line subtext optimized for the 420px 3-cell KPI strip: **`可比 X · Top10% Y场`** when `comparable < total`, **`全可比 · Top10% Y场`** when every matched competition is comparable, and **`Top10% 0场`** on empty scope.
  - Enriches the KPI card hover tooltip with the full breakdown (`共 14 场：4 场超 OpenSOTA · 9 场可对比（其余 5 场缺我方提交或暂无 OpenSOTA 基准）｜主 … · 全 …｜Top1% / Top5% / Top10%`), while preserving `capabilities: [{ "kind": "settings:own" }]` with zero new settings or permissions (`approval: "kept"`).

## Highlights (`v0.8.3`)

- **Daily Remaining Submission Quota (`余 X/Y`) per Active Leaderboard Competition**:
  - Extends the existing read-only SSH SQLite probe (`mode=ro`, `PRAGMA query_only = ON`, zero extra network calls) with schema-probed (`sqlite_master` + `PRAGMA table_info`) daily quota computation aligned with Kaggle UTC `00:00:00` (`Asia/Shanghai 08:00:00`) resets.
  - Resolves competition daily limits with 3-tier fallback (`competitions.max_daily_submissions` → `quota_competition_meta` → `competition_catalog_cache`), reuses same-UTC-day official `account_quota_checks` measurements plus post-check deduplicated submission deductions, and excludes failed `ERROR` submissions from quota usage while omitting closed / non-leaderboard / disabled competitions.
  - Emits compact sparse `dailyQuota` payloads (`< 250 KiB` total snapshot budget), focuses strictly on the resolved primary account in default / `all` / `non-test` views (never summing test accounts), and switches automatically when inspecting a specific single account.
  - Renders a restrained tabular `余 X/Y` badge (neutral when full/ample including full `1/1`/`2/2`, warm amber when low, red when exhausted) with reset & source tooltips on both the 420px Linear accordion row and expanded detail view, preserving `capabilities: [{ "kind": "settings:own" }]` with zero new settings or contributions (`approval: "kept"`).

## Highlights (`v0.8.2`)

- **Open SOTA Ground-Truth Filtering (1:1 `kaggle_dashboard` Parity)**:
  - Dynamically probes SQLite schema via `PRAGMA table_info(...)` so older databases without round/reset or ViewModel metadata columns degrade cleanly without errors.
  - Filters stale/invalid `public` Open SOTA candidates across three new ground-truth checks (in addition to leaderboard-leader range bounds): pre-reset evaluation timestamps (`scored_at` / `last_run_at < leaderboard_reset_at`), pre-reset ghost submission IDs (`vm_submission_id < lb_min_submission_id`), and Author-LB invariant violations (`author_lb_score` with `1e-9` tolerance in both score directions, or `author_lb_complete && !author_on_lb`).
- **Competition Round & Leaderboard-Reset Badges (`Round X · MM-DD 清榜`)**:
  - Emits compact optional `roundInfo` (`roundLabel`, `leaderboardResetAt`, `resetNote`, `resetEvidenceUrl`) only on competitions with round/reset metadata, preserving the `< 250 KiB` snapshot budget.
  - Renders a restrained Matte Obsidian dark/light compatible badge in both the 420px Linear accordion row and expanded detail header, with hover tooltip details and safe `https://` announcement link opening (strict URL protocol validation & `stopPropagation()`).
- **Current-Round Iteration Curves, Submission Counts & Front-Tie Ranking**:
  - Excludes pre-reset (`submitted_at < leaderboard_reset_at`) and invalidated better-than-live-rank (`ranks.score` within `1e-9`) `public` submissions from current-round iteration curves and `submissionCount`.
  - Preserves front-tie ranking semantics (equal scores share the earliest/front rank) consistently with `kaggle.egguo.com`, while keeping `capabilities: [{ "kind": "settings:own" }]` with zero new settings or contributions (`approval: "kept"`).

## Highlights (`v0.8.0` / `v0.8.1`)

- **Plan A Linear Minimalist Accordion (`v0.8.0`)**: Rebuilt 420px sidebar with a 2-layer header, borderless 3-cell KPI strip, scope tabs, and collapsed Linear competition rows expanding in-place to the 3-column comparison matrix, 3px medal scale bar, SVG iteration curve, and sub-drawers.
- **Shared SSH ControlMaster & L2/L3 SWR Instant Open (`v0.8.1`)**: Reuses shared `/tmp/orca-ssh-cm-<uid>/%C` ControlMaster sockets with staggered boot refresh (`1200ms`), disk SWR (`~/.cache/orca-kaggle-results-board/snapshot-v1.json`), capacity-guarded `localStorage` pre-render, and parallel panel mount initialization.

## Highlights (`v0.7.1` / `v0.7.2`)

- **Status-Bar Tooltip 256-Char Schema Compliance (`v0.7.2`)**: Enforces Orca's `<= 256` character status-bar tooltip ceiling while retaining live `RSI Docker: N 在跑` container previews so status bar updates always succeed cleanly.

- **Live RSI Docker Container Probe (Single Read-Only SSH Pipeline)**:
  - Extends the existing read-only remote Python collector to run `docker ps --format '{{json .}}'` with a 3-second timeout (zero extra SSH connections, zero container `env` or mount reads), strictly filtering to `rsi-auto` images while excluding dashboard/portal/proxy/other containers.
  - Reads bounded (`<= 64 KiB`) run checkpoint metadata (`work/state/checkpoint.json` / `work/CHECKPOINT.json`) read-only to resolve competition `slug`, `stage`, and `round`, with alias fallback and full retention of unmatched `rsi-auto` containers (`competition: null`).
  - Degrades silently (`rsiDockerAvailable: false`) on Docker errors or timeouts and clearly distinguishes real-time `0` running containers (`RSI Docker: 0`) from probe failure (`RSI Docker: —`), while keeping serialized snapshots under `< 250 KiB`.
- **420px Sidebar, Matte Obsidian Dark/Light UI, Overview Badges, Card Drawer & Status Bar**:
  - Adds an interactive **`RSI Docker: N 在跑`** / **`RSI Docker: 0`** capsule in the top summary bar styled harmoniously for both Matte Obsidian dark mode (`html.dark`) and light mode, expanding in-place to list every live container (`containerName`, compact `imageTag`, duration, `stage`/`round`, and clickable competition jump link).
  - Surfaces **`Docker×N`** in the overview table header, **`● Docker×N · M卡`** / **`● Docker×N · 0卡`** in each row's right column, **`Docker×N`** on card compute strips, a dedicated **RSI Docker 在跑（N）** section in the 3rd optimization drawer, `onlyRunning` filter inclusion, and `RSI Docker: N 在跑` in the Orca status-bar tooltip.
  - Preserves all `v0.7.0` Matte Obsidian dark UI polish and keeps `capabilities: [{ "kind": "settings:own" }]` with zero new settings or contributions (`approval: "kept"`).

## Highlights (`v0.7.0`)

- **Dark Minimal Visual System (Matte Obsidian)**: Scoped exclusively to `html.dark` (keeping the light theme 100% untouched) with a 95% matte greyscale palette (`#0B0C0E` canvas, `#121417` cards, `#17191D` secondary surfaces, crisp `1px rgba(255,255,255,0.08)` hairlines, zero heavy shadows) and 5% low-glare semantic signal colors.
- **shadcn/ui Dark + Plausible + Tremor Ops + Linear Hierarchy**:
  - Matte KPI cards and high-contrast inverted active filter chips (`#F4F4F5` fill / `#0B0C0E` ink) with `SF Mono` `tabular-nums` alignment.
  - Plausible-style quantized inline row progress shading in the 420px Compute × Leaderboard overview table (warm gold tint for Gold zone, subtle white tint for others) with zero inline `style=""` attributes (strict CSP safe).
  - Tremor-style `6px` rounded micro-square status badges across topbar, collaboration summary bar, overview table, and cards, plus a quiet dashed footer for unbound framework/evolution tasks.
  - Unified 3-column comparison matrix with `1px` hairline dividers, `3px` medal distance scale bar, and dark-tuned inline SVG iteration curves (`1.5px` stroke, smooth low-alpha area gradient, calm dashed reference lines).

## Highlights (`v0.6.0`)

- **P0 Status Normalization (`in_progress` / `needs_you`)**:
  - Normalizes Orca bot item statuses across snake_case (`in_progress`, `needs_you`) and kebab-case (`in-progress`, `needs-you`) in `parseOrcaBotItemsOutput`, scoring filters (`onlyRunning`), badges, and priority sorting so active items are never dropped.
  - Refines competition slug binding (`comp:` header priority + active-competition aliases while keeping `track: rsi2` framework/evolution items cleanly unbound).
- **Coordinated Running Tasks, Workers & 24h Cloud-Scoring Visibility**:
  - Extends the single read-only SQLite probe (`mode=ro`, `PRAGMA query_only = ON`) to count recent (≤ 24h) unscored `public` cloud-scoring submissions per competition without adding any extra SSH hops or services, degrading silently if the column is unavailable.
  - Summarizes global running tasks, active workers, needs-you items, and cloud-scoring counts across the top runtime bar (staying live even at `0 GPU`), overview table header, per-row `算力 / 进度` column (`▶ NW · 0卡`, `☁ N单计分`), expanded optimization drawer, `onlyRunning` filter, and Orca status-bar tooltip.
  - Adds a compact collapsible **⚙ 框架/进化在跑** footer inside the overview table card for unbound active framework/evolution items (filtering out idle `waiting`/`planned` items, capped to 8 compact summaries).
- **Three-Way Primary / Overall SOTA / OpenSOTA Comparison**:
  - Redesigns the `420px`-safe overview table (`33% / 43% / 24%`, `table-layout: fixed`) with a 3-layer **主 / 全 / OS** column showing the dynamically resolved primary account, overall best account (with compact `主=全优` deduplication or short account tag), OpenSOTA score anchor, and direction-aware colored `▲`/`▼` deltas.
  - Anchors competition card Column 1 to the primary account even under multi-account views (or explicitly selected single account) and splits top KPI medals & SOTA beats clearly between **主** and **全**.
  - Keeps `capabilities: [{ "kind": "settings:own" }]` and adds zero new manifest settings or contributions (`approval: "kept"`).

## Highlights (`v0.5.0`)

- **Collapsible Compute × Leaderboard Overview Table (Option A) with Card Linkage**:
  - Adds a compact 3-column overview table (`赛题 / 截止`, `榜单 & SOTA`, `算力 / 进度`) directly between the filter toolbar and detailed competition cards, engineered with `table-layout: fixed` (`42% / 32% / 26%`) for zero horizontal overflow in a `420px` Orca sidebar across light and dark themes.
  - Default expanded and persisted in panel `localStorage` (`overviewTableOpen`), hidden automatically when 0 competitions match.
  - Clicking (or pressing `Enter`/`Space` on) any table row smoothly scrolls to the corresponding competition card, triggers a soft pulse highlight, and automatically expands & retains its **算力与优化** drawer (when optimization data exists).
- **Filter-Synced Orca Status Bar with Matched/Total Counts**:
  - Panel filter changes (account perspective, 4PD group, official medal, leaderboard, phase, board mode, only-running, and debounced search) sync in real time to the worker via `kaggle.setFilters`, persisting atomically to `~/.cache/orca-kaggle-results-board/ui-filters.json` and recomputing the status bar in milliseconds with zero SSH overhead.
  - Bottom status bar always shows `<scope> · <matched>/<total>场 · 🥇<g> 🥈<s> 🥉<b> · T10:<t10>` (dynamic account label, zero hardcoded names), with a multi-line tooltip detailing active filters, matched/total breakdown, medals & Top%, active GPU summary, and source sync timestamp.
  - Zero permission expansion: keeps `capabilities: [{ "kind": "settings:own" }]` and adds zero new manifest settings or contributions.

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
