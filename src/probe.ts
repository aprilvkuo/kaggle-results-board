import { spawn, type ChildProcess } from 'node:child_process'
import type {
  CompetitionGroup,
  CompetitionRecord,
  KaggleAccount,
  KaggleBoardSnapshot,
  PluginSettings,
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

const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
const SSH_TARGET_RE = /^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/

export function isValidSshTarget(target: string): boolean {
  const trimmed = target.trim()
  if (!trimmed || trimmed.startsWith('-') || trimmed.length > 128) return false
  return SSH_TARGET_RE.test(trimmed)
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

export function buildSshArgs(route: SshRoute, sshTimeoutSec: number): string[] {
  const connectTimeout = Math.max(3, Math.round(sshTimeoutSec))
  const baseOpts = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ServerAliveInterval=4',
    '-o',
    'ServerAliveCountMax=2'
  ]

  if (route.jumpHost) {
    if (!isValidSshTarget(route.jumpHost) || !isValidSshTarget(route.target)) {
      throw new Error(`Unsafe SSH route rejected: ${route.jumpHost}>${route.target}`)
    }
    return [
      ...baseOpts,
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
  return [...baseOpts, '--', route.target, 'python3', '-']
}

/**
 * Pure Python 3 standard-library read-only SQLite reader.
 * Strictly opens dashboard.db with `file:...?mode=ro` + `PRAGMA query_only = ON`.
 * Mirrors kaggle_dashboard backend semantics (medals, tied-rank normalization,
 * private final settlement, open SOTA plausibility boundary & projection, groups).
 */
export function buildRemoteReadOnlyPythonScript(dbPath: string, dbUsername: string): string {
  const cfgJson = JSON.stringify({ dbPath, dbUsername })
  return [
    'import bisect, datetime, decimal, json, math, os, re, sqlite3, sys',
    'from urllib.parse import parse_qs, quote, urlsplit',
    '',
    `CFG = json.loads(${JSON.stringify(cfgJson)})`,
    'SCORE_EPSILON = decimal.Decimal("1e-8")',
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
    '        best_rank = min(r["rank"] for r in evidence)',
    '        def snap_time(r):',
    '            dt = parse_ts(r.get("rankedAt"))',
    '            return dt.timestamp() if dt is not None else float("-inf")',
    '        best = max((r for r in evidence if r["rank"] == best_rank),',
    '                   key=lambda r: (snap_time(r), r["total"]))',
    '        for cell in cells:',
    '            cell["rank"] = {',
    '                "rank": best["rank"],',
    '                "total": best["total"],',
    '                "score": best.get("score"),',
    '                "rankedAt": best.get("rankedAt"),',
    '                "source": "same_score_best"',
    '            }',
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
    'def project_score(score, direction, lb_row, sorted_scores):',
    '    if not lb_row or lb_row.get("status") != "complete" or direction not in ("higher", "lower") or not sorted_scores:',
    '        return None',
    '    val = decimal.Decimal(str(score))',
    '    left = bisect.bisect_left(sorted_scores, val)',
    '    right = bisect.bisect_right(sorted_scores, val)',
    '    better = (len(sorted_scores) - right) if direction == "higher" else left',
    '    rank_min = better + 1',
    '    total = len(sorted_scores)',
    '    return (rank_min, total, (rank_min / (total + 1)) * 100.0)',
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
    '    as_of = datetime.datetime.now(datetime.timezone.utc)',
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
    '    acct_rows = conn.execute("SELECT id, name, team_name, is_test FROM accounts WHERE user_id=? ORDER BY created_at, id", (user_id,)).fetchall()',
    '    accounts = [{',
    '        "id": r["id"],',
    '        "name": r["name"],',
    '        "teamName": r["team_name"] or "",',
    '        "isTest": bool(r["is_test"])',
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
    '    subs_map = {}',
    '    if acct_ids:',
    '        ph = ",".join("?" for _ in acct_ids)',
    '        for r in conn.execute(f"SELECT slug, account_id, board, ref, score, submitted_at FROM submissions WHERE account_id IN ({ph}) ORDER BY submitted_at DESC", acct_ids):',
    '            if r["slug"] in comp_slugs:',
    '                subs_map.setdefault((r["slug"], r["account_id"], r["board"]), []).append(dict(r))',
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
    '    for r in conn.execute("SELECT c.slug, c.url, c.title, c.author, c.votes, cs.board, cs.score, cs.source, cs.discovered_at, cs.details_json FROM candidates c JOIN candidate_scores cs ON cs.slug=c.slug AND cs.url=c.url"):',
    '        if r["slug"] in comp_slugs:',
    '            cand_map.setdefault((r["slug"], r["board"]), []).append(dict(r))',
    '',
    '    ubench_map = {}',
    '    for r in conn.execute("SELECT slug, board, score, code_url, author, source, verified_at FROM user_benchmarks WHERE user_id=?", (user_id,)):',
    '        if r["slug"] in comp_slugs:',
    '            ubench_map[(r["slug"], r["board"])] = dict(r)',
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
    '        pub_cells = {}',
    '        priv_cells = {}',
    '        latest_ts = None',
    '        for acct in accounts:',
    '            aid = acct["id"]',
    '            for b_name, bucket in (("public", pub_cells), ("private", priv_cells)):',
    '                subs = subs_map.get((slug, aid, b_name), [])',
    '                scored = [s for s in subs if s.get("score") is not None]',
    '                best_sub = None',
    '                if scored:',
    '                    if direction == "higher":',
    '                        best_sub = max(scored, key=lambda x: x["score"])',
    '                    elif direction == "lower":',
    '                        best_sub = min(scored, key=lambda x: x["score"])',
    '                    elif b_name == "private":',
    '                        best_sub = scored[0]',
    '                rk_raw = ranks_map.get((slug, aid, b_name))',
    '                rk_obj = None',
    '                if rk_raw and type(rk_raw.get("rank")) is int and type(rk_raw.get("total")) is int and 0 < rk_raw["rank"] <= rk_raw["total"]:',
    '                    valid_private = True',
    '                    if b_name == "private" and status == "closed":',
    '                        valid_private = is_final_snapshot(rk_raw.get("ranked_at"), deadline_dt, as_of)',
    '                    if valid_private:',
    '                        rk_obj = {',
    '                            "rank": rk_raw["rank"],',
    '                            "total": rk_raw["total"],',
    '                            "score": rk_raw.get("score"),',
    '                            "rankedAt": rk_raw.get("ranked_at"),',
    '                            "source": rk_raw.get("source")',
    '                        }',
    '                sub_refs = {s["ref"] for s in subs if s.get("ref") is not None}',
    '                best_at = best_sub["submitted_at"] if best_sub else (rk_obj["rankedAt"] if rk_obj else None)',
    '                if best_at and (latest_ts is None or best_at > latest_ts):',
    '                    latest_ts = best_at',
    '                bucket[aid] = {',
    '                    "bestScore": best_sub["score"] if best_sub else None,',
    '                    "bestAt": best_at,',
    '                    "submissionCount": len(sub_refs),',
    '                    "rank": rk_obj,',
    '                    "medal": None,',
    '                    "unofficialMedal": None',
    '                }',
    '',
    '        normalize_tied_ranks(pub_cells)',
    '        for bucket in (pub_cells, priv_cells):',
    '            for cell in bucket.values():',
    '                rk = cell.get("rank")',
    '                tier = medal_for_rank(rk["rank"], rk["total"]) if rk else None',
    '                cell["medal"] = tier if awards_medals is True else None',
    '                cell["unofficialMedal"] = tier if awards_medals is False else None',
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
    '        open_sota = {"public": None, "private": None}',
    '        for b_name in ("public", "private"):',
    '            lb_entry = lb_map.get((slug, b_name))',
    '            lb_row, lb_rows, sorted_scores = lb_entry if lb_entry else (None, [], [])',
    '            if lb_row:',
    '                if b_name == "private" and status == "closed":',
    '                    if is_final_snapshot(lb_row.get("captured_at"), deadline_dt, as_of):',
    '                        leaders[b_name] = compute_leader(lb_row, lb_rows)',
    '                else:',
    '                    leaders[b_name] = compute_leader(lb_row, lb_rows)',
    '            boundary_best = compute_boundary(direction, lb_row, lb_rows) if b_name == "public" else None',
    '            cands = cand_map.get((slug, b_name), [])',
    '            eligible = []',
    '            for c in cands:',
    '                sc = c.get("score")',
    '                src = str(c.get("source") or "")',
    '                if not src.startswith("kaggle_") or not isinstance(sc, (int, float)) or not math.isfinite(sc):',
    '                    continue',
    '                if b_name == "public" and is_suspect_score(sc, direction, boundary_best):',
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
    '                proj = project_score(best_c["score"], direction, lb_row, sorted_scores)',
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
    '                if ub and isinstance(ub.get("score"), (int, float)) and math.isfinite(ub["score"]):',
    '                    proj = project_score(ub["score"], direction, lb_row, sorted_scores)',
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
    '        competitions.append({',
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
    '            "lastUpdatedAt": latest_ts',
    '        })',
    '',
    '    conn.close()',
    '    print(json.dumps({',
    '        "workspaceUser": user["username"],',
    '        "dbLastRefreshAt": db_last_refresh,',
    '        "privateAvailable": private_available,',
    '        "accounts": accounts,',
    '        "groups": groups,',
    '        "competitions": competitions',
    '    }, ensure_ascii=False))',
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
      if (options.input) {
        child.stdin.write(options.input)
      }
      child.stdin.end()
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

interface RawRemotePayload {
  workspaceUser?: string | null
  dbLastRefreshAt?: string | null
  privateAvailable?: boolean
  accounts?: KaggleAccount[]
  groups?: CompetitionGroup[]
  competitions?: CompetitionRecord[]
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
      accounts: [],
      groups: [],
      competitions: []
    }
  }

  const script = buildRemoteReadOnlyPythonScript(settings.dbPath, settings.dbUsername)
  const env = buildExecEnv()

  for (const route of routes) {
    attemptedTargets.push(route.display)
    const execTimeoutMs = Math.max(4000, (settings.sshTimeoutSec + (route.jumpHost ? 6 : 4)) * 1000)
    try {
      const args = buildSshArgs(route, settings.sshTimeoutSec)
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
      return {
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
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
        groups: Array.isArray(parsed.groups) ? parsed.groups : [],
        competitions: Array.isArray(parsed.competitions) ? parsed.competitions : []
      }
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
    accounts: [],
    groups: [],
    competitions: []
  }
}
