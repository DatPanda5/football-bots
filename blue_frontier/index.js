const {
  Client,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
  REST,
  Routes,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  EmbedBuilder,
} = require("discord.js");
// Lab uses .env.lab (see lab-frontier.sh); production uses Railway vars or .env
require("dotenv").config({ path: process.env.DOTENV_CONFIG_PATH || ".env" });
const Database = require("better-sqlite3");
const path     = require("path");
const fs       = require("fs");

// ───────────────────────────────────────────────────────────────
//  ENV VALIDATION — fail fast with clear message if credentials missing
// ───────────────────────────────────────────────────────────────
const REQUIRED_ENV  = ["DISCORD_TOKEN", "CLIENT_ID"];
const PLACEHOLDERS  = /your_application_client_id_here|your_discord_server_id_here|your_bot_token_here/i;

function validateEnv() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]?.trim());
  if (missing.length) {
    console.error(`[Config] Missing required env: ${missing.join(", ")}`);
    console.error("Add them to .env (see .env.example). Then run: npm start");
    process.exit(1);
  }
  const guildId  = process.env.GUILD_ID?.trim();
  const blueFrontierId = process.env.BLUE_FRONTIER_GUILD_ID?.trim();
  if (!guildId && !blueFrontierId) {
    console.error("[Config] Need at least one of GUILD_ID or BLUE_FRONTIER_GUILD_ID for slash command registration.");
    process.exit(1);
  }
  const token    = process.env.DISCORD_TOKEN;
  const clientId = process.env.CLIENT_ID;
  if (PLACEHOLDERS.test(token + clientId + (guildId || "") + (blueFrontierId || ""))) {
    console.error("[Config] .env still contains placeholder values.");
    console.error("Replace with your real Discord bot token, application (client) ID, and server (guild) ID(s).");
    process.exit(1);
  }
}

validateEnv();

const IS_LAB = (process.env.BLUE_FRONTIER_ENV || "").toLowerCase() === "lab";

// ═══════════════════════════════════════════════════════════════
//  THE BLUE FRONTIER COMMITTEE — Discord Bot
// ═══════════════════════════════════════════════════════════════

const BOT_NAME   = "The Blue Frontier Committee";
const BOT_COLOUR = 0x003399; // Everton royal blue
const BOT_FOOTER = "The Blue Frontier Committee • COYB! 🔵";

// ───────────────────────────────────────────────────────────────
//  SQLITE PERSISTENCE
//  DB file: <DATA_DIR>/predictions.db
//  Set DATA_DIR in env (e.g. /data on Railway) to use a persistent volume.
// ───────────────────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, "predictions.db");
// One-time restore: set RESTORE_DB_BASE64 to a base64-encoded backup of predictions.db (e.g. after adding a volume).
if (process.env.RESTORE_DB_BASE64) {
  const existing = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0;
  if (existing === 0) {
    try {
      fs.writeFileSync(DB_PATH, Buffer.from(process.env.RESTORE_DB_BASE64, "base64"));
      console.log("[DB] Restored predictions from RESTORE_DB_BASE64. Remove the env var after confirming.");
    } catch (e) {
      console.error("[DB] Restore failed:", e.message);
    }
  }
}

const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS predictions (
    key           TEXT PRIMARY KEY,
    userId        TEXT NOT NULL,
    displayName   TEXT NOT NULL,
    fixture       TEXT NOT NULL,
    evertonScore  TEXT NOT NULL,
    opponentScore TEXT NOT NULL,
    scorers       TEXT,
    submittedAt   TEXT NOT NULL
  );

  -- Tracks which fixtures have already had results posted
  -- so auto-checker and /final don't double-post after a restart.
  CREATE TABLE IF NOT EXISTS finalised (
    fixtureId   TEXT PRIMARY KEY,
    finalisedAt TEXT NOT NULL
  );

  -- Stored result per fixture so MODs can view /final again (and for auto-posted results).
  CREATE TABLE IF NOT EXISTS fixture_results (
    fixtureId    TEXT PRIMARY KEY,
    evertonGoals INTEGER NOT NULL,
    opponentGoals INTEGER NOT NULL,
    scorers      TEXT,
    finalisedAt  TEXT NOT NULL
  );

  -- Tracks which fixtures have had "Predictions locked" posted at kickoff (so we can catch up after restart).
  CREATE TABLE IF NOT EXISTS kickoff_lock_posted (
    fixtureId   TEXT PRIMARY KEY,
    postedAt    TEXT NOT NULL
  );

  -- Tracks which fixtures have had the 1-hour-before-kickoff lineup reminder posted in #matchday.
  CREATE TABLE IF NOT EXISTS matchday_reminder_posted (
    fixtureId   TEXT PRIMARY KEY,
    postedAt    TEXT NOT NULL
  );

  -- Points (same system as footy_bot): 5pt exact score, 2pt correct result, 1pt per correct scorer.
  -- Everton-only: single scope, season + all-time.
  CREATE TABLE IF NOT EXISTS points (
    userId        TEXT NOT NULL,
    displayName   TEXT NOT NULL,
    season_points INTEGER NOT NULL DEFAULT 0,
    alltime_points INTEGER NOT NULL DEFAULT 0,
    season_year   TEXT NOT NULL,
    PRIMARY KEY (userId, season_year)
  );
  CREATE TABLE IF NOT EXISTS points_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    fixtureId     TEXT NOT NULL,
    userId        TEXT NOT NULL,
    displayName   TEXT NOT NULL,
    points_awarded INTEGER NOT NULL,
    reason        TEXT NOT NULL,
    awardedAt     TEXT NOT NULL
  );

  -- Runtime scorer nicknames added by MODs via /addscoreralias (no redeploy needed).
  CREATE TABLE IF NOT EXISTS scorer_aliases (
    alias      TEXT PRIMARY KEY,
    canonical  TEXT NOT NULL,
    added_by   TEXT NOT NULL,
    added_at   TEXT NOT NULL
  );
`);

// Migrate: add bonus card columns (silently no-ops if already present).
for (const sql of [
  "ALTER TABLE predictions ADD COLUMN bonusYellowCards TEXT",
  "ALTER TABLE predictions ADD COLUMN bonusRedCards TEXT",
  "ALTER TABLE fixture_results ADD COLUMN yellowCards INTEGER",
  "ALTER TABLE fixture_results ADD COLUMN redCards INTEGER",
]) { try { db.exec(sql); } catch {} }

// Seed from seed-predictions.json: when table is empty, or when SEED_PREDICTIONS=1 (merge/update from file).
const SEED_PATH = path.join(__dirname, "seed-predictions.json");
const forceSeed = /^1|true|yes$/i.test(process.env.SEED_PREDICTIONS || "");
(function seedPredictions() {
  const count = db.prepare("SELECT COUNT(*) as n FROM predictions").get().n;
  if (count > 0 && !forceSeed) {
    console.log(`[DB] Seed skipped: table has ${count} row(s) and SEED_PREDICTIONS is not set. Set SEED_PREDICTIONS=1 to re-run seed.`);
    return;
  }
  if (!fs.existsSync(SEED_PATH)) {
    console.warn("[DB] Seed skipped: seed-predictions.json not found at", SEED_PATH);
    return;
  }
  let list;
  try {
    list = JSON.parse(fs.readFileSync(SEED_PATH, "utf8"));
  } catch (e) {
    console.warn("[DB] seed-predictions.json invalid or empty:", e.message);
    return;
  }
  const insert = db.prepare(`
    INSERT OR REPLACE INTO predictions (key, userId, displayName, fixture, evertonScore, opponentScore, scorers, submittedAt)
    VALUES (@key, @userId, @displayName, @fixture, @evertonScore, @opponentScore, @scorers, @submittedAt)
  `);
  const now = new Date().toISOString();
  let n = 0;
  for (const row of list) {
    if (!row.userId || !row.displayName || !row.fixture || row.evertonScore === undefined || row.opponentScore === undefined) continue;
    const key = `${row.userId}_${row.fixture}`;
    insert.run({
      key,
      userId: String(row.userId),
      displayName: String(row.displayName),
      fixture: String(row.fixture),
      evertonScore: String(row.evertonScore),
      opponentScore: String(row.opponentScore),
      scorers: row.scorers != null ? String(row.scorers) : null,
      submittedAt: now,
    });
    n++;
  }
  if (n) console.log(`[DB] Seeded ${n} prediction(s) from seed-predictions.json` + (forceSeed ? " (SEED_PREDICTIONS=1). Remove the var after deploy." : ""));
  else console.warn("[DB] Seed ran but no valid rows in seed-predictions.json (check userId, displayName, fixture, scores).");
})();

// Normalize prediction row from DB (SQLite/better-sqlite3 may return different column name casing).
function normalizePredRow(row) {
  if (!row) return row;
  const r = {
    key: row.key ?? row.KEY,
    userId: row.userId ?? row.userid ?? row.USERID,
    displayName: row.displayName ?? row.displayname ?? row.DISPLAYNAME,
    fixture: row.fixture ?? row.FIXTURE,
    evertonScore: row.evertonScore ?? row.evertonscore ?? row.EVERTONSCORE,
    opponentScore: row.opponentScore ?? row.opponentscore ?? row.OPPONENTSCORE,
    scorers: row.scorers ?? row.SCORERS,
    bonusYellowCards: row.bonusYellowCards ?? row.bonusyellowcards ?? null,
    bonusRedCards: row.bonusRedCards ?? row.bonusredcards ?? null,
    submittedAt: row.submittedAt ?? row.submittedat ?? row.SUBMITTEDAT,
  };
  if (r.fixture != null) r.fixture = String(r.fixture).trim();
  return r;
}

function sameFixture(storedFixtureId, fixtureId) {
  return storedFixtureId != null && fixtureId != null && String(storedFixtureId).trim() === String(fixtureId).trim();
}

// ── Drop-in replacement for the original in-memory Map ──────────
// All existing commands work identically — they just read from SQLite now.
const predStore = {
  set(key, pred) {
    db.prepare(`
      INSERT OR REPLACE INTO predictions
        (key, userId, displayName, fixture, evertonScore, opponentScore, scorers, bonusYellowCards, bonusRedCards, submittedAt)
      VALUES
        (@key, @userId, @displayName, @fixture, @evertonScore, @opponentScore, @scorers, @bonusYellowCards, @bonusRedCards, @submittedAt)
    `).run({ ...pred, key, scorers: pred.scorers ?? null, bonusYellowCards: pred.bonusYellowCards ?? null, bonusRedCards: pred.bonusRedCards ?? null });
  },
  get(key) {
    const row = db.prepare("SELECT * FROM predictions WHERE key = ?").get(key);
    return row ? normalizePredRow(row) : undefined;
  },
  has(key) {
    return !!db.prepare("SELECT 1 FROM predictions WHERE key = ?").get(key);
  },
  delete(key) {
    db.prepare("DELETE FROM predictions WHERE key = ?").run(key);
  },
  values() {
    return db.prepare("SELECT * FROM predictions").all().map(normalizePredRow);
  },
};

// ───────────────────────────────────────────────────────────────
//  POINTS (same as footy_bot: 5pt exact, 2pt result, 1pt per scorer)
// ───────────────────────────────────────────────────────────────
const POINTS_EXACT_SCORE    = 5;
const POINTS_CORRECT_RESULT = 2;
const POINTS_CORRECT_SCORER = 1;
const POINTS_CORRECT_BONUS  = 1;

// Identifies any Everton vs Liverpool fixture — applies bonus predictors to every Merseyside Derby.
function isMerseysideDerby(fixtureId) {
  const f = getFixtureById(fixtureId);
  return !!f && f.opponent === "Liverpool";
}

function _seasonYear() {
  const now = new Date();
  if (now.getUTCMonth() >= 7) {
    return `${now.getUTCFullYear()}-${String(now.getUTCFullYear() + 1).slice(-2)}`;
  }
  return `${now.getUTCFullYear() - 1}-${String(now.getUTCFullYear()).slice(-2)}`;
}

function awardPoints(userId, displayName, fixtureId, points, reason) {
  const season = _seasonYear();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO points (userId, displayName, season_points, alltime_points, season_year)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(userId, season_year) DO UPDATE SET
      displayName     = excluded.displayName,
      season_points   = season_points + excluded.season_points,
      alltime_points  = alltime_points + excluded.alltime_points
  `).run(String(userId), displayName, points, points, season);
  db.prepare(`
    INSERT INTO points_log (fixtureId, userId, displayName, points_awarded, reason, awardedAt)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(fixtureId, String(userId), displayName, points, reason, now);
}

/** Undo auto-awarded points for one fixture (keeps `/adjustpoints` entries). */
function reverseScoringPointsForFixture(fixtureId) {
  const season = _seasonYear();
  const rows = db.prepare(`
    SELECT userId, SUM(points_awarded) as total
    FROM points_log
    WHERE fixtureId = ? AND reason NOT LIKE 'mod_adjust:%'
    GROUP BY userId
  `).all(fixtureId);
  const update = db.prepare(`
    UPDATE points
    SET season_points = season_points + ?, alltime_points = alltime_points + ?
    WHERE userId = ? AND season_year = ?
  `);
  const reversed = [];
  for (const row of rows) {
    const delta = -row.total;
    if (!delta) continue;
    update.run(delta, delta, String(row.userId), season);
    reversed.push({ userId: row.userId, delta });
  }
  const del = db.prepare("DELETE FROM points_log WHERE fixtureId = ? AND reason NOT LIKE 'mod_adjust:%'").run(fixtureId);
  return { reversed, logRowsRemoved: del.changes };
}

/** Re-score a finalised fixture from stored result + current predictions/aliases. */
function recalculatePointsForFixture(fixtureId) {
  const stored = getStoredResult(fixtureId);
  if (!stored) throw new Error("No stored result for this fixture — cannot recalculate.");
  const summary = reverseScoringPointsForFixture(fixtureId);
  awardPointsForFixture(
    fixtureId,
    stored.evertonGoals,
    stored.opponentGoals,
    stored.scorers || "",
    stored.yellowCards,
    stored.redCards
  );
  return summary;
}

/** Current-season points for a user (0 if none). */
function getUserSeasonPoints(userId) {
  const row = db.prepare(
    "SELECT season_points FROM points WHERE userId = ? AND season_year = ?"
  ).get(String(userId), _seasonYear());
  return row?.season_points ?? 0;
}

function getLeaderboard(seasonType = "season", limit = 15) {
  const season = _seasonYear();
  if (seasonType === "alltime") {
    return db.prepare(`
      SELECT userId, displayName, SUM(alltime_points) as total_points
      FROM points GROUP BY userId ORDER BY total_points DESC LIMIT ?
    `).all(limit);
  }
  return db.prepare(`
    SELECT userId, displayName, season_points as total_points
    FROM points WHERE season_year = ? ORDER BY season_points DESC LIMIT ?
  `).all(season, limit);
}

function adminResetSeasonPoints() {
  const season = _seasonYear();
  db.prepare("UPDATE points SET season_points = 0 WHERE season_year = ?").run(season);
}

function adminResetAllTimePoints() {
  db.prepare("UPDATE points SET alltime_points = 0").run();
}

// ───────────────────────────────────────────────────────────────
//  ALL EVERTON FIXTURES (2026-27)
//  Source: evertonfc.com fixtures (Jun 2026).
//  Keep in sync with 26-27fixtures.md (human-readable list).
//  kickoffUTC drives ALL time logic — always keep in UTC ISO 8601.
//  srMatchId: SportRadar event ID — used by the auto result checker.
//             Fill these in as fixtures get closer (IDs appear in the
//             API ~2 weeks before kick-off).
//  competition: preseason | premier_league | efl_cup | fa_cup
//  broadcast: optional US TV override; efl_cup defaults to Paramount+ when omitted.
//  mainReferee, varReferee: optional — shown in /fixtures (after broadcast) and /predict modal.
//  unlisted: optional — omit from /fixtures, /predict, and other fixture menus (e.g. future cup ties).
// ───────────────────────────────────────────────────────────────
const DEFAULT_BROADCAST_BY_COMPETITION = {
  efl_cup: "Paramount+",
};

function getFixtureBroadcast(fixture) {
  if (fixture.broadcast) return fixture.broadcast;
  return DEFAULT_BROADCAST_BY_COMPETITION[fixture.competition] || null;
}

const COMPETITION_TITLE_PREFIX = {
  efl_cup: "EFL: ",
  fa_cup: "FA: ",
};

/** "EFL: Everton vs Wolverhampton Wanderers" for cup ties; otherwise "Home vs Away". */
function getFixtureMatchTitle(fixture) {
  if (!fixture) return "";
  const prefix = COMPETITION_TITLE_PREFIX[fixture.competition] || "";
  return `${prefix}${fixture.home} vs ${fixture.away}`;
}

function getFixtureRefereeLine(fixture) {
  if (!fixture.mainReferee) return "";
  const varPart = fixture.varReferee ? ` | VAR: ${fixture.varReferee}` : "";
  return `\n　👮🏻‍♂️Ref: ${fixture.mainReferee}${varPart}`;
}

const ALL_FIXTURES = [
  // ── Pre-season friendlies ──
  {
    id: "Pre1", kickoffUTC: "2026-07-18T13:00:00Z", label: "Sat 18 Jul 9:00 AM EDT",
    home: "Dundee", away: "Everton", opponent: "Dundee", competition: "preseason",
    evertonHome: false, venue: "Dens Park", srMatchId: null,
  },
  {
    id: "Pre2", kickoffUTC: "2026-07-25T14:00:00Z", label: "Sat 25 Jul 10:00 AM EDT",
    home: "Bolton Wanderers", away: "Everton", opponent: "Bolton Wanderers", competition: "preseason",
    evertonHome: false, venue: "Toughsheet Community Stadium", srMatchId: null,
  },
  {
    id: "Pre3", kickoffUTC: "2026-07-28T18:45:00Z", label: "Tue 28 Jul 2:45 PM EDT",
    home: "Stoke City", away: "Everton", opponent: "Stoke City", competition: "preseason",
    evertonHome: false, venue: "Bet365 Stadium", srMatchId: null,
  },
  {
    id: "Pre4", kickoffUTC: "2026-08-08T15:00:00Z", label: "Sat 08 Aug 11:00 AM EDT",
    home: "VfB Stuttgart", away: "Everton", opponent: "VfB Stuttgart", competition: "preseason",
    evertonHome: false, venue: "MHP Arena", srMatchId: null,
  },
  {
    id: "Pre5", kickoffUTC: "2026-08-12T16:15:00Z", label: "Wed 12 Aug 12:15 PM EDT",
    home: "Everton", away: "Newcastle United", opponent: "Newcastle United", competition: "preseason",
    evertonHome: true, venue: "Scottish Gas Murrayfield Stadium", srMatchId: null,
  },
  {
    id: "Pre6", kickoffUTC: "2026-08-15T14:00:00Z", label: "Sat 15 Aug 10:00 AM EDT",
    home: "Everton", away: "LOSC Lille", opponent: "LOSC Lille", competition: "preseason",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  // ── EFL Cup (Carabao Cup) — competition: "efl_cup" → 📺 Paramount+ (US) by default ──
  {
    id: "EFLR2", kickoffUTC: "2026-08-26T19:00:00Z", label: "Wed 26 Aug 3:00 PM EDT",
    competition: "efl_cup",
    home: "Preston North End", away: "Everton", opponent: "Preston North End",
    evertonHome: false, venue: "Deepdale", srMatchId: null,
    mainReferee: "Tony Harrington",
  },
  {
    id: "EFLR3", kickoffUTC: "2026-09-16T18:45:00Z", label: "Wed 16 Sep 2:45 PM EDT",
    competition: "efl_cup",
    home: "Everton", away: "Wolverhampton Wanderers", opponent: "Wolverhampton Wanderers",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "EFLR4", kickoffUTC: "2026-10-29T19:45:00Z", label: "Thu 29 Oct 3:45 PM EDT",
    competition: "efl_cup",
    home: "Everton", away: "Newcastle United", opponent: "Newcastle United",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "EFLR5", kickoffUTC: "2026-12-17T20:00:00Z", label: "Thu 17 Dec 3:00 PM EST",
    competition: "efl_cup",
    home: "Fleetwood Town", away: "Everton", opponent: "Fleetwood Town",
    evertonHome: false, venue: "Highbury Stadium", srMatchId: null,
  },
  {
    id: "EFLR6", kickoffUTC: "2027-01-11T14:00:00Z", label: "Mon 11 Jan 9:00 AM EST",
    competition: "efl_cup",
    home: "Everton", away: "Manchester City", opponent: "Manchester City",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "EFLR7", kickoffUTC: "2027-02-01T14:00:00Z", label: "Mon 01 Feb 9:00 AM EST",
    competition: "efl_cup",
    home: "Manchester City", away: "Everton", opponent: "Manchester City",
    evertonHome: false, venue: "Etihad Stadium", srMatchId: null,
  },
  // ── FA Cup — competition: "fa_cup" → /predict shows FA: prefix ──
  {
    id: "FAR3", kickoffUTC: "2027-01-08T19:30:00Z", label: "Fri 08 Jan 2:30 PM EST",
    competition: "fa_cup",
    home: "Wolverhampton Wanderers", away: "Everton", opponent: "Wolverhampton Wanderers",
    evertonHome: false, venue: "Molineux Stadium", srMatchId: null,
  },
  // ── Premier League ──
  {
    id: "MW1", kickoffUTC: "2026-08-22T14:00:00Z", label: "Sat 22 Aug 10:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Crystal Palace", opponent: "Crystal Palace",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
    broadcast: "USA", mainReferee: "Paul Tierney", varReferee: "Tim Wood",
  },
  {
    id: "MW2", kickoffUTC: "2026-08-29T14:00:00Z", label: "Sat 29 Aug 10:00 AM EDT",
    competition: "premier_league",
    home: "AFC Bournemouth", away: "Everton", opponent: "AFC Bournemouth",
    evertonHome: false, venue: "Vitality Stadium", srMatchId: null,
    broadcast: "Peacock",
    mainReferee: "Chris Kavanagh", varReferee: "John Brooks",
  },
  {
    id: "MW3", kickoffUTC: "2026-09-06T13:00:00Z", label: "Sun 06 Sep 9:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Manchester United", opponent: "Manchester United",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
    mainReferee: "John Brooks", varReferee: "Paul Howard",
  },
  {
    id: "MW4", kickoffUTC: "2026-09-12T16:30:00Z", label: "Sat 12 Sep 12:30 PM EDT",
    competition: "premier_league",
    home: "Tottenham Hotspur", away: "Everton", opponent: "Tottenham Hotspur",
    evertonHome: false, venue: "Tottenham Hotspur Stadium", srMatchId: null,
    mainReferee: "Darren England", varReferee: "Paul Tierney",
  },
  {
    id: "MW5", kickoffUTC: "2026-09-19T14:00:00Z", label: "Sat 19 Sep 10:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Ipswich Town", opponent: "Ipswich Town",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW6", kickoffUTC: "2026-10-11T13:00:00Z", label: "Sun 11 Oct 9:00 AM EDT",
    competition: "premier_league",
    home: "Hull City", away: "Everton", opponent: "Hull City",
    evertonHome: false, venue: "The MKM Stadium", srMatchId: null,
    broadcast: "Peacock",
    mainReferee: "Michael Salisbury", varReferee: "Tim Wood",
  },
  {
    id: "MW7", kickoffUTC: "2026-10-17T11:30:00Z", label: "Sat 17 Oct 7:30 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Chelsea", opponent: "Chelsea",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
    broadcast: "USA", mainReferee: "Paul Tierney",
  },
  {
    id: "MW8", kickoffUTC: "2026-10-24T14:00:00Z", label: "Sat 24 Oct 10:00 AM EDT",
    competition: "premier_league",
    home: "Arsenal", away: "Everton", opponent: "Arsenal",
    evertonHome: false, venue: "Emirates Stadium", srMatchId: null,
  },
  {
    id: "MW9", kickoffUTC: "2026-11-02T20:00:00Z", label: "Mon 02 Nov 3:00 PM EST",
    competition: "premier_league",
    home: "Newcastle United", away: "Everton", opponent: "Newcastle United",
    evertonHome: false, venue: "St. James' Park", srMatchId: null,
  },
  {
    id: "MW10", kickoffUTC: "2026-11-06T20:00:00Z", label: "Fri 06 Nov 3:00 PM EST",
    competition: "premier_league",
    home: "Everton", away: "Coventry City", opponent: "Coventry City",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW11", kickoffUTC: "2026-11-23T20:00:00Z", label: "Mon 23 Nov 3:00 PM EST",
    competition: "premier_league",
    home: "Brentford", away: "Everton", opponent: "Brentford",
    evertonHome: false, venue: "Gtech Community Stadium", srMatchId: null,
  },
  {
    id: "MW12", kickoffUTC: "2026-11-29T12:00:00Z", label: "Sun 29 Nov 7:00 AM EST",
    competition: "premier_league",
    home: "Everton", away: "Liverpool", opponent: "Liverpool",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW13", kickoffUTC: "2026-12-02T20:15:00Z", label: "Wed 02 Dec 3:15 PM EST",
    competition: "premier_league",
    home: "Aston Villa", away: "Everton", opponent: "Aston Villa",
    evertonHome: false, venue: "Villa Park", srMatchId: null,
  },
  {
    id: "MW14", kickoffUTC: "2026-12-06T14:00:00Z", label: "Sun 06 Dec 9:00 AM EST",
    competition: "premier_league",
    home: "Everton", away: "Fulham", opponent: "Fulham",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW15", kickoffUTC: "2026-12-13T14:00:00Z", label: "Sun 13 Dec 9:00 AM EST",
    competition: "premier_league",
    home: "Brighton & Hove Albion", away: "Everton", opponent: "Brighton & Hove Albion",
    evertonHome: false, venue: "American Express Stadium", srMatchId: null,
  },
  {
    id: "MW16", kickoffUTC: "2026-12-20T14:00:00Z", label: "Sun 20 Dec 9:00 AM EST",
    competition: "premier_league",
    home: "Nottingham Forest", away: "Everton", opponent: "Nottingham Forest",
    evertonHome: false, venue: "The City Ground", srMatchId: null,
    mainReferee: "Sam Barrott", varReferee: "Tim Wood",
  },
  {
    id: "MW17", kickoffUTC: "2026-12-26T15:00:00Z", label: "Sat 26 Dec 10:00 AM EST",
    competition: "premier_league",
    home: "Everton", away: "Sunderland", opponent: "Sunderland",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW18", kickoffUTC: "2026-12-29T20:15:00Z", label: "Tue 29 Dec 3:15 PM EST",
    competition: "premier_league",
    home: "Everton", away: "Manchester City", opponent: "Manchester City",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW19", kickoffUTC: "2027-01-01T20:00:00Z", label: "Fri 01 Jan 3:00 PM EST",
    competition: "premier_league",
    home: "Leeds United", away: "Everton", opponent: "Leeds United",
    evertonHome: false, venue: "Elland Road", srMatchId: null,
  },
  {
    id: "MW20", kickoffUTC: "2027-01-05T19:30:00Z", label: "Tue 05 Jan 2:30 PM EST",
    competition: "premier_league",
    home: "Everton", away: "Aston Villa", opponent: "Aston Villa",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW21", kickoffUTC: "2027-01-16T12:30:00Z", label: "Sat 16 Jan 7:30 AM EST",
    competition: "premier_league",
    home: "Coventry City", away: "Everton", opponent: "Coventry City",
    evertonHome: false, venue: "The Coventry Building Society Arena", srMatchId: null,
  },
  {
    id: "MW22", kickoffUTC: "2027-01-24T14:00:00Z", label: "Sun 24 Jan 9:00 AM EST",
    competition: "premier_league",
    home: "Everton", away: "Brentford", opponent: "Brentford",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW23", kickoffUTC: "2027-01-30T12:30:00Z", label: "Sat 30 Jan 7:30 AM EST",
    competition: "premier_league",
    home: "Liverpool", away: "Everton", opponent: "Liverpool",
    evertonHome: false, venue: "Anfield", srMatchId: null,
  },
  {
    id: "MW24", kickoffUTC: "2027-02-06T15:00:00Z", label: "Sat 06 Feb 10:00 AM EST",
    competition: "premier_league",
    home: "Everton", away: "Newcastle United", opponent: "Newcastle United",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW25", kickoffUTC: "2027-02-10T20:00:00Z", label: "Wed 10 Feb 3:00 PM EST",
    competition: "premier_league",
    home: "Everton", away: "Leeds United", opponent: "Leeds United",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW26", kickoffUTC: "2027-02-20T15:00:00Z", label: "Sat 20 Feb 10:00 AM EST",
    competition: "premier_league",
    home: "Sunderland", away: "Everton", opponent: "Sunderland",
    evertonHome: false, venue: "Stadium of Light", srMatchId: null,
  },
  {
    id: "MW27", kickoffUTC: "2027-02-27T15:00:00Z", label: "Sat 27 Feb 10:00 AM EST",
    competition: "premier_league",
    home: "Everton", away: "Nottingham Forest", opponent: "Nottingham Forest",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW28", kickoffUTC: "2027-03-03T20:00:00Z", label: "Wed 03 Mar 3:00 PM EST",
    competition: "premier_league",
    home: "Manchester City", away: "Everton", opponent: "Manchester City",
    evertonHome: false, venue: "Etihad Stadium", srMatchId: null,
  },
  {
    id: "MW29", kickoffUTC: "2027-03-13T15:00:00Z", label: "Sat 13 Mar 10:00 AM EST",
    competition: "premier_league",
    home: "Manchester United", away: "Everton", opponent: "Manchester United",
    evertonHome: false, venue: "Old Trafford", srMatchId: null,
  },
  {
    id: "MW30", kickoffUTC: "2027-03-20T15:00:00Z", label: "Sat 20 Mar 11:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Tottenham Hotspur", opponent: "Tottenham Hotspur",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW31", kickoffUTC: "2027-04-10T14:00:00Z", label: "Sat 10 Apr 10:00 AM EDT",
    competition: "premier_league",
    home: "Crystal Palace", away: "Everton", opponent: "Crystal Palace",
    evertonHome: false, venue: "Selhurst Park", srMatchId: null,
  },
  {
    id: "MW32", kickoffUTC: "2027-04-17T14:00:00Z", label: "Sat 17 Apr 10:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "AFC Bournemouth", opponent: "AFC Bournemouth",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW33", kickoffUTC: "2027-04-24T14:00:00Z", label: "Sat 24 Apr 10:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Brighton & Hove Albion", opponent: "Brighton & Hove Albion",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW34", kickoffUTC: "2027-05-01T14:00:00Z", label: "Sat 01 May 10:00 AM EDT",
    competition: "premier_league",
    home: "Fulham", away: "Everton", opponent: "Fulham",
    evertonHome: false, venue: "Craven Cottage", srMatchId: null,
  },
  {
    id: "MW35", kickoffUTC: "2027-05-08T14:00:00Z", label: "Sat 08 May 10:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Hull City", opponent: "Hull City",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW36", kickoffUTC: "2027-05-15T14:00:00Z", label: "Sat 15 May 10:00 AM EDT",
    competition: "premier_league",
    home: "Chelsea", away: "Everton", opponent: "Chelsea",
    evertonHome: false, venue: "Stamford Bridge", srMatchId: null,
  },
  {
    id: "MW37", kickoffUTC: "2027-05-23T14:00:00Z", label: "Sun 23 May 10:00 AM EDT",
    competition: "premier_league",
    home: "Everton", away: "Arsenal", opponent: "Arsenal",
    evertonHome: true, venue: "Hill Dickinson Stadium", srMatchId: null,
  },
  {
    id: "MW38", kickoffUTC: "2027-05-30T15:00:00Z", label: "Sun 30 May 11:00 AM EDT",
    competition: "premier_league",
    home: "Ipswich Town", away: "Everton", opponent: "Ipswich Town",
    evertonHome: false, venue: "Portman Road", srMatchId: null,
  },
];

// ───────────────────────────────────────────────────────────────
//  EVERTON TRANSFERS 2026-27 (summer window)
//  Final summer window (2 Sep 2026). Fees in EUR; GBP via ECB ref rate for storage.
//  window: summer | winter; type: permanent | loan | free | undisclosed
// ───────────────────────────────────────────────────────────────
const TRANSFER_EUR_GBP_RATE = 0.85648; // ECB EUR→GBP, 31 Aug 2026
const TRANSFER_EUR_GBP_AS_OF = "2026-08-31";
const TRANSFER_SEASON = "2026-27";

function eurToGbp(eur) {
  if (eur == null) return null;
  return Math.round(eur * TRANSFER_EUR_GBP_RATE);
}

function gbpMillionsText(gbp) {
  if (gbp == null) return null;
  return `£${(gbp / 1e6).toFixed(2)}m`;
}

function eurMillionsText(eur) {
  if (eur == null) return null;
  const sign = eur < 0 ? "-" : "";
  return `${sign}€${(Math.abs(eur) / 1e6).toFixed(2)}m`;
}

const EVERTON_TRANSFERS_2026_27 = {
  season: TRANSFER_SEASON,
  source: "Club records",
  fetchedUTC: "2026-09-02T01:32:00Z",
  eurGbpRate: TRANSFER_EUR_GBP_RATE,
  eurGbpAsOf: TRANSFER_EUR_GBP_AS_OF,
  in: [
    {
      player: "Merlin Röhl", pos: "RB", from: "Freiburg",
      date: "2026-07-01", window: "summer", type: "permanent",
      feeEur: 25_000_000, feeGbp: eurToGbp(25_000_000), feeGbpText: eurMillionsText(25_000_000),
      notes: "Made permanent after 2025-26 loan (€2m loan fee last season, not counted here).",
    },
    {
      player: "Hayden Hackney", pos: "DM", from: "Middlesbrough",
      date: "2026-07-02", window: "summer", type: "permanent",
      feeEur: 20_000_000, feeGbp: eurToGbp(20_000_000), feeGbpText: eurMillionsText(20_000_000),
    },
    {
      player: "Tyrique George", pos: "LW", from: "Chelsea",
      date: "2026-07-06", window: "summer", type: "permanent",
      feeEur: 22_000_000, feeGbp: eurToGbp(22_000_000), feeGbpText: eurMillionsText(22_000_000),
    },
    {
      player: "Christian Nørgaard", pos: "DM", from: "Arsenal",
      date: "2026-08-05", window: "summer", type: "permanent",
      feeEur: 8_500_000, feeGbp: eurToGbp(8_500_000), feeGbpText: eurMillionsText(8_500_000),
    },
    {
      player: "Brennan Johnson", pos: "RW", from: "Crystal Palace",
      date: "2026-08-11", window: "summer", type: "permanent",
      feeEur: 25_000_000, feeGbp: eurToGbp(25_000_000), feeGbpText: eurMillionsText(25_000_000),
    },
    {
      player: "Jack Grealish", pos: "LW", from: "Manchester City",
      date: "2026-09-01", window: "summer", type: "loan",
      loanUntil: "2027-06-30",
      feeEur: null, feeGbp: null, feeGbpText: "Loan",
    },
    {
      player: "Ainsley Maitland-Niles", pos: "RB", from: "Olympique Lyonnais",
      date: "2026-09-01", window: "summer", type: "permanent",
      feeEur: 5_000_000, feeGbp: eurToGbp(5_000_000), feeGbpText: eurMillionsText(5_000_000),
      notes: "Three-year contract until Jun 2029.",
    },
  ],
  out: [
    {
      player: "Adam Aznou", pos: "LB", to: "Málaga",
      date: "2026-08-31", window: "summer", type: "loan",
      loanUntil: "2027-06-30",
      feeEur: null, feeGbp: null, feeGbpText: "Loan",
    },
    {
      player: "Beto", pos: "ST", to: "Fiorentina",
      date: "2026-09-01", window: "summer", type: "permanent",
      feeEur: 18_000_000, feeGbp: eurToGbp(18_000_000), feeGbpText: eurMillionsText(18_000_000),
    },
    {
      player: "Nathan Patterson", pos: "RB", to: "Torino",
      date: "2026-09-01", window: "summer", type: "permanent",
      feeEur: 1_000_000, feeGbp: eurToGbp(1_000_000), feeGbpText: eurMillionsText(1_000_000),
    },
    {
      player: "Iliman Ndiaye", pos: "RW", to: "Manchester City",
      date: "2026-09-01", window: "summer", type: "permanent",
      feeEur: 75_000_000, feeGbp: eurToGbp(75_000_000), feeGbpText: eurMillionsText(75_000_000),
    },
    {
      player: "Tim Iroegbunam", pos: "CM/DM", to: "Hull City",
      date: "2026-09-01", window: "summer", type: "permanent",
      feeEur: 15_000_000, feeGbp: eurToGbp(15_000_000), feeGbpText: eurMillionsText(15_000_000),
    },
    {
      player: "Dwight McNeil", pos: "RW", to: "Crystal Palace",
      date: "2026-08-11", window: "summer", type: "permanent",
      feeEur: 25_000_000, feeGbp: eurToGbp(25_000_000), feeGbpText: eurMillionsText(25_000_000),
    },
    {
      player: "Séamus Coleman", pos: "RWB", to: "Free agent",
      date: "2026-07-01", window: "summer", type: "free",
      feeEur: 0, feeGbp: 0, feeGbpText: "Free",
    },
    {
      player: "Tyler Onyango", pos: "RWB", to: "Free agent",
      date: "2026-07-01", window: "summer", type: "free",
      feeEur: 0, feeGbp: 0, feeGbpText: "Free",
    },
    {
      player: "Idrissa Gueye", pos: "DM", to: "Free agent",
      date: "2026-07-01", window: "summer", type: "free",
      feeEur: 0, feeGbp: 0, feeGbpText: "Free",
    },
  ],
  pending: {
    source: null,
    fetchedUTC: null,
    in: [],
    out: [],
  },
};

function formatTransferShortDate(dateStr) {
  if (!dateStr) return null;
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric", month: "short", timeZone: "UTC",
  });
}

function formatTransferLoanUntil(loanUntil) {
  if (!loanUntil) return null;
  return new Date(`${loanUntil}T12:00:00Z`).toLocaleDateString("en-GB", {
    month: "short", year: "numeric", timeZone: "UTC",
  });
}

function formatTransferInLine(t) {
  const fee = t.feeGbpText || "—";
  const lines = [`**${t.player}** (${t.pos}) ← ${t.from}`];
  const meta = [t.date ? formatTransferShortDate(t.date) : null, fee].filter(Boolean).join(" · ");
  lines.push(`　${meta}`);
  if (t.notes) lines.push(`　_${t.notes}_`);
  return lines.join("\n");
}

function formatTransferOutLine(t) {
  const fee = t.feeGbpText || "—";
  const dest = t.to || "TBC";
  const lines = [`**${t.player}** (${t.pos}) → ${dest}`];
  const metaParts = [t.date ? formatTransferShortDate(t.date) : null, fee];
  if (t.loanUntil) metaParts.push(`until ${formatTransferLoanUntil(t.loanUntil)}`);
  lines.push(`　${metaParts.filter(Boolean).join(" · ")}`);
  if (t.notes) lines.push(`　_${t.notes}_`);
  return lines.join("\n");
}

function sortTransfersByDateDesc(list) {
  return [...list].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
}

/** Sum cash fees on a transfer list (excludes loan/free). Amounts in EUR. */
function sumTransferListFees(list) {
  let fixed = 0;
  let upTo = 0;
  let addons = 0;
  for (const t of list) {
    if (t.type === "loan" || t.type === "free") continue;
    if (t.feeEur != null && t.feeEur > 0) {
      fixed += t.feeEur;
      if (t.feeEurAddons) addons += t.feeEurAddons;
    } else if (t.feeEurMax != null) {
      upTo += t.feeEurMax;
    } else if (t.feeGbp != null && t.feeGbp > 0) {
      fixed += t.feeGbp;
      if (t.feeGbpAddons) addons += t.feeGbpAddons;
    } else if (t.feeGbpMax != null) {
      upTo += t.feeGbpMax;
    }
  }
  return { fixed, upTo, addons, max: fixed + upTo + addons };
}

function formatFeeTotalSummary(list) {
  const { fixed, upTo, addons, max } = sumTransferListFees(list);
  if (fixed === 0 && upTo === 0) return "€0";
  if (upTo > 0 && fixed === 0 && addons === 0) return `up to ${eurMillionsText(max)}`;
  if (upTo > 0) return `up to ${eurMillionsText(max)}`;
  if (addons > 0) return `${eurMillionsText(fixed)} + ${eurMillionsText(addons)} add-ons`;
  return eurMillionsText(fixed);
}

function sumCompletedSpendIn(transfers = EVERTON_TRANSFERS_2026_27) {
  return sumTransferListFees(transfers.in).fixed;
}

// ───────────────────────────────────────────────────────────────
//  EVERTON SQUAD 2026-27 — keep in sync with squad.md
// ───────────────────────────────────────────────────────────────
const EVERTON_SQUAD_2025_26 = [
  { number: 1,  name: "Jordan Pickford",          positions: "GK" },
  { number: 2,  name: "Ainsley Maitland-Niles",   positions: "RB" },
  { number: 4,  name: "Jarrad Branthwaite",       positions: "CB" },
  { number: 5,  name: "Michael Keane",            positions: "CB" },
  { number: 6,  name: "James Tarkowski",          positions: "CB" },
  { number: 8,  name: "Kiernan Dewsbury-Hall",     positions: "CAM" },
  { number: 10, name: "Jack Grealish",            positions: "LW" },
  { number: 11, name: "Thierno Barry",            positions: "CF" },
  { number: 12, name: "Mark Travers",             positions: "GK" },
  { number: 15, name: "Jake O'Brien",             positions: "CB" },
  { number: 16, name: "Vitalii Mykolenko",        positions: "LB" },
  { number: 19, name: "Tyrique George",           positions: "LW" },
  { number: 20, name: "Tyler Dibling",            positions: "RW" },
  { number: 22, name: "Brennan Johnson",          positions: "RW" },
  { number: 23, name: "Christian Nørgaard",       positions: "DM" },
  { number: 24, name: "Charly Alcaraz",           positions: "CAM" },
  { number: 30, name: "Hayden Hackney",           positions: "DM/CM" },
  { number: 31, name: "Tom King",                 positions: "GK" },
  { number: 34, name: "Merlin Röhl",              positions: "RB" },
  { number: 37, name: "James Garner",             positions: "DM/CM" },
  { number: 45, name: "Harrison Armstrong",       positions: "DM" },
];

// Diacritic normalization so "Merlin Rohl" and "Merlin Röhl" match (ASCII vs special chars).
function normalizeDiacritics(str) {
  return String(str)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/ß/g, "ss");
}

// ───────────────────────────────────────────────────────────────
//  OPPONENT SQUADS 2026-27
//  Keep in sync with squad.md (human-readable list).
//  Key = opponent name as in ALL_FIXTURES. Value = array of player names for placeholders.
// ───────────────────────────────────────────────────────────────
const OPPONENT_SQUADS_2025_26 = {
  "Dundee": [
    "Kieran O'Hara", "Harrison Sharp",
    "Idris Odutayo", "Owen Bevan", "Ryan Astley", "Aaron Donnelly", "Drey Wright", "Imari Samuels", "Lewis Montsma", "Charley Oosenbrugh",
    "Alan Forrest", "Ryan Finnigan", "Zan Besir", "Finlay Robertson", "Bradley Halliday", "Joel Cotterill", "Callum Jones", "Ethan Hamilton", "Ethan Crombie",
    "Ashley Hay", "Simon Murray", "Charlie Reilly", "Joe Westley", "Cameron Congreve", "Joe Bevan", "Finlay Allan",
  ],
  "Bolton Wanderers": [
    "Nathan Baxter", "Joel Coleman", "Gethin Jones", "Eoin Toher", "Ricardo Santos", "Josh Wilson", "Jordi Osei-Tutu",
    "George Johnston", "George Thomason", "Aaron Morley", "Kieran Sadlier", "Ibrahim Osaze-Uhigue", "Paris Maghoma",
    "Dean Charles", "Nelson Khumbeni", "Chris Otero", "Amadou Mbengue", "Luca Thomas",
  ],
  "Stoke City": [
    "Jack Bonham", "Tommy Stockdale", "Gethin Jones", "Ben Gibson", "Phil Jagielka", "Junior Tchamadeu", "Ki-Jana Hoever",
    "Wouter Burger", "Josh Laurent", "Tom Davies", "Steven Fletcher", "Ryan Mmaee", "Jun-Ho Bae", "Andre Vidigal",
    "Million Manhoef", "Sam Gallagher", "Emre Tezgel", "Tom Cannon",
  ],
  "VfB Stuttgart": [
    "Alexander Nübel", "Fabian Bredlow", "Pascal Stenzel", "Josha Vagnoman", "Waldemar Anton", "Chris Richards", "Maximilian Mittelstädt",
    "Angelo Stiller", "Atakan Karazor", "Enzo Millot", "Nick Woltemade", "Deniz Undav", "Laurin Ulrich",
    "Silas", "Jamie Leweling", "Justin Diehl", "Chris Führich", "Lorenz Assignon",
  ],
  "LOSC Lille": [
    "Lucas Chevalier", "Vito Mannone", "Alexsandro", "Tiago Santos", "Mads Bjørbye", "Leny Yoro", "Gabriel Gudmundsson",
    "Benjamin André", "Ayyoub Bouaddi", "Angel Gomes", "Jonathan David", "Edon Zhegrova", "Rémy Cabella",
    "Hakon Haraldsson", "Mohamed Camara", "Osame Sahraoui",
  ],
  "Manchester United": [
    "Senne Lammens", "Karl Darlow", "Tom Heaton",
    "Diogo Dalot", "Noussair Mazraoui", "Matthijs de Ligt", "Harry Maguire", "Lisandro Martínez", "Leny Yoro", "Luke Shaw", "Ayden Heaven",
    "Mason Mount", "Bruno Fernandes", "Andrey Santos", "Youri Tielemans", "Manuel Ugarte", "Kobbie Mainoo", "Harry Amass", "Toby Collyer",
    "Marcus Rashford", "Matheus Cunha", "Joshua Zirkzee", "Patrick Dorgu", "Amad Diallo", "Bryan Mbeumo", "Benjamin Sesko", "Chido Obi", "Shea Lacey",
  ],
  "Newcastle United": [
    "Nick Pope", "Lukás Hornícek", "Ewen Jaouen", "Mark Gillespie",
    "Lewis Hall", "Sven Botman", "Fabian Schär", "Malick Thiaw", "Valentino Livramento", "Daniel Burn",
    "Joelinton", "Aladji Bamba", "Sean Steur", "Joseph Willock", "Jacob Ramsey", "Lewis Miley",
    "Yoane Wissa", "William Osula", "Harvey Barnes", "Bazoumana Touré", "Anthony Elanga", "Jacob Murphy", "Nick Woltemade", "Alfie Harrison",
  ],
  "Burnley": [
    "Kyle Walker", "Quilindschy Hartman", "Joe Worrall", "Maxime Estève", "Axel Tuanzebe", "Bashir Humphreys", "Connor Roberts", "Hjalmar Ekdal", "Lucas Pires", "Jordan Beyer",
    "Lesley Ugochukwu", "Florentino", "James Ward-Prowse", "Josh Cullen", "Hannibal Mejbri", "Josh Laurent", "Mike Trésor",
    "Jacob Bruun Larsen", "Lyle Foster", "Marcus Edwards", "Jaidon Anthony", "Loum Tchaouna", "Zian Flemming", "Zeki Amdouni", "Armando Broja",
  ],
  "Arsenal": [
    "David Raya", "Kepa Arrizabalaga", "Illan Meslier",
    "William Saliba", "Cristhian Mosquera", "Ben White", "Piero Hincapié", "Gabriel", "Jurriën Timber", "Riccardo Calafiori", "Myles Lewis-Skelly",
    "Martin Ødegaard", "Eberechi Eze", "Fábio Vieira", "Ethan Nwaneri", "Mikel Merino", "Kai Havertz", "Martín Zubimendi", "Bruno Guimarães", "Declan Rice", "Max Dowman",
    "Bukayo Saka", "Gabriel Jesus", "Gabriel Martinelli", "Viktor Gyökeres", "Christos Tzolis", "Noni Madueke", "Reiss Nelson",
  ],
  "Chelsea": [
    "Robert Sánchez", "Mike Penders", "Gaga Slonina",
    "Axel Disasi", "Maxence Lacroix", "Pep Chavarría", "Tosin Adarabioyo", "Benoît Badiashile", "Levi Colwill", "Mamadou Sarr", "Jorrel Hato",
    "Reece James", "Malo Gusto", "Wesley Fofana", "Aaron Anselmino", "Josh Acheampong",
    "Jordan Henderson", "Valentín Barco", "Marco Palestra", "Enzo Fernández", "Cole Palmer", "Dário Essugo", "Morgan Rogers", "Moisés Caicedo", "Roméo Lavia",
    "Emanuel Emegha", "Pedro Neto", "Liam Delap", "Jamie Gittens", "Nicolas Jackson", "Danny Welbeck", "João Pedro", "Marc Guiu", "Estêvão", "Mykhaylo Mudryk", "Geovany Quenda",
  ],
  "Brentford": [
    "Caoimhín Kelleher", "Hákon Rafn Valdimarsson", "Ellery Balcombe",
    "Jannik Schuster", "Ji-Soo Kim", "Aaron Hickey", "Rico Henry", "Sepp van den Berg", "Ethan Pinnock", "Kristoffer Ajer", "Nathan Collins",
    "Keane Lewis-Potter", "Michael Kayode", "Jayden Meghoma",
    "Mathias Jensen", "Joshua Dasilva", "Antoni Milambo", "Mamadou Sangaré", "Yehor Yarmoliuk", "Mikkel Damsgaard", "Yunus Emre Konak", "Vitaly Janelt",
    "Kevin Schade", "Igor Thiago", "Dango Ouattara", "Fábio Carvalho", "Jaidon Anthony", "Callum Wilson",
  ],
  "Liverpool": [
    "Alisson Becker", "Giorgi Mamardashvili", "Vítezslav Jaros", "Freddie Woodman",
    "Jérémy Jacquet", "Ronald Araujo", "Joe Gomez", "Virgil van Dijk", "Milos Kerkez", "Conor Bradley", "Giovanni Leoni", "Jeremie Frimpong",
    "Calvin Ramsay", "Konstantinos Tsimikas",
    "Wataru Endo", "Dominik Szoboszlai", "Alexis Mac Allister", "Curtis Jones", "Harvey Elliott", "Ryan Gravenberch", "Trey Nyoni", "Stefan Bajcetic",
    "Florian Wirtz", "Alexander Isak", "Federico Chiesa", "Cody Gakpo", "Hugo Ekitiké", "Víctor Muñoz", "Rio Ngumoha",
  ],
  "West Ham United": [
    "Kyle Walker-Peters", "Malick Diouf", "Konstantinos Mavropanos", "Jean-Clair Todibo", "Aaron Wan-Bissaka", "Maximilian Kilman", "Axel Disasi", "Igor Julio",
    "Mateus Fernandes", "Soungoutou Magassa", "Tomás Soucek", "Carlos Soler", "Edson Álvarez", "Lucas Paquetá", "Mohammed Kudus",
    "Crysencio Summerville", "Callum Wilson", "Valentin Castellanos", "Adama Traoré", "Jarrod Bowen", "Niclas Füllkrug",
  ],
  "Manchester City": [
    "Gerónimo Rulli", "Gianluigi Donnarumma", "Marcus Bettinelli",
    "Rúben Dias", "Marc Guéhi", "Rayan Aït-Nouri", "Vitor Reis", "Josko Gvardiol", "Matheus Nunes", "Nico O'Reilly", "Abdukodir Khusanov", "Rico Lewis",
    "Elliot Anderson", "Tijjani Reijnders", "Mateo Kovacic", "Rayan Cherki", "Nico González", "Rodri", "Phil Foden",
    "Iliman Ndiaye", "Omar Marmoush", "Erling Haaland", "Jérémy Doku", "Savinho", "Claudio Echeverri", "Antoine Semenyo",
  ],
  "Crystal Palace": [
    "Dean Henderson", "Walter Benítez", "Remi Matthews", "Joe Whitworth",
    "Takehiro Tomiyasu", "Jaydee Canvot", "Chris Richards", "Chadi Riad", "Daniel Muñoz", "Tyrick Mitchell", "Nathaniel Clyne", "Borna Sosa",
    "Jefferson Lerma", "Daichi Kamada", "Will Hughes", "Adam Wharton", "Cheick Doucouré", "Óscar Mingueza", "Justin Devenny",
    "Ismaïla Sarr", "Yéremi Pino", "Dwight McNeil", "Edward Nketiah", "Jean-Philippe Mateta", "Romain Esse", "Jørgen Strand Larsen", "Evann Guessand", "Matheus França",
  ],
  "Sunderland": [
    "Simon Moore", "Robin Roefs", "Melker Ellborg",
    "Daniel Ballard", "Thomas Meunier", "Luke O'Nien", "Omar Alderete", "Reinildo", "Nordi Mukiele", "Jenson Seelt", "Trai Hume", "Ajibola Alese",
    "Alan Browne", "Chris Rigg", "Habib Diarra", "Noah Sadiki", "Enzo Le Fée", "Granit Xhaka",
    "Chemsdine Talbi", "Brian Brobbey", "Nilson Angulo", "Romaine Mundle", "Wilson Isidor", "Simon Adingra", "Luís Semedo", "Abdoullah Ba",
  ],
  "Tottenham Hotspur": [
    "Guglielmo Vicario", "Antonín Kinsky", "Martin Dúbravka", "Brandon Austin",
    "Marcos Senesi", "Andrew Robertson", "Kevin Danso", "Jan Paul van Hecke", "Destiny Udogie", "Cristian Romero", "Pedro Porro", "Djed Spence",
    "Ben Davies", "Micky van de Ven", "Souza",
    "Xavi Simons", "Conor Gallagher", "James Maddison", "Archie Gray", "Lucas Bergvall", "Sandro Tonali", "Mateus Fernandes", "Dejan Kulusevski", "Pape Sarr", "Rodrigo Bentancur",
    "Richarlison", "Mathys Tel", "Dominic Solanke", "Mohammed Kudus", "Wilson Odobert", "Mikey Moore",
  ],
  "Aston Villa": [
    "Emiliano Martínez", "Marco Bizot",
    "Matty Cash", "Victor Nilsson Lindelöf", "Ezri Konsa", "Tyrone Mings", "Pau Torres", "Ian Maatsen", "Kosta Nedeljkovic", "Lamare Bogarde",
    "Johan Manzambi", "Ross Barkley", "Boubacar Kamara", "Amadou Onana", "João Gomes", "John McGinn",
    "Emiliano Buendía", "Ollie Watkins", "Alejandro Garnacho", "Tammy Abraham", "Leon Bailey", "Samuel Iling-Junior",
  ],
  "Brighton & Hove Albion": [
    "Bart Verbruggen", "Jason Steele",
    "Pascal Struijk", "Igor Julio", "Lewis Dunk", "Costinha", "Olivier Boscagli", "Ferdi Kadioglu", "Mats Wieffer", "Maxim De Cuyper", "Luka Vuskovic", "Eiran Cashin", "Michael Svoboda",
    "Jack Hinshelwood", "Carlos Baleba", "Diego Gómez", "Yasin Ayari", "Pascal Groß", "Matt O'Riley",
    "Evan Ferguson", "Stefanos Tzimas", "Georginio Rutter", "Yankuba Minteh", "Ibrahim Osman", "Charalampos Kostoulas", "Kaoru Mitoma", "Amario Cozier-Duberry",
  ],
  "Fulham": [
    "Bernd Leno", "Benjamin Lecomte",
    "Kenny Tete", "Calvin Bassey", "Jorge Cuenca", "Joachim Andersen", "Timothy Castagne", "Ryan Sessegnon", "Antonee Robinson",
    "Harrison Reed", "César Palacios", "Tom Cairney", "Sander Berge", "Alex Iwobi", "Shea Charles", "Joshua King", "Emile Smith Rowe",
    "Gonzalo García", "Rodrigo Muniz", "Kevin", "Oscar Bobb", "Jonah Kusi-Asare",
  ],
  "Nottingham Forest": [
    "John Victor", "Matz Sels",
    "Ousmane Diomande", "Neco Williams", "Morato", "Murillo", "Jair Cunha", "Nikola Milenkovic", "Tyler Bindon", "Ola Aina", "Nicolò Savona",
    "Ibrahim Sangaré", "Nicolás Domínguez", "Morgan Gibbs-White", "Xaver Schlager", "Ryan Yates", "James McAtee", "Luca Netz", "Omar Richards",
    "Callum Hudson-Odoi", "Taiwo Awoniyi", "Chris Wood", "Dan Ndoye", "Arnaud Kalimuendo-Muinga", "Igor Jesus", "Omari Hutchinson", "Dilane Bakwa",
  ],
  "Leeds United": [
    "James Trafford", "Lucas Perri", "Alex Cairns",
    "Tarik Muharemovic", "Joe Rodon", "Jaka Bijol", "James Justin", "Sam Byram", "Sebastiaan Bornauw", "Jayden Bogle", "Gabriel Gudmundsson",
    "Ethan Ampadu", "Sean Longstaff", "Brenden Aaronson", "Anton Stach", "Ao Tanaka", "Ilia Gruev",
    "Daniel James", "Dominic Calvert-Lewin", "Joël Piroe", "Lukas Nmecha", "Harry Wilson", "Noah Okafor", "Wilfried Gnonto", "Joe Gelhardt", "Largie Ramazani",
  ],
  "Wolverhampton Wanderers": [
    "João Virgínia", "John Ruddy", "José Sá", "Sam Johnstone",
    "Kieran Trippier", "Santiago Bueno", "David Møller Wolfe", "Yerson Mosquera", "Pedro Lima", "Toti Gomes", "Nasser Djiga", "Ladislav Krejcí",
    "Hugo Bueno", "Marshall Munetsi", "André", "Jordan James", "Boubacar Traoré", "Tommy Doyle", "Jean-Ricner Bellegarde", "Fer López", "Mateus Mané", "Jackson Tchatchoua", "Tom Edozie",
    "Rafiki Saïd", "Raul Jiménez", "Adam Armstrong", "Hee-Chan Hwang", "Sasa Kalajdzic", "Rodrigo Gomes", "Tawanda Chirewa", "Nathan Fraser",
  ],
  "AFC Bournemouth": [
    "Djordje Petrovic", "Fraser Forster", "Will Dennis",
    "Juanlu Sánchez", "Julián Araujo", "Adrien Truffert", "James Hill", "Julio Soler", "António Silva", "Adam Smith", "Bafodé Diakité", "Max Aarons",
    "Lewis Cook", "Alex Scott", "Ryan Christie", "Tyler Adams", "Marcus Tavernier", "Justin Kluivert", "Junior Kroupi", "Alex Tóth",
    "Álvaro Rodriguez", "David Brooks", "Evanilson", "Ben Gannon-Doak", "Amine Adli", "Daniel Jebbison", "Rayan",
  ],
  "Ipswich Town": [
    "Alex Palmer", "Christian Walton", "Kjell Scherpen", "Kayne van Oevelen",
    "Leif Davis", "Cédric Kipré", "Issa Diop", "Ben Johnson", "Darnell Furlong", "Jacob Greaves", "Dara O'Shea",
    "Sasa Lukic", "Azor Matusiwa", "Jack Taylor", "Florentino", "Chiedozie Ogbene", "Cameron Humphreys", "Marcelino Núñez", "Anis Mehmeti",
    "Abdul Fatawu", "George Hirst", "Jaden Philogene-Bidace", "Sindre Walle Egeli", "Emersonn", "Kasey McAteer", "Daizen Maeda", "Chuba Akpom", "Jack Clarke",
  ],
  "Hull City": [
    "Jack Butland", "Konstantinos Tzolakis", "Dillon Phillips",
    "Nobel Mendy", "Lewie Coyle", "Ryan Giles", "Charlie Hughes", "Semi Ajayi", "John Egan", "Matty Jacob", "Cody Drameh", "Matt Targett", "Brandon Williams", "Paddy McNair",
    "Hidemasa Morita", "Jens Hjertø-Dahl", "Eliot Matazo", "Óscar Zambrano", "Abdülkadir Ömür", "Darko Gyabi", "Matt Crooks", "Kieran Dowell", "Regan Slater", "Tim Iroegbunam",
    "Liam Millar", "Oli McBurnie", "Mohamed Belloumi", "Enis Destan", "Elliot Stroud",
  ],
  "Coventry City": [
    "Oliver Dovin", "Ben Wilson", "Carl Rushworth",
    "Jay Dasilva", "Bobby Thomas", "Aurèle Amenda", "Liam Kitching", "Kaine Kesler-Hayden", "Jake Bidwell", "Joel Latibeaudiere", "Luke Woolfenden",
    "Milan van Ewijk", "Miguel Ángel Brau",
    "Jack Rudoni", "Matt Grimes", "Frank Onyeka", "Josh Eccles", "Victor Torp", "Caleb Yirenkyi",
    "Gustavo Hamer", "Tatsuhiro Sakamoto", "Ellis Simms", "Ephron Mason-Clark", "Haji Wright", "Loum Tchaouna", "Brandon Thomas-Asante",
  ],
  "Fleetwood Town": [
    "Jay Lynch", "James Pradic", "Luke Hewitson", "Oliver Bellizia",
    "Danny Andrew", "Finley Potter", "Rhys Bennett", "Conor Haughey", "Shaun Rooney", "Kayden Hughes", "Jake Batty", "Mitch Clark",
    "Harrison Neal", "Andy Cannon", "Kane Thompson-Sommers", "Mark Helm", "Lewis McCann", "Crispin McLean", "Matty Virtue",
    "Will Davies", "Josh Thomas", "Ched Evans", "Ronan Coughlan", "James Norwood", "Mikey Lane",
  ],
};

// Short-name / nickname aliases for scorer matching — keys and values lowercase.
// Includes Everton + opponent players; ASCII spellings and shortenings map to canonical form.
// "og" / "own goal" (case insensitive) map to "own goal" for when a team scores on themselves.
function buildScorerAliases() {
  const aliases = {
    "kdh": "kiernan dewsbury-hall",
    "dewsbury": "kiernan dewsbury-hall",
    "dewsbury hall": "kiernan dewsbury-hall",
    "dewsburyhall": "kiernan dewsbury-hall",
    "job": "jake o'brien",
    "jake o brien": "jake o'brien",
    "rohl": "merlin röhl",
    "merlin": "merlin röhl",
    "ndiaye": "iliman ndiaye",
    "iliman": "iliman ndiaye",
    "skiliman ndiaye": "iliman ndiaye",
    "skilliman ndiaye": "iliman ndiaye",
    "skilliman": "iliman ndiaye",
    "barry": "thierno barry",
    "thierno": "thierno barry",
    "dibling": "tyler dibling",
    "johnson": "brennan johnson",
    "brennan": "brennan johnson",
    "bj": "brennan johnson",
    "jarrad": "jarrad branthwaite",
    "branthwaite": "jarrad branthwaite",
    "mcneil": "dwight mcneil",
    "dwight": "dwight mcneil",
    "munoz": "daniel muñoz",
    "muñoz": "daniel muñoz",
    "daniel munoz": "daniel muñoz",
    "devine": "alfie devine",
    "alfie": "alfie devine",
    "strand larsen": "jørgen strand larsen",
    "strand": "jørgen strand larsen",
    "larsen": "jørgen strand larsen",
    "jorgen strand larsen": "jørgen strand larsen",
    "jorgen larsen": "jørgen strand larsen",
    "hwang": "hee-chan hwang",
    "hee chan": "hee-chan hwang",
    "hee-chan": "hee-chan hwang",
    "hwang hee-chan": "hee-chan hwang",
    "hwang hee chan": "hee-chan hwang",
    "kalajdzic": "sasa kalajdzic",
    "ismaila": "ismaïla sarr",
    "ismaila sarr": "ismaïla sarr",
    "ismailla sarr": "ismaïla sarr",
    "ismailla": "ismaïla sarr",
    // Bare "sarr" = Palace's Ismaila (common goalscorer nickname). Spurs: type "pape sarr".
    "sarr": "ismaïla sarr",
    "pape matar sarr": "pape sarr",
    "big mick": "michael keane",
    "keggers": "michael keane",
    "big mick keggers": "michael keane",
    "keano": "michael keane",
    "michael keen": "michael keane",
    "jimmy g": "james garner",
    "jg": "james garner",
    "jb": "jarrad branthwaite",
    "jb4": "jarrad branthwaite",
    "jb32": "jarrad branthwaite",
    "james branthwaite": "jarrad branthwaite",
    "evil saka": "tyrique george",
    "tyrique": "tyrique george",
    "tark": "james tarkowski",
    "tarkowski": "james tarkowski",
    "le fee": "enzo le fée",
    "lefee": "enzo le fée",
    "amad": "amad diallo",
    "doak": "ben gannon-doak",
    "ben doak": "ben gannon-doak",
    "tzolis": "christos tzolis",
    "araujo": "ronald araujo",
    "gakpo": "cody gakpo",
    "isidor": "wilson isidor",
    "vvd": "virgil van dijk",
    "van dijk": "virgil van dijk",
    "vdv": "micky van de ven",
    "van de ven": "micky van de ven",
    "kolo muani": "randal kolo muani",
    "kolo": "randal kolo muani",
    "randall kolo muani": "randal kolo muani",
    "madison": "james maddison",
    "maddison": "james maddison",
    "richy": "richarlison",
    "richie": "richarlison",
    "pigeon": "richarlison",
    "awb": "aaron wan-bissaka",
    "taty": "valentin castellanos",
    "tatty": "valentin castellanos",
    "kov": "mateo kovacic",
    "kovacic": "mateo kovacic",
    "reindeers": "tijjani reijnders",
    "reijnders": "tijjani reijnders",
    "norgaard": "christian nørgaard",
    "nørgaard": "christian nørgaard",
    // Pascal Groß (Brighton) — ß often typed as b (Grob) or ss (Gross). Squad auto-maps "pascal gross".
    "grob": "pascal groß",
    "gross": "pascal groß",
    "groß": "pascal groß",
    "pascal grob": "pascal groß",
    "og": "own goal",
    "own goal": "own goal",
  };
  const addFromName = (name) => {
    const lower = name.toLowerCase();
    const ascii = normalizeDiacritics(lower);
    if (ascii !== lower) aliases[ascii] = lower;
  };
  EVERTON_SQUAD_2025_26.forEach((p) => addFromName(p.name));
  Object.values(OPPONENT_SQUADS_2025_26).flat().forEach(addFromName);
  return aliases;
}
const SCORER_ALIASES = buildScorerAliases();

/** MOD-added aliases (DB); checked before code SCORER_ALIASES. */
const runtimeScorerAliases = Object.create(null);

function loadScorerAliasesFromDb() {
  for (const key of Object.keys(runtimeScorerAliases)) delete runtimeScorerAliases[key];
  const rows = db.prepare("SELECT alias, canonical FROM scorer_aliases").all();
  for (const row of rows) {
    runtimeScorerAliases[row.alias] = row.canonical;
  }
}

/** Resolve nickname → canonical form. Runtime/DB aliases win over code aliases. */
function resolveScorerAlias(s0) {
  return runtimeScorerAliases[s0] || SCORER_ALIASES[s0] || s0;
}

/**
 * Upsert a MOD scorer alias into DB + memory. Returns { alias, canonical } or throws on bad input.
 */
function upsertScorerAlias(aliasRaw, canonicalRaw, addedBy) {
  const alias = String(aliasRaw || "").trim().toLowerCase();
  let canonical = String(canonicalRaw || "").trim().toLowerCase();
  if (!alias) throw new Error("Alias cannot be empty.");
  if (!canonical) throw new Error("Canonical name cannot be empty.");
  // If they typed another known alias as the target, resolve to the real canonical.
  canonical = resolveScorerAlias(canonical);
  if (alias === canonical) throw new Error("Alias and canonical name are the same — nothing to add.");
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO scorer_aliases (alias, canonical, added_by, added_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(alias) DO UPDATE SET
      canonical = excluded.canonical,
      added_by  = excluded.added_by,
      added_at  = excluded.added_at
  `).run(alias, canonical, String(addedBy), now);
  runtimeScorerAliases[alias] = canonical;
  KNOWN_SCORER_NORMS.add(normalizeDiacritics(canonical));
  return { alias, canonical };
}

loadScorerAliasesFromDb();

// All canonical player name forms (normalized) — used to detect multi-name space-separated segments.
const KNOWN_SCORER_NORMS = new Set([
  ...EVERTON_SQUAD_2025_26.map((p) => normalizeDiacritics(p.name.toLowerCase())),
  ...Object.values(OPPONENT_SQUADS_2025_26).flat().map((n) => normalizeDiacritics(n.toLowerCase())),
  ...Object.values(SCORER_ALIASES),
  ...Object.values(runtimeScorerAliases).map((c) => normalizeDiacritics(c)),
]);

// ───────────────────────────────────────────────────────────────
//  TEAM ALIASES — for !score command
//  All keys lowercase. Values are substrings matched against API team names.
// ───────────────────────────────────────────────────────────────
const TEAM_ALIASES = {
  // Premier League
  "city":           "manchester city",   "man city":       "manchester city",
  "mancity":        "manchester city",   "mcfc":           "manchester city",
  "man utd":        "manchester united", "man united":     "manchester united",
  "manu":           "manchester united", "united":         "manchester united",
  "yanited":        "manchester united", "mufc":           "manchester united",
  "spurs":          "tottenham",         "thfc":           "tottenham",
  "blues":          "everton",           "the blues":      "everton",
  "toffees":        "everton",           "the toffees":    "everton",
  "efc":            "everton",
  "villa":          "aston villa",       "avfc":           "aston villa",
  "wolves":         "wolverhampton",     "forest":         "nottingham",
  "nffc":           "nottingham",
  "toon":           "newcastle",         "toons":          "newcastle",
  "the toon":       "newcastle",         "magpies":        "newcastle",
  "barcodes":       "newcastle",         "barcode":        "newcastle",
  "gunners":        "arsenal",           "the gunners":    "arsenal",
  "afc":            "arsenal",
  "reds":           "liverpool",         "the reds":       "liverpool",
  "lfc":            "liverpool",
  "hammers":        "west ham",          "the hammers":    "west ham",
  "cherries":       "bournemouth",       "seagulls":       "brighton",
  "palace":         "crystal palace",    "eagles":         "crystal palace",
  "cottagers":      "fulham",            "saints":         "southampton",
  "clarets":        "burnley",           "black cats":     "sunderland",
  "leeds":          "leeds",             "lufc":           "leeds",
  "dundee":         "dundee",            "bolton":         "bolton wanderers",
  "stoke":          "stoke",             "stuttgart":      "vfb stuttgart",
  "vfb":            "vfb stuttgart",
  "lille":          "losc lille",        "losc":           "losc lille",
  // La Liga
  "real":           "real madrid",       "madrid":         "real madrid",
  "barca":          "barcelona",         "barça":          "barcelona",
  "atletico":       "atletico madrid",   "atleti":         "atletico madrid",
  "betis":          "real betis",        "sociedad":       "real sociedad",
  "athletic":       "athletic bilbao",   "bilbao":         "athletic bilbao",
  "celta":          "celta de vigo",     "rayo":           "rayo vallecano",
  // Bundesliga
  "bayern":         "bayern munich",     "bvb":            "borussia dortmund",
  "dortmund":       "borussia dortmund", "leverkusen":     "bayer leverkusen",
  "bayer":          "bayer leverkusen",  "gladbach":       "monchengladbach",
  "leipzig":        "rb leipzig",        "werder":         "werder bremen",
  "bremen":         "werder bremen",     "frankfurt":      "eintracht frankfurt",
  "koln":           "cologne",           "köln":           "cologne",
  "cologne":        "cologne",           "hsv":            "hamburger",
  "union":          "union berlin",
  // Ligue 1
  "psg":            "paris saint-germain", "paris":        "paris saint-germain",
  "om":             "marseille",          "ol":            "olympique lyon",
  "lyon":           "olympique lyon",     "monaco":        "monaco",
  "lens":           "racing club de lens","rennes":        "rennais",
  // Serie A
  "juve":           "juventus",           "inter":         "inter milano",
  "inter milan":    "inter milano",       "milan":         "ac milan",
  "napoli":         "napoli",             "roma":          "as roma",
  "lazio":          "lazio",              "atalanta":      "atalanta",
};

const LEAGUES = [
  "epl","la_liga","bundesliga","ligue_1","serie_a",
  "champions_league","europa_league","conference_league",
];

const LEAGUE_LABELS = {
  epl:               "🏴󠁧󠁢󠁥󠁮󠁧󠁿 Premier League",
  la_liga:           "🇪🇸 La Liga",
  bundesliga:        "🇩🇪 Bundesliga",
  ligue_1:           "🇫🇷 Ligue 1",
  serie_a:           "🇮🇹 Serie A",
  champions_league:  "⭐ Champions League",
  europa_league:     "🟠 Europa League",
  conference_league: "🟢 Conference League",
};

// ───────────────────────────────────────────────────────────────
//  AUTO RESULT CHECKER (core) — polls 1hr50 after kick-off, 5min retries, max 36. /final = MOD override.
// ─────────────────────────────────────────────────────────────── (scheduleResultCheck, parseSportradar)
const { createResultChecker, parseSportradar } = require("../core/result_checker.js");

async function _fetchFinalScore(srMatchId, fixture) {
  // TO ACTIVATE: add SPORTRADAR_KEY to .env, uncomment below, remove return null
  // try {
  //   const res = await fetch(
  //     `https://api.sportradar.com/soccer/trial/v4/en/sport_events/${srMatchId}/summary.json` +
  //     `?api_key=${process.env.SPORTRADAR_KEY}`
  //   );
  //   const data = await res.json();
  //   return parseSportradar(data, fixture);
  // } catch (e) { console.error("[ResultChecker] Fetch error:", e.message); return null; }
  return null;
}

const { scheduleResultCheck } = createResultChecker({
  db,
  getPredictionsForFixture: (fixtureId) => predStore.values().filter((p) => sameFixture(p.fixture, fixtureId)),
  fetchFinalScore: _fetchFinalScore,
  EmbedBuilder,
  color: BOT_COLOUR,
  footer: BOT_FOOTER,
  onResultsPosted(fixture, result, entries) {
    const scorersStr = Array.isArray(result.scorers) ? result.scorers.join(", ") : (result.scorers || "");
    awardPointsForFixture(fixture.id, result.evertonGoals, result.opponentGoals, scorersStr);
    storeFixtureResult(fixture.id, result.evertonGoals, result.opponentGoals, scorersStr || null);
  },
});

// ───────────────────────────────────────────────────────────────
//  !score COMMAND
// ───────────────────────────────────────────────────────────────

async function handleScoreCommand(message) {
  const parts = message.content.trim().split(/\s+/);
  if (parts.length < 2) {
    await message.reply("Please provide a team name. Example: `!score Everton`");
    return;
  }

  const query      = parts.slice(1).join(" ").toLowerCase().trim();
  const searchTerm = TEAM_ALIASES[query] ?? query;

  // Search all 8 leagues concurrently
  const results = await Promise.all(LEAGUES.map((l) => _fetchLeagueScores(l)));

  const live = [], finals = [], upcoming = [];

  for (let i = 0; i < LEAGUES.length; i++) {
    const league = LEAGUES[i];
    for (const game of (results[i] ?? [])) {
      const names   = Object.values(game.teams ?? {}).map((t) => t.name?.toLowerCase() ?? "");
      const matched = names.some((n) => n.includes(searchTerm) || searchTerm.includes(n.split(" ")[0]));
      if (!matched) continue;
      game._league = league;
      if (game.status === "in_progress") live.push(game);
      else if (game.status === "final")   finals.push(game);
      else upcoming.push(game);
    }
  }

  finals.sort((a, b)   => new Date(b.start_time) - new Date(a.start_time));
  upcoming.sort((a, b) => new Date(a.start_time) - new Date(b.start_time));

  const hits = [...live, ...(finals.slice(0, 1)), ...(upcoming.slice(0, 1))];

  if (!hits.length) {
    await message.reply(
      `No match found for **${parts.slice(1).join(" ")}**.\nExamples: \`!score Everton\`, \`!score Juve\`, \`!score PSG\``
    );
    return;
  }

  await message.reply({ embeds: hits.slice(0, 3).map(_buildScoreEmbed) });
}

/**
 * Fetch scores for one league from your sports data source.
 *
 * ─── TO ACTIVATE ───────────────────────────────────────────────
 * Replace stub with real API call. Return array of game objects:
 * [{ id, status, start_time, teams: { ABB: { name } }, score: { ABB: n } }]
 * ───────────────────────────────────────────────────────────────
 */
async function _fetchLeagueScores(league) {
  // const res  = await fetch(`https://your-sports-api/${league}?key=${process.env.SPORTS_KEY}`);
  // const data = await res.json();
  // return data.games ?? [];
  return [];
}

function _buildScoreEmbed(game) {
  const teams     = Object.values(game.teams ?? {});
  const abbrevs   = Object.keys(game.teams ?? {});
  const homeName  = teams[0]?.name ?? "?";
  const awayName  = teams[1]?.name ?? "?";
  const homeScore = game.score?.[abbrevs[0]] ?? 0;
  const awayScore = game.score?.[abbrevs[1]] ?? 0;
  const label     = LEAGUE_LABELS[game._league] ?? game._league;
  let color, title, desc;

  if (game.status === "in_progress") {
    color = 0x00CC44;
    title = `🔴 LIVE — ${homeName} vs ${awayName}`;
    desc  = `**${homeScore} – ${awayScore}**\n\n${label}`;
  } else if (game.status === "final") {
    color = BOT_COLOUR;
    title = `✅ Final — ${homeName} vs ${awayName}`;
    const d = new Date(game.start_time);
    desc  = `**${homeScore} – ${awayScore}**\n\n${label} | 📅 ${isNaN(d) ? game.start_time : d.toUTCString().slice(0, 16)}`;
  } else {
    color = 0x888888;
    title = `🗓 Upcoming — ${homeName} vs ${awayName}`;
    const d = new Date(game.start_time);
    desc  = `⏱ Kick-off: **${isNaN(d) ? game.start_time : d.toUTCString().replace("GMT","UTC")}**\n\n${label}`;
  }

  return new EmbedBuilder().setColor(color).setTitle(title).setDescription(desc).setFooter({ text: BOT_FOOTER });
}

// ───────────────────────────────────────────────────────────────
//  SCORERS HELPERS
// ───────────────────────────────────────────────────────────────
function normalizeScorers(str) {
  if (!str?.trim()) return [];
  const tokens = [];
  for (const seg of parseScorerSegmentsRaw(str)) {
    for (const { norm } of expandScorerSegment(seg)) {
      if (norm) tokens.push(norm);
    }
  }
  return tokens.sort();
}

/** Remove common middle interjections so "seamus fucking coleman" matches Séamus Coleman. */
function stripScorerInterjections(s) {
  return String(s)
    .replace(/\([^)]*\)/g, " ")                                 // "Munoz (of course)"
    .replace(/\b\d{1,3}\s*[''`´’′]/g, " ")                      // "KDH 27'" / "KDH 27’"
    .replace(/[''`´’′]\s*\d{1,3}\b/g, " ")                      // "KDH '54"
    .replace(/\b(fucking|fuckin|bloody|damn|dammit|frickin|fricking|of course)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** One segment after split (preserves order & duplicates for /final + points). */
function normalizeSingleScorerToken(segment) {
  let s0 = String(segment).trim().toLowerCase();
  if (!s0) return "";
  s0 = stripScorerInterjections(s0);
  if (!s0) return "";
  const aliased = resolveScorerAlias(s0);
  return normalizeDiacritics(aliased);
}

/**
 * "Igor Thiago Brace" / "beto brace" / "Haaland x2" → two identical { display, norm } slots.
 * "Name hat trick" / "hattrick" / "hat-trick" / "hatty" / "Name x3" → three slots.
 * "Name x1" / "Name x 1" → one slot (treated as normal).
 * Suffix is stripped before aliases/diacritics.
 */
function expandScorerSegment(segment) {
  const raw = String(segment).trim();
  if (!raw) return [];
  const hatRe = /^(.+?)\s+(hat[\s-]*trick|hattrick|hatty)$/i;
  const braceRe = /^(.+?)\s+brace$/i;
  const xnRe   = /^(.+?)\s+x\s*(\d+)$/i;
  let base = raw;
  let count = 1;
  const hatM = raw.match(hatRe);
  if (hatM) {
    base = hatM[1].trim();
    count = 3;
  } else {
    const braceM = raw.match(braceRe);
    if (braceM) {
      base = braceM[1].trim();
      count = 2;
    } else {
      const xnM = raw.match(xnRe);
      if (xnM) {
        base = xnM[1].trim();
        count = Math.max(1, parseInt(xnM[2], 10));
      }
    }
  }
  const norm = normalizeSingleScorerToken(base);
  if (!norm) return [];
  const displayCore = base.trim();
  if (count === 1) return [{ display: raw, norm }];
  return Array.from({ length: count }, () => ({ display: displayCore, norm }));
}

function isMultiplierScorerSegment(part) {
  return /^.+\s+(hat[\s-]*trick|hattrick|hatty)$/i.test(part)
    || /^.+\s+brace$/i.test(part)
    || /^.+\s+x\s*\d+$/i.test(part);
}

function parseScorerSegmentsRaw(str) {
  if (!str?.trim()) return [];
  const parts = String(str)
    .split(/[,./;&\n]+|\s+\band\s+/i)                         // "Ndiaye and Barry", "Johnson,Dibling", "KDH. Igor Thiago Brace"
    .map((s) => s.replace(/^\s*[^:,]+:\s*/, "").trim())      // strip "Everton: " / "Burnley: " prefixes
    .filter(Boolean);

  // Space-split fallback: if a segment has spaces but isn't a known multi-word player name
  // (e.g. MOD enters "Soucek Wilson KDH" without commas), split it into individual tokens.
  // Keep "Ndiaye x 2" / "Beto brace" intact so expandScorerSegment can duplicate slots.
  const result = [];
  for (const part of parts) {
    if (!part.includes(" ")) { result.push(part); continue; }
    const norm = normalizeSingleScorerToken(part);
    if (KNOWN_SCORER_NORMS.has(norm) || isMultiplierScorerSegment(part)) {
      result.push(part);  // recognised multi-word name like "Kiernan Dewsbury-Hall"
    } else {
      result.push(...part.split(/\s+/).filter(Boolean));
    }
  }
  return result;
}

/** Ordered goal slots from MOD /final string (e.g. two "Beto" entries = two goals, or one "Beto brace"). */
function parseScorerSlotsOrdered(str) {
  const out = [];
  for (const seg of parseScorerSegmentsRaw(str)) {
    out.push(...expandScorerSegment(seg));
  }
  return out.filter((s) => s.norm);
}

/** Ordered predicted tokens (no sort) for multiset matching. */
function parsePredictedTokensOrdered(str) {
  const out = [];
  for (const seg of parseScorerSegmentsRaw(str)) {
    for (const { norm } of expandScorerSegment(seg)) {
      if (norm) out.push(norm);
    }
  }
  return out;
}

/** Match one predicted normalized token to one actual slot (same rules as set-based match). */
function predictedTokenMatchesSingleActual(predToken, actualNorm) {
  if (!predToken || !actualNorm) return false;
  if (predToken === actualNorm) return true;
  if (predToken.startsWith(actualNorm + " ")) return true; // "branthwaite at the death" vs "branthwaite"
  if (actualNorm.startsWith(predToken)) return true;       // "branthwaite" vs "jarrad branthwaite"
  return false;
}

/** True if this predicted token matches an actual scorer: exact match, or predicted starts with "Actual " (extra words allowed), or actual starts with predicted (surname match). */
function predictedTokenMatchesActual(predToken, actualSet) {
  for (const actual of actualSet) {
    if (predictedTokenMatchesSingleActual(predToken, actual)) return true;
  }
  return false;
}

function scorersMatch(actualStr, predictedStr) {
  const actualSet = new Set(normalizeScorers(actualStr));
  const predicted = normalizeScorers(predictedStr);
  const resolved = predicted.map((pt) => [...actualSet].find((a) => pt === a || pt.startsWith(a + " ") || a.startsWith(pt))).filter(Boolean);
  const uniqueResolved = [...new Set(resolved)];
  return uniqueResolved.length === actualSet.size && [...actualSet].every((a) => uniqueResolved.includes(a));
}

/** True if predicted string has at least one scorer in common with actual (after normalization). Extra words after a name (e.g. "Branthwaite at the death") still match. */
function scorersMatchAtLeastOne(actualStr, predictedStr) {
  if (!actualStr?.trim() || !predictedStr?.trim()) return false;
  const slots = parseScorerSlotsOrdered(actualStr);
  if (!slots.length) return false;
  const predicted = parsePredictedTokensOrdered(predictedStr);
  return predicted.some((pt) => slots.some((slot) => predictedTokenMatchesSingleActual(pt, slot.norm)));
}

function getStoredResult(fixtureId) {
  const row = db.prepare("SELECT evertonGoals, opponentGoals, scorers, yellowCards, redCards, finalisedAt FROM fixture_results WHERE fixtureId = ?").get(fixtureId);
  if (!row) return null;
  return {
    evertonGoals: row.evertonGoals ?? row.evertongoals,
    opponentGoals: row.opponentGoals ?? row.opponentgoals,
    scorers: row.scorers ?? row.SCORERS ?? null,
    yellowCards: row.yellowCards ?? row.yellowcards ?? null,
    redCards: row.redCards ?? row.redcards ?? null,
    finalisedAt: row.finalisedAt ?? row.finalisedat,
  };
}
function storeFixtureResult(fixtureId, evertonGoals, opponentGoals, scorers, yellowCards = null, redCards = null) {
  db.prepare(
    "INSERT OR REPLACE INTO fixture_results (fixtureId, evertonGoals, opponentGoals, scorers, yellowCards, redCards, finalisedAt) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(fixtureId, evertonGoals, opponentGoals, scorers ?? null, yellowCards ?? null, redCards ?? null, new Date().toISOString());
}

function getRandomScorersPlaceholder(opponentName) {
  const shuffle = (arr) => arr.sort(() => Math.random() - 0.5);
  const pick    = (arr, n) => shuffle([...arr]).slice(0, n);
  const evPicks = pick(EVERTON_SQUAD_2025_26, Math.random() > 0.5 ? 1 : 2);
  const evPart  = evPicks.map((p) => p.name).join(", ");
  const oppSq   = OPPONENT_SQUADS_2025_26[opponentName];
  const oppPart = oppSq?.length ? pick(oppSq, 1)[0] : opponentName;
  const out     = `${evPart} / ${oppPart}`;
  return out.length > 100 ? out.slice(0, 97) + "…" : out;
}

// ───────────────────────────────────────────────────────────────
//  FIXTURE HELPERS
// ───────────────────────────────────────────────────────────────
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;

function isFixtureCompleted(fixture) {
  if (!fixture) return false;
  const kickoffMs = new Date(fixture.kickoffUTC).getTime();
  if (Number.isNaN(kickoffMs)) return false;

  // If /final (or auto result checker) has recorded a result, treat as completed immediately.
  const isFinalised = !!db.prepare("SELECT 1 FROM finalised WHERE fixtureId = ?").get(fixture.id);
  if (isFinalised) return true;

  // Otherwise, treat as completed 48 hours after the listed kickoff time.
  const now = Date.now();
  return now - kickoffMs >= FORTY_EIGHT_HOURS_MS;
}

function isFixtureFinalised(fixtureId) {
  if (!fixtureId) return false;
  return !!db.prepare("SELECT 1 FROM finalised WHERE fixtureId = ?").get(fixtureId);
}

function isUpcomingFixture(fixture) {
  if (!fixture || fixture.unlisted) return false;
  const kickoffMs = new Date(fixture.kickoffUTC).getTime();
  return !Number.isNaN(kickoffMs) && kickoffMs > Date.now();
}

/** PL, EFL/FA cup, etc. — not pre-season friendlies. */
function isFixtureListedForFinal(fixture) {
  if (!fixture || fixture.unlisted) return false;
  if (fixture.competition === "preseason") return false;
  return true;
}

function getFixtureById(id) { return ALL_FIXTURES.find((f) => f.id === id); }

function getLatestCompletedFixture() {
  const completed = ALL_FIXTURES.filter((f) => isFixtureCompleted(f));
  if (!completed.length) return null;
  return completed.slice().sort((a, b) => new Date(b.kickoffUTC) - new Date(a.kickoffUTC))[0];
}

function getFixtureLabelForFinal(fixture) {
  if (!fixture) return "";
  const base = fixture.label || "";
  if (!isFixtureCompleted(fixture)) return base;
  if (/\bplayed\b/i.test(base)) return base;
  return `${base} (played)`;
}

function getUpcomingFixtures() {
  return ALL_FIXTURES
    .filter(isUpcomingFixture)
    .sort((a, b) => new Date(a.kickoffUTC) - new Date(b.kickoffUTC))
    .slice(0, 5);
}

function getAllUpcomingFixtures() {
  return ALL_FIXTURES
    .filter(isUpcomingFixture)
    .sort((a, b) => new Date(a.kickoffUTC) - new Date(b.kickoffUTC));
}

const FIXTURES_PAGE_SIZE = 5;

function buildFixturesButtons(page, totalPages) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`tbfc_fixtures_prev:${page}`)
      .setLabel("← Prev")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 0),
    new ButtonBuilder()
      .setCustomId(`tbfc_fixtures_next:${page}`)
      .setLabel("Next →")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === totalPages - 1),
  );
}

function getListableFixture() {
  const upcoming = ALL_FIXTURES
    .filter(isUpcomingFixture)
    .sort((a, b) => new Date(a.kickoffUTC) - new Date(b.kickoffUTC));
  const next = upcoming[0] ?? null;
  if (next) {
    const countForNext = predStore.values().filter((p) => sameFixture(p.fixture, next.id)).length;
    if (countForNext > 0) return next;
    // Next fixture has no predictions; show the fixture that has the most predictions (e.g. seeded Burnley).
    const byFixture = {};
    for (const p of predStore.values()) {
      const fid = (p.fixture || "").trim();
      if (fid) byFixture[fid] = (byFixture[fid] || 0) + 1;
    }
    const [fixtureId] = Object.entries(byFixture).sort((a, b) => b[1] - a[1])[0] || [];
    if (fixtureId) return getFixtureById(fixtureId) || next;
  }
  return next;
}

/** Last N fixtures that count as completed (most recent first). */
function getLastCompletedFixtures(n) {
  return ALL_FIXTURES
    .filter((f) => isFixtureCompleted(f))
    .sort((a, b) => new Date(b.kickoffUTC) - new Date(a.kickoffUTC))
    .slice(0, n);
}

/** How many past kickoffs stay on the /final fixture menu (older ties drop off). */
const FINAL_MENU_RECENT_KICKED_OFF = 2;

/** Fixtures for /final: kicked-off ties still needing a result, else the latest kicked-off. */
function getFixturesForFinalChoices() {
  const now = Date.now();
  const listed = ALL_FIXTURES
    .filter(isFixtureListedForFinal)
    .slice()
    .sort((a, b) => new Date(a.kickoffUTC) - new Date(b.kickoffUTC));

  const kickedOff = listed.filter((f) => {
    const kick = new Date(f.kickoffUTC).getTime();
    return !Number.isNaN(kick) && kick <= now;
  });

  const open = kickedOff.filter((f) => !isFixtureFinalised(f.id));
  if (open.length) return open.slice(-FINAL_MENU_RECENT_KICKED_OFF);

  return kickedOff.slice(-1);
}

function formatFinalFixtureChoiceName(fixture) {
  const title = getFixtureMatchTitle(fixture);
  const label = getFixtureLabelForFinal(fixture);
  const name = `${title} (${label})`;
  return name.length > 100 ? `${name.slice(0, 97)}…` : name;
}

function buildFinalFixtureAutocompleteChoices(query) {
  const q = String(query || "").trim().toLowerCase();
  return getFixturesForFinalChoices()
    .map((f) => ({
      name: formatFinalFixtureChoiceName(f),
      value: f.id,
    }))
    .filter((c) => !q || c.name.toLowerCase().includes(q) || c.value.toLowerCase().includes(q))
    .slice(0, 25);
}

// ───────────────────────────────────────────────────────────────
//  POINTS EVALUATION (same as footy_bot: exact 5, result 2, each scorer 1)
// ───────────────────────────────────────────────────────────────
/**
 * How many goal-scorer points (1 pt each): walk actual goals in order; each slot consumes one matching
 * predicted token. Same player twice requires two predictions to earn two points.
 */
function countScorerSlotMatches(predScorersStr, actualScorersStr) {
  const slots = parseScorerSlotsOrdered(actualScorersStr || "");
  if (!slots.length) return 0;
  const remaining = [...parsePredictedTokensOrdered(predScorersStr || "")];
  let n = 0;
  for (const slot of slots) {
    const idx = remaining.findIndex((t) => predictedTokenMatchesSingleActual(t, slot.norm));
    if (idx >= 0) {
      n++;
      remaining.splice(idx, 1);
    }
  }
  return n;
}

function awardPointsForFixture(fixtureId, evertonGoals, opponentGoals, actualScorersStr, actualYellowCards = null, actualRedCards = null) {
  const entries = predStore.values().filter((p) => sameFixture(p.fixture, fixtureId));
  const eStr = String(evertonGoals), oStr = String(opponentGoals);
  for (const pred of entries) {
    const exact = pred.evertonScore === eStr && pred.opponentScore === oStr;
    const correctResult = !exact && sameOutcome(+pred.evertonScore, +pred.opponentScore, evertonGoals, opponentGoals);
    if (exact) {
      awardPoints(pred.userId, pred.displayName, fixtureId, POINTS_EXACT_SCORE, "exact_score");
    } else if (correctResult) {
      awardPoints(pred.userId, pred.displayName, fixtureId, POINTS_CORRECT_RESULT, "correct_result");
    }
    const scorerPts = countScorerSlotMatches(pred.scorers, actualScorersStr);
    for (let s = 0; s < scorerPts; s++) {
      awardPoints(pred.userId, pred.displayName, fixtureId, POINTS_CORRECT_SCORER, `scorer:slot_${s + 1}`);
    }
    if (isMerseysideDerby(fixtureId)) {
      if (actualYellowCards != null && pred.bonusYellowCards != null && String(pred.bonusYellowCards).trim() === String(actualYellowCards)) {
        awardPoints(pred.userId, pred.displayName, fixtureId, POINTS_CORRECT_BONUS, "bonus:yellow_cards");
      }
      if (actualRedCards != null && pred.bonusRedCards != null && String(pred.bonusRedCards).trim() === String(actualRedCards)) {
        awardPoints(pred.userId, pred.displayName, fixtureId, POINTS_CORRECT_BONUS, "bonus:red_cards");
      }
    }
  }
}

// Need sameOutcome for awardPointsForFixture (from result_checker logic)
function sameOutcome(pEve, pOpp, rEve, rOpp) {
  const dir = (a, b) => (a > b ? "w" : a < b ? "l" : "d");
  return dir(pEve, pOpp) === dir(rEve, rOpp);
}

// ───────────────────────────────────────────────────────────────
//  SLASH COMMAND DEFINITIONS
// ───────────────────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder().setName("predict").setDescription("Submit a score prediction — press Enter, then pick a match from the menu"),
  new SlashCommandBuilder().setName("myprediction").setDescription("View your own predictions (only visible to you)"),
  new SlashCommandBuilder().setName("listpredictions").setDescription("List everyone's predictions for an Everton fixture")
    .addStringOption((o) => o.setName("view").setDescription("Show one fixture or last 2 completed matches").setRequired(false)
      .addChoices(
        { name: "One fixture (default or pick below)", value: "one" },
        { name: "Last 2 completed matches", value: "last2" }
      ))
    .addStringOption((o) => o.setName("fixture").setDescription("Which fixture (when view = one)").setRequired(false)
      // Discord caps addChoices at 25 — show only the next 25 upcoming fixtures (or all if fewer).
      .addChoices(...ALL_FIXTURES.filter(isUpcomingFixture).slice(0, 25).map((f) => ({ name: `${f.home} vs ${f.away} (${f.label})`, value: f.id })))),
  new SlashCommandBuilder().setName("fixtures").setDescription("Show the next 5 upcoming Everton fixtures"),
  new SlashCommandBuilder().setName("transfers").setDescription("Everton 2026-27 summer transfer window")
    .addStringOption((o) => o.setName("scope").setDescription("Completed deals, pending rumours, or both").setRequired(false)
      .addChoices(
        { name: "All (completed + pending)", value: "all" },
        { name: "Completed only", value: "completed" },
        { name: "Pending rumours only", value: "pending" },
      )),
  new SlashCommandBuilder().setName("help")
    .setDescription("Show Blue Frontier Committee commands (only visible to you)"),
  new SlashCommandBuilder().setName("clearprediction").setDescription("Delete one of your predictions")
    .addStringOption((o) => o.setName("fixture").setDescription("Which fixture to clear").setRequired(true)
      // Discord caps addChoices at 25 — show only the next 25 upcoming fixtures.
      .addChoices(...ALL_FIXTURES.filter(isUpcomingFixture).slice(0, 25).map((f) => ({ name: `${f.home} vs ${f.away} (${f.label})`, value: f.id })))),
  new SlashCommandBuilder().setName("final")
    .setDescription("MOD only: Enter final score or view result for a played fixture")
    .addStringOption((o) =>
      o
        .setName("fixture")
        .setDescription("Which fixture (must have kicked off)")
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addIntegerOption((o) => o.setName("everton").setDescription("Everton's goals (omit to just view stored result)").setRequired(false).setMinValue(0).setMaxValue(20))
    .addIntegerOption((o) => o.setName("opponent").setDescription("Opponent's goals (omit to just view stored result)").setRequired(false).setMinValue(0).setMaxValue(20))
    .addStringOption((o) => o.setName("scorers").setDescription("Actual goal scorers (optional)").setRequired(false))
    .addIntegerOption((o) => o.setName("yellow_cards").setDescription("🟨 Total yellow cards — Merseyside Derby only, awards bonus pts").setRequired(false).setMinValue(0).setMaxValue(20))
    .addIntegerOption((o) => o.setName("red_cards").setDescription("🟥 Total red cards — Merseyside Derby only, awards bonus pts").setRequired(false).setMinValue(0).setMaxValue(10)),
  new SlashCommandBuilder().setName("leaderboard")
    .setDescription("View prediction leaderboard (season or all-time)")
    .addStringOption((o) => o.setName("scope").setDescription("Season or all-time").setRequired(false)
      .addChoices({ name: "Current season", value: "season" }, { name: "All time", value: "alltime" })),
  new SlashCommandBuilder().setName("adjustpoints")
    .setDescription("MOD only: Add or subtract prediction points for a user")
    .addUserOption((o) => o.setName("user").setDescription("User to adjust").setRequired(true))
    .addIntegerOption((o) => o.setName("amount").setDescription("Points to add (positive) or subtract (negative)").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Why (logged in points history)").setRequired(true).setMaxLength(100))
    .addStringOption((o) => {
      const kickedOff = ALL_FIXTURES
        .filter((f) => new Date(f.kickoffUTC).getTime() <= Date.now())
        .slice(-25)
        .reverse()
        .map((f) => ({ name: `${f.home} vs ${f.away} (${f.label})`, value: f.id }));
      const opt = o.setName("fixture").setDescription("Optional fixture for the audit log").setRequired(false);
      if (kickedOff.length) opt.addChoices(...kickedOff);
      return opt;
    }),
  new SlashCommandBuilder().setName("recalculatepoints")
    .setDescription("MOD only: Re-award points for a finalised fixture (e.g. after alias fixes)")
    .addStringOption((o) => {
      const kickedOff = ALL_FIXTURES
        .filter((f) => new Date(f.kickoffUTC).getTime() <= Date.now())
        .slice(-25)
        .reverse()
        .map((f) => ({ name: `${f.home} vs ${f.away} (${f.label})`, value: f.id }));
      const opt = o.setName("fixture").setDescription("Fixture to re-score from stored result").setRequired(true);
      if (kickedOff.length) opt.addChoices(...kickedOff);
      return opt;
    }),
  new SlashCommandBuilder().setName("addscoreralias")
    .setDescription("MOD only: Add a scorer nickname so it matches immediately (no redeploy)")
    .addStringOption((o) => o.setName("alias").setDescription("Nickname users type (e.g. big beto)").setRequired(true).setMaxLength(80))
    .addStringOption((o) => o.setName("canonical").setDescription("Canonical player name (e.g. beto)").setRequired(true).setMaxLength(80)),
  new SlashCommandBuilder().setName("resetleaderboard")
    .setDescription("[ADMIN] Reset season or all-time points")
    .addStringOption((o) => o.setName("scope").setDescription("What to reset").setRequired(true)
      .addChoices({ name: "Current season only", value: "season" }, { name: "All time (requires confirm)", value: "alltime" })),
  ...(IS_LAB ? [
    new SlashCommandBuilder()
      .setName("testlineupreminder")
      .setDescription("[LAB] Post the matchday lineup reminder now (test only; does not affect scheduled posts)"),
  ] : []),
].map((c) => c.toJSON());

// ───────────────────────────────────────────────────────────────
//  REGISTER COMMANDS
// ───────────────────────────────────────────────────────────────
async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
  const clientId        = process.env.CLIENT_ID;
  const testGuildId     = process.env.GUILD_ID;
  const blueFrontierId  = process.env.BLUE_FRONTIER_GUILD_ID;

  // Register only per-guild so users see one set of commands (no global + guild duplicate).
  await rest.put(Routes.applicationCommands(clientId), { body: [] });
  if (testGuildId) {
    console.log(
      `[${BOT_NAME}] Registering slash commands for test guild ${testGuildId} (instant update)...`
    );
    await rest.put(Routes.applicationGuildCommands(clientId, testGuildId), { body: commands });
    console.log(
      `[${BOT_NAME}] ✅ Slash commands registered for test guild ${testGuildId}.`
    );
  }

  if (blueFrontierId) {
    console.log(
      `[${BOT_NAME}] Registering slash commands for Blue Frontier guild ${blueFrontierId} (instant update)...`
    );
    await rest.put(Routes.applicationGuildCommands(clientId, blueFrontierId), { body: commands });
    console.log(
      `[${BOT_NAME}] ✅ Slash commands registered for Blue Frontier guild ${blueFrontierId}.`
    );
  }
}

// ───────────────────────────────────────────────────────────────
//  DISPLAY NAME HELPER
// ───────────────────────────────────────────────────────────────
async function getDisplayName(guild, userId, fallback) {
  try { return (await guild.members.fetch(userId)).displayName; }
  catch { return fallback || `User ${userId}`; }
}

// ───────────────────────────────────────────────────────────────
//  EMBED BUILDERS
// ───────────────────────────────────────────────────────────────
function buildPredictionEmbed(pred, displayName) {
  const f        = getFixtureById(pred.fixture);
  const scoreStr = f.evertonHome
    ? `Everton **${pred.evertonScore}** – **${pred.opponentScore}** ${f.opponent}`
    : `${f.opponent} **${pred.opponentScore}** – **${pred.evertonScore}** Everton`;
  const embed = new EmbedBuilder().setColor(BOT_COLOUR).setTitle("🔵 Match Prediction")
    .setDescription(`**${f.home} vs ${f.away}**\n📅 ${f.label}`)
    .addFields(
      { name: "👤 Member",          value: displayName || pred.displayName, inline: true },
      { name: "📊 Predicted Score", value: scoreStr,                         inline: true },
      { name: "⚽ Goal Scorers",    value: pred.scorers || "_None entered_", inline: false }
    );
  if (isMerseysideDerby(pred.fixture)) {
    const yellowVal = pred.bonusYellowCards != null ? pred.bonusYellowCards : "_Not entered_";
    const redVal    = pred.bonusRedCards    != null ? pred.bonusRedCards    : "_Not entered_";
    embed.addFields({ name: "🟨 Yellow cards  🟥 Red cards", value: `Yellow: **${yellowVal}**　Red: **${redVal}**`, inline: false });
  }
  return embed.setFooter({ text: BOT_FOOTER }).setTimestamp(new Date(pred.submittedAt));
}

function buildFixturesEmbed(fixtures, rangeLabel) {
  const title = rangeLabel ? `📅 Upcoming Fixtures (${rangeLabel})` : "📅 Next 5 Everton Fixtures";
  const rows = fixtures.map((f) => {
    const matchup = f.evertonHome ? `Everton vs ${f.opponent}` : `${f.opponent} vs Everton`;
    const venueEmoji = f.evertonHome ? "🏟️" : "🛫";
    const venueLine = f.venue ? `\n　${venueEmoji} ${f.venue}` : "";
    const broadcast = getFixtureBroadcast(f);
    const broadcastLine = broadcast ? `\n　📺 ${broadcast}` : "";
    const refereeLine = getFixtureRefereeLine(f);
    return `**${f.id}.** ${matchup}\n　📅 ${f.label}${venueLine}${broadcastLine}${refereeLine}`;
  });
  return new EmbedBuilder().setColor(BOT_COLOUR).setTitle(title)
    .setDescription(rows.join("\n\n") || "_No upcoming fixtures found._")
    .setFooter({ text: BOT_FOOTER }).setTimestamp();
}

function formatTransferSection(lines) {
  return lines.join("\n").slice(0, 1024);
}

function appendTransferSection(lines, header, players, formatter) {
  if (lines.length) lines.push("");
  lines.push(header);
  for (const player of players) lines.push(formatter(player));
}

function buildTransfersEmbed(scope = "all") {
  const data = EVERTON_TRANSFERS_2026_27;
  const showCompleted = scope === "all" || scope === "completed";
  const showPending = scope === "all" || scope === "pending";
  const pin = data.pending?.in || [];
  const pout = data.pending?.out || [];
  const hasPending = pin.length > 0 || pout.length > 0;

  const title = scope === "completed"
    ? "🔵 Everton Transfers 2026-27 — Completed"
    : scope === "pending"
      ? "🔵 Everton Transfers 2026-27 — Pending"
      : "🔵 Everton Transfers 2026-27 (Summer)";

  const lines = [];
  if (showCompleted && showPending && hasPending) {
    lines.push("_Completed · Pending rumours_");
  } else if (showCompleted) {
    lines.push("_Summer 2026-27 window (final)_");
  } else if (showPending && hasPending) {
    lines.push(`_Source: ${data.pending.source}_`);
  }

  if (showCompleted) {
    const ins = sortTransfersByDateDesc(data.in);
    const outs = sortTransfersByDateDesc(data.out);
    appendTransferSection(lines, `**✅ Incoming · ${formatFeeTotalSummary(data.in)}**`, ins, formatTransferInLine);
    appendTransferSection(lines, `**✅ Outgoing · ${formatFeeTotalSummary(data.out)}**`, outs, formatTransferOutLine);
  }

  if (showPending && hasPending) {
    if (pin.length) {
      appendTransferSection(
        lines,
        `**🟡 Incoming (rumoured) · ${formatFeeTotalSummary(pin)}**`,
        pin,
        formatTransferInLine
      );
    }
    if (pout.length) {
      appendTransferSection(
        lines,
        `**🟡 Outgoing (rumoured) · ${formatFeeTotalSummary(pout)}**`,
        pout,
        formatTransferOutLine
      );
    }
  } else if (showPending && !hasPending) {
    appendTransferSection(lines, "**🟡 Pending**", ["_No pending rumours on file._"], (s) => s);
  }

  const summaryLines = [];
  if (showCompleted) {
    summaryLines.push(`✅ In **${formatFeeTotalSummary(data.in)}** · Out **${formatFeeTotalSummary(data.out)}**`);
    const net = sumTransferListFees(data.in).fixed - sumTransferListFees(data.out).fixed;
    summaryLines.push(`📊 Net **${eurMillionsText(net)}**`);
  }
  if (showPending && hasPending) {
    summaryLines.push(
      `🟡 Pending in **${formatFeeTotalSummary(pin)}** · Pending out **${formatFeeTotalSummary(pout)}**`
    );
  }
  if (summaryLines.length) {
    appendTransferSection(lines, "**💷 Totals**", summaryLines, (s) => s);
  }

  return new EmbedBuilder()
    .setColor(BOT_COLOUR)
    .setTitle(title)
    .setDescription(lines.join("\n").slice(0, 4096) || "_No transfers on file._")
    .setFooter({ text: BOT_FOOTER })
    .setTimestamp(new Date(data.fetchedUTC));
}

async function buildListEmbed(fixture, guild) {
  const entries = predStore.values().filter((p) => sameFixture(p.fixture, fixture.id));
  const embed   = new EmbedBuilder().setColor(BOT_COLOUR)
    .setTitle(`📋 Predictions — ${fixture.home} vs ${fixture.away}`)
    .setDescription(`📅 ${fixture.label}`)
    .setFooter({ text: BOT_FOOTER }).setTimestamp();

  if (!entries.length) {
    embed.addFields({ name: "No predictions yet", value: "_Be the first — use `/predict`!_" });
    return embed;
  }

  const isDerby = isMerseysideDerby(fixture.id);
  const rows = await Promise.all(entries.map(async (pred) => {
    const name  = await getDisplayName(guild, pred.userId, pred.displayName);
    const score = fixture.evertonHome
      ? `Everton ${pred.evertonScore}–${pred.opponentScore} ${fixture.opponent}`
      : `${fixture.opponent} ${pred.opponentScore}–${pred.evertonScore} Everton`;
    let line = `**${name}** — ${score}${pred.scorers ? `\n　⚽ _${pred.scorers}_` : ""}`;
    if (isDerby) {
      const y = pred.bonusYellowCards != null ? pred.bonusYellowCards : "—";
      const r = pred.bonusRedCards    != null ? pred.bonusRedCards    : "—";
      line += `\n　🟨 ${y} yellows  🟥 ${r} reds`;
    }
    return line;
  }));

  let buffer = "", isFirst = true;
  for (const row of rows) {
    const candidate = buffer ? `${buffer}\n${row}` : row;
    if (candidate.length > 1000) {
      embed.addFields({ name: isFirst ? `${entries.length} prediction(s)` : "​", value: buffer.trim() });
      buffer = row; isFirst = false;
    } else { buffer = candidate; }
  }
  if (buffer) embed.addFields({ name: isFirst ? `${entries.length} prediction(s)` : "​", value: buffer.trim() });
  return embed;
}

/**
 * One line per actual goal (order preserved; duplicate names = separate goals).
 * Users listed under each scorer they matched; same user on multiple lines if they predicted multiple correctly.
 * Greedy consumption matches scorer points (countScorerSlotMatches).
 */
async function buildAtLeastOneScorerBreakdownLines(actualScorersStr, entries, guild) {
  const slots = parseScorerSlotsOrdered(actualScorersStr);
  if (!slots.length) return null;
  const eligible = entries.filter((p) => p.scorers?.trim() && scorersMatchAtLeastOne(actualScorersStr, p.scorers));
  if (!eligible.length) return null;
  const sorted = [...eligible].sort((a, b) =>
    (a.displayName || "").localeCompare(b.displayName || "", undefined, { sensitivity: "base" })
  );
  const bags = new Map(sorted.map((p) => [p.userId, [...parsePredictedTokensOrdered(p.scorers)]]));
  const lines = [];
  for (const slot of slots) {
    const names = [];
    for (const p of sorted) {
      const rem = bags.get(p.userId);
      if (!rem?.length) continue;
      const idx = rem.findIndex((t) => predictedTokenMatchesSingleActual(t, slot.norm));
      if (idx >= 0) {
        rem.splice(idx, 1);
        names.push(await getDisplayName(guild, p.userId, p.displayName));
      }
    }
    lines.push(`**${slot.display}** - ${names.length ? names.join(", ") : "*none*"}`);
  }
  return lines;
}

const FINAL_SCORER_FIELD_MAX = 1000;

function appendScorerBreakdownEmbedFields(embed, lines) {
  if (!lines?.length) return;
  let chunk = "";
  let part = 0;
  const title = (i) => (i === 0 ? "✅ At least one correct goal scorer" : "✅ At least one correct goal scorer (cont.)");
  const flush = () => {
    if (!chunk) return;
    const v = chunk.length > FINAL_SCORER_FIELD_MAX ? `${chunk.slice(0, FINAL_SCORER_FIELD_MAX - 1)}…` : chunk;
    embed.addFields({ name: title(part), value: v, inline: false });
    part++;
    chunk = "";
  };
  for (const line of lines) {
    const next = chunk ? `${chunk}\n${line}` : line;
    if (next.length > FINAL_SCORER_FIELD_MAX) {
      flush();
      chunk = line.length > FINAL_SCORER_FIELD_MAX ? `${line.slice(0, FINAL_SCORER_FIELD_MAX - 1)}…` : line;
    } else {
      chunk = next;
    }
  }
  flush();
}

/** Build the final-score embed for a fixture (used when entering result or viewing stored result). */
async function buildFinalResultEmbed(fixture, everton, opponent, actualScorers, guild, yellowCards = null, redCards = null) {
  const fixtureId   = fixture.id;
  const entries    = predStore.values().filter((p) => sameFixture(p.fixture, fixtureId));
  const eStr       = String(everton), oStr = String(opponent);
  const correctAll = entries.filter((p) => p.evertonScore === eStr && p.opponentScore === oStr);
  const withAllScorers = actualScorers ? correctAll.filter((p) => p.scorers?.trim() && scorersMatch(actualScorers, p.scorers)) : [];
  const withSomeScorers = actualScorers
    ? correctAll.filter((p) => !withAllScorers.includes(p) && p.scorers?.trim() && scorersMatchAtLeastOne(actualScorers, p.scorers))
    : [];
  const scoreOnly = correctAll.filter((p) => !withAllScorers.includes(p) && !withSomeScorers.includes(p));
  const scoreLine = fixture.evertonHome
    ? `Everton **${everton}** – **${opponent}** ${fixture.opponent}`
    : `${fixture.opponent} **${opponent}** – **${everton}** Everton`;

  let descExtra = "";
  if (isMerseysideDerby(fixtureId)) {
    const yDisplay = yellowCards != null ? `**${yellowCards}**` : "_not entered_";
    const rDisplay = redCards    != null ? `**${redCards}**`    : "_not entered_";
    descExtra = `\n\n🟨 Yellow cards: ${yDisplay}　🟥 Red cards: ${rDisplay}`;
  }

  const embed = new EmbedBuilder().setColor(BOT_COLOUR)
    .setTitle(`🏁 Final Score — ${fixture.home} vs ${fixture.away}`)
    .setDescription(`📅 ${fixture.label}\n\n**${scoreLine}**${actualScorers ? `\n\n⚽ _Actual scorers:_ ${actualScorers}` : ""}${descExtra}`)
    .setFooter({ text: `${BOT_FOOTER} • Entered by MOD` }).setTimestamp();
  const nAll = await Promise.all(withAllScorers.map((p) => getDisplayName(guild, p.userId, p.displayName)));
  const nSome = await Promise.all(withSomeScorers.map((p) => getDisplayName(guild, p.userId, p.displayName)));
  const nOnly = await Promise.all(scoreOnly.map((p) => getDisplayName(guild, p.userId, p.displayName)));
  embed.addFields(
    { name: "✅ Correct score + all goal scorers", value: nAll.length ? nAll.join(", ") : "_None_", inline: false },
    { name: "✅ Correct score + some goal scorers", value: nSome.length ? nSome.join(", ") : "_None_", inline: false },
    { name: "✅ Correct score only", value: nOnly.length ? nOnly.join(", ") : "_None_", inline: false }
  );
  if (actualScorers) {
    const breakdown = await buildAtLeastOneScorerBreakdownLines(actualScorers, entries, guild);
    if (breakdown?.length) appendScorerBreakdownEmbedFields(embed, breakdown);
    else embed.addFields({ name: "✅ At least one correct goal scorer", value: "_None_", inline: false });
  }
  if (isMerseysideDerby(fixtureId)) {
    if (yellowCards != null) {
      const yCorrect = entries.filter((p) => p.bonusYellowCards != null && String(p.bonusYellowCards).trim() === String(yellowCards));
      const yNames   = await Promise.all(yCorrect.map((p) => getDisplayName(guild, p.userId, p.displayName)));
      embed.addFields({ name: "🟨 Correct yellow card count (bonus 1pt)", value: yNames.length ? yNames.join(", ") : "_None_", inline: false });
    }
    if (redCards != null) {
      const rCorrect = entries.filter((p) => p.bonusRedCards != null && String(p.bonusRedCards).trim() === String(redCards));
      const rNames   = await Promise.all(rCorrect.map((p) => getDisplayName(guild, p.userId, p.displayName)));
      embed.addFields({ name: "🟥 Correct red card count (bonus 1pt)", value: rNames.length ? rNames.join(", ") : "_None_", inline: false });
    }
  }
  return embed;
}

// ───────────────────────────────────────────────────────────────
//  CLIENT
// ───────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,  // needed for !score
    GatewayIntentBits.MessageContent, // needed to read message content
  ],
});

function getResultsChannelId() {
  return process.env.RESULTS_CHANNEL_ID?.trim()
      || process.env.PREDICTIONS_CHANNEL_ID?.trim()
      || null;
}

/** Score-predictions channel: where /predict and kickoff lock posts go. */
function getPredictionsChannelId() {
  return process.env.PREDICTIONS_CHANNEL_ID?.trim()
      || process.env.RESULTS_CHANNEL_ID?.trim()
      || null;
}

/** Matchday channel: where 1-hour-before-kickoff lineup reminders are posted. */
function getMatchdayChannelId() {
  return process.env.MATCHDAY_CHANNEL_ID?.trim() || null;
}

const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647; // Node setTimeout 32-bit limit (~24.8 days)

function buildLineupReminderContent(predictionsChannelId) {
  const channelMention = predictionsChannelId ? `<#${predictionsChannelId}>` : "#score-predictions";
  return `Lineups should be out! Head over to ${channelMention} and post your predictions by typing '/predict' then clicking on it or hitting enter!`;
}

async function fetchTextChannel(botClient, channelId) {
  let channel = botClient.channels?.cache?.get(channelId);
  if (!channel) {
    try {
      channel = await botClient.channels.fetch(channelId);
    } catch {
      channel = null;
    }
  }
  return channel;
}

// ── At kickoff: post "Predictions locked for Everton v [Opponent]!" + list of predictions (in score-predictions channel)
function kickoffLockAlreadyPosted(fixtureId) {
  return !!db.prepare("SELECT 1 FROM kickoff_lock_posted WHERE fixtureId = ?").get(fixtureId);
}
function markKickoffLockPosted(fixtureId) {
  db.prepare("INSERT OR REPLACE INTO kickoff_lock_posted (fixtureId, postedAt) VALUES (?, ?)").run(fixtureId, new Date().toISOString());
}

async function postKickoffLockMessage(fixture, botClient, channelId) {
  if (kickoffLockAlreadyPosted(fixture.id)) {
    console.log(`[${BOT_NAME}] Kickoff lock already posted for ${fixture.id}, skipping.`);
    return;
  }
  const channel = botClient.channels?.cache?.get(channelId);
  if (!channel) {
    console.warn(`[${BOT_NAME}] Kickoff lock: channel ${channelId} not found.`);
    return;
  }
  const guild = channel.guild;
  const lockLine = `🔒 **Predictions locked for Everton v ${fixture.opponent}!**`;
  const embed = await buildListEmbed(fixture, guild);
  try {
    await channel.send({ content: lockLine, embeds: [embed] });
    markKickoffLockPosted(fixture.id);
    console.log(`[${BOT_NAME}] Posted kickoff lock for ${fixture.id} (${fixture.home} vs ${fixture.away}).`);
  } catch (err) {
    console.error(`[${BOT_NAME}] Kickoff lock post failed for ${fixture.id}:`, err?.message || err);
  }
}

function scheduleKickoffLockPost(fixture, botClient, channelId) {
  const kickoffMs = new Date(fixture.kickoffUTC).getTime();
  const now = Date.now();
  const delayMs = kickoffMs - now;
  if (delayMs <= 0) return;
  setTimeout(() => {
    postKickoffLockMessage(fixture, botClient, channelId).catch((e) =>
      console.error(`[${BOT_NAME}] Kickoff lock error for ${fixture.id}:`, e)
    );
  }, delayMs);
  console.log(`[${BOT_NAME}] Scheduled kickoff lock for ${fixture.id} in ${Math.round(delayMs / 60000)} min.`);
}

// ── 1 hour before kickoff: post lineup reminder in #matchday with link to #score-predictions
function matchdayReminderAlreadyPosted(fixtureId) {
  return !!db.prepare("SELECT 1 FROM matchday_reminder_posted WHERE fixtureId = ?").get(fixtureId);
}
function markMatchdayReminderPosted(fixtureId) {
  db.prepare("INSERT OR REPLACE INTO matchday_reminder_posted (fixtureId, postedAt) VALUES (?, ?)").run(fixtureId, new Date().toISOString());
}

async function sendMatchdayLineupReminderMessage(botClient, matchdayChannelId, predictionsChannelId) {
  const channel = await fetchTextChannel(botClient, matchdayChannelId);
  if (!channel) throw new Error(`Matchday channel ${matchdayChannelId} not found`);
  const content = buildLineupReminderContent(predictionsChannelId);
  await channel.send({ content });
  return channel;
}

async function postMatchdayLineupReminder(fixture, botClient, matchdayChannelId, predictionsChannelId) {
  if (matchdayReminderAlreadyPosted(fixture.id)) {
    console.log(`[${BOT_NAME}] Matchday lineup reminder already posted for ${fixture.id}, skipping.`);
    return;
  }
  try {
    await sendMatchdayLineupReminderMessage(botClient, matchdayChannelId, predictionsChannelId);
    markMatchdayReminderPosted(fixture.id);
    console.log(`[${BOT_NAME}] Posted matchday lineup reminder for ${fixture.id} (${fixture.home} vs ${fixture.away}).`);
  } catch (err) {
    console.error(`[${BOT_NAME}] Matchday lineup reminder failed for ${fixture.id}:`, err?.message || err);
  }
}

function scheduleMatchdayLineupReminder(fixture, botClient, matchdayChannelId, predictionsChannelId) {
  const kickoffMs = new Date(fixture.kickoffUTC).getTime();
  const now = Date.now();
  const reminderMs = kickoffMs - ONE_HOUR_MS;
  const delayMs = reminderMs - now;
  if (delayMs <= 0) return;
  const fireInMs = Math.min(delayMs, MAX_SET_TIMEOUT_MS);
  setTimeout(() => {
    if (fireInMs < delayMs) {
      scheduleMatchdayLineupReminder(fixture, botClient, matchdayChannelId, predictionsChannelId);
      return;
    }
    postMatchdayLineupReminder(fixture, botClient, matchdayChannelId, predictionsChannelId).catch((e) =>
      console.error(`[${BOT_NAME}] Matchday lineup reminder error for ${fixture.id}:`, e)
    );
  }, fireInMs);
  console.log(`[${BOT_NAME}] Scheduled matchday lineup reminder for ${fixture.id} in ${Math.round(delayMs / 60000)} min.`);
}

// Optional: restrict score-prediction commands to specific channels in The Blue Frontier server only.
// BLUE_FRONTIER_GUILD_ID = that server's ID; ALLOWED_PREDICTION_CHANNEL_IDS = comma-separated channel IDs there.
// MODs can also run all commands in mod-chat and mod-bot-logs.
const BLUE_FRONTIER_GUILD_ID = process.env.BLUE_FRONTIER_GUILD_ID?.trim() || null;
const ALLOWED_PREDICTION_CHANNEL_IDS = new Set(
  (process.env.ALLOWED_PREDICTION_CHANNEL_IDS || "").split(",").map((s) => s.trim()).filter(Boolean)
);
const MOD_ALLOWED_CHANNEL_IDS = new Set([
  "1306020728847466598",  // mod-chat
  "1334604409643991212",  // mod-bot-logs
]);
async function isAllowedPredictionChannelAsync(interaction) {
  const { channelId, guildId } = interaction;
  if (!channelId) return true;
  if (!BLUE_FRONTIER_GUILD_ID || guildId !== BLUE_FRONTIER_GUILD_ID) return true;
  if (ALLOWED_PREDICTION_CHANNEL_IDS.size === 0) return true;
  if (ALLOWED_PREDICTION_CHANNEL_IDS.has(channelId)) return true;
  if (MOD_ALLOWED_CHANNEL_IDS.has(channelId)) {
    const modRoleId = getModRoleIdForGuild(guildId);
    if (!modRoleId) return false;
    try {
      return (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId);
    } catch {
      return interaction.member?.roles?.cache?.has(modRoleId) ?? false;
    }
  }
  return false;
}
const PREDICTION_CHANNEL_MSG = "Score prediction commands are only allowed in the score-predictions channel (or mod-chat / mod-bot-logs for MODs).";

// Predict flow logging — grep logs for [predict] to troubleshoot "command not working" reports
function logPredict(step, interaction, extra = {}) {
  const ctx = {
    step,
    username: interaction?.user?.username ?? "?",
    userId: interaction?.user?.id ?? "?",
    guildId: interaction?.guildId ?? "?",
    channelId: interaction?.channelId ?? "?",
    ...extra,
  };
  console.log(`[predict] ${JSON.stringify(ctx)}`);
}
function logPredictError(step, interaction, err, extra = {}) {
  const ctx = {
    step,
    reason: "system_error",
    error: err?.message ?? String(err),
    username: interaction?.user?.username ?? "?",
    userId: interaction?.user?.id ?? "?",
    guildId: interaction?.guildId ?? "?",
    channelId: interaction?.channelId ?? "?",
    ...extra,
  };
  console.error(`[predict] ERROR ${JSON.stringify(ctx)}`);
  if (err?.stack) console.error(`[predict] stack: ${err.stack}`);
}

// MOD role: use BLUE_FRONTIER_MOD_ROLE_ID when in Blue Frontier server, else MOD_ROLE_ID (e.g. test server).
function getModRoleIdForGuild(guildId) {
  if (BLUE_FRONTIER_GUILD_ID && guildId === BLUE_FRONTIER_GUILD_ID) {
    const id = process.env.BLUE_FRONTIER_MOD_ROLE_ID?.trim();
    if (id) return id;
  }
  return process.env.MOD_ROLE_ID?.trim() || null;
}

let wasDisconnected = false;

client.on("disconnect", () => {
  wasDisconnected = true;
  console.log(`[${BOT_NAME}] ⚠️ Lost connection — reconnecting...`);
});

client.on("clientReady", () => {
  if (wasDisconnected) { wasDisconnected = false; console.log(`[${BOT_NAME}] ✅ Reconnected!`); }
  else console.log(`[${BOT_NAME}] ✅ Online as ${client.user.tag}${IS_LAB ? " (lab)" : ""}`);

  // On startup: re-schedule auto-checkers for any kicked-off, not-yet-finalised fixtures
  const resultsChannelId = getResultsChannelId();
  const predictionsChannelId = getPredictionsChannelId();
  const matchdayChannelId = getMatchdayChannelId();
  const now = Date.now();
  const kickoffCatchUpFixtures = [];
  const matchdayReminderCatchUpFixtures = [];
  for (const fixture of ALL_FIXTURES) {
    const kickoffMs = new Date(fixture.kickoffUTC).getTime();
    if (kickoffMs <= now) {
      if (resultsChannelId) scheduleResultCheck(fixture, client, resultsChannelId);
      if (predictionsChannelId && !kickoffLockAlreadyPosted(fixture.id)) kickoffCatchUpFixtures.push(fixture);
    } else {
      if (predictionsChannelId) scheduleKickoffLockPost(fixture, client, predictionsChannelId);
      if (matchdayChannelId && predictionsChannelId && !matchdayReminderAlreadyPosted(fixture.id)) {
        if (kickoffMs - ONE_HOUR_MS <= now) {
          matchdayReminderCatchUpFixtures.push(fixture);
        } else {
          scheduleMatchdayLineupReminder(fixture, client, matchdayChannelId, predictionsChannelId);
        }
      }
    }
  }
  if (kickoffCatchUpFixtures.length && predictionsChannelId) {
    setTimeout(() => {
      for (const fixture of kickoffCatchUpFixtures) {
        postKickoffLockMessage(fixture, client, predictionsChannelId).catch((e) =>
          console.error(`[${BOT_NAME}] Kickoff lock catch-up error for ${fixture.id}:`, e)
        );
      }
    }, 5000);
    console.log(`[${BOT_NAME}] Kickoff lock catch-up: ${kickoffCatchUpFixtures.length} fixture(s) (post in 5s).`);
  }
  if (matchdayReminderCatchUpFixtures.length && matchdayChannelId && predictionsChannelId) {
    setTimeout(() => {
      for (const fixture of matchdayReminderCatchUpFixtures) {
        postMatchdayLineupReminder(fixture, client, matchdayChannelId, predictionsChannelId).catch((e) =>
          console.error(`[${BOT_NAME}] Matchday lineup reminder catch-up error for ${fixture.id}:`, e)
        );
      }
    }, 5000);
    console.log(`[${BOT_NAME}] Matchday lineup reminder catch-up: ${matchdayReminderCatchUpFixtures.length} fixture(s) (post in 5s).`);
  }
  if (!matchdayChannelId && predictionsChannelId && !process.env.DOTENV_CONFIG_PATH && !IS_LAB) {
    console.warn(`[${BOT_NAME}] ⚠️ MATCHDAY_CHANNEL_ID not set — 1-hour lineup reminders disabled.`);
  }
  if (!resultsChannelId && !process.env.DOTENV_CONFIG_PATH && !IS_LAB) {
    console.warn(`[${BOT_NAME}] ⚠️ No RESULTS_CHANNEL_ID / PREDICTIONS_CHANNEL_ID in .env — auto result checker disabled.`);
  }
});

// ── !score ────────────────────────────────────────────────────
client.on("messageCreate", async (message) => {
  if (message.author.bot) return;
  if (message.content.toLowerCase().startsWith("!score")) {
    await handleScoreCommand(message);
  }
});

// ── Slash commands ────────────────────────────────────────────
client.on("interactionCreate", async (interaction) => {

  if (interaction.isAutocomplete()) {
    if (interaction.commandName === "final") {
      const focused = interaction.options.getFocused(true);
      if (focused.name === "fixture") {
        return interaction.respond(buildFinalFixtureAutocompleteChoices(focused.value));
      }
    }
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "fixtures") {
    const all = getAllUpcomingFixtures();
    if (!all.length) {
      return interaction.reply({ content: "😔 No upcoming Everton fixtures found!", flags: MessageFlags.Ephemeral });
    }
    const totalPages = Math.ceil(all.length / FIXTURES_PAGE_SIZE);
    const slice = all.slice(0, FIXTURES_PAGE_SIZE);
    const rangeLabel = `1–${slice.length} of ${all.length}`;
    return interaction.reply({
      embeds: [buildFixturesEmbed(slice, rangeLabel)],
      components: totalPages > 1 ? [buildFixturesButtons(0, totalPages)] : [],
    });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "transfers") {
    const scope = interaction.options.getString("scope") || "all";
    return interaction.reply({ embeds: [buildTransfersEmbed(scope)] });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "testlineupreminder") {
    if (!IS_LAB) {
      return interaction.reply({ content: "This command is only available in the lab environment.", flags: MessageFlags.Ephemeral });
    }
    const matchdayChannelId = getMatchdayChannelId();
    const predictionsChannelId = getPredictionsChannelId();
    if (!matchdayChannelId || !predictionsChannelId) {
      return interaction.reply({
        content: "Set `MATCHDAY_CHANNEL_ID` and `PREDICTIONS_CHANNEL_ID` in the lab env to test the lineup reminder.",
        flags: MessageFlags.Ephemeral,
      });
    }
    try {
      const channel = await sendMatchdayLineupReminderMessage(client, matchdayChannelId, predictionsChannelId);
      return interaction.reply({
        content: `✅ Posted lineup reminder to ${channel} (test only — scheduled 1-hour-before posts are unchanged).`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      console.error(`[${BOT_NAME}] testlineupreminder failed:`, err?.message || err);
      return interaction.reply({
        content: `Failed to post lineup reminder: ${err?.message || err}`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  if (interaction.isButton() && (
    interaction.customId.startsWith("tbfc_fixtures_prev:") ||
    interaction.customId.startsWith("tbfc_fixtures_next:")
  )) {
    const [action, pageStr] = interaction.customId.split(":");
    const currentPage = parseInt(pageStr, 10);
    const all = getAllUpcomingFixtures();
    const totalPages = Math.ceil(all.length / FIXTURES_PAGE_SIZE);
    const newPage = action === "tbfc_fixtures_prev" ? currentPage - 1 : currentPage + 1;
    const clamped = Math.max(0, Math.min(newPage, totalPages - 1));
    const slice = all.slice(clamped * FIXTURES_PAGE_SIZE, (clamped + 1) * FIXTURES_PAGE_SIZE);
    const start = clamped * FIXTURES_PAGE_SIZE + 1;
    const end = start + slice.length - 1;
    const rangeLabel = `${start}–${end} of ${all.length}`;
    return interaction.update({
      embeds: [buildFixturesEmbed(slice, rangeLabel)],
      components: [buildFixturesButtons(clamped, totalPages)],
    });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "help") {
    if (interaction.replied || interaction.deferred) {
      return;
    }
    const isBlueFrontierGuild = BLUE_FRONTIER_GUILD_ID && interaction.guildId === BLUE_FRONTIER_GUILD_ID;
    const descLines = [
      "**/fixtures** — show the next 5 Everton matches.",
      "**/transfers [scope]** — summer window ins/outs (completed + rumours).",
      "**/predict** — submit a score prediction (Everton vs opponent).",
      "**/myprediction** — view your own predictions (only you can see).",
      "**/listpredictions** — list predictions (one fixture, or last 2 completed matches).",
      "**/clearprediction** — delete one of your predictions.",
      "**/final** — MOD only; enter final score + scorers to award points.",
      "**/adjustpoints** — MOD only; add or subtract points for a user (with a logged reason).",
      "**/recalculatepoints** — MOD only; re-award points for a finalised match from stored result.",
      "**/addscoreralias** — MOD only; add a scorer nickname so it matches without redeploying.",
      "**/leaderboard [scope]** — view current-season or all-time points.",
      "**/resetleaderboard [scope]** — MOD only; reset season or all-time (all-time asks for confirm).",
      ...(IS_LAB ? ["**/testlineupreminder** — [LAB] post the matchday lineup reminder to #matchday now (test only)."] : []),
      "",
      isBlueFrontierGuild
        ? "In this server, prediction commands work in the score-predictions channel (or mod-chat / mod-bot-logs for MODs)."
        : "In this server, prediction commands work in any channel."
    ];
    const embed = new EmbedBuilder()
      .setColor(BOT_COLOUR)
      .setTitle("🔵 The Blue Frontier Committee — Help")
      .setDescription(descLines.join("\n"))
      .setFooter({ text: BOT_FOOTER })
      .setTimestamp();
    try {
      return await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    } catch (err) {
      // If Discord reports that the interaction was already acknowledged, just log and ignore.
      if (err?.code === 40060) {
        console.warn(`[${BOT_NAME}] Help command: interaction already acknowledged (code 40060), ignoring.`);
        return;
      }
      throw err;
    }
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "predict") {
    try {
      logPredict("predict_cmd", interaction, { upcomingCount: getUpcomingFixtures().length });
      if (!(await isAllowedPredictionChannelAsync(interaction))) {
        logPredict("predict_cmd_blocked_channel", interaction, { reason: "user_error", detail: "channel_not_allowed" });
        return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
      }
      const upcoming = getUpcomingFixtures();
      if (!upcoming.length) {
        logPredict("predict_cmd_no_fixtures", interaction, { reason: "user_error", detail: "no_upcoming_fixtures" });
        return interaction.reply({ content: "😔 No upcoming fixtures to predict right now!", flags: MessageFlags.Ephemeral });
      }
      const row = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId("tbfc_select_fixture")
          .setPlaceholder("Click here to choose a match…")
          .addOptions(upcoming.map((f) => ({ label: getFixtureMatchTitle(f).slice(0, 100), description: f.label, value: f.id })))
      );
      await interaction.reply({
        content: `## 🔵 ${BOT_NAME} — Score Predictor\nWhich fixture do you want to predict?\n\n_↓ **Click the menu below** to pick a match → a form will open for score + optional scorers._`,
        components: [row], flags: MessageFlags.Ephemeral,
      });
      logPredict("predict_cmd_ok", interaction, { optionCount: upcoming.length });
    } catch (err) {
      logPredictError("predict_cmd", interaction, err);
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "Something went wrong showing the predictor. Please try `/predict` again.", flags: MessageFlags.Ephemeral });
        }
      } catch (_) { /* already replied or expired */ }
    }
    return;
  }

  // Helper: build the score-prediction modal for a fixture (used by select and by confirm-replace button).
  function buildScoreModal(fixtureId) {
    const f = getFixtureById(fixtureId);
    if (!f) return null;
    const modal = new ModalBuilder().setCustomId(`tbfc_score_modal_${fixtureId}`).setTitle(getFixtureMatchTitle(f).slice(0, 45));
    if (f.mainReferee && f.varReferee) {
      modal.addComponents(
        new TextDisplayBuilder().setContent(`👮🏻‍♂️Ref: ${f.mainReferee} | VAR: ${f.varReferee}`)
      );
    }
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId("everton_score").setLabel("Everton — how many goals?")
          .setStyle(TextInputStyle.Short).setPlaceholder("e.g. 2").setMinLength(1).setMaxLength(2).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId("opponent_score").setLabel(`${f.opponent} — how many goals?`)
          .setStyle(TextInputStyle.Short).setPlaceholder("e.g. 1").setMinLength(1).setMaxLength(2).setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId("scorers").setLabel("Goal scorers (optional)")
          .setStyle(TextInputStyle.Paragraph).setPlaceholder(`e.g. ${getRandomScorersPlaceholder(f.opponent)}`).setRequired(false)
      )
    );
    if (isMerseysideDerby(fixtureId)) {
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId("bonus_yellow_cards")
            .setLabel("🟨 Bonus: How many yellow cards? (1pt)")
            .setStyle(TextInputStyle.Short).setPlaceholder("e.g. 4")
            .setRequired(false).setMinLength(1).setMaxLength(2)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId("bonus_red_cards")
            .setLabel("🟥 Bonus: How many red cards? (1pt)")
            .setStyle(TextInputStyle.Short).setPlaceholder("e.g. 0")
            .setRequired(false).setMinLength(1).setMaxLength(2)
        )
      );
    }
    return modal;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === "tbfc_select_fixture") {
    try {
      const fixtureId = interaction.values?.[0];
      logPredict("predict_select", interaction, { fixtureId });
      if (!(await isAllowedPredictionChannelAsync(interaction))) {
        logPredict("predict_select_blocked_channel", interaction, { fixtureId, reason: "user_error", detail: "channel_not_allowed" });
        return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
      }
      const f = getFixtureById(fixtureId);
      if (!f || new Date(f.kickoffUTC).getTime() <= Date.now()) {
        logPredict("predict_select_fixture_expired", interaction, { fixtureId, reason: "user_error", detail: "fixture_expired" });
        return interaction.update({ content: "⚠️ That fixture has already kicked off. Run `/predict` again.", components: [] });
      }
      const key = `${interaction.user.id}_${fixtureId}`;
      const existing = predStore.get(key);
      if (existing) {
        let displayName = interaction.user.globalName || interaction.user.username;
        try { displayName = (await interaction.guild.members.fetch(interaction.user.id)).displayName; } catch {}
        const embed = buildPredictionEmbed(existing, displayName).setTitle("⚠️ You already have a prediction for this match");
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`tbfc_confirm_replace_${fixtureId}`).setLabel("Replace with new prediction").setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId("tbfc_keep_prediction").setLabel("Keep current").setStyle(ButtonStyle.Secondary)
        );
        await interaction.update({
          content: "You already have a prediction for this match. Your current prediction is below. Choose **Replace with new prediction** to enter a different one, or **Keep current** to leave it as is.",
          embeds: [embed],
          components: [row],
        });
        logPredict("predict_select_existing", interaction, { fixtureId });
        return;
      }
      const modal = buildScoreModal(fixtureId);
      if (!modal) {
        return interaction.update({ content: "Something went wrong finding that fixture. Try `/predict` again.", components: [] });
      }
      await interaction.showModal(modal);
      logPredict("predict_select_ok", interaction, { fixtureId });
    } catch (err) {
      logPredictError("predict_select", interaction, err, { fixtureId: interaction.values?.[0] });
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "Something went wrong opening the form. Please try `/predict` again.", flags: MessageFlags.Ephemeral });
        } else {
          await interaction.update({ content: "Something went wrong. Please try `/predict` again.", components: [] }).catch(() => {});
        }
      } catch (_) { /* already replied or expired */ }
    }
    return;
  }

  if (interaction.isButton() && interaction.customId === "tbfc_keep_prediction") {
    await interaction.update({ content: "No changes made. Your existing prediction is unchanged.", embeds: [], components: [] });
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("tbfc_confirm_replace_")) {
    const fixtureId = interaction.customId.replace("tbfc_confirm_replace_", "");
    try {
      if (!(await isAllowedPredictionChannelAsync(interaction))) {
        return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
      }
      const f = getFixtureById(fixtureId);
      if (!f || new Date(f.kickoffUTC).getTime() <= Date.now()) {
        return interaction.update({ content: "⚠️ That fixture has already kicked off. Run `/predict` again.", embeds: [], components: [] });
      }
      const modal = buildScoreModal(fixtureId);
      if (!modal) {
        return interaction.update({ content: "Something went wrong. Try `/predict` again.", embeds: [], components: [] });
      }
      await interaction.showModal(modal);
      logPredict("predict_confirm_replace_modal", interaction, { fixtureId });
    } catch (err) {
      logPredictError("predict_confirm_replace", interaction, err, { fixtureId });
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "Something went wrong. Please try `/predict` again.", flags: MessageFlags.Ephemeral });
        } else {
          await interaction.update({ content: "Something went wrong. Please try `/predict` again.", embeds: [], components: [] }).catch(() => {});
        }
      } catch (_) {}
    }
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("tbfc_score_modal_")) {
    const fixtureId = interaction.customId.replace("tbfc_score_modal_", "");
    try {
      logPredict("predict_modal", interaction, { fixtureId });
      if (!(await isAllowedPredictionChannelAsync(interaction))) {
        logPredict("predict_modal_blocked_channel", interaction, { fixtureId, reason: "user_error", detail: "channel_not_allowed" });
        return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
      }
      const evertonScore  = interaction.fields.getTextInputValue("everton_score").trim();
      const opponentScore = interaction.fields.getTextInputValue("opponent_score").trim();
      const scorers       = interaction.fields.getTextInputValue("scorers").trim();

      let bonusYellowCards = null;
      let bonusRedCards    = null;
      if (isMerseysideDerby(fixtureId)) {
        const rawYellow = interaction.fields.getTextInputValue("bonus_yellow_cards").trim();
        const rawRed    = interaction.fields.getTextInputValue("bonus_red_cards").trim();
        if (rawYellow && !/^\d+$/.test(rawYellow)) {
          return interaction.reply({ content: "❌ Yellow card count must be a whole number. Run `/predict` again.", flags: MessageFlags.Ephemeral });
        }
        if (rawRed && !/^\d+$/.test(rawRed)) {
          return interaction.reply({ content: "❌ Red card count must be a whole number. Run `/predict` again.", flags: MessageFlags.Ephemeral });
        }
        bonusYellowCards = rawYellow || null;
        bonusRedCards    = rawRed    || null;
      }

      if (!/^\d+$/.test(evertonScore) || !/^\d+$/.test(opponentScore)) {
        logPredict("predict_modal_invalid_scores", interaction, { fixtureId, evertonScore, opponentScore, reason: "user_error", detail: "invalid_scores" });
        return interaction.reply({ content: "❌ Scores must be whole numbers. Run `/predict` again.", flags: MessageFlags.Ephemeral });
      }

      let displayName = interaction.user.globalName || interaction.user.username;
      try { displayName = (await interaction.guild.members.fetch(interaction.user.id)).displayName; } catch {}

      const key  = `${interaction.user.id}_${fixtureId}`;
      const pred = { userId: interaction.user.id, displayName, fixture: fixtureId, evertonScore, opponentScore, scorers: scorers || null, bonusYellowCards, bonusRedCards, submittedAt: new Date().toISOString() };
      predStore.set(key, pred);

      // Schedule result check on first prediction for this fixture
      const f = getFixtureById(fixtureId);
      if (f?.srMatchId) {
        const chId = getResultsChannelId();
        if (chId) scheduleResultCheck(f, client, chId);
      }

      await interaction.reply({ content: "✅ **Prediction locked in!**", embeds: [buildPredictionEmbed(pred, displayName)] });
      logPredict("predict_modal_ok", interaction, { fixtureId, key });
    } catch (err) {
      logPredictError("predict_modal", interaction, err, { fixtureId });
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: "Something went wrong saving your prediction. Please try `/predict` again.", flags: MessageFlags.Ephemeral });
        }
      } catch (_) { /* already replied or expired */ }
    }
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "myprediction") {
    if (!(await isAllowedPredictionChannelAsync(interaction))) {
      return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
    }
    const mine = predStore.values().filter((p) => String(p.userId || "").trim() === String(interaction.user.id).trim());
    if (!mine.length) {
      return interaction.reply({ content: "You haven't made any predictions yet! Use `/predict`.", flags: MessageFlags.Ephemeral });
    }
    let displayName = interaction.user.globalName || interaction.user.username;
    try { displayName = (await interaction.guild.members.fetch(interaction.user.id)).displayName; } catch {}
    return interaction.reply({ content: "## 🔵 Your Predictions", embeds: mine.map((p) => buildPredictionEmbed(p, displayName)), flags: MessageFlags.Ephemeral });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "listpredictions") {
    if (!(await isAllowedPredictionChannelAsync(interaction))) {
      return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply();
    const viewOption = interaction.options.getString("view") || "one";

    if (viewOption === "last2") {
      const completed = getLastCompletedFixtures(2);
      if (!completed.length) {
        return interaction.editReply({ content: "No completed matches yet — predictions for past matches will appear here after fixtures have been played." });
      }
      const embeds = await Promise.all(completed.map((f) => buildListEmbed(f, interaction.guild)));
      const content = completed.length === 1
        ? "Only one match has been played so far."
        : "Predictions for the last 2 completed matches.";
      return interaction.editReply({ content, embeds });
    }

    const fixtureIdOption = interaction.options.getString("fixture");
    const fixtureFromOption = fixtureIdOption ? getFixtureById(fixtureIdOption) : null;
    const listableFixture = getListableFixture();
    const modRoleId       = getModRoleIdForGuild(interaction.guildId);
    let hasModRole = false;
    if (modRoleId) {
      try { hasModRole = (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId); }
      catch { hasModRole = interaction.member?.roles?.cache?.has(modRoleId) ?? false; }
    }
    let fixture = fixtureFromOption ?? listableFixture ?? (hasModRole ? getUpcomingFixtures()[0] ?? null : null);
    if (!fixture) {
      return interaction.editReply({
        content: hasModRole
          ? "No fixtures have kicked off yet and there are no upcoming fixtures."
          : "No fixtures have kicked off yet — predictions will appear here once the first match starts!",
      });
    }
    const embed = await buildListEmbed(fixture, interaction.guild);
    const isUpcoming = fixture && new Date(fixture.kickoffUTC).getTime() > Date.now();
    if (hasModRole && isUpcoming) embed.setDescription(`${embed.data.description || ""}\n\n_👀 MOD view — match has not kicked off yet._`);
    return interaction.editReply({ embeds: [embed] });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "final") {
    if (!(await isAllowedPredictionChannelAsync(interaction))) {
      return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
    }
    const modRoleId = getModRoleIdForGuild(interaction.guildId);
    let hasModRole = false;
    if (modRoleId) {
      try { hasModRole = (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId); }
      catch { hasModRole = interaction.member?.roles?.cache?.has(modRoleId) ?? false; }
    }
    if (!hasModRole) return interaction.reply({ content: "❌ This command is only for MODs.", flags: MessageFlags.Ephemeral });

    const fixtureId     = interaction.options.getString("fixture");
    const everton       = interaction.options.getInteger("everton");
    const opponent      = interaction.options.getInteger("opponent");
    const actualScorers = interaction.options.getString("scorers")?.trim() || null;
    const yellowCards   = interaction.options.getInteger("yellow_cards") ?? null;
    const redCards      = interaction.options.getInteger("red_cards") ?? null;
    const fixture       = getFixtureById(fixtureId);

    if (!fixture) return interaction.reply({ content: "❌ Unknown fixture.", flags: MessageFlags.Ephemeral });
    if (!isFixtureListedForFinal(fixture)) {
      return interaction.reply({ content: "❌ Pre-season friendlies are not entered with `/final`.", flags: MessageFlags.Ephemeral });
    }
    if (new Date(fixture.kickoffUTC).getTime() > Date.now()) {
      return interaction.reply({ content: "❌ That fixture hasn't kicked off yet.", flags: MessageFlags.Ephemeral });
    }

    const alreadyFinalised = !!db.prepare("SELECT 1 FROM finalised WHERE fixtureId = ?").get(fixtureId);

    if (alreadyFinalised) {
      const stored = getStoredResult(fixtureId);
      if (stored) {
        await interaction.deferReply();
        const embed = await buildFinalResultEmbed(
          fixture, stored.evertonGoals, stored.opponentGoals, stored.scorers, interaction.guild, stored.yellowCards, stored.redCards
        );
        return interaction.editReply({ content: "Result for this fixture (already finalised):", embeds: [embed] });
      }
      return interaction.reply({
        content: "This fixture was finalised but the result wasn't stored (e.g. before this feature was added).",
        flags: MessageFlags.Ephemeral,
      });
    }

    if (everton === null || opponent === null) {
      return interaction.reply({
        content: "That fixture hasn't been finalised yet. Enter Everton and opponent goals to post the result.",
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();
    db.prepare("INSERT OR IGNORE INTO finalised (fixtureId, finalisedAt) VALUES (?,?)")
      .run(fixtureId, new Date().toISOString());
    const actualScorersStr = actualScorers || "";
    awardPointsForFixture(fixtureId, everton, opponent, actualScorersStr, yellowCards, redCards);
    storeFixtureResult(fixtureId, everton, opponent, actualScorersStr || null, yellowCards, redCards);
    const embed = await buildFinalResultEmbed(fixture, everton, opponent, actualScorers, interaction.guild, yellowCards, redCards);
    return interaction.editReply({ embeds: [embed] });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "clearprediction") {
    if (!(await isAllowedPredictionChannelAsync(interaction))) {
      return interaction.reply({ content: PREDICTION_CHANNEL_MSG, flags: MessageFlags.Ephemeral });
    }
    const fixtureId = interaction.options.getString("fixture");
    const key       = `${interaction.user.id}_${fixtureId}`;
    if (!predStore.has(key)) return interaction.reply({ content: "❌ You don't have a prediction for that fixture.", flags: MessageFlags.Ephemeral });
    predStore.delete(key);
    const f = getFixtureById(fixtureId);
    return interaction.reply({ content: `🗑️ Your prediction for **${f.home} vs ${f.away}** has been removed.`, flags: MessageFlags.Ephemeral });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "leaderboard") {
    const scope = interaction.options.getString("scope") || "season";
    const rows = getLeaderboard(scope === "alltime" ? "alltime" : "season", 15);
    const title = scope === "alltime"
      ? "🏆 Everton predictions — All-time leaderboard"
      : `🏆 Everton predictions — ${_seasonYear()} season`;
    const body = rows.length
      ? rows.map((r, i) => `${i + 1}. **${r.displayName}** — ${r.total_points} pts`).join("\n")
      : "_No points yet. Make predictions and get results with `/final`!_";
    const embed = new EmbedBuilder().setColor(BOT_COLOUR).setTitle(title)
      .setDescription(body)
      .setFooter({ text: `${BOT_FOOTER} • 5pt exact score, 2pt result, 1pt per correct scorer` }).setTimestamp();
    return interaction.reply({ embeds: [embed] });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "adjustpoints") {
    const modRoleId = getModRoleIdForGuild(interaction.guildId);
    let hasModRole = false;
    if (modRoleId) {
      try { hasModRole = (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId); }
      catch { hasModRole = interaction.member?.roles?.cache?.has(modRoleId) ?? false; }
    }
    if (!hasModRole) return interaction.reply({ content: "❌ This command is only for MODs.", flags: MessageFlags.Ephemeral });

    const target = interaction.options.getUser("user", true);
    const amount = interaction.options.getInteger("amount", true);
    const reasonRaw = interaction.options.getString("reason", true).trim();
    const fixtureId = interaction.options.getString("fixture") || "mod_adjust";

    if (amount === 0) {
      return interaction.reply({ content: "❌ Amount cannot be 0.", flags: MessageFlags.Ephemeral });
    }
    if (!reasonRaw) {
      return interaction.reply({ content: "❌ Reason cannot be empty.", flags: MessageFlags.Ephemeral });
    }

    let displayName = target.username;
    try {
      const member = await interaction.guild.members.fetch(target.id);
      displayName = member.displayName || target.username;
    } catch { /* use username */ }

    const before = getUserSeasonPoints(target.id);
    awardPoints(target.id, displayName, fixtureId, amount, `mod_adjust:${reasonRaw}`);
    const after = getUserSeasonPoints(target.id);
    const signed = amount > 0 ? `+${amount}` : String(amount);
    const fixtureNote = fixtureId === "mod_adjust" ? "" : ` (fixture: \`${fixtureId}\`)`;
    return interaction.reply({
      content: `✅ Adjusted **${displayName}** by **${signed}** pts${fixtureNote}.\nSeason total: **${before}** → **${after}**.\nReason: ${reasonRaw}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "recalculatepoints") {
    const modRoleId = getModRoleIdForGuild(interaction.guildId);
    let hasModRole = false;
    if (modRoleId) {
      try { hasModRole = (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId); }
      catch { hasModRole = interaction.member?.roles?.cache?.has(modRoleId) ?? false; }
    }
    if (!hasModRole) return interaction.reply({ content: "❌ This command is only for MODs.", flags: MessageFlags.Ephemeral });

    const fixtureId = interaction.options.getString("fixture", true);
    const fixture = getFixtureById(fixtureId);
    if (!fixture) return interaction.reply({ content: "❌ Unknown fixture.", flags: MessageFlags.Ephemeral });
    if (new Date(fixture.kickoffUTC).getTime() > Date.now()) {
      return interaction.reply({ content: "❌ That fixture hasn't kicked off yet.", flags: MessageFlags.Ephemeral });
    }
    const alreadyFinalised = !!db.prepare("SELECT 1 FROM finalised WHERE fixtureId = ?").get(fixtureId);
    if (!alreadyFinalised) {
      return interaction.reply({ content: "❌ That fixture isn't finalised yet. Use `/final` first.", flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const { reversed, logRowsRemoved } = recalculatePointsForFixture(fixtureId);
      const lines = await Promise.all(reversed.map(async (r) => {
        const pred = predStore.values().find((p) => sameFixture(p.fixture, fixtureId) && p.userId === r.userId);
        const name = await getDisplayName(interaction.guild, r.userId, pred?.displayName || r.userId);
        const signed = r.delta > 0 ? `+${r.delta}` : String(r.delta);
        return `• **${name}** ${signed} (reversed before re-award)`;
      }));
      const body = lines.length ? lines.join("\n") : "_No prior auto-awarded entries for this fixture._";
      return interaction.editReply({
        content: [
          `✅ Recalculated points for **${fixture.home} vs ${fixture.away}** (\`${fixtureId}\`).`,
          `Removed **${logRowsRemoved}** scoring log row(s), then re-awarded from the stored result.`,
          "",
          body,
          "",
          "Check `/leaderboard`. Manual `/adjustpoints` entries for this fixture were left unchanged.",
        ].join("\n"),
      });
    } catch (err) {
      return interaction.editReply({ content: `❌ ${err.message || "Could not recalculate points."}` });
    }
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "addscoreralias") {
    const modRoleId = getModRoleIdForGuild(interaction.guildId);
    let hasModRole = false;
    if (modRoleId) {
      try { hasModRole = (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId); }
      catch { hasModRole = interaction.member?.roles?.cache?.has(modRoleId) ?? false; }
    }
    if (!hasModRole) return interaction.reply({ content: "❌ This command is only for MODs.", flags: MessageFlags.Ephemeral });

    const aliasRaw = interaction.options.getString("alias", true);
    const canonicalRaw = interaction.options.getString("canonical", true);
    try {
      const { alias, canonical } = upsertScorerAlias(aliasRaw, canonicalRaw, interaction.user.id);
      return interaction.reply({
        content: `✅ Scorer alias saved: **${alias}** → **${canonical}**\nTakes effect immediately for future scoring. Use \`/adjustpoints\` if someone already missed points.`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      return interaction.reply({ content: `❌ ${err.message || "Could not save alias."}`, flags: MessageFlags.Ephemeral });
    }
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "resetleaderboard") {
    const modRoleId = getModRoleIdForGuild(interaction.guildId);
    let hasModRole = false;
    if (modRoleId) {
      try { hasModRole = (await interaction.guild.members.fetch(interaction.user.id)).roles.cache.has(modRoleId); }
      catch { hasModRole = interaction.member?.roles?.cache?.has(modRoleId) ?? false; }
    }
    if (!hasModRole) return interaction.reply({ content: "❌ This command is only for MODs.", flags: MessageFlags.Ephemeral });

    const scope = interaction.options.getString("scope") || "season";
    if (scope === "season") {
      adminResetSeasonPoints();
      return interaction.reply({ content: `✅ **${_seasonYear()}** season points have been reset.`, flags: MessageFlags.Ephemeral });
    }

    // All-time: show confirmation buttons (only the user who ran the command can confirm)
    const userId = interaction.user.id;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`tbfc_reset_alltime_confirm:${userId}`).setLabel("Confirm reset all-time").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`tbfc_reset_alltime_cancel:${userId}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary)
    );
    return interaction.reply({
      content: "⚠️ **Reset all-time leaderboard?** This will set everyone’s all-time points to 0 and cannot be undone. Only you can confirm.",
      components: [row],
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.isButton() && interaction.customId.startsWith("tbfc_reset_alltime_")) {
    const parts = interaction.customId.split(":");
    const allowedUserId = parts[1];
    if (interaction.user.id !== allowedUserId) {
      return interaction.reply({ content: "Only the person who ran `/resetleaderboard` can confirm.", flags: MessageFlags.Ephemeral });
    }
    if (interaction.customId.startsWith("tbfc_reset_alltime_confirm:")) {
      adminResetAllTimePoints();
      return interaction.update({ content: "✅ **All-time points** have been reset to 0.", components: [] });
    }
    return interaction.update({ content: "❌ All-time reset cancelled.", components: [] });
  }
});

// ───────────────────────────────────────────────────────────────
//  GRACEFUL SHUTDOWN
// ───────────────────────────────────────────────────────────────
function shutdown(signal) {
  console.log(`[${BOT_NAME}] 🛑 ${signal} — shutting down...`);
  db.close();
  client.destroy();
  process.exit(0);
}
process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// ───────────────────────────────────────────────────────────────
//  START
// ───────────────────────────────────────────────────────────────
function onStartupError(err) {
  console.error(err);
  if (err.code === 0 && err.status === 401) {
    console.error("[Config] 401 Unauthorized: DISCORD_TOKEN is invalid or doesn't match this app's CLIENT_ID. Get a fresh token from Discord Developer Portal → your app → Bot → Reset Token, then update .env (or lab/.env.lab for lab).");
  }
  process.exit(1);
}
registerCommands()
  .then(() => client.login(process.env.DISCORD_TOKEN))
  .catch(onStartupError);
