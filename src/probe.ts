import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import {
  computeOptimizationSummary,
  isFrameworkTrackText,
  matchCompetitionSlugForItem,
  matchCompetitionSlugFromText,
  normalizeOrcaItemStatus,
  normalizeServerName
} from './scoring'
import type {
  CloudScoringEntry,
  CompetitionCloudScoring,
  CompetitionGroup,
  CompetitionRecord,
  ExperimentLedgerEntry,
  GpuLeaseRecord,
  KaggleAccount,
  KaggleBoardSnapshot,
  OptimizationTrackingSnapshot,
  OrcaItemSummary,
  PluginSettings,
  RsiDockerContainer,
  SshRoute
} from './types'

export interface CommandExecOptions {
  timeout: number
  maxBuffer: number
  env?: Record<string, string | undefined>
  input?: string
}

export type CommandExecFn = (
  file: string,
  args: string[],
  options: CommandExecOptions
) => Promise<{ stdout: string; stderr: string }>

export interface RemoteProbeTrackingOptions {
  enableOptimizationTracking?: boolean
  gpuPoolOwner?: string
  gpuPoolApiUrl?: string
  experimentLedgerPath?: string
  /** Optional UTC ISO timestamp override used strictly by deterministic unit tests */
  nowIso?: string
}

const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
const SSH_TARGET_RE = /^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/
const ORCA_BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const LOOPBACK_HTTP_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(?:\/[^\s'"<>]*)?$/i
const INACTIVE_DISPATCH_STATES = new Set([
  'completed',
  'failed',
  'canceled',
  'cancelled',
  'stopped',
  'abandoned',
  'error',
  'done'
])

export const MAX_SNAPSHOT_BYTES = 160 * 1024
export const PRIMARY_SSH_CONNECT_TIMEOUT_MAX_SEC = 6
export const FALLBACK_SSH_CONNECT_TIMEOUT_MAX_SEC = 4

export function getSharedSshControlDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return `/tmp/orca-ssh-cm-${uid}`
}

export function ensureSharedSshControlDir(controlDir: string = getSharedSshControlDir()): string {
  try {
    mkdirSync(controlDir, { recursive: true, mode: 0o700 })
  } catch {
    // best-effort: ssh will fall back cleanly if control dir cannot be created
  }
  return controlDir
}

export function resolveSshConnectTimeoutSec(sshTimeoutSec: number, isFallback = false): number {
  const requested = Math.max(3, Math.round(sshTimeoutSec))
  const cap = isFallback ? FALLBACK_SSH_CONNECT_TIMEOUT_MAX_SEC : PRIMARY_SSH_CONNECT_TIMEOUT_MAX_SEC
  return Math.min(requested, cap)
}

export function isValidSshTarget(target: string): boolean {
  const trimmed = target.trim()
  if (!trimmed || trimmed.startsWith('-') || trimmed.length > 128) return false
  return SSH_TARGET_RE.test(trimmed)
}

export function isValidLoopbackHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 256 || trimmed.includes('@')) return false
  const m = trimmed.match(LOOPBACK_HTTP_URL_RE)
  if (!m) return false
  if (m[1]) {
    const port = Number(m[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }
  return true
}

export function sanitizeLoopbackHttpUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  return isValidLoopbackHttpUrl(trimmed) ? trimmed.replace(/\/+$/, '') : fallback
}

export function isValidOrcaBotName(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('-')) return false
  return ORCA_BOT_NAME_RE.test(trimmed)
}

export function sanitizeOrcaBotName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  return isValidOrcaBotName(trimmed) ? trimmed : fallback
}

/**
 * Parse comma-, pipe-, or newline-separated SSH host targets.
 * Supports optional `jump>target` syntax (e.g. `gpu3_ali,gpu3` or `bastion>gpu3`).
 */
export function parseSshRoutes(raw: string): SshRoute[] {
  const seen = new Set<string>()
  const routes: SshRoute[] = []

  const tokens = raw
    .split(/[\n,|]+/)
    .map((part) => part.trim())
    .filter(Boolean)

  for (const token of tokens) {
    if (token.includes('>')) {
      const parts = token.split('>').map((s) => s.trim())
      if (parts.length !== 2) continue
      const [jumpHost, target] = parts
      if (!isValidSshTarget(jumpHost) || !isValidSshTarget(target)) continue
      const display = `${jumpHost}>${target}`
      if (seen.has(display)) continue
      seen.add(display)
      routes.push({ jumpHost, target, display })
      continue
    }

    if (!isValidSshTarget(token)) continue
    if (seen.has(token)) continue
    seen.add(token)
    routes.push({ target: token, display: token })
  }

  return routes
}

export function buildExecEnv(): Record<string, string | undefined> {
  const defaultPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  const existingPath = process.env.PATH || ''
  const combinedPath = existingPath ? `${existingPath}:${defaultPath}` : defaultPath
  return {
    ...process.env,
    LC_ALL: 'C',
    LANG: 'C',
    PATH: combinedPath
  }
}

export interface BuildSshArgsOptions {
  isFallback?: boolean
  controlDir?: string
}

export function buildSshArgs(
  route: SshRoute,
  sshTimeoutSec: number,
  options?: BuildSshArgsOptions
): string[] {
  const isFallback = Boolean(options?.isFallback)
  const connectTimeout = resolveSshConnectTimeoutSec(sshTimeoutSec, isFallback)
  const controlDir = ensureSharedSshControlDir(options?.controlDir)

  const baseOpts = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3'
  ]

  const controlOpts = [
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${controlDir}/%C`,
    '-o',
    'ControlPersist=300'
  ]

  if (route.jumpHost) {
    if (!isValidSshTarget(route.jumpHost) || !isValidSshTarget(route.target)) {
      throw new Error(`Unsafe SSH route rejected: ${route.jumpHost}>${route.target}`)
    }
    return [
      ...baseOpts,
      ...controlOpts,
      '--',
      route.jumpHost,
      'ssh',
      ...baseOpts,
      '--',
      route.target,
      'python3',
      '-'
    ]
  }

  if (!isValidSshTarget(route.target)) {
    throw new Error(`Unsafe SSH target rejected: ${route.target}`)
  }
  return [...baseOpts, ...controlOpts, '--', route.target, 'python3', '-']
}

/**
 * Pure Python 3 standard-library read-only SQLite reader.
 * Strictly opens dashboard.db with `file:...?mode=ro` + `PRAGMA query_only = ON`.
 * Mirrors kaggle_dashboard backend semantics (medals, medal cutoffs, tied-rank
 * normalization, private final settlement, open SOTA plausibility & projection,
 * groups) and extracts deduplicated per-account time-series iterations.
 */
export function buildRemoteReadOnlyPythonScript(
  dbPath: string,
  dbUsername: string,
  tracking?: RemoteProbeTrackingOptions
): string {
  const enableTracking = Boolean(tracking?.enableOptimizationTracking)
  const gpuPoolOwner =
    typeof tracking?.gpuPoolOwner === 'string'
      ? tracking.gpuPoolOwner.replace(/[\r\n\0]/g, '').trim().slice(0, 64)
      : ''
  const gpuPoolApiUrl = sanitizeLoopbackHttpUrl(
    tracking?.gpuPoolApiUrl,
    'http://127.0.0.1:8601'
  )
  const experimentLedgerPath =
    typeof tracking?.experimentLedgerPath === 'string'
      ? tracking.experimentLedgerPath.replace(/[\r\n\0]/g, '').trim()
      : ''
  const nowIso =
    typeof tracking?.nowIso === 'string'
      ? tracking.nowIso.replace(/[\r\n\0]/g, '').trim().slice(0, 64)
      : ''

  const cfgJson = JSON.stringify({
    dbPath,
    dbUsername,
    enableTracking,
    gpuPoolOwner,
    gpuPoolApiUrl,
    experimentLedgerPath,
    ...(nowIso ? { nowIso } : {})
  })
  return [
    'import bisect, datetime, decimal, json, math, os, re, sqlite3, subprocess, sys',
    'import urllib.error, urllib.request',
    'from urllib.parse import parse_qs, quote, urlsplit',
    '',
    `CFG = json.loads(${JSON.stringify(cfgJson)})`,
    'SCORE_EPSILON = decimal.Decimal("1e-8")',
    'MAX_ITERATION_POINTS = 20',
    'LEDGER_TAIL_BYTES = 131072',
    'LEDGER_TAIL_LINES = 200',
    'LEDGER_MAX_PER_COMP = 3',
    'LEDGER_MAX_COMPS = 24',
    'RSI_DOCKER_MAX_CONTAINERS = 24',
    'RSI_CHECKPOINT_MAX_BYTES = 65536',
    'RSI_CHECKPOINT_MAX_FILE_SIZE = 262144',
    'DEFAULT_RSI_RUNS_DIR = "/mnt/disk2/guohongjie_home/Projects/kaggle-auto/runs"',
    '',
    'def parse_ts(value):',
    '    if not value:',
    '        return None',
    '    try:',
    '        dt = datetime.datetime.fromisoformat(str(value).replace("Z", "+00:00"))',
    '        return dt if dt.tzinfo is not None else None',
    '    except (ValueError, TypeError):',
    '        return None',
    '',
    'def effective_status(comp, as_of):',
    '    dl = parse_ts(comp.get("deadline"))',
    '    if dl is not None:',
    '        return "closed" if dl <= as_of else "active"',
    '    st = comp.get("status")',
    '    return st if st in ("active", "closed") else "unknown"',
    '',
    'def is_final_snapshot(captured_at, deadline, as_of):',
    '    cap = parse_ts(captured_at)',
    '    return cap is not None and deadline is not None and deadline <= cap <= as_of',
    '',
    'def medal_thresholds(total):',
    '    if type(total) is not int or total < 1:',
    '        return (0, 0, 0)',
    '    if total < 100:',
    '        return (total // 10, total // 5, (total * 2) // 5)',
    '    if total < 250:',
    '        return (10, total // 5, (total * 2) // 5)',
    '    if total < 1000:',
    '        return (10 + total // 500, 50, 100)',
    '    return (10 + total // 500, total // 20, total // 10)',
    '',
    'def medal_for_rank(rank, total):',
    '    if type(rank) is not int or type(total) is not int or rank < 1 or total < 1 or rank > total:',
    '        return None',
    '    g, s, b = medal_thresholds(total)',
    '    if rank <= g: return "gold"',
    '    if rank <= s: return "silver"',
    '    if rank <= b: return "bronze"',
    '    return None',
    '',
    'def score_key(val):',
    '    if val is None or isinstance(val, bool):',
    '        return None',
    '    try:',
    '        d = decimal.Decimal(str(val))',
    '        return d if d.is_finite() else None',
    '    except (ValueError, decimal.InvalidOperation):',
    '        return None',
    '',
    'def is_finite_num(val):',
    '    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)',
    '',
    'def is_score_better(candidate, baseline, direction):',
    '    if direction == "higher":',
    '        return candidate > baseline + 1e-12',
    '    if direction == "lower":',
    '        return candidate < baseline - 1e-12',
    '    return False',
    '',
    'def normalize_tied_ranks(board_cells):',
    '    groups = {}',
    '    for cell in board_cells.values():',
    '        sc = score_key(cell.get("bestScore"))',
    '        if sc is not None:',
    '            groups.setdefault(sc, []).append(cell)',
    '    for sc, cells in groups.items():',
    '        if len(cells) < 2:',
    '            continue',
    '        evidence = []',
    '        for cell in cells:',
    '            rk = cell.get("rank")',
    '            if (rk and score_key(rk.get("score")) == sc',
    '                and type(rk.get("rank")) is int and type(rk.get("total")) is int',
    '                and 0 < rk["rank"] <= rk["total"]):',
    '                evidence.append(rk)',
    '        if not evidence:',
    '            continue',
    '        max_total = max(r["total"] for r in evidence)',
    '        fresh_evidence = [r for r in evidence if r["total"] >= max_total * 0.95]',
    '        pool = fresh_evidence if fresh_evidence else evidence',
    '        best_rank = min(r["rank"] for r in pool)',
    '        def snap_time(r):',
    '            dt = parse_ts(r.get("rankedAt"))',
    '            return dt.timestamp() if dt is not None else float("-inf")',
    '        best = max((r for r in pool if r["rank"] == best_rank),',
    '                   key=lambda r: (snap_time(r), r["total"]))',
    '        for cell in cells:',
    '            orig_rk = cell.get("rank")',
    '            orig_raw = orig_rk.get("rawRank") if (orig_rk and type(orig_rk.get("rawRank")) is int) else (orig_rk["rank"] if (orig_rk and type(orig_rk.get("rank")) is int) else None)',
    '            next_rk = {',
    '                "rank": best["rank"],',
    '                "total": best["total"],',
    '                "score": best.get("score"),',
    '                "rankedAt": best.get("rankedAt"),',
    '                "source": "same_score_best"',
    '            }',
    '            if orig_raw is not None and orig_raw > best["rank"]:',
    '                next_rk["rawRank"] = orig_raw',
    '            cell["rank"] = next_rk',
    '',
    'def compute_leader(lb_row, rows):',
    '    if not lb_row or lb_row.get("status") not in ("complete", "incomplete"):',
    '        return None',
    '    leaders = [r for r in rows if r.get("rank") == 1]',
    '    if not leaders:',
    '        return None',
    '    try:',
    '        scores = {decimal.Decimal(str(r["score"])) for r in leaders}',
    '        if len(scores) != 1:',
    '            return None',
    '        sc = scores.pop()',
    '        if not sc.is_finite() or not math.isfinite(float(sc)):',
    '            return None',
    '    except Exception:',
    '        return None',
    '    return {',
    '        "board": lb_row["board"],',
    '        "score": float(sc),',
    '        "displayScore": str(sc),',
    '        "capturedAt": lb_row.get("captured_at"),',
    '        "total": lb_row.get("total")',
    '    }',
    '',
    'def compute_medal_cutoffs(lb_row, rows):',
    '    if not lb_row or lb_row.get("status") not in ("complete", "incomplete") or not rows:',
    '        return None',
    '    total = lb_row.get("total")',
    '    if type(total) is not int or total < 1:',
    '        total = len(rows)',
    '    if total < 1:',
    '        return None',
    '    g_rank, s_rank, b_rank = medal_thresholds(total)',
    '    parsed = []',
    '    for r in rows:',
    '        rk = r.get("rank")',
    '        if type(rk) is not int or rk < 1:',
    '            continue',
    '        raw_s = str(r.get("score", "")).strip()',
    '        try:',
    '            sc = decimal.Decimal(raw_s)',
    '            if not sc.is_finite() or not math.isfinite(float(sc)):',
    '                continue',
    '        except Exception:',
    '            continue',
    '        parsed.append((rk, float(sc), raw_s))',
    '    if not parsed:',
    '        return None',
    '    parsed.sort(key=lambda x: x[0])',
    '    ranks_only = [p[0] for p in parsed]',
    '    def pick_line(tier, target_rank):',
    '        if type(target_rank) is not int or target_rank < 1:',
    '            return None',
    '        # In Kaggle tied ranks, if two teams tie at #17 the 18th slot shares #17 score.',
    '        pos = bisect.bisect_right(ranks_only, target_rank) - 1',
    '        chosen = None',
    '        if pos >= 0:',
    '            chosen = parsed[pos]',
    '            # Guard against incomplete LB snapshots far short of target_rank',
    '            if lb_row.get("status") != "complete" and target_rank - chosen[0] > max(10, target_rank // 5):',
    '                chosen = None',
    '        if chosen is None and pos + 1 < len(parsed):',
    '            nxt = parsed[pos + 1]',
    '            if nxt[0] - target_rank <= 5:',
    '                chosen = nxt',
    '        if chosen is None:',
    '            return None',
    '        return {',
    '            "tier": tier,',
    '            "rank": target_rank,',
    '            "score": chosen[1],',
    '            "displayScore": chosen[2]',
    '        }',
    '    gold_line = pick_line("gold", g_rank)',
    '    silver_line = pick_line("silver", s_rank)',
    '    bronze_line = pick_line("bronze", b_rank)',
    '    if not (gold_line or silver_line or bronze_line):',
    '        return None',
    '    return {',
    '        "board": lb_row["board"],',
    '        "total": total,',
    '        "capturedAt": lb_row.get("captured_at"),',
    '        "gold": gold_line,',
    '        "silver": silver_line,',
    '        "bronze": bronze_line',
    '    }',
    '',
    'def compute_boundary(direction, lb_row, rows):',
    '    if direction not in ("higher", "lower") or not lb_row or lb_row.get("error"):',
    '        return None',
    '    if lb_row.get("board") != "public" or lb_row.get("status") != "complete":',
    '        return None',
    '    dec_rows = []',
    '    for r in rows:',
    '        try:',
    '            dec_rows.append((r["rank"], decimal.Decimal(str(r["score"]))))',
    '        except Exception:',
    '            return None',
    '    leaders = [s for rk, s in dec_rows if rk == 1]',
    '    if len(leaders) != 1:',
    '        return None',
    '    best = leaders[0]',
    '    extremum = max(s for _, s in dec_rows) if direction == "higher" else min(s for _, s in dec_rows)',
    '    if best != extremum:',
    '        return None',
    '    return best',
    '',
    'def is_suspect_score(score, direction, boundary_best):',
    '    if boundary_best is None or direction not in ("higher", "lower"):',
    '        return False',
    '    sc = decimal.Decimal(str(score))',
    '    if direction == "higher":',
    '        return sc > boundary_best + SCORE_EPSILON',
    '    return sc < boundary_best - SCORE_EPSILON',
    '',
    '# ---- v0.8.2: 1:1 mirror of kaggle_dashboard main@69f7d6f round/reset + Open SOTA truth filters ----',
    'DATE_ONLY_RE = re.compile(r"^\\d{4}-\\d{2}-\\d{2}$")',
    'CURRENT_ROUND_EPS = 1e-9',
    'ROUND_LABEL_MAX = 32',
    'ROUND_NOTE_MAX = 220',
    'ROUND_URL_MAX = 300',
    '',
    'def parse_utc_datetime(value):',
    '    # Mirrors backend/notebook_evidence.parse_utc_datetime (date-only = 00:00 UTC, Z/z suffix, naive = UTC).',
    '    if not value or not isinstance(value, str):',
    '        return None',
    '    raw = value.strip()',
    '    if not raw:',
    '        return None',
    '    try:',
    '        if DATE_ONLY_RE.fullmatch(raw):',
    '            return datetime.datetime.fromisoformat(raw + "T00:00:00+00:00").astimezone(datetime.timezone.utc)',
    '        normalized = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw',
    '        dt = datetime.datetime.fromisoformat(normalized)',
    '        if dt.tzinfo is None:',
    '            dt = dt.replace(tzinfo=datetime.timezone.utc)',
    '        return dt.astimezone(datetime.timezone.utc)',
    '    except ValueError:',
    '        return None',
    '',
    'def normalize_iso_utc(value):',
    '    dt = parse_utc_datetime(value)',
    '    if dt is None:',
    '        return None',
    '    return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")',
    '',
    'def positive_int(value):',
    '    if isinstance(value, int) and not isinstance(value, bool) and value > 0:',
    '        return value',
    '    if isinstance(value, str) and value.strip().isdigit():',
    '        parsed = int(value.strip())',
    '        return parsed if parsed > 0 else None',
    '    return None',
    '',
    'QUOTA_EXCLUDED_SUB_STATUSES = {"ERROR", "FAILED", "CANCELLED", "CANCELED"}',
    'ROLLOVER_GUARD_SECONDS = 120',
    'ROLLOVER_SUB_GRACE_SECONDS = 5',
    'QUOTA_INVALID_CHECK_REASONS = {',
    '    "CHECK_FAILED",',
    '    "INVALID_CREDENTIAL",',
    '    "UNRECOGNIZED_LIMITS",',
    '    "COMPETITION_EXPIRED",',
    '    "COMPETITION_NOT_OPEN_YET",',
    '    "SUBMISSIONS_DISABLED",',
    '}',
    '',
    'def non_negative_int(value):',
    '    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:',
    '        return value',
    '    if isinstance(value, str) and value.strip().isdigit():',
    '        parsed = int(value.strip())',
    '        return parsed if parsed >= 0 else None',
    '    return None',
    '',
    'def table_exists(conn, table):',
    '    try:',
    '        row = conn.execute("SELECT 1 FROM sqlite_master WHERE type=? AND name=? LIMIT 1", ("table", table)).fetchone()',
    '        return row is not None',
    '    except Exception:',
    '        return False',
    '',
    'def table_columns(conn, table):',
    '    try:',
    '        return {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}',
    '    except Exception:',
    '        return set()',
    '',
    'def load_quota_metadata(conn, comp_slugs, acct_ids):',
    '    # Read-only quota metadata with graceful fallback on older SQLite schemas.',
    '    qmeta_limit = {}',
    '    qmeta_disabled = {}',
    '    if table_exists(conn, "quota_competition_meta"):',
    '        qm_cols = table_columns(conn, "quota_competition_meta")',
    '        if "slug" in qm_cols:',
    '            sel = ["slug"]',
    '            if "max_daily_submissions" in qm_cols:',
    '                sel.append("max_daily_submissions")',
    '            if "submissions_disabled" in qm_cols:',
    '                sel.append("submissions_disabled")',
    '            if len(sel) > 1:',
    '                sel_sql = ", ".join(sel)',
    '                for r in conn.execute(f"SELECT {sel_sql} FROM quota_competition_meta"):',
    '                    slug = r["slug"]',
    '                    if slug not in comp_slugs:',
    '                        continue',
    '                    rd = dict(r)',
    '                    lim = positive_int(rd.get("max_daily_submissions"))',
    '                    if lim is not None:',
    '                        qmeta_limit[slug] = lim',
    '                    if rd.get("submissions_disabled") in (1, True):',
    '                        qmeta_disabled[slug] = True',
    '',
    '    catalog_limit = {}',
    '    if table_exists(conn, "competition_catalog_cache"):',
    '        cc_cols = table_columns(conn, "competition_catalog_cache")',
    '        if "payload_json" in cc_cols:',
    '            q_sql = "SELECT payload_json FROM competition_catalog_cache ORDER BY id ASC LIMIT 1" if "id" in cc_cols else "SELECT payload_json FROM competition_catalog_cache LIMIT 1"',
    '            cat_row = conn.execute(q_sql).fetchone()',
    '            if cat_row and cat_row["payload_json"]:',
    '                try:',
    '                    cat_payload = json.loads(cat_row["payload_json"])',
    '                    cat_items = cat_payload if isinstance(cat_payload, list) else (cat_payload.get("items") or cat_payload.get("competitions") or [])',
    '                    if isinstance(cat_items, list):',
    '                        for cit in cat_items:',
    '                            if not isinstance(cit, dict):',
    '                                continue',
    '                            raw_obj = cit.get("raw") if isinstance(cit.get("raw"), dict) else {}',
    '                            c_slug = cit.get("slug") or raw_obj.get("competitionName")',
    '                            if not c_slug or c_slug not in comp_slugs:',
    '                                continue',
    '                            lim = None',
    '                            for cand_val in (',
    '                                cit.get("max_daily_submissions"),',
    '                                cit.get("maxDailySubmissions"),',
    '                                raw_obj.get("maxDailySubmissions"),',
    '                                raw_obj.get("max_daily_submissions"),',
    '                            ):',
    '                                lim = positive_int(cand_val)',
    '                                if lim is not None:',
    '                                    break',
    '                            if lim is not None:',
    '                                catalog_limit[c_slug] = lim',
    '                except Exception:',
    '                    pass',
    '',
    '    checks_map = {}',
    '    checks_slug_limit = {}',
    '    if acct_ids and table_exists(conn, "account_quota_checks"):',
    '        aq_cols = table_columns(conn, "account_quota_checks")',
    '        if {"account_id", "slug", "checked_at", "num_allowed_now"}.issubset(aq_cols):',
    '            sel = ["account_id", "slug", "checked_at", "num_allowed_now"]',
    '            for opt_c in ("num_today", "max_daily_submissions", "decision", "reason", "permission_status"):',
    '                if opt_c in aq_cols:',
    '                    sel.append(opt_c)',
    '            ph = ",".join("?" for _ in acct_ids)',
    '            sel_sql = ", ".join(sel)',
    '            for r in conn.execute(f"SELECT {sel_sql} FROM account_quota_checks WHERE account_id IN ({ph})", acct_ids):',
    '                if r["slug"] not in comp_slugs:',
    '                    continue',
    '                rd = dict(r)',
    '                ck_dt = parse_utc_datetime(rd.get("checked_at"))',
    '                if ck_dt is None:',
    '                    continue',
    '                chk_lim = positive_int(rd.get("max_daily_submissions"))',
    '                if chk_lim is not None and rd["slug"] not in checks_slug_limit:',
    '                    checks_slug_limit[rd["slug"]] = chk_lim',
    '                key = (rd["slug"], rd["account_id"])',
    '                prev = checks_map.get(key)',
    '                if prev is None or ck_dt > prev[0]:',
    '                    checks_map[key] = (ck_dt, rd)',
    '',
    '    return qmeta_limit, qmeta_disabled, catalog_limit, checks_map, checks_slug_limit',
    '',
    'def is_stale_rollover_quota_check(ck_dt, chk, eff_limit, base_rem, valid_dts, today_utc_start, sync_row, yesterday_sub_count):',
    '    # Guard against host clock skew at UTC 00:00 rollover capturing yesterday quota.',
    '    rollover_end = today_utc_start + datetime.timedelta(seconds=ROLLOVER_GUARD_SECONDS)',
    '    if not (today_utc_start <= ck_dt < rollover_end):',
    '        return False',
    '    num_today = non_negative_int(chk.get("num_today"))',
    '    claims_used = (num_today is not None and num_today > 0) or (base_rem < eff_limit)',
    '    if not claims_used:',
    '        return False',
    '    grace_end = ck_dt + datetime.timedelta(seconds=ROLLOVER_SUB_GRACE_SECONDS)',
    '    subs_up_to_check = sum(1 for dt in valid_dts if today_utc_start <= dt <= grace_end)',
    '    if subs_up_to_check > 0:',
    '        return False',
    '    sync_dt = parse_utc_datetime(sync_row.get("last_success")) if isinstance(sync_row, dict) else None',
    '    synced_after_check = sync_dt is not None and sync_dt > ck_dt',
    '    has_yesterday_subs = yesterday_sub_count > 0',
    '    return synced_after_check or has_yesterday_subs',
    '',
    'def build_daily_quota(slug, item, status, has_leaderboard, accounts, today_subs_by_key, yesterday_subs_by_key, sync_map, qmeta_limit, qmeta_disabled, catalog_limit, checks_map, checks_slug_limit, today_utc_start, next_reset_utc, next_reset_iso):',
    '    # Strictly omit dailyQuota for closed, non-LB, submission-disabled, or unknown-limit competitions.',
    '    if status != "active" or has_leaderboard is False or qmeta_disabled.get(slug):',
    '        return None',
    '    comp_limit = (',
    '        positive_int(item.get("max_daily_submissions"))',
    '        or qmeta_limit.get(slug)',
    '        or catalog_limit.get(slug)',
    '        or checks_slug_limit.get(slug)',
    '    )',
    '    if comp_limit is None or comp_limit <= 0:',
    '        return None',
    '    dq_accounts = {}',
    '    for acct in accounts:',
    '        aid = acct["id"]',
    '        ref_map = today_subs_by_key.get((slug, aid)) or {}',
    '        valid_dts = [entry["dt"] for entry in ref_map.values() if entry.get("valid") and entry.get("dt") is not None]',
    '        chk_pair = checks_map.get((slug, aid))',
    '        use_official = False',
    '        ck_dt = None',
    '        chk = None',
    '        base_rem = None',
    '        if chk_pair is not None:',
    '            ck_dt, chk = chk_pair',
    '            base_rem = non_negative_int(chk.get("num_allowed_now"))',
    '            decision = str(chk.get("decision") or "").strip().lower()',
    '            reason = str(chk.get("reason") or "").strip().upper()',
    '            if (',
    '                today_utc_start <= ck_dt < next_reset_utc',
    '                and base_rem is not None',
    '                and decision != "hold"',
    '                and reason not in QUOTA_INVALID_CHECK_REASONS',
    '            ):',
    '                eff_limit_cand = positive_int(chk.get("max_daily_submissions")) or comp_limit',
    '                sync_row = sync_map.get((slug, aid)) if sync_map else None',
    '                yday_cnt = len(yesterday_subs_by_key.get((slug, aid)) or ()) if yesterday_subs_by_key else 0',
    '                if not is_stale_rollover_quota_check(',
    '                    ck_dt, chk, eff_limit_cand, base_rem, valid_dts, today_utc_start, sync_row, yday_cnt',
    '                ):',
    '                    use_official = True',
    '        if use_official:',
    '            eff_limit = positive_int(chk.get("max_daily_submissions")) or comp_limit',
    '            delta_after_check = sum(1 for dt in valid_dts if dt > ck_dt)',
    '            rem = max(0, min(eff_limit, base_rem - delta_after_check))',
    '            used = max(0, eff_limit - rem)',
    '            source = "official+subs" if delta_after_check > 0 else "official"',
    '            checked_at_iso = normalize_iso_utc(chk.get("checked_at")) or compact_iso(chk.get("checked_at"))',
    '            entry = {',
    '                "remaining": rem,',
    '                "used": used,',
    '                "source": source,',
    '            }',
    '            if checked_at_iso:',
    '                entry["checkedAt"] = checked_at_iso',
    '            if eff_limit != comp_limit:',
    '                entry["limit"] = eff_limit',
    '            dq_accounts[aid] = entry',
    '        else:',
    '            used_today = len(valid_dts)',
    '            if used_today > 0:',
    '                dq_accounts[aid] = {',
    '                    "remaining": max(0, comp_limit - used_today),',
    '                    "used": used_today,',
    '                    "source": "estimated",',
    '                }',
    '    out = {"limit": comp_limit, "resetAt": next_reset_iso}',
    '    if dq_accounts:',
    '        out["accounts"] = dq_accounts',
    '    return out',
    '',
    'def parse_details_json(raw):',
    '    if isinstance(raw, dict):',
    '        return raw',
    '    if not isinstance(raw, str) or not raw.strip():',
    '        return {}',
    '    try:',
    '        parsed = json.loads(raw)',
    '    except (TypeError, ValueError):',
    '        return {}',
    '    return parsed if isinstance(parsed, dict) else {}',
    '',
    'def candidate_score_dt(cand):',
    '    # Only evaluation/run timestamps (scored_at, then last_run_at), never published_on.',
    '    for field in ("scored_at", "last_run_at"):',
    '        dt = parse_utc_datetime(cand.get(field))',
    '        if dt is not None:',
    '            return dt',
    '    return None',
    '',
    'def author_lb_violated(score, direction, details, competition_status, has_reset):',
    '    # Mirrors backend/notebook_evidence.check_author_lb_invariant.',
    '    if direction not in ("higher", "lower"):',
    '        return False',
    '    author_on_lb = details.get("author_on_lb")',
    '    author_lb_score = details.get("author_lb_score")',
    '    author_lb_complete = details.get("author_lb_complete")',
    '    if author_on_lb is True and isinstance(author_lb_score, (int, float)) and not isinstance(author_lb_score, bool):',
    '        if direction == "lower":',
    '            return score < author_lb_score - CURRENT_ROUND_EPS',
    '        return score > author_lb_score + CURRENT_ROUND_EPS',
    '    if author_on_lb is False and author_lb_complete is True and (has_reset or competition_status != "closed"):',
    '        return True',
    '    return False',
    '',
    'def open_sota_filter_reason(cand, score, direction, boundary_best, reset_dt, min_lb_submission_id, competition_status):',
    '    # Mirrors backend/notebook_evidence.validation for public candidates; None means eligible.',
    '    details = parse_details_json(cand.get("details_json"))',
    '    out_of_range = is_suspect_score(score, direction, boundary_best)',
    '    cand_dt = candidate_score_dt(cand)',
    '    vm_sub_id = positive_int(details.get("vm_submission_id"))',
    '    eff_min_sub_id = positive_int(min_lb_submission_id or details.get("min_lb_submission_id"))',
    '    vm_verified = bool(details.get("viewmodel_verified"))',
    '    pre_reset_by_sub_id = bool(',
    '        details.get("pre_reset_by_submission_id") is True',
    '        or (vm_sub_id is not None and eff_min_sub_id is not None and vm_sub_id < eff_min_sub_id)',
    '    )',
    '    verified_post_reset = bool(vm_verified and vm_sub_id is not None and eff_min_sub_id is not None and vm_sub_id >= eff_min_sub_id)',
    '    if pre_reset_by_sub_id:',
    '        return "pre_reset_submission"',
    '    if (not verified_post_reset and reset_dt is not None and cand_dt is not None',
    '            and (cand_dt < reset_dt or (cand_dt == reset_dt and out_of_range))):',
    '        return "pre_reset"',
    '    if author_lb_violated(score, direction, details, competition_status, reset_dt is not None or pre_reset_by_sub_id):',
    '        return "author_lb_mismatch"',
    '    if out_of_range:',
    '        return "out_of_range"',
    '    return None',
    '',
    'def filter_current_round_subs(subs, direction, board, reset_dt, rk_raw):',
    '    # Mirrors backend/main.summarize_account_submissions Rule A (submitted_at < reset) and',
    '    # Rule B (strictly better than live kaggle_leaderboard ranks.score within 1e-9) on the Public board.',
    '    if board != "public":',
    '        return subs',
    '    live_rank_score = None',
    '    if rk_raw and rk_raw.get("source") == "kaggle_leaderboard" and is_finite_num(rk_raw.get("score")):',
    '        live_rank_score = float(rk_raw["score"])',
    '    if reset_dt is None and live_rank_score is None:',
    '        return subs',
    '    active = []',
    '    for s in subs:',
    '        is_pre_reset = False',
    '        if reset_dt is not None:',
    '            sub_dt = parse_utc_datetime(s.get("submitted_at"))',
    '            if sub_dt is not None and sub_dt < reset_dt:',
    '                is_pre_reset = True',
    '        sc = s.get("score")',
    '        if (not is_pre_reset and live_rank_score is not None and direction in ("higher", "lower") and is_finite_num(sc)):',
    '            if (direction == "lower" and sc < live_rank_score - CURRENT_ROUND_EPS) or (',
    '                    direction == "higher" and sc > live_rank_score + CURRENT_ROUND_EPS):',
    '                is_pre_reset = True',
    '        if not is_pre_reset:',
    '            active.append(s)',
    '    return active',
    '',
    'def clip_round_text(value, max_len):',
    '    if not isinstance(value, str):',
    '        return None',
    '    s = re.sub(r"\\s+", " ", value).strip()',
    '    if not s:',
    '        return None',
    '    return s if len(s) <= max_len else s[: max_len - 1].rstrip() + "\\u2026"',
    '',
    'def sanitize_http_url(value):',
    '    if not isinstance(value, str):',
    '        return None',
    '    s = value.strip()',
    '    if not s or len(s) > ROUND_URL_MAX or re.search(r"[\\s<>\\"\'`]", s):',
    '        return None',
    '    try:',
    '        parts = urlsplit(s)',
    '    except ValueError:',
    '        return None',
    '    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:',
    '        return None',
    '    return s',
    '',
    'def build_round_info(item):',
    '    # Mirrors backend/round_reset_detector.build_round_info, compacted to camelCase and omitted when empty.',
    '    label = clip_round_text(item.get("round_label"), ROUND_LABEL_MAX)',
    '    reset_raw = clip_round_text(item.get("leaderboard_reset_at"), 64)',
    '    reset_at = (normalize_iso_utc(reset_raw) or reset_raw) if reset_raw else None',
    '    note = clip_round_text(item.get("reset_note"), ROUND_NOTE_MAX)',
    '    url = sanitize_http_url(item.get("reset_evidence_url"))',
    '    if not any((label, reset_at, note, url)):',
    '        return None',
    '    info = {}',
    '    if label:',
    '        info["roundLabel"] = label',
    '    if reset_at:',
    '        info["leaderboardResetAt"] = reset_at',
    '    if note:',
    '        info["resetNote"] = note',
    '    if url:',
    '        info["resetEvidenceUrl"] = url',
    '    return info',
    '',
    'def project_score(score, direction, lb_row, sorted_scores, lb_rows=None):',
    '    if not lb_row or direction not in ("higher", "lower"):',
    '        return None',
    '    lb_status = lb_row.get("status")',
    '    if lb_status == "complete" and sorted_scores:',
    '        val = decimal.Decimal(str(score))',
    '        left = bisect.bisect_left(sorted_scores, val)',
    '        right = bisect.bisect_right(sorted_scores, val)',
    '        better = (len(sorted_scores) - right) if direction == "higher" else left',
    '        rank_min = better + 1',
    '        total = len(sorted_scores)',
    '        return (rank_min, total, (rank_min / (total + 1)) * 100.0)',
    '    if lb_status == "incomplete" and lb_rows:',
    '        total = lb_row.get("total")',
    '        if type(total) is not int or total < 1:',
    '            return None',
    '        parsed = []',
    '        for row in lb_rows:',
    '            rk = row.get("rank")',
    '            if type(rk) is not int or rk < 1:',
    '                continue',
    '            try:',
    '                sc_d = decimal.Decimal(str(row.get("score", "")).strip())',
    '                if sc_d.is_finite():',
    '                    parsed.append((rk, sc_d))',
    '            except Exception:',
    '                continue',
    '        if not parsed:',
    '            return None',
    '        parsed.sort(key=lambda x: x[0])',
    '        val = decimal.Decimal(str(score))',
    '        tail = parsed[-1][1]',
    '        if (direction == "lower" and val > tail) or (direction == "higher" and val < tail):',
    '            return None',
    '        better = 0',
    '        for r_rk, r_sc in parsed:',
    '            if (r_sc < val) if direction == "lower" else (r_sc > val):',
    '                better += 1',
    '            else:',
    '                rank_min = min(total, max(r_rk, better + 1))',
    '                return (rank_min, total, (rank_min / (total + 1)) * 100.0)',
    '    return None',
    '',
    'def build_board_iterations(scored_subs, direction, rk_obj, effective_score, lb_row, sorted_scores, boundary_best=None, max_points=MAX_ITERATION_POINTS):',
    '    ordered = sorted(',
    '        scored_subs,',
    '        key=lambda s: (s.get("submitted_at") or "", str(s.get("ref") or ""))',
    '    )',
    '    raw_count = len(ordered)',
    '    rk_score = float(rk_obj["score"]) if (rk_obj and is_finite_num(rk_obj.get("score"))) else None',
    '    rk_score_k = score_key(rk_score) if rk_score is not None else None',
    '    eff_score_k = score_key(effective_score)',
    '    enriched = []',
    '    for s in ordered:',
    '        sc = s.get("score")',
    '        at = s.get("submitted_at")',
    '        if not is_finite_num(sc) or not at:',
    '            continue',
    '        sc_f = float(sc)',
    '        sc_k = score_key(sc_f)',
    '        is_anomalous = False',
    '        if rk_score is not None and direction in ("higher", "lower") and is_score_better(sc_f, rk_score, direction):',
    '            is_anomalous = True',
    '        elif boundary_best is not None and is_suspect_score(sc_f, direction, boundary_best):',
    '            is_anomalous = True',
    '        pt_rank = None',
    '        pt_total = None',
    '        rank_est = False',
    '        if not is_anomalous:',
    '            if rk_obj and ((rk_score_k is not None and sc_k == rk_score_k) or (rk_score_k is None and eff_score_k is not None and sc_k == eff_score_k)):',
    '                pt_rank = rk_obj["rank"]',
    '                pt_total = rk_obj["total"]',
    '                rank_est = False',
    '            else:',
    '                proj = project_score(sc_f, direction, lb_row, sorted_scores)',
    '                if proj:',
    '                    pt_rank = proj[0]',
    '                    pt_total = proj[1]',
    '                    rank_est = True',
    '        at_compact = re.sub(r"\\.\\d+(?=(?:Z|[+-]\\d\\d:\\d\\d)$)", "", str(at))',
    '        pt = {',
    '            "at": at_compact,',
    '            "score": sc_f,',
    '        }',
    '        if pt_rank is not None and pt_total is not None:',
    '            pt["rank"] = pt_rank',
    '            pt["total"] = pt_total',
    '        if rank_est:',
    '            pt["rankEstimated"] = True',
    '        if is_anomalous:',
    '            pt["anomalous"] = True',
    '        enriched.append(pt)',
    '',
    '    if not enriched and rk_obj and rk_score is not None and rk_obj.get("rankedAt"):',
    '        at_compact = re.sub(r"\\.\\d+(?=(?:Z|[+-]\\d\\d:\\d\\d)$)", "", str(rk_obj["rankedAt"]))',
    '        enriched.append({',
    '            "at": at_compact,',
    '            "score": rk_score,',
    '            "rank": rk_obj["rank"],',
    '            "total": rk_obj["total"]',
    '        })',
    '        raw_count = max(raw_count, 1)',
    '',
    '    if not enriched:',
    '        return ([], raw_count)',
    '',
    '    # Deduplicate consecutive unchanged snapshots while preserving first, every change/new-best, and latest.',
    '    deduped = []',
    '    total_n = len(enriched)',
    '    for idx, cur in enumerate(enriched):',
    '        if not deduped:',
    '            deduped.append(dict(cur))',
    '            continue',
    '        prev = deduped[-1]',
    '        same_state = (',
    '            score_key(prev["score"]) == score_key(cur["score"])',
    '            and prev.get("rank") == cur.get("rank")',
    '            and prev.get("total") == cur.get("total")',
    '            and bool(prev.get("anomalous")) == bool(cur.get("anomalous"))',
    '        )',
    '        is_last = (idx == total_n - 1)',
    '        if same_state:',
    '            if is_last and cur["at"] != prev["at"]:',
    '                deduped.append(dict(cur))',
    '            else:',
    '                prev["collapsedCount"] = prev.get("collapsedCount", 0) + 1',
    '        else:',
    '            deduped.append(dict(cur))',
    '',
    '    if len(deduped) > max_points:',
    '        must_keep = {0, len(deduped) - 1}',
    '        running_best = None',
    '        best_indices = []',
    '        for i, pt in enumerate(deduped):',
    '            if pt.get("anomalous"):',
    '                continue',
    '            sc = pt["score"]',
    '            if running_best is None:',
    '                running_best = sc',
    '                must_keep.add(i)',
    '            elif is_score_better(sc, running_best, direction):',
    '                running_best = sc',
    '                best_indices.append(i)',
    '        if len(must_keep) + len(best_indices) <= max_points:',
    '            must_keep.update(best_indices)',
    '            for i in range(len(deduped) - 2, 0, -1):',
    '                if len(must_keep) >= max_points:',
    '                    break',
    '                must_keep.add(i)',
    '        else:',
    '            budget = max(0, max_points - len(must_keep))',
    '            if budget > 0:',
    '                must_keep.update(best_indices[-budget:])',
    '        deduped = [deduped[i] for i in sorted(must_keep)]',
    '',
    '    return (deduped, raw_count)',
    '',
    'def sanitize_kaggle_code_url(url, details):',
    '    if not isinstance(url, str) or not url:',
    '        return None',
    '    try:',
    '        parsed = urlsplit(url)',
    '        if parsed.scheme != "https" or parsed.netloc not in ("kaggle.com", "www.kaggle.com"):',
    '            return None',
    '        if not re.fullmatch(r"/code/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/?", parsed.path):',
    '            return None',
    '        base_url = "https://www.kaggle.com" + parsed.path.rstrip("/")',
    '        if isinstance(details, dict) and (details.get("version_resolution") or {}).get("status") == "confirmed":',
    '            link = details.get("best_score_code_url")',
    '            vid = details.get("best_score_version_id")',
    '            if isinstance(link, str) and type(vid) is int and vid > 0:',
    '                lp = urlsplit(link)',
    '                ids = parse_qs(lp.query).get("scriptVersionId", [])',
    '                if lp.path.rstrip("/") == parsed.path.rstrip("/") and len(ids) == 1 and ids[0].isdigit() and int(ids[0]) == vid:',
    '                    return base_url + "?scriptVersionId=" + ids[0]',
    '        return base_url',
    '    except Exception:',
    '        return None',
    '',
    'def is_loopback_http_url(raw):',
    '    if not isinstance(raw, str):',
    '        return False',
    '    s = raw.strip()',
    '    if not s or len(s) > 256:',
    '        return False',
    '    try:',
    '        p = urlsplit(s)',
    '        return p.scheme == "http" and p.hostname in ("127.0.0.1", "localhost", "::1") and not p.username and not p.password',
    '    except Exception:',
    '        return False',
    '',
    'def compact_text(val, max_len):',
    '    if val is None:',
    '        return ""',
    '    s = re.sub(r"\\s+", " ", str(val)).strip()',
    '    if len(s) <= max_len:',
    '        return s',
    '    return s[: max(1, max_len - 1)].rstrip() + "…"',
    '',
    'def safe_err_msg(err, secret=""):',
    '    raw = str(getattr(err, "reason", None) or err or "")',
    '    if secret:',
    '        raw = raw.replace(secret, "[redacted]")',
    '    raw = re.sub(r"(?i)(x-pool-token|authorization|bearer|token)\\s*[:=]\\s*\\S+", "[redacted]", raw)',
    '    raw = compact_text(raw, 80)',
    '    name = type(err).__name__',
    '    return f"{name}: {raw}" if raw else name',
    '',
    'def compact_iso(val):',
    '    if not val:',
    '        return ""',
    '    return re.sub(r"\\.\\d+(?=(?:Z|[+-]\\d\\d:\\d\\d)?$)", "", str(val).strip())[:32]',
    '',
    'def collect_gpu_pool(as_of):',
    '    token = ""',
    '    cfg_api_url = ""',
    '    try:',
    '        cfg_path = os.path.expanduser("~/.config/gpu-pool/config.json")',
    '        if os.path.isfile(cfg_path):',
    '            with open(cfg_path, "r", encoding="utf-8") as f:',
    '                pool_cfg = json.load(f)',
    '            if isinstance(pool_cfg, dict):',
    '                token = str(pool_cfg.get("token") or "").strip()',
    '                cfg_api_url = str(pool_cfg.get("api_url") or "").strip()',
    '    except Exception as e:',
    '        return {"ok": False, "error": safe_err_msg(e, token), "leases": []}',
    '',
    '    base_url = str(CFG.get("gpuPoolApiUrl") or "").strip()',
    '    if not is_loopback_http_url(base_url):',
    '        base_url = cfg_api_url if is_loopback_http_url(cfg_api_url) else "http://127.0.0.1:8601"',
    '    if not is_loopback_http_url(base_url):',
    '        return {"ok": False, "error": "invalid_loopback_url", "leases": []}',
    '    status_url = base_url if base_url.rstrip("/").endswith("/api/gpu-pool/status") else (base_url.rstrip("/") + "/api/gpu-pool/status")',
    '    headers = {"X-Pool-Token": token} if token else {}',
    '    owner_filter = str(CFG.get("gpuPoolOwner") or "").strip()',
    '    try:',
    '        req = urllib.request.Request(status_url, headers=headers)',
    '        with urllib.request.urlopen(req, timeout=3.0) as resp:',
    '            data = json.loads(resp.read().decode("utf-8"))',
    '    except Exception as e:',
    '        return {"ok": False, "error": safe_err_msg(e, token), "leases": []}',
    '',
    '    leases_out = []',
    '    for g in (data.get("gpus") or []):',
    '        if not isinstance(g, dict):',
    '            continue',
    '        l = g.get("lease")',
    '        if not isinstance(l, dict):',
    '            continue',
    '        if str(l.get("status") or "").strip().lower() != "active":',
    '            continue',
    '        if owner_filter and str(l.get("owner") or "").strip() != owner_filter:',
    '            continue',
    '        srv = str(g.get("server_name") or "").strip()',
    '        if not srv or srv.lower() == "local":',
    '            srv = "gpu3"',
    '        g_idx = g.get("gpu_index")',
    '        if type(g_idx) is not int:',
    '            continue',
    '        rec = {',
    '            "server": srv,',
    '            "gpuIndex": g_idx,',
    '            "taskName": compact_text(l.get("task_name") or "", 120),',
    '        }',
    '        model = g.get("name") or g.get("gpu_name")',
    '        if model:',
    '            rec["gpuModel"] = compact_text(model, 48)',
    '        util = g.get("util_percent") if g.get("util_percent") is not None else g.get("gpu_util")',
    '        if is_finite_num(util):',
    '            rec["utilPercent"] = int(round(float(util)))',
    '        mem_u = g.get("mem_used_mb")',
    '        mem_t = g.get("mem_total_mb")',
    '        if is_finite_num(mem_u):',
    '            rec["memUsedMb"] = int(round(float(mem_u)))',
    '        if is_finite_num(mem_t):',
    '            rec["memTotalMb"] = int(round(float(mem_t)))',
    '        temp = g.get("temperature_c") if g.get("temperature_c") is not None else g.get("temp_c")',
    '        if is_finite_num(temp):',
    '            rec["tempC"] = int(round(float(temp)))',
    '        pwr = g.get("power_w")',
    '        if is_finite_num(pwr):',
    '            rec["powerW"] = round(float(pwr), 1)',
    '        lid = l.get("lease_id") or l.get("id")',
    '        if lid:',
    '            rec["leaseId"] = str(lid)[:40]',
    '        ttl = l.get("ttl_remaining_seconds") if l.get("ttl_remaining_seconds") is not None else l.get("ttl_remaining_sec")',
    '        if is_finite_num(ttl):',
    '            rec["ttlRemainingSec"] = int(round(float(ttl)))',
    '        cat = compact_iso(l.get("created_at") or l.get("started_at"))',
    '        if cat:',
    '            rec["createdAt"] = cat',
    '        leases_out.append(rec)',
    '    return {"ok": True, "sampledAt": int(as_of.timestamp() * 1000), "leases": leases_out}',
    '',
    'def collect_experiment_ledger():',
    '    ledger_path = str(CFG.get("experimentLedgerPath") or "").strip()',
    '    if not ledger_path:',
    '        return {"ok": True, "entries": []}',
    '    if not os.path.isfile(ledger_path):',
    '        return {"ok": False, "error": "ledger_not_found", "entries": []}',
    '    try:',
    '        size = os.path.getsize(ledger_path)',
    '        start = max(0, size - LEDGER_TAIL_BYTES)',
    '        with open(ledger_path, "rb") as f:',
    '            if start > 0:',
    '                f.seek(start)',
    '            raw = f.read().decode("utf-8", errors="replace")',
    '    except Exception as e:',
    '        return {"ok": False, "error": safe_err_msg(e), "entries": []}',
    '',
    '    lines = raw.splitlines()',
    '    if start > 0 and lines:',
    '        lines = lines[1:]',
    '    lines = [ln for ln in lines if ln.strip()][-LEDGER_TAIL_LINES:]',
    '    per_comp = {}',
    '    for ln in lines:',
    '        try:',
    '            d = json.loads(ln)',
    '        except Exception:',
    '            continue',
    '        if not isinstance(d, dict):',
    '            continue',
    '        comp_raw = str(d.get("competition") or d.get("slug") or d.get("comp") or "").strip()',
    '        if not comp_raw:',
    '            continue',
    '        ts = compact_iso(d.get("recorded_at") or d.get("timestamp") or d.get("ts") or "")',
    '        st = compact_text(d.get("status") or d.get("category") or "recorded", 36)',
    '        hw = compact_text(d.get("hardware") or "", 64)',
    '        if not hw and isinstance(d.get("tags"), list):',
    '            hw_tags = [str(t) for t in d["tags"] if isinstance(t, str) and re.fullmatch(r"(?i)(?:\\d+x[a-z0-9]+|gpu\\d+|local-gpu\\d+|pure-cpu|0-gpu|cpu)", t.strip())]',
    '            if hw_tags:',
    '                hw = compact_text(" · ".join(hw_tags[:3]), 48)',
    '        summary_src = d.get("summary") or d.get("notes") or d.get("hypothesis") or d.get("failure_reason") or d.get("experiment_id") or ""',
    '        summary = compact_text(summary_src, 140)',
    '        entry = {',
    '            "competition": comp_raw[:96],',
    '            "ts": ts,',
    '            "status": st,',
    '            "summary": summary,',
    '        }',
    '        if hw:',
    '            entry["hardware"] = hw',
    '        cv_s = d.get("cv_score")',
    '        if is_finite_num(cv_s):',
    '            entry["cvScore"] = float(cv_s)',
    '        base_s = d.get("baseline_score") if is_finite_num(d.get("baseline_score")) else d.get("opensota_score")',
    '        if is_finite_num(base_s):',
    '            entry["baselineScore"] = float(base_s)',
    '        per_comp.setdefault(comp_raw, []).append(entry)',
    '',
    '    out = []',
    '    comp_items = sorted(per_comp.items(), key=lambda kv: max((e.get("ts") or "" for e in kv[1]), default=""), reverse=True)[:LEDGER_MAX_COMPS]',
    '    for _, entries in comp_items:',
    '        entries_sorted = sorted(entries, key=lambda e: e.get("ts") or "", reverse=True)[:LEDGER_MAX_PER_COMP]',
    '        out.extend(entries_sorted)',
    '    return {"ok": True, "entries": out}',
    '',
    'def extract_rsi_image_tag(image):',
    '    raw = str(image or "").strip()',
    '    if not raw:',
    '        return "rsi-auto"',
    '    matches = re.findall(r"(?i)(?:^|[-_:/])(v\\d+\\.\\d+(?:\\.\\d+)?)", raw)',
    '    if matches:',
    '        return compact_text(matches[-1], 32)',
    '    if ":" in raw:',
    '        tag = raw.rsplit(":", 1)[1].strip()',
    '        if tag:',
    '            return compact_text(tag, 32)',
    '    return compact_text(raw, 32)',
    '',
    'def resolve_rsi_runs_dir():',
    '    ledger_path = str(CFG.get("experimentLedgerPath") or "").strip()',
    '    if ledger_path:',
    '        parent = os.path.dirname(ledger_path)',
    '        if parent:',
    '            return parent',
    '    return DEFAULT_RSI_RUNS_DIR',
    '',
    'def read_rsi_run_checkpoint(runs_dir, run_dirs, cname):',
    '    if not runs_dir or not run_dirs or not cname:',
    '        return (None, None, None)',
    '    matched_dir = None',
    '    if cname in run_dirs:',
    '        matched_dir = cname',
    '    else:',
    '        c_low = cname.lower()',
    '        sep_cands = [d for d in run_dirs if d.lower().startswith(c_low + "-") or d.lower().startswith(c_low + "_")]',
    '        if sep_cands:',
    '            matched_dir = sorted(sep_cands, reverse=True)[0]',
    '        elif len(c_low) >= 4:',
    '            pref_cands = [d for d in run_dirs if d.lower().startswith(c_low)]',
    '            if pref_cands:',
    '                matched_dir = sorted(pref_cands, reverse=True)[0]',
    '    if not matched_dir:',
    '        return (None, None, None)',
    '    base = os.path.join(runs_dir, matched_dir)',
    '    rel_paths = (',
    '        os.path.join("work", "state", "checkpoint.json"),',
    '        os.path.join("work", "CHECKPOINT.json"),',
    '        os.path.join("work", "checkpoint.json"),',
    '        os.path.join("state", "checkpoint.json"),',
    '        "CHECKPOINT.json",',
    '    )',
    '    for rel in rel_paths:',
    '        fp = os.path.join(base, rel)',
    '        if not os.path.isfile(fp):',
    '            continue',
    '        try:',
    '            sz = os.path.getsize(fp)',
    '            if sz <= 0 or sz > RSI_CHECKPOINT_MAX_FILE_SIZE:',
    '                continue',
    '            with open(fp, "r", encoding="utf-8", errors="replace") as f:',
    '                raw = f.read(RSI_CHECKPOINT_MAX_BYTES)',
    '            obj = json.loads(raw)',
    '            if not isinstance(obj, dict):',
    '                continue',
    '            comp_raw = obj.get("competition") or obj.get("competition_slug") or obj.get("slug") or ""',
    '            comp = compact_text(comp_raw, 96) if isinstance(comp_raw, str) and comp_raw.strip() else None',
    '            stage_raw = obj.get("current_stage") or obj.get("stage") or obj.get("phase") or ""',
    '            stage = compact_text(stage_raw, 32) if isinstance(stage_raw, str) and stage_raw.strip() else None',
    '            raw_round = obj.get("current_round")',
    '            if raw_round is None:',
    '                raw_round = obj.get("round")',
    '            if raw_round is None:',
    '                raw_round = obj.get("iteration")',
    '            rnd = None',
    '            if isinstance(raw_round, bool):',
    '                rnd = None',
    '            elif is_finite_num(raw_round):',
    '                rnd = int(round(float(raw_round)))',
    '            elif isinstance(raw_round, str) and raw_round.strip():',
    '                rnd = compact_text(raw_round, 16)',
    '            return (comp, stage, rnd)',
    '        except Exception:',
    '            continue',
    '    return (None, None, None)',
    '',
    'def collect_rsi_docker():',
    '    try:',
    '        proc = subprocess.run(',
    '            ["docker", "ps", "--format", "{{json .}}"],',
    '            capture_output=True,',
    '            text=True,',
    '            timeout=3,',
    '            check=False,',
    '        )',
    '    except Exception as e:',
    '        return {"available": False, "error": safe_err_msg(e), "containers": []}',
    '    if proc.returncode != 0:',
    '        err = compact_text(proc.stderr or proc.stdout or f"docker exit {proc.returncode}", 120)',
    '        return {"available": False, "error": err or f"docker exit {proc.returncode}", "containers": []}',
    '    matched_rows = []',
    '    for ln in (proc.stdout or "").splitlines():',
    '        ln = ln.strip()',
    '        if not ln:',
    '            continue',
    '        try:',
    '            d = json.loads(ln)',
    '        except Exception:',
    '            continue',
    '        if not isinstance(d, dict):',
    '            continue',
    '        image = str(d.get("Image") or "").strip()',
    '        if "rsi-auto" not in image.lower():',
    '            continue',
    '        cname = compact_text(str(d.get("Names") or "").lstrip("/"), 80)',
    '        if not cname:',
    '            continue',
    '        matched_rows.append((cname, image, d))',
    '    if not matched_rows:',
    '        return {"available": True, "containers": []}',
    '    runs_dir = resolve_rsi_runs_dir()',
    '    run_dirs = []',
    '    if runs_dir and os.path.isdir(runs_dir):',
    '        try:',
    '            run_dirs = [e for e in os.listdir(runs_dir) if os.path.isdir(os.path.join(runs_dir, e))]',
    '        except Exception:',
    '            run_dirs = []',
    '    containers_out = []',
    '    for cname, image, d in matched_rows[:RSI_DOCKER_MAX_CONTAINERS]:',
    '        status_text = compact_text(d.get("Status") or d.get("RunningFor") or "", 48)',
    '        cp_comp, cp_stage, cp_round = read_rsi_run_checkpoint(runs_dir, run_dirs, cname)',
    '        rec = {',
    '            "containerName": cname,',
    '            "imageTag": extract_rsi_image_tag(image),',
    '            "statusText": status_text,',
    '            "competition": cp_comp,',
    '        }',
    '        if cp_stage:',
    '            rec["stage"] = cp_stage',
    '        if cp_round is not None:',
    '            rec["round"] = cp_round',
    '        containers_out.append(rec)',
    '    return {"available": True, "containers": containers_out}',
    '',
    'def main():',
    '    db_path = CFG["dbPath"]',
    '    db_username = (CFG.get("dbUsername") or "").strip()',
    '    if not db_path or not os.path.isfile(db_path):',
    '        raise RuntimeError(f"SQLite database not found: {db_path}")',
    '    uri = "file:" + quote(db_path, safe="/") + "?mode=ro"',
    '    conn = sqlite3.connect(uri, uri=True, timeout=5.0)',
    '    conn.row_factory = sqlite3.Row',
    '    conn.execute("PRAGMA query_only = ON;")',
    '    conn.execute("PRAGMA busy_timeout = 5000;")',
    '    as_of = parse_utc_datetime(CFG.get("nowIso")) or datetime.datetime.now(datetime.timezone.utc)',
    '    today_utc_start = as_of.astimezone(datetime.timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)',
    '    yesterday_utc_start = today_utc_start - datetime.timedelta(days=1)',
    '    next_reset_utc = today_utc_start + datetime.timedelta(days=1)',
    '    next_reset_iso = next_reset_utc.strftime("%Y-%m-%dT%H:%M:%SZ")',
    '',
    '    if db_username:',
    '        user = conn.execute("SELECT id, username FROM users WHERE lower(username)=lower(?) AND disabled=0 LIMIT 1", (db_username,)).fetchone()',
    '    else:',
    '        user = conn.execute("SELECT id, username FROM users WHERE is_admin=1 AND disabled=0 ORDER BY created_at, id LIMIT 1").fetchone()',
    '        if not user:',
    '            user = conn.execute("SELECT id, username FROM users WHERE disabled=0 ORDER BY created_at, id LIMIT 1").fetchone()',
    '    if not user:',
    '        raise RuntimeError("No active workspace user found in dashboard.db")',
    '    user_id = user["id"]',
    '',
    '    acct_rows = conn.execute("SELECT id, name, team_name, is_test, created_at FROM accounts WHERE user_id=? ORDER BY created_at, id", (user_id,)).fetchall()',
    '    accounts = [{',
    '        "id": r["id"],',
    '        "name": r["name"],',
    '        "teamName": r["team_name"] or "",',
    '        "isTest": bool(r["is_test"]),',
    '        "createdAt": r["created_at"]',
    '    } for r in acct_rows]',
    '    acct_ids = [a["id"] for a in accounts]',
    '',
    '    group_rows = conn.execute("SELECT id, name FROM competition_groups WHERE user_id=? ORDER BY created_at, id", (user_id,)).fetchall()',
    '    group_items_map = {}',
    '    slug_groups = {}',
    '    for r in conn.execute("SELECT gi.group_id, gi.slug, g.name FROM competition_group_items gi JOIN competition_groups g ON g.id=gi.group_id WHERE g.user_id=?", (user_id,)):',
    '        group_items_map.setdefault(r["group_id"], []).append(r["slug"])',
    '        slug_groups.setdefault(r["slug"], []).append((r["group_id"], r["name"]))',
    '    groups = [{"id": g["id"], "name": g["name"], "slugs": sorted(set(group_items_map.get(g["id"], [])))} for g in group_rows]',
    '',
    '    comp_rows = conn.execute(',
    '        "SELECT co.*, uc.direction AS user_direction FROM competitions co JOIN user_competitions uc ON co.slug=uc.slug WHERE uc.user_id=? ORDER BY co.status, co.title",',
    '        (user_id,)',
    '    ).fetchall()',
    '    comp_slugs = {r["slug"] for r in comp_rows}',
    '',
    '    acct_name_by_id = {a["id"]: a["name"] for a in accounts}',
    '    subs_map = {}',
    '    today_subs_by_key = {}',
    '    yesterday_subs_by_key = {}',
    '    cloud_scoring_by_slug = {}',
    '    cloud_scoring_ok = True',
    '    if acct_ids:',
    '        ph = ",".join("?" for _ in acct_ids)',
    '        has_sub_status = False',
    '        try:',
    '            sub_cols = {row[1] for row in conn.execute("PRAGMA table_info(submissions)").fetchall()}',
    '            has_sub_status = "status" in sub_cols',
    '        except Exception:',
    '            has_sub_status = False',
    '            cloud_scoring_ok = False',
    '        sub_select = "SELECT slug, account_id, board, ref, score, submitted_at, status FROM submissions" if has_sub_status else "SELECT slug, account_id, board, ref, score, submitted_at FROM submissions"',
    '        pending_by_slug = {}',
    '        for r in conn.execute(f"{sub_select} WHERE account_id IN ({ph}) ORDER BY submitted_at ASC, ref ASC", acct_ids):',
    '            if r["slug"] in comp_slugs:',
    '                rd = dict(r)',
    '                subs_map.setdefault((r["slug"], r["account_id"], r["board"]), []).append(rd)',
    '                sub_dt = parse_utc_datetime(rd.get("submitted_at"))',
    '                if sub_dt is not None and today_utc_start <= sub_dt < next_reset_utc:',
    '                    ref_raw = rd.get("ref")',
    '                    board_name = rd.get("board") or ""',
    '                    ref_key = str(ref_raw).strip() if ref_raw is not None and str(ref_raw).strip() else f"ts:{sub_dt.isoformat()}:{board_name}"',
    '                    st_norm_q = str(rd.get("status") or "").strip().upper() if has_sub_status else ""',
    '                    row_counts_quota = is_finite_num(rd.get("score")) or (st_norm_q not in QUOTA_EXCLUDED_SUB_STATUSES)',
    '                    t_bucket = today_subs_by_key.setdefault((r["slug"], r["account_id"]), {})',
    '                    prev_sub = t_bucket.get(ref_key)',
    '                    if prev_sub is None:',
    '                        t_bucket[ref_key] = {"dt": sub_dt, "valid": row_counts_quota}',
    '                    else:',
    '                        if sub_dt < prev_sub["dt"]:',
    '                            prev_sub["dt"] = sub_dt',
    '                        if row_counts_quota:',
    '                            prev_sub["valid"] = True',
    '                elif sub_dt is not None and yesterday_utc_start <= sub_dt < today_utc_start:',
    '                    st_norm_q = str(rd.get("status") or "").strip().upper() if has_sub_status else ""',
    '                    row_counts_quota = is_finite_num(rd.get("score")) or (st_norm_q not in QUOTA_EXCLUDED_SUB_STATUSES)',
    '                    if row_counts_quota:',
    '                        ref_raw = rd.get("ref")',
    '                        board_name = rd.get("board") or ""',
    '                        ref_key = str(ref_raw).strip() if ref_raw is not None and str(ref_raw).strip() else f"ts:{sub_dt.isoformat()}:{board_name}"',
    '                        yesterday_subs_by_key.setdefault((r["slug"], r["account_id"]), set()).add(ref_key)',
    '                if has_sub_status and r["board"] == "public" and not is_finite_num(r["score"]):',
    '                    st_norm = str(rd.get("status") or "").strip().upper()',
    '                    if st_norm in ("", "PENDING", "RUNNING", "SCORING", "QUEUED"):',
    '                        dt = parse_ts(rd.get("submitted_at"))',
    '                        if dt is not None:',
    '                            age_sec = (as_of - dt).total_seconds()',
    '                            if -300.0 <= age_sec <= 86400.0:',
    '                                pending_by_slug.setdefault(r["slug"], []).append({',
    '                                    "accountName": compact_text(acct_name_by_id.get(r["account_id"], ""), 48),',
    '                                    "submittedAt": compact_iso(rd.get("submitted_at"))',
    '                                })',
    '        for slug_k, p_list in pending_by_slug.items():',
    '            p_list.sort(key=lambda x: x.get("submittedAt") or "", reverse=True)',
    '            cloud_scoring_by_slug[slug_k] = {',
    '                "count": len(p_list),',
    '                "items": p_list[:3]',
    '            }',
    '',
    '    ranks_map = {}',
    '    if acct_ids:',
    '        ph = ",".join("?" for _ in acct_ids)',
    '        for r in conn.execute(f"SELECT slug, account_id, board, rank, total, score, ranked_at, source FROM ranks WHERE account_id IN ({ph})", acct_ids):',
    '            if r["slug"] in comp_slugs:',
    '                ranks_map[(r["slug"], r["account_id"], r["board"])] = dict(r)',
    '',
    '    sync_map = {}',
    '    db_last_refresh = None',
    '    if acct_ids:',
    '        ph = ",".join("?" for _ in acct_ids)',
    '        for r in conn.execute(f"SELECT slug, account_id, last_success, error FROM account_sync WHERE account_id IN ({ph})", acct_ids):',
    '            if r["slug"] in comp_slugs:',
    '                sync_map[(r["slug"], r["account_id"])] = dict(r)',
    '                ls = r["last_success"]',
    '                if ls and (db_last_refresh is None or ls > db_last_refresh):',
    '                    db_last_refresh = ls',
    '',
    '    lb_map = {}',
    '    for r in conn.execute("SELECT slug, board, captured_at, status, rows_json, total, error FROM open_leaderboards"):',
    '        if r["slug"] in comp_slugs and r["board"] in ("public", "private"):',
    '            row_d = dict(r)',
    '            try:',
    '                rows = json.loads(row_d.pop("rows_json") or "[]")',
    '            except Exception:',
    '                rows = []',
    '            sorted_scores = []',
    '            if row_d.get("status") == "complete":',
    '                try:',
    '                    sorted_scores = sorted(decimal.Decimal(str(x["score"])) for x in rows)',
    '                except Exception:',
    '                    sorted_scores = []',
    '            lb_map[(r["slug"], r["board"])] = (row_d, rows, sorted_scores)',
    '',
    '    cand_map = {}',
    '    cand_cols = table_columns(conn, "candidates")',
    '    cs_cols = table_columns(conn, "candidate_scores")',
    '    cand_ts_sql = "".join(f", c.{col}" for col in ("scored_at", "last_run_at") if col in cand_cols)',
    '    cand_details_sql = ", cs.details_json" if "details_json" in cs_cols else ""',
    '    for r in conn.execute(f"SELECT c.slug, c.url, c.title, c.author, c.votes{cand_ts_sql}, cs.board, cs.score, cs.source, cs.discovered_at{cand_details_sql} FROM candidates c JOIN candidate_scores cs ON cs.slug=c.slug AND cs.url=c.url"):',
    '        if r["slug"] in comp_slugs:',
    '            cand_map.setdefault((r["slug"], r["board"]), []).append(dict(r))',
    '',
    '    ubench_map = {}',
    '    for r in conn.execute("SELECT slug, board, score, code_url, author, source, verified_at FROM user_benchmarks WHERE user_id=?", (user_id,)):',
    '        if r["slug"] in comp_slugs:',
    '            ubench_map[(r["slug"], r["board"])] = dict(r)',
    '',
    '    qmeta_limit, qmeta_disabled, catalog_limit, quota_checks_map, checks_slug_limit = load_quota_metadata(conn, comp_slugs, acct_ids)',
    '',
    '    private_available = any(b == "private" for (_, _, b) in ranks_map.keys()) or any(',
    '        b == "private" and any(s.get("score") is not None for s in subs) for (_, _, b), subs in subs_map.items()',
    '    ) or any(b == "private" and (lb[0].get("total") or 0) > 0 for (_, b), lb in lb_map.items())',
    '',
    '    competitions = []',
    '    for raw in comp_rows:',
    '        item = dict(raw)',
    '        slug = item["slug"]',
    '        status = effective_status(item, as_of)',
    '        direction = item["user_direction"] or item.get("direction")',
    '        if direction not in ("higher", "lower"):',
    '            direction = None',
    '        awards_medals = bool(item["awards_medals"]) if item.get("awards_medals") is not None else None',
    '        has_leaderboard = bool(item["has_leaderboard"]) if item.get("has_leaderboard") is not None else None',
    '        deadline_dt = parse_ts(item.get("deadline")) if status == "closed" else None',
    '',
    '        pub_lb_entry = lb_map.get((slug, "public"))',
    '        pub_boundary = compute_boundary(direction, pub_lb_entry[0], pub_lb_entry[1]) if pub_lb_entry else None',
    '        # competitions columns come from `co.*`, so legacy schemas without round/reset columns degrade to None.',
    '        comp_reset_dt = parse_utc_datetime(item.get("leaderboard_reset_at"))',
    '        comp_min_lb_sub_id = item.get("lb_min_submission_id")',
    '        round_info = build_round_info(item)',
    '',
    '        pub_cells = {}',
    '        priv_cells = {}',
    '        scored_subs_by_cell = {}',
    '        latest_ts = None',
    '        for acct in accounts:',
    '            aid = acct["id"]',
    '            for b_name, bucket in (("public", pub_cells), ("private", priv_cells)):',
    '                rk_raw = ranks_map.get((slug, aid, b_name))',
    '                subs = filter_current_round_subs(subs_map.get((slug, aid, b_name), []), direction, b_name, comp_reset_dt, rk_raw)',
    '                scored = [s for s in subs if is_finite_num(s.get("score"))]',
    '                scored_subs_by_cell[(aid, b_name)] = scored',
    '                rk_obj = None',
    '                if rk_raw and type(rk_raw.get("rank")) is int and type(rk_raw.get("total")) is int and 0 < rk_raw["rank"] <= rk_raw["total"]:',
    '                    valid_private = True',
    '                    if b_name == "private" and status == "closed":',
    '                        valid_private = is_final_snapshot(rk_raw.get("ranked_at"), deadline_dt, as_of)',
    '                    if valid_private:',
    '                        rk_obj = {',
    '                            "rank": rk_raw["rank"],',
    '                            "total": rk_raw["total"],',
    '                            "score": float(rk_raw["score"]) if is_finite_num(rk_raw.get("score")) else None,',
    '                            "rankedAt": rk_raw.get("ranked_at"),',
    '                            "source": rk_raw.get("source")',
    '                        }',
    '                best_sub = None',
    '                if scored:',
    '                    if direction == "higher":',
    '                        best_sub = min(scored, key=lambda x: (-x["score"], x.get("submitted_at") or "9999", str(x.get("ref") or "")))',
    '                    elif direction == "lower":',
    '                        best_sub = min(scored, key=lambda x: (x["score"], x.get("submitted_at") or "9999", str(x.get("ref") or "")))',
    '                    elif b_name == "private":',
    '                        best_sub = scored[-1]',
    '                # Prefer authoritative official leaderboard score (ranks.score) over anomalous/unselected submission scores.',
    '                effective_score = None',
    '                best_at = None',
    '                if rk_obj and is_finite_num(rk_obj.get("score")):',
    '                    effective_score = float(rk_obj["score"])',
    '                    rk_sk = score_key(effective_score)',
    '                    matched_sub = next((s for s in scored if score_key(s["score"]) == rk_sk), None)',
    '                    best_at = matched_sub["submitted_at"] if matched_sub else rk_obj.get("rankedAt")',
    '                elif best_sub:',
    '                    effective_score = float(best_sub["score"])',
    '                    best_at = best_sub.get("submitted_at")',
    '                elif rk_obj:',
    '                    best_at = rk_obj.get("rankedAt")',
    '                sub_refs = {s["ref"] for s in subs if s.get("ref") is not None}',
    '                if best_at and (latest_ts is None or best_at > latest_ts):',
    '                    latest_ts = best_at',
    '                bucket[aid] = {',
    '                    "bestScore": effective_score,',
    '                    "bestAt": best_at,',
    '                    "submissionCount": len(sub_refs),',
    '                    "rank": rk_obj,',
    '                    "medal": None,',
    '                    "unofficialMedal": None',
    '                }',
    '',
    '        normalize_tied_ranks(pub_cells)',
    '        for b_name, bucket in (("public", pub_cells), ("private", priv_cells)):',
    '            lb_entry = lb_map.get((slug, b_name))',
    '            lb_row, lb_rows, sorted_scores = lb_entry if lb_entry else (None, [], [])',
    '            lb_for_proj = lb_row',
    '            if b_name == "private" and status == "closed" and lb_row:',
    '                if not is_final_snapshot(lb_row.get("captured_at"), deadline_dt, as_of):',
    '                    lb_for_proj = None',
    '            b_boundary = pub_boundary if b_name == "public" else None',
    '            for aid, cell in bucket.items():',
    '                rk = cell.get("rank")',
    '                # Strictly require verified official rank.score (never project unselected private submissions when ranks.score is absent)',
    '                if rk and is_finite_num(rk.get("score")) and direction in ("higher", "lower"):',
    '                    rk_sc = float(rk["score"])',
    '                    proj_rk = project_score(rk_sc, direction, lb_for_proj, sorted_scores, lb_rows)',
    '                    if proj_rk and proj_rk[0] <= rk["rank"]:',
    '                        rk["rankMin"] = proj_rk[0]',
    '                        rk["percentMin"] = round(proj_rk[2], 4)',
    '                tier = medal_for_rank(rk["rank"], rk["total"]) if rk else None',
    '                cell["medal"] = tier if awards_medals is True else None',
    '                cell["unofficialMedal"] = tier if awards_medals is False else None',
    '                iters, raw_scored_cnt = build_board_iterations(',
    '                    scored_subs_by_cell.get((aid, b_name), []),',
    '                    direction,',
    '                    rk,',
    '                    cell.get("bestScore"),',
    '                    lb_for_proj,',
    '                    sorted_scores,',
    '                    b_boundary',
    '                )',
    '                if iters:',
    '                    cell["iterations"] = iters',
    '                    cell["scoredSubmissionCount"] = raw_scored_cnt',
    '',
    '        acct_entries = {}',
    '        for acct in accounts:',
    '            aid = acct["id"]',
    '            sync_row = sync_map.get((slug, aid))',
    '            ls = sync_row.get("last_success") if sync_row else None',
    '            if ls and (latest_ts is None or ls > latest_ts):',
    '                latest_ts = ls',
    '            pub_c = pub_cells[aid]',
    '            priv_c = priv_cells[aid]',
    '            has_data = (',
    '                pub_c["bestScore"] is not None or pub_c["rank"] is not None or pub_c["submissionCount"] > 0',
    '                or priv_c["bestScore"] is not None or priv_c["rank"] is not None or priv_c["submissionCount"] > 0',
    '            )',
    '            if has_data:',
    '                acct_entries[aid] = {',
    '                    "accountId": aid,',
    '                    "accountName": acct["name"],',
    '                    "teamName": acct["teamName"],',
    '                    "isTest": acct["isTest"],',
    '                    "public": pub_c,',
    '                    "private": priv_c,',
    '                    "lastSyncAt": ls,',
    '                    "syncError": sync_row.get("error") if sync_row else None',
    '                }',
    '',
    '        leaders = {"public": None, "private": None}',
    '        medal_cutoffs = {"public": None, "private": None}',
    '        open_sota = {"public": None, "private": None}',
    '        for b_name in ("public", "private"):',
    '            lb_entry = lb_map.get((slug, b_name))',
    '            lb_row, lb_rows, sorted_scores = lb_entry if lb_entry else (None, [], [])',
    '            lb_for_sota = None',
    '            if lb_row:',
    '                allow_lb = True',
    '                if b_name == "private" and status == "closed":',
    '                    allow_lb = is_final_snapshot(lb_row.get("captured_at"), deadline_dt, as_of)',
    '                if allow_lb:',
    '                    lb_for_sota = lb_row',
    '                    leaders[b_name] = compute_leader(lb_row, lb_rows)',
    '                    medal_cutoffs[b_name] = compute_medal_cutoffs(lb_row, lb_rows)',
    '            boundary_best = pub_boundary if b_name == "public" else None',
    '            cands = cand_map.get((slug, b_name), [])',
    '            eligible = []',
    '            for c in cands:',
    '                sc = c.get("score")',
    '                src = str(c.get("source") or "")',
    '                if not src.startswith("kaggle_") or not is_finite_num(sc):',
    '                    continue',
    '                if b_name == "public" and open_sota_filter_reason(c, sc, direction, boundary_best, comp_reset_dt, comp_min_lb_sub_id, status) is not None:',
    '                    continue',
    '                eligible.append(c)',
    '            if eligible and direction in ("higher", "lower"):',
    '                best_c = sorted(',
    '                    eligible,',
    '                    key=lambda c: ((-c["score"] if direction == "higher" else c["score"]), -(c.get("votes") or 0), c.get("url") or "")',
    '                )[0]',
    '                try:',
    '                    details = json.loads(best_c.get("details_json") or "{}")',
    '                except Exception:',
    '                    details = {}',
    '                proj = project_score(best_c["score"], direction, lb_for_sota, sorted_scores, lb_rows)',
    '                open_sota[b_name] = {',
    '                    "board": b_name,',
    '                    "score": float(best_c["score"]),',
    '                    "title": best_c.get("title") or "开源最佳方案",',
    '                    "url": sanitize_kaggle_code_url(best_c.get("url"), details),',
    '                    "author": best_c.get("author"),',
    '                    "source": best_c.get("source") or "kaggle",',
    '                    "discoveredAt": best_c.get("discovered_at"),',
    '                    "projectedRankMin": proj[0] if proj else None,',
    '                    "projectedTotal": proj[1] if proj else None,',
    '                    "projectedPercent": proj[2] if proj else None',
    '                }',
    '            else:',
    '                ub = ubench_map.get((slug, b_name))',
    '                if ub and is_finite_num(ub.get("score")):',
    '                    proj = project_score(ub["score"], direction, lb_for_sota, sorted_scores, lb_rows)',
    '                    open_sota[b_name] = {',
    '                        "board": b_name,',
    '                        "score": float(ub["score"]),',
    '                        "title": "手工基准 (" + (ub.get("author") or "benchmark") + ")",',
    '                        "url": ub.get("code_url"),',
    '                        "author": ub.get("author"),',
    '                        "source": ub.get("source") or "manual",',
    '                        "discoveredAt": ub.get("verified_at"),',
    '                        "projectedRankMin": proj[0] if proj else None,',
    '                        "projectedTotal": proj[1] if proj else None,',
    '                        "projectedPercent": proj[2] if proj else None',
    '                    }',
    '',
    '        g_pairs = slug_groups.get(slug, [])',
    '        for b_name, bucket in (("public", pub_cells), ("private", priv_cells)):',
    '            os_rec = open_sota.get(b_name)',
    '            if os_rec and is_finite_num(os_rec.get("score")) and type(os_rec.get("projectedRankMin")) is int:',
    '                os_sk = score_key(os_rec["score"])',
    '                for cell in bucket.values():',
    '                    rk = cell.get("rank")',
    '                    if rk and rk.get("rankMin") is None and is_finite_num(rk.get("score")):',
    '                        if score_key(rk["score"]) == os_sk and os_rec["projectedRankMin"] <= rk["rank"]:',
    '                            rk["rankMin"] = os_rec["projectedRankMin"]',
    '                            if is_finite_num(os_rec.get("projectedPercent")):',
    '                                rk["percentMin"] = round(float(os_rec["projectedPercent"]), 4)',
    '        comp_obj = {',
    '            "slug": slug,',
    '            "title": item.get("title") or slug,',
    '            "url": f"https://www.kaggle.com/competitions/{slug}",',
    '            "metric": item.get("metric"),',
    '            "direction": direction,',
    '            "deadline": item.get("deadline"),',
    '            "teamCount": item.get("team_count"),',
    '            "status": status,',
    '            "awardsMedals": awards_medals,',
    '            "hasLeaderboard": has_leaderboard,',
    '            "groupIds": [gid for gid, _ in g_pairs],',
    '            "groupNames": [gname for _, gname in g_pairs],',
    '            "accounts": acct_entries,',
    '            "openSota": open_sota,',
    '            "leader": leaders,',
    '            "medalCutoffs": medal_cutoffs,',
    '            "lastUpdatedAt": latest_ts',
    '        }',
    '        raw_prize = compact_text(item.get("prize"), 48)',
    '        raw_reward = compact_text(item.get("reward_text"), 48)',
    '        raw_prize_usd = item.get("prize_usd")',
    '        if raw_prize:',
    '            comp_obj["prize"] = raw_prize',
    '        if raw_reward and raw_reward != raw_prize:',
    '            comp_obj["rewardText"] = raw_reward',
    '        if is_finite_num(raw_prize_usd) and float(raw_prize_usd) >= 0:',
    '            comp_obj["prizeUsd"] = float(raw_prize_usd)',
    '        competitions.append(comp_obj)',
    '        if round_info:',
    '            competitions[-1]["roundInfo"] = round_info',
    '        daily_quota = build_daily_quota(',
    '            slug, item, status, has_leaderboard, accounts, today_subs_by_key, yesterday_subs_by_key, sync_map,',
    '            qmeta_limit, qmeta_disabled, catalog_limit, quota_checks_map, checks_slug_limit,',
    '            today_utc_start, next_reset_utc, next_reset_iso',
    '        )',
    '        if daily_quota:',
    '            competitions[-1]["dailyQuota"] = daily_quota',
    '',
    '    conn.close()',
    '    payload = {',
    '        "workspaceUser": user["username"],',
    '        "dbLastRefreshAt": db_last_refresh,',
    '        "privateAvailable": private_available,',
    '        "accounts": accounts,',
    '        "groups": groups,',
    '        "competitions": competitions',
    '    }',
    '    if CFG.get("enableTracking"):',
    '        payload["gpuPool"] = collect_gpu_pool(as_of)',
    '        payload["ledger"] = collect_experiment_ledger()',
    '        payload["cloudScoring"] = {"ok": cloud_scoring_ok, "bySlug": cloud_scoring_by_slug}',
    '        payload["rsiDocker"] = collect_rsi_docker()',
    '    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))',
    '',
    'if __name__ == "__main__":',
    '    main()',
    ''
  ].join('\n')
}

export function defaultExecRunner(
  file: string,
  args: string[],
  options: CommandExecOptions
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0

    const child: ChildProcess = spawn(file, args, {
      env: options.env as NodeJS.ProcessEnv | undefined,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore kill error
      }
      try {
        child.stdin?.destroy()
      } catch {
        // ignore stdin destroy error
      }
      const err = new Error(`Command timed out after ${options.timeout}ms`) as Error & {
        killed?: boolean
        code?: string
        stderr?: string
      }
      err.killed = true
      err.code = 'ETIMEDOUT'
      err.stderr = stderr
      reject(err)
    }, Math.max(1000, options.timeout))

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= options.maxBuffer) {
        stdout += chunk.toString('utf8')
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes <= options.maxBuffer) {
        stderr += chunk.toString('utf8')
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const err = new Error(stderr.trim() || `Command exited with code ${code ?? 'null'}`) as Error & {
        code?: number | string | null
        signal?: NodeJS.Signals | null
        stderr?: string
      }
      err.code = code
      err.signal = signal
      err.stderr = stderr
      reject(err)
    })

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE / ERR_STREAM_DESTROYED when child (e.g. ssh) exits before consuming stdin.
        // Promise settlement stays owned by child close/error/timeout so stderr & exit code are preserved.
      })
      try {
        if (options.input !== undefined) {
          child.stdin.end(options.input, 'utf8')
        } else {
          child.stdin.end()
        }
      } catch {
        // ignore sync EPIPE / destroyed stream error
      }
    }
  })
}

export function summarizeExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err || '未知错误')
  const e = err as {
    killed?: boolean
    signal?: string
    code?: string | number
    stderr?: string
    message?: string
  }
  if (e.killed || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT') {
    return 'SSH 连接或只读查询超时'
  }
  const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : ''
  if (stderr) {
    const line = stderr
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('Warning: Permanently added'))
    if (line) return line.slice(0, 160)
  }
  return (e.message || '执行失败').split('\n')[0].slice(0, 160)
}

interface RawRemoteGpuPool {
  ok?: boolean
  error?: string | null
  sampledAt?: number | null
  leases?: Array<{
    server?: string
    gpuIndex?: number
    gpuModel?: string
    utilPercent?: number | null
    memUsedMb?: number | null
    memTotalMb?: number | null
    tempC?: number | null
    powerW?: number | null
    taskName?: string
    leaseId?: string
    ttlRemainingSec?: number | null
    createdAt?: string | null
  }>
}

interface RawRemoteLedgerEntry {
  competition?: string
  ts?: string
  status?: string
  hardware?: string | null
  summary?: string
  cvScore?: number | null
  baselineScore?: number | null
}

interface RawRemoteLedger {
  ok?: boolean
  error?: string | null
  entries?: RawRemoteLedgerEntry[]
}

interface RawRemoteCloudScoring {
  ok?: boolean
  error?: string | null
  bySlug?: Record<
    string,
    {
      count?: number
      items?: Array<{
        accountName?: string
        submittedAt?: string
      }>
    }
  >
}

interface RawRemoteRsiDockerContainer {
  containerName?: string
  imageTag?: string
  statusText?: string
  competition?: string | null
  stage?: string | null
  round?: number | string | null
}

interface RawRemoteRsiDocker {
  available?: boolean
  error?: string | null
  containers?: RawRemoteRsiDockerContainer[]
}

interface RawRemotePayload {
  workspaceUser?: string | null
  dbLastRefreshAt?: string | null
  privateAvailable?: boolean
  accounts?: KaggleAccount[]
  groups?: CompetitionGroup[]
  competitions?: CompetitionRecord[]
  gpuPool?: RawRemoteGpuPool | null
  ledger?: RawRemoteLedger | null
  cloudScoring?: RawRemoteCloudScoring | null
  rsiDocker?: RawRemoteRsiDocker | null
}

export interface OrcaItemsCollectResult {
  ok: boolean
  error?: string | null
  botName: string
  items: OrcaItemSummary[]
}

function truncateText(raw: string | null | undefined, maxLen: number): string {
  const s = (raw || '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function countActiveDispatches(links: unknown): number {
  if (!Array.isArray(links)) return 0
  let count = 0
  for (const link of links) {
    if (!link || typeof link !== 'object') continue
    const l = link as { kind?: unknown; state?: unknown }
    if (l.kind !== 'dispatch') continue
    const st = typeof l.state === 'string' ? l.state.trim().toLowerCase() : ''
    if (st && !INACTIVE_DISPATCH_STATES.has(st)) {
      count += 1
    }
  }
  return count
}

export function parseOrcaBotItemsOutput(
  stdout: string,
  botName: string,
  knownSlugs: readonly string[]
): OrcaItemsCollectResult {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { ok: false, error: 'orca bot item list 返回为空', botName, items: [] }
  }
  const startIdx = trimmed.indexOf('{')
  const jsonStr = startIdx >= 0 ? trimmed.slice(startIdx) : trimmed
  const parsed = JSON.parse(jsonStr) as {
    ok?: boolean
    error?: string
    result?: { items?: unknown[] }
    items?: unknown[]
  }
  if (parsed.ok === false) {
    return {
      ok: false,
      error: truncateText(parsed.error || 'orca bot item list 失败', 120),
      botName,
      items: []
    }
  }
  const rawItems = Array.isArray(parsed.result?.items)
    ? parsed.result.items
    : Array.isArray(parsed.items)
      ? parsed.items
      : []

  const items: OrcaItemSummary[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue
    const it = raw as {
      number?: unknown
      status?: unknown
      title?: unknown
      description?: unknown
      wait?: { text?: unknown; at?: unknown } | null
      links?: unknown
    }
    if (typeof it.number !== 'number' || !Number.isInteger(it.number)) continue
    const title = truncateText(typeof it.title === 'string' ? it.title : `#${it.number}`, 120)
    const description = typeof it.description === 'string' ? it.description : ''
    const status = normalizeOrcaItemStatus(it.status)
    const matchedSlug = matchCompetitionSlugForItem(description, title, knownSlugs)
    const summary: OrcaItemSummary = {
      number: it.number,
      status,
      title,
      activeWorkers: countActiveDispatches(it.links)
    }
    if (it.wait && typeof it.wait.text === 'string' && it.wait.text.trim()) {
      summary.waitText = truncateText(it.wait.text, 160)
    }
    if (it.wait && typeof it.wait.at === 'number' && Number.isFinite(it.wait.at)) {
      summary.waitAt = it.wait.at
    }
    if (matchedSlug) {
      summary.matchedSlug = matchedSlug
    }
    items.push(summary)
  }

  return { ok: true, botName, items }
}

export async function collectOrcaBotItems(
  orcaBin: string,
  botName: string,
  knownSlugs: readonly string[],
  runner: CommandExecFn = defaultExecRunner,
  timeoutMs = 4000
): Promise<OrcaItemsCollectResult> {
  const safeBot = sanitizeOrcaBotName(botName, 'rsi-kaggle')
  try {
    const { stdout } = await runner(
      orcaBin,
      ['bot', 'item', 'list', '--bot', safeBot, '--json'],
      {
        timeout: Math.max(1500, timeoutMs),
        maxBuffer: 4 * 1024 * 1024,
        env: buildExecEnv()
      }
    )
    return parseOrcaBotItemsOutput(stdout, safeBot, knownSlugs)
  } catch (err) {
    return {
      ok: false,
      error: summarizeExecError(err),
      botName: safeBot,
      items: []
    }
  }
}

export function resolveRsiDockerCompetition(
  rawCompetition: string | null | undefined,
  containerName: string,
  knownSlugs: readonly string[]
): string | null {
  const cpText = typeof rawCompetition === 'string' ? rawCompetition.trim() : ''
  if (cpText) {
    if (knownSlugs.length > 0) {
      const exact = knownSlugs.find((s) => s.toLowerCase() === cpText.toLowerCase())
      if (exact) return exact
      const matched = matchCompetitionSlugFromText(cpText, knownSlugs)
      if (matched) return matched
    } else {
      return truncateText(cpText, 96)
    }
  }
  if (knownSlugs.length > 0 && containerName) {
    const byName = matchCompetitionSlugFromText(containerName, knownSlugs)
    if (byName) return byName
  }
  return null
}

export function buildOptimizationTrackingSnapshot(
  rawGpuPool: RawRemoteGpuPool | null | undefined,
  rawLedger: RawRemoteLedger | null | undefined,
  orcaItems: OrcaItemsCollectResult | null | undefined,
  settings: PluginSettings,
  knownSlugs: readonly string[],
  nowMs: number,
  rawCloudScoring?: RawRemoteCloudScoring | null,
  rawRsiDocker?: RawRemoteRsiDocker | null
): OptimizationTrackingSnapshot | null {
  if (!settings.enableOptimizationTracking) return null

  let gpuPoolSection: OptimizationTrackingSnapshot['gpuPool'] = null
  if (rawGpuPool) {
    const matchedLeases: GpuLeaseRecord[] = []
    const unmatchedLeases: GpuLeaseRecord[] = []
    const rawLeases = Array.isArray(rawGpuPool.leases) ? rawGpuPool.leases : []
    for (const rl of rawLeases) {
      if (!rl || typeof rl.gpuIndex !== 'number' || !Number.isInteger(rl.gpuIndex)) continue
      const taskName = truncateText(rl.taskName || '', 120)
      const matchedSlug = matchCompetitionSlugFromText(taskName, knownSlugs)
      const rec: GpuLeaseRecord = {
        server: normalizeServerName(rl.server),
        gpuIndex: rl.gpuIndex,
        taskName
      }
      if (rl.gpuModel) rec.gpuModel = rl.gpuModel
      if (typeof rl.utilPercent === 'number' && Number.isFinite(rl.utilPercent)) {
        rec.utilPercent = Math.round(rl.utilPercent)
      }
      if (typeof rl.memUsedMb === 'number' && Number.isFinite(rl.memUsedMb)) {
        rec.memUsedMb = Math.round(rl.memUsedMb)
      }
      if (typeof rl.memTotalMb === 'number' && Number.isFinite(rl.memTotalMb)) {
        rec.memTotalMb = Math.round(rl.memTotalMb)
      }
      if (typeof rl.tempC === 'number' && Number.isFinite(rl.tempC)) {
        rec.tempC = Math.round(rl.tempC)
      }
      if (typeof rl.powerW === 'number' && Number.isFinite(rl.powerW)) {
        rec.powerW = rl.powerW
      }
      if (rl.leaseId) rec.leaseId = rl.leaseId
      if (typeof rl.ttlRemainingSec === 'number' && Number.isFinite(rl.ttlRemainingSec)) {
        rec.ttlRemainingSec = Math.round(rl.ttlRemainingSec)
      }
      if (rl.createdAt) rec.createdAt = rl.createdAt
      if (matchedSlug) {
        rec.matchedSlug = matchedSlug
        matchedLeases.push(rec)
      } else {
        unmatchedLeases.push(rec)
      }
    }

    gpuPoolSection = {
      ok: Boolean(rawGpuPool.ok),
      ...(rawGpuPool.error ? { error: rawGpuPool.error } : {}),
      ...(typeof rawGpuPool.sampledAt === 'number' ? { sampledAt: rawGpuPool.sampledAt } : {}),
      ...(settings.gpuPoolOwner ? { ownerFilter: settings.gpuPoolOwner } : {}),
      activeLeaseCount: matchedLeases.length + unmatchedLeases.length,
      leases: matchedLeases,
      unmatchedLeases
    }
  }

  let ledgerSection: OptimizationTrackingSnapshot['ledger'] = null
  if (rawLedger) {
    const bySlug: Record<string, ExperimentLedgerEntry[]> = {}
    const rawEntries = Array.isArray(rawLedger.entries) ? rawLedger.entries : []
    for (const reEntry of rawEntries) {
      if (!reEntry || !reEntry.competition) continue
      const slug = matchCompetitionSlugFromText(reEntry.competition, knownSlugs)
      if (!slug) continue
      const entry: ExperimentLedgerEntry = {
        ts: reEntry.ts || '',
        status: reEntry.status || 'recorded',
        summary: truncateText(reEntry.summary || '', 140)
      }
      if (reEntry.hardware) entry.hardware = truncateText(reEntry.hardware, 64)
      if (typeof reEntry.cvScore === 'number' && Number.isFinite(reEntry.cvScore)) {
        entry.cvScore = reEntry.cvScore
      }
      if (typeof reEntry.baselineScore === 'number' && Number.isFinite(reEntry.baselineScore)) {
        entry.baselineScore = reEntry.baselineScore
      }
      if (!bySlug[slug]) bySlug[slug] = []
      bySlug[slug].push(entry)
    }
    for (const slug of Object.keys(bySlug)) {
      bySlug[slug].sort((a, b) => (b.ts || '').localeCompare(a.ts || ''))
      if (bySlug[slug].length > 3) {
        bySlug[slug] = bySlug[slug].slice(0, 3)
      }
    }
    ledgerSection = {
      ok: Boolean(rawLedger.ok),
      ...(rawLedger.error ? { error: rawLedger.error } : {}),
      bySlug
    }
  }

  let orcaItemsSection: OptimizationTrackingSnapshot['orcaItems'] = null
  if (orcaItems) {
    // Re-bind matchedSlug against final knownSlugs if items were collected in parallel before SSH finished
    const boundItems = orcaItems.items.map((rawIt) => {
      const it: OrcaItemSummary = {
        ...rawIt,
        status: normalizeOrcaItemStatus(rawIt.status)
      }
      if (it.matchedSlug && knownSlugs.includes(it.matchedSlug)) return it
      const rematched = it.matchedSlug
        ? matchCompetitionSlugFromText(it.matchedSlug, knownSlugs)
        : isFrameworkTrackText(it.title)
          ? null
          : matchCompetitionSlugFromText(it.title, knownSlugs)
      if (rematched) return { ...it, matchedSlug: rematched }
      const { matchedSlug: _drop, ...rest } = it
      return rest
    })
    orcaItemsSection = {
      ok: orcaItems.ok,
      ...(orcaItems.error ? { error: orcaItems.error } : {}),
      botName: orcaItems.botName,
      items: boundItems
    }
  }

  let cloudScoringSection: OptimizationTrackingSnapshot['cloudScoring'] = null
  if (rawCloudScoring) {
    const bySlug: Record<string, CompetitionCloudScoring> = {}
    if (rawCloudScoring.bySlug && typeof rawCloudScoring.bySlug === 'object') {
      for (const [slug, val] of Object.entries(rawCloudScoring.bySlug)) {
        if (!val || typeof val.count !== 'number' || !Number.isFinite(val.count)) continue
        const count = Math.max(0, Math.round(val.count))
        if (count <= 0) continue
        const resolvedSlug = knownSlugs.length > 0 ? matchCompetitionSlugFromText(slug, knownSlugs) ?? slug : slug
        const items: CloudScoringEntry[] = Array.isArray(val.items)
          ? val.items
              .filter((e) => Boolean(e && typeof e === 'object'))
              .slice(0, 3)
              .map((e) => ({
                accountName: truncateText(e.accountName || '', 48),
                submittedAt: typeof e.submittedAt === 'string' ? e.submittedAt.slice(0, 32) : ''
              }))
          : []
        bySlug[resolvedSlug] = items.length > 0 ? { count, items } : { count }
      }
    }
    cloudScoringSection = {
      ok: Boolean(rawCloudScoring.ok),
      ...(rawCloudScoring.error ? { error: rawCloudScoring.error } : {}),
      bySlug
    }
  }

  let rsiDockerAvailable: boolean | undefined
  let rsiDockerError: string | undefined
  let rsiDockerContainers: RsiDockerContainer[] | undefined
  if (rawRsiDocker && typeof rawRsiDocker === 'object') {
    rsiDockerAvailable = Boolean(rawRsiDocker.available)
    if (typeof rawRsiDocker.error === 'string' && rawRsiDocker.error.trim()) {
      rsiDockerError = truncateText(rawRsiDocker.error, 120)
    }
    const rawList = Array.isArray(rawRsiDocker.containers) ? rawRsiDocker.containers : []
    const seen = new Set<string>()
    const normalized: RsiDockerContainer[] = []
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue
      const cname = truncateText(String(item.containerName || '').replace(/^\/+/, ''), 80)
      if (!cname || seen.has(cname)) continue
      seen.add(cname)
      const imageTag = truncateText(String(item.imageTag || 'rsi-auto'), 32) || 'rsi-auto'
      const statusText = truncateText(String(item.statusText || ''), 48)
      const competition = resolveRsiDockerCompetition(item.competition, cname, knownSlugs)
      const rec: RsiDockerContainer = {
        containerName: cname,
        imageTag,
        statusText,
        competition
      }
      if (typeof item.stage === 'string' && item.stage.trim()) {
        rec.stage = truncateText(item.stage, 32)
      }
      if (typeof item.round === 'number' && Number.isFinite(item.round)) {
        rec.round = Math.round(item.round)
      } else if (typeof item.round === 'string' && item.round.trim()) {
        rec.round = truncateText(item.round, 16)
      }
      normalized.push(rec)
    }
    normalized.sort((a, b) => {
      const ca = a.competition ?? '\uffff'
      const cb = b.competition ?? '\uffff'
      if (ca !== cb) return ca.localeCompare(cb)
      return a.containerName.localeCompare(b.containerName)
    })
    rsiDockerContainers = normalized.slice(0, 24)
  }

  const baseSnapshot: OptimizationTrackingSnapshot = {
    enabled: true,
    sampledAt: nowMs,
    gpuPool: gpuPoolSection,
    orcaItems: orcaItemsSection,
    ledger: ledgerSection,
    ...(cloudScoringSection ? { cloudScoring: cloudScoringSection } : {}),
    ...(rsiDockerAvailable !== undefined ? { rsiDockerAvailable } : {}),
    ...(rsiDockerError ? { rsiDockerError } : {}),
    ...(rsiDockerContainers !== undefined ? { rsiDockerContainers } : {})
  }
  baseSnapshot.summary = computeOptimizationSummary(baseSnapshot)
  return baseSnapshot
}

/**
 * Guarantee the serialized snapshot strictly stays below Orca's 256 KiB panels.post limit
 * (default ceiling 248 KiB, hard target < 250 KiB) by progressively trimming optional secondary fields.
 */
export function enforceSnapshotPayloadBudget(
  snapshot: KaggleBoardSnapshot,
  maxBytes: number = MAX_SNAPSHOT_BYTES
): KaggleBoardSnapshot {
  const byteSize = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (byteSize(snapshot) <= maxBytes) return snapshot

  const clone = JSON.parse(JSON.stringify(snapshot)) as KaggleBoardSnapshot

  // Stage 1: Compact optional optimization fields (keep core GPU & Item data intact)
  if (clone.optimization?.gpuPool) {
    for (const lease of [
      ...clone.optimization.gpuPool.leases,
      ...clone.optimization.gpuPool.unmatchedLeases
    ]) {
      delete lease.tempC
      delete lease.powerW
      delete lease.leaseId
      delete lease.createdAt
    }
  }
  if (clone.optimization?.ledger?.bySlug) {
    for (const slug of Object.keys(clone.optimization.ledger.bySlug)) {
      clone.optimization.ledger.bySlug[slug] = clone.optimization.ledger.bySlug[slug]
        .slice(0, 2)
        .map((e) => ({
          ...e,
          summary: truncateText(e.summary, 96)
        }))
    }
  }
  if (clone.optimization?.cloudScoring?.bySlug) {
    for (const entry of Object.values(clone.optimization.cloudScoring.bySlug)) {
      if (entry.items && entry.items.length > 2) {
        entry.items = entry.items.slice(0, 2)
      }
    }
  }
  if (clone.optimization?.rsiDockerContainers && clone.optimization.rsiDockerContainers.length > 0) {
    clone.optimization.rsiDockerContainers = clone.optimization.rsiDockerContainers
      .slice(0, 16)
      .map((c) => {
        const next: RsiDockerContainer = {
          containerName: truncateText(c.containerName, 56),
          imageTag: truncateText(c.imageTag, 24),
          statusText: truncateText(c.statusText, 28),
          competition: c.competition
        }
        if (c.stage) next.stage = truncateText(c.stage, 20)
        if (c.round !== undefined && c.round !== null) next.round = c.round
        return next
      })
  }
  const testAccountIds = new Set(clone.accounts.filter((a) => a.isTest).map((a) => a.id))
  for (const comp of clone.competitions) {
    const dq = comp.dailyQuota
    if (!dq || !dq.accounts) continue
    for (const [aid, entry] of Object.entries(dq.accounts)) {
      if (
        testAccountIds.has(aid) &&
        entry.used === 0 &&
        entry.remaining === dq.limit &&
        entry.limit === undefined
      ) {
        delete dq.accounts[aid]
      }
    }
    if (Object.keys(dq.accounts).length === 0) {
      delete dq.accounts
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 2: Compact iterations on closed competitions for non-primary test accounts
  for (const comp of clone.competitions) {
    if (comp.status !== 'closed') continue
    for (const acc of Object.values(comp.accounts)) {
      if (!acc.isTest) continue
      delete acc.public.iterations
      delete acc.private.iterations
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 3: Trim long iteration histories on closed competitions to first + recent 5
  for (const comp of clone.competitions) {
    if (comp.status !== 'closed') continue
    for (const acc of Object.values(comp.accounts)) {
      for (const board of [acc.public, acc.private]) {
        if (board.iterations && board.iterations.length > 6) {
          board.iterations = [
            board.iterations[0],
            ...board.iterations.slice(-5)
          ]
        }
      }
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 4: Compact active test-account iterations to first + recent 4 (preserving primary & non-test full history)
  for (const comp of clone.competitions) {
    if (comp.status === 'closed') continue
    for (const acc of Object.values(comp.accounts)) {
      if (!acc.isTest) continue
      for (const board of [acc.public, acc.private]) {
        if (board.iterations && board.iterations.length > 5) {
          board.iterations = [
            board.iterations[0],
            ...board.iterations.slice(-4)
          ]
        }
      }
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 5: Compact closed-competition iterations to first + latest (keeping scores/ranks/medals intact)
  for (const comp of clone.competitions) {
    if (comp.status !== 'closed') continue
    for (const acc of Object.values(comp.accounts)) {
      for (const board of [acc.public, acc.private]) {
        if (board.iterations && board.iterations.length > 2) {
          board.iterations = [
            board.iterations[0],
            board.iterations[board.iterations.length - 1]
          ]
        }
      }
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 6: Drop closed-competition iteration arrays while preserving all active data & dailyQuota
  for (const comp of clone.competitions) {
    if (comp.status !== 'closed') continue
    for (const acc of Object.values(comp.accounts)) {
      delete acc.public.iterations
      delete acc.private.iterations
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 7: Drop active test-account iteration arrays & trim non-primary active iterations
  for (const comp of clone.competitions) {
    if (comp.status === 'closed') continue
    for (const acc of Object.values(comp.accounts)) {
      if (acc.isTest) {
        delete acc.public.iterations
        delete acc.private.iterations
      }
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 8: Compact closed-competition secondary metadata (test accounts without medals/ranks, closed non-medal cutoffs)
  for (const comp of clone.competitions) {
    if (comp.status !== 'closed') continue
    for (const [aid, acc] of Object.entries(comp.accounts)) {
      if (acc.isTest && !acc.public.medal && !acc.private.medal) {
        delete comp.accounts[aid]
      }
    }
    if (comp.awardsMedals !== true && comp.medalCutoffs) {
      comp.medalCutoffs = { public: null, private: null }
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Stage 9: Trim active iteration series to first + recent 6 (then 3, then 0)
  for (const maxKeep of [6, 3, 0]) {
    for (const comp of clone.competitions) {
      for (const acc of Object.values(comp.accounts)) {
        for (const board of [acc.public, acc.private]) {
          if (!board.iterations) continue
          if (maxKeep === 0) {
            delete board.iterations
          } else if (board.iterations.length > maxKeep + 1) {
            board.iterations = [board.iterations[0], ...board.iterations.slice(-maxKeep)]
          }
        }
      }
    }
    if (byteSize(clone) <= maxBytes) return clone
  }

  // Stage 10 (fail-closed ceiling): drop closed competitions & secondary optimization fields if still oversized
  if (clone.error && clone.error.length > 512) {
    clone.error = truncateText(clone.error, 512)
  }
  clone.competitions = clone.competitions.filter((c) => c.status !== 'closed')
  if (byteSize(clone) <= maxBytes) return clone

  if (clone.optimization) {
    if (clone.optimization.ledger) clone.optimization.ledger = { ok: true, bySlug: {} }
    if (clone.optimization.rsiDockerContainers) {
      clone.optimization.rsiDockerContainers = clone.optimization.rsiDockerContainers.slice(0, 8)
    }
    if (clone.optimization.gpuPool) {
      clone.optimization.gpuPool.leases = clone.optimization.gpuPool.leases.slice(0, 16)
      clone.optimization.gpuPool.unmatchedLeases = clone.optimization.gpuPool.unmatchedLeases.slice(0, 8)
    }
    if (clone.optimization.orcaItems) {
      clone.optimization.orcaItems.items = clone.optimization.orcaItems.items.slice(0, 16)
    }
  }
  if (byteSize(clone) <= maxBytes) return clone

  while (clone.competitions.length > 0 && byteSize(clone) > maxBytes) {
    clone.competitions.pop()
  }
  if (byteSize(clone) <= maxBytes) return clone

  // Absolute fail-closed fallback: minimal bounded error snapshot (strictly <= maxBytes)
  return {
    ok: false,
    stale: false,
    error: `Snapshot exceeded strict IPC budget (${maxBytes} bytes).`,
    collectedAt: clone.collectedAt,
    lastAttemptAt: clone.lastAttemptAt,
    durationMs: clone.durationMs,
    connectedVia: clone.connectedVia,
    attemptedTargets: clone.attemptedTargets.slice(0, 4),
    dashboardUrl: clone.dashboardUrl,
    refreshIntervalSec: clone.refreshIntervalSec,
    dbLastRefreshAt: clone.dbLastRefreshAt,
    workspaceUser: clone.workspaceUser,
    privateAvailable: false,
    accounts: [],
    groups: [],
    competitions: []
  }
}

export async function collectKaggleSnapshot(
  settings: PluginSettings,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now
): Promise<KaggleBoardSnapshot> {
  const startedAt = now()
  const routes = parseSshRoutes(settings.sshHosts)
  const attemptedTargets: string[] = []
  const errors: string[] = []

  if (routes.length === 0) {
    const finishedAt = now()
    return {
      ok: false,
      stale: false,
      error: '未配置合法的 SSH 主机别名（请在插件设置中填写如 gpu3_ali,gpu3）',
      collectedAt: finishedAt,
      lastAttemptAt: finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      connectedVia: null,
      attemptedTargets,
      dashboardUrl: settings.dashboardUrl,
      refreshIntervalSec: settings.refreshIntervalSec,
      dbLastRefreshAt: null,
      workspaceUser: null,
      privateAvailable: false,
      defaultAccountScope: settings.defaultAccountScope,
      defaultAccount: settings.defaultAccount,
      accounts: [],
      groups: [],
      competitions: [],
      optimization: null
    }
  }

  const script = buildRemoteReadOnlyPythonScript(settings.dbPath, settings.dbUsername, {
    enableOptimizationTracking: settings.enableOptimizationTracking,
    gpuPoolOwner: settings.gpuPoolOwner,
    gpuPoolApiUrl: settings.gpuPoolApiUrl,
    experimentLedgerPath: settings.experimentLedgerPath
  })
  const env = buildExecEnv()

  for (let routeIndex = 0; routeIndex < routes.length; routeIndex += 1) {
    const route = routes[routeIndex]
    const isFallback = routeIndex > 0
    attemptedTargets.push(route.display)
    const connectTimeout = resolveSshConnectTimeoutSec(settings.sshTimeoutSec, isFallback)
    const execTimeoutMs = isFallback
      ? Math.max(4000, Math.min(settings.sshTimeoutSec, connectTimeout + (route.jumpHost ? 4 : 3)) * 1000)
      : Math.max(4000, (settings.sshTimeoutSec + (route.jumpHost ? 6 : 4)) * 1000)
    try {
      const args = buildSshArgs(route, settings.sshTimeoutSec, { isFallback })
      const { stdout } = await runner('ssh', args, {
        timeout: execTimeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env,
        input: script
      })
      const trimmed = stdout.trim()
      if (!trimmed) {
        throw new Error('远端只读查询未返回 JSON 数据')
      }
      const parsed = JSON.parse(trimmed) as RawRemotePayload
      const finishedAt = now()
      const competitions = Array.isArray(parsed.competitions) ? parsed.competitions : []
      const knownSlugs = competitions.map((c) => c.slug)
      const optimization = buildOptimizationTrackingSnapshot(
        parsed.gpuPool,
        parsed.ledger,
        null,
        settings,
        knownSlugs,
        finishedAt,
        parsed.cloudScoring,
        parsed.rsiDocker
      )
      return enforceSnapshotPayloadBudget({
        ok: true,
        stale: false,
        error: null,
        collectedAt: finishedAt,
        lastAttemptAt: finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        connectedVia: route.display,
        attemptedTargets,
        dashboardUrl: settings.dashboardUrl,
        refreshIntervalSec: settings.refreshIntervalSec,
        dbLastRefreshAt: parsed.dbLastRefreshAt ?? null,
        workspaceUser: parsed.workspaceUser ?? null,
        privateAvailable: Boolean(parsed.privateAvailable),
        defaultAccountScope: settings.defaultAccountScope,
        defaultAccount: settings.defaultAccount,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
        groups: Array.isArray(parsed.groups) ? parsed.groups : [],
        competitions,
        ...(optimization ? { optimization } : {})
      })
    } catch (err) {
      errors.push(`${route.display}: ${summarizeExecError(err)}`)
    }
  }

  const finishedAt = now()
  return {
    ok: false,
    stale: false,
    error: errors.join(' | ') || 'SSH 只读采集失败',
    collectedAt: finishedAt,
    lastAttemptAt: finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    connectedVia: null,
    attemptedTargets,
    dashboardUrl: settings.dashboardUrl,
    refreshIntervalSec: settings.refreshIntervalSec,
    dbLastRefreshAt: null,
    workspaceUser: null,
    privateAvailable: false,
    defaultAccountScope: settings.defaultAccountScope,
    defaultAccount: settings.defaultAccount,
    accounts: [],
    groups: [],
    competitions: [],
    optimization: null
  }
}
