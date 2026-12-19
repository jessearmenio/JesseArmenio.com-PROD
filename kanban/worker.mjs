import board from "./board.html";

const goals = "Self-Improvement Goals";
const fallback = (exclude = "NULL") => `(SELECT name FROM kb_lanes WHERE name!='Done' AND name IS NOT ${exclude}
  ORDER BY name='To-Do' DESC, name='Self-Improvement Goals', rowid LIMIT 1)`;
const kinds = ["Task", "To-do", "Reminder", "Event", "Countdown", "Stopwatch"];
const nowSql = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const expire = `UPDATE kb_cards SET stage='Done', position=NULL, version=version+1, stopped=deadline
  WHERE kind IN ('Countdown','Stopwatch') AND stage!='Done' AND deadline <= ${nowSql}`;
const schema = `CREATE TABLE IF NOT EXISTS kb_cards (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL,
  kind TEXT NOT NULL, deadline TEXT, stage TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL
)`;

const cardOrder = "position IS NULL, position, created, id";
// Snapshot the destination order and renumber it in one atomic SQLite statement.
// Odd slots place the moving card immediately before or after its anchor.
const moveCard = `WITH destination AS MATERIALIZED (
  SELECT id, 2 * row_number() OVER (ORDER BY ${cardOrder}) AS slot
  FROM kb_cards WHERE stage=?1 AND id!=?2
), placement AS MATERIALIZED (
  SELECT id, slot FROM destination
  UNION ALL SELECT ?2, CASE WHEN ?4 IS NULL THEN
    (SELECT coalesce(max(slot), 0) + 1 FROM destination)
    ELSE (SELECT slot FROM destination WHERE id=?4) + ?5 END
), ordered AS MATERIALIZED (
  SELECT id, row_number() OVER (ORDER BY slot) AS rank FROM placement
), allowed AS MATERIALIZED (
  SELECT id FROM kb_cards WHERE id=?2 AND version=?3
    AND EXISTS (SELECT 1 FROM kb_lanes WHERE name=?1 COLLATE BINARY)
    AND (stage='Done')=(?1='Done')
    AND (?4 IS NULL OR EXISTS (SELECT 1 FROM destination WHERE id=?4))
)
UPDATE kb_cards SET stage=?1, position=ordered.rank,
  version=version + (kb_cards.id=?2)
FROM ordered WHERE kb_cards.id=ordered.id AND EXISTS (SELECT 1 FROM allowed)`;

async function query(env, statements) {
  const endpoint = new URL(env.TURSO_DATABASE_URL.replace(/^libsql:/, "https:"));
  if (endpoint.protocol !== "https:") throw Error("Database configuration");
  const execute = (sql, args = []) => ({type: "execute", stmt: {sql, args}});
  const args = values => values.map(value => (value === null ? {type: "null"} : {type: typeof value === "number" ? "integer" : "text", value: String(value)}));
  const res = await fetch(new URL("/v2/pipeline", endpoint), {
    method: "POST", redirect: "manual",
    headers: {Authorization: "Bearer " + env.TURSO_AUTH_TOKEN, "Content-Type": "application/json"},
    body: JSON.stringify({requests: [...statements.map(([statement, values = []]) => execute(statement, args(values))), {type: "close"}]})
  });
  if (!res.ok) throw Error("Database unavailable");
  const {results} = await res.json();
  if (results.some(r => r.type === "error")) throw Error("Query failed");
  return results[statements.length - 1].response.result;
}

async function initialize(env) {
  const columns = async () => (await query(env, [[schema], ["PRAGMA table_info(kb_cards)"]])).rows.map(row => row[1].value);
  const existing = await columns();
  for (const name of ["started", "stopped", "position", "resets"]) {
    if (existing.includes(name)) continue;
    try {
      await query(env, [[`ALTER TABLE kb_cards ADD COLUMN ${name} ${name === "position" ? "INTEGER" : "TEXT"}`]]);
    } catch (error) {
      if (!(await columns()).includes(name)) throw error;
    }
  }
  await query(env, [
    ["CREATE TABLE IF NOT EXISTS kb_lanes (name TEXT PRIMARY KEY COLLATE NOCASE)"],
    [`CREATE TRIGGER IF NOT EXISTS kb_migrate_home AFTER INSERT ON kb_lanes WHEN NEW.name='Done'
      BEGIN UPDATE kb_cards SET stage='To-Do',position=NULL,version=version+1 WHERE stage='Home stretch'; END`],
    [`INSERT INTO kb_lanes(name) SELECT column1 FROM (VALUES ('Backlog/Ideas'),('To-Do'),('In-Progress'),('Highest Priority'),(?),('Done'))
      WHERE NOT EXISTS (SELECT 1 FROM kb_lanes WHERE name='Done')`, [goals]],
    [`CREATE TRIGGER IF NOT EXISTS kb_move_removed BEFORE DELETE ON kb_lanes
      BEGIN UPDATE kb_cards SET stage=${fallback("OLD.name")},position=NULL,version=version+1 WHERE stage=OLD.name; END`]
  ]);
}

let ready;
async function sql(env, statement, values = []) {
  ready ??= initialize(env).catch(error => { ready = undefined; throw error; });
  await ready;
  return query(env, [[expire], [statement, values]]);
}

function resetTimestamp(card, now) {
  if (card.resetAt === undefined) return now.toISOString();
  const date = new Date(card.resetAt);
  if (typeof card.resetAt !== "string" || !Number.isFinite(date.getTime()) ||
      date.toISOString() !== card.resetAt || date > now || typeof card.timeZone !== "string") return null;
  try {
    const day = new Intl.DateTimeFormat("en-US", {timeZone: card.timeZone});
    return day.format(date) === day.format(now) ? card.resetAt : null;
  } catch { return null; }
}

async function changeReset(env, card) {
  const adding = card.action === "reset";
  const at = adding ? resetTimestamp(card, new Date()) : card.resetAt;
  if (!at || typeof at !== "string") return reply("Choose a time earlier today in your local time zone.", 400);
  const existing = await sql(env, "SELECT created,coalesce(started,created),deadline,stopped,stage,resets FROM kb_cards WHERE id=? AND version=? AND kind='Stopwatch'", [card.id,card.version]);
  if (!existing.rows.length) return reply("Stopwatch changed. Reopen it to try again.", 409);
  const [created,started,deadline,stopped,stage,stored] = existing.rows[0].map(cell => cell.value ?? null);
  const history = JSON.parse(stored || "[]");
  const stamp = entry => entry.at || entry;
  const index = history.findIndex(entry => stamp(entry) >= at);
  const entry = history[index];
  const previousStart = index > 0 ? stamp(history[index-1]) : created;
  let nextStart = started, nextStop = stopped, reopen = false;
  if (adding) {
    if (entry && stamp(entry) === at) return reply("A reset already exists at that time.", 400);
    const start = entry ? entry.start || previousStart : started;
    if (at < start) return reply("Choose a time within a recorded stopwatch run.", 400);
    const end = entry ? entry.end || stamp(entry) : stopped || deadline || at;
    const reset = {at,start,end:end < at ? end : at};
    if (entry) {
      const approximate = typeof entry === "string" || !!entry.approximate;
      history.splice(index,1,{...reset,approximate},{at:stamp(entry),start:at,end:end < at ? at : end,approximate});
    } else {
      history.push(reset);
      nextStart = at;
      nextStop = null;
      reopen = stage === "Done";
    }
  } else {
    if (!entry || stamp(entry) !== at) return reply("That reset no longer exists.", 409);
    const start = entry.start || previousStart;
    const following = history[index+1];
    if (following && (!following.start || following.start === at)) {
      history[index+1] = {at:stamp(following),start,end:following.end || stamp(following),
        approximate:typeof entry === "string" || typeof following === "string" || !!entry.approximate || !!following.approximate};
    } else if (!following && started === at) {
      nextStart = start;
    }
    history.splice(index,1);
  }
  const nextDeadline = deadline && new Date(Date.parse(nextStart)+Date.parse(deadline)-Date.parse(started)).toISOString();
  const result = await sql(env, `UPDATE kb_cards SET resets=?,started=?,deadline=?,stopped=?,
    position=CASE WHEN ?5=0 THEN position END, stage=CASE WHEN ?5=1 THEN ${fallback()} ELSE stage END,
    version=version+1 WHERE id=?6 AND version=?7 AND kind='Stopwatch'`,
    [JSON.stringify(history),nextStart,nextDeadline,nextStop,Number(reopen),card.id,card.version]);
  return result.affected_row_count ? reply(null,204) : reply("Stopwatch changed. Reopen it to try again.",409);
}

function reply(body, status = 200, headers = {}) {
  return new Response(body, {status, headers: {
    "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    ...headers
  }});
}

export default {
  async scheduled(_event, env) {
    await sql(env, "SELECT 1");
  },
  async fetch(request, env) {
  const url = new URL(request.url);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    url.protocol = "https:";
    return Response.redirect(url.href, 308);
  }
  if (!env.KB_PASSWORD) return reply("Board is not configured.", 503);
  const secret = new TextEncoder().encode("jesse:" + env.KB_PASSWORD);
  const expected = "Basic " + btoa(Array.from(secret, b => String.fromCharCode(b)).join(""));
  const hash = value => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([hash(expected), hash(request.headers.get("Authorization") || "")]);
  if (!crypto.subtle.timingSafeEqual(a, b)) return reply("Sign in to your board.", 401, {
    "WWW-Authenticate": 'Basic realm="Personal board", charset="UTF-8"'
  });
  if (["/kb", "/kb/"].includes(url.pathname) && request.method === "GET") {
    return reply(board, 200, {"Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
  }
  const lanesRoute = url.pathname === "/kb/columns";
  if (!lanesRoute && url.pathname !== "/kb/cards") return reply("Not found", 404);
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) return reply("Database is not configured.", 503);
  try {
    if (request.method === "GET") {
      if (lanesRoute) {
        const result = await sql(env, "SELECT name FROM kb_lanes WHERE name!='Done' ORDER BY name=? COLLATE NOCASE,rowid", [goals]);
        return Response.json(result.rows.map(row => row[0].value), {headers: {"Cache-Control": "private, no-store"}});
      }
      const result = await sql(env, "SELECT id,title,notes,stage,kind,deadline,created,COALESCE(started,created) AS started,stopped,version,resets FROM kb_cards ORDER BY " + cardOrder);
      const cards = result.rows.map(row => Object.fromEntries(row.map((cell, i) =>
        [result.cols[i].name, cell.type === "null" ? null : cell.type === "integer" ? Number(cell.value) : cell.value])));
      for (const item of cards) item.resets = JSON.parse(item.resets || "[]");
      return reply(JSON.stringify(cards), 200, {"Content-Type": "application/json"});
    }
    if (!["POST","PATCH","DELETE"].includes(request.method)) return reply("Unsupported method", 405);
    if (request.headers.get("Origin") !== url.origin ||
        request.headers.get("Content-Type")?.split(";")[0] !== "application/json") return reply("Invalid origin or content type", 403);
    let card;
    try { card = await request.json(); } catch { return reply("Invalid JSON", 400); }
    if (!card || typeof card !== "object") return reply("Invalid card", 400);
    if (lanesRoute) {
      const name = typeof card.name === "string" ? card.name.trim() : "";
      if (!name || name.length > 60 || name.toLowerCase() === "done") return reply("Choose a column name of 1 to 60 characters other than Done.", 400);
      if (request.method === "POST") {
        const added = await sql(env, "INSERT OR IGNORE INTO kb_lanes(name) VALUES(?)", [name]);
        return added.affected_row_count ? reply(null, 201) : reply("That column already exists.", 409);
      }
      if (request.method !== "DELETE") return reply("Unsupported method", 405);
      const removed = await sql(env, `DELETE FROM kb_lanes WHERE name=?1 AND ${fallback("?1")} IS NOT NULL`, [name]);
      return removed.affected_row_count ? reply(null, 204) : reply("Keep at least one active column. Refresh to see current columns.", 409);
    }
    const {id, version, title, notes, stage, kind} = card;
    if (request.method !== "POST" && (typeof id !== "string" || !Number.isSafeInteger(version))) return reply("Invalid card reference", 400);
    let result;
    if (request.method === "DELETE") {
      result = await sql(env, "DELETE FROM kb_cards WHERE id=? AND version=?", [id, version]);
    } else if (request.method === "PATCH" && ["reset","deleteReset"].includes(card.action)) {
      return await changeReset(env,card);
    } else if (request.method === "PATCH" && card.action === "move") {
      if (typeof stage !== "string" || (card.anchor !== null && typeof card.anchor !== "string") || typeof card.after !== "boolean") return reply("Invalid card position.", 400);
      result = await sql(env, moveCard, [stage, id, version, card.anchor, card.after ? 1 : -1]);
    } else if (request.method === "PATCH" && card.action === "fail") {
      result = await sql(env, `UPDATE kb_cards SET stage=${fallback()},position=NULL,deadline=NULL,stopped=NULL,version=version+1 WHERE id=? AND version=? AND kind='Countdown' AND (deadline IS NOT NULL OR stage='Done')`, [id, version]);
    } else {
      let deadline = card.deadline ?? null;
      const now = new Date().toISOString();
      let awaitingRestart = false;
      let started = now;
      let stopped = stage === "Done" ? now : null;
      if (request.method === "PATCH") {
        const previous = await sql(env, "SELECT kind,deadline,COALESCE(started,created),stopped,stage FROM kb_cards WHERE id=? AND version=?", [id, version]);
        if (!previous.rows.length) return reply("Card changed. Reopen it to edit the latest version.", 409);
        const [oldKind, oldDeadline, oldStart, oldStop, oldStage] = previous.rows[0].map(cell => cell.value ?? null);
        awaitingRestart = oldKind === "Countdown" && !oldDeadline;
        const restartingCountdown = kind === "Countdown" && deadline && (awaitingRestart || (oldStage === "Done" && stage !== "Done"));
        if (oldKind === kind && !restartingCountdown && (kind === "Stopwatch" || kind === "Countdown" || deadline === oldDeadline)) {
          started = oldStart;
          if (oldStage === "Done" && stage === "Done") stopped = oldStop || oldDeadline || now;
          if (kind === "Stopwatch" && oldStage === "Done" && stage !== "Done") started = now;
        }
      }
      if (kind === "Stopwatch") {
        const goal = card.goalSeconds ?? null;
        if (goal !== null && (!Number.isSafeInteger(goal) || goal < 1 || goal > 315576000))
          return reply("Choose a stopwatch goal between one second and ten years.", 400);
        deadline = goal === null ? null : new Date(Date.parse(started) + goal * 1000).toISOString();
        if (deadline && deadline <= now && stage === "Done" && stopped > deadline) stopped = deadline;
      }
      if (!kinds.includes(kind) || (deadline !== null && (typeof deadline !== "string" || !Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString() !== deadline))) return reply("Invalid type or date.", 400);
      if (["Event","Reminder"].includes(kind) && !deadline) return reply("Choose a date and time.", 400);
      if (kind === "Countdown" && stage !== "Done" && !(awaitingRestart && !deadline) && (!deadline || Date.parse(deadline) <= Date.now())) return reply("Choose a future countdown deadline.", 400);
      if (typeof title !== "string" || !title.trim() || title.length > 160 || typeof notes !== "string" || notes.length > 5000 || typeof stage !== "string") return reply("Check the title, notes and column.", 400);
      if (request.method === "POST") {
        result = await sql(env, "INSERT INTO kb_cards(id,title,notes,stage,kind,deadline,created,started,stopped) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM kb_lanes WHERE name=?4 COLLATE BINARY)", [crypto.randomUUID(), title.trim(), notes, stage, kind, deadline, now, started, stopped]);
        return result.affected_row_count ? reply(null, 201) : reply("That column was removed. Refresh the board.", 409);
      }
      result = await sql(env, "UPDATE kb_cards SET position=CASE WHEN stage=? THEN position END,title=?,notes=?,stage=?,kind=?,deadline=?,started=?,stopped=?,version=version+1 WHERE id=? AND version=? AND EXISTS (SELECT 1 FROM kb_lanes WHERE name=?4 COLLATE BINARY)", [stage, title.trim(), notes, stage, kind, deadline, started, stopped, id, version]);
    }
    return result.affected_row_count ? reply(null, 204) : reply("Card changed in another tab. Reopen it to edit the latest version.", 409);
  } catch { return reply("Turso is unavailable. Reload to check the latest board.", 503); }
}};
