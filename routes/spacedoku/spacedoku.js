const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const axios = require("axios");
const { pool, supabase } = require("../../db");
const sharp = require("sharp");

// ── CONSTANTS ──────────────────────────────────────────────────────────────
const SPACE_WEB_CLIENT_ID     = process.env.SPACEDOKU_GOOGLE_WEB_CLIENT_ID;
const SPACE_WEB_CLIENT_SECRET = process.env.SPACEDOKU_GOOGLE_WEB_CLIENT_SECRET;
const SPACE_SESSION_MS        = 1000 * 60 * 60 * 24 * 365; // 1 year
const SPACE_TOKEN_RE          = /^[a-f0-9]{128}$/;
const SPACE_DIFFICULTIES      = ["easy", "medium", "hard", "expert"];
const SPACE_MIN_SOLVE_SEC     = 5;
const SPACE_MAX_SOLVE_SEC     = 24 * 60 * 60;
const SPACE_SOLVE_REWARD      = { easy: 1, medium: 2, hard: 3, expert: 4 }; // palladium grams, first solve only
// Slow solves (over 3 / 6 / 8 / 12 min) earn less:
const SPACE_SLOW_AFTER_SEC    = { easy: 3 * 60, medium: 6 * 60, hard: 8 * 60, expert: 12 * 60 };
const SPACE_SLOW_REWARD       = { easy: 0, medium: 1, hard: 2, expert: 3 };
const SPACE_TZ                = "Europe/Riga";      // weekly leaderboard resets Monday 00:00 here
const SPACE_UUID_RE           = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPACE_AVATAR_BUCKET     = "spacedoku_storage"; // private Supabase bucket
const SPACE_AVATAR_SIZE       = 512;                 // px, square
const SPACE_AVATAR_MAX_BYTES  = 200 * 1024;
const SPACE_AVATAR_LINK_SEC   = 60 * 60 * 24;        // signed photo links live 24 h
const SPACE_NAME_MAX_SAME     = 10;                  // max players sharing one name
const SPACE_NAME_RE           = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,18}[\p{L}\p{N}.]$/u; // 3–20 chars

// Titles: earned with all-time palladium from solves + weekly races (spending never lowers a title).
// Same ladder as Sudoku Town. rank 1 = lowest. short = what the badge shows.
const SPACE_TITLES = [
  { code: "g", name: "G class Warrior", short: "G", min: 6 },
  { code: "f", name: "F class Warrior", short: "F", min: 80 },
  { code: "d", name: "D class Warrior", short: "D", min: 160 },
  { code: "c", name: "C class Warrior", short: "C", min: 300 },
  { code: "b", name: "B class Warrior", short: "B", min: 800 },
  { code: "a", name: "A class Warrior", short: "A", min: 2400 },
  { code: "s", name: "S class Warrior", short: "S", min: 5000 },
  { code: "king", name: "King", short: "KING", min: 8000 },
  { code: "emperor", name: "Emperor", short: "EMPEROR", min: 16000 },
  { code: "leviathan", name: "Leviathan", short: "LEVIATHAN", min: 36000 }
];

// { title, titleName, titleShort, titleRank, titleFrom, titleNext } for an all-time palladium total.
function spaceTitleInfo(earned) {
  let rank = 0;
  for (let i = 0; i < SPACE_TITLES.length; i++) if (earned >= SPACE_TITLES[i].min) rank = i + 1;
  const t = rank > 0 ? SPACE_TITLES[rank - 1] : null;
  const next = rank < SPACE_TITLES.length ? SPACE_TITLES[rank] : null;
  return {
    title: t ? t.code : "",
    titleName: t ? t.name : "",
    titleShort: t ? t.short : "",
    titleRank: rank,
    titleFrom: t ? t.min : 0,
    titleNext: next ? next.min : 0   // 0 = top title reached
  };
}

// All-time palladium from solves + weekly races (SQL, per player id column).
const SPACE_EARNED_SQL = col => `(SELECT COALESCE(SUM(e.amount), 0) FROM spacedoku_palladium_ledger e
   WHERE e.user_id = ${col} AND e.source IN ('solve', 'race'))::int`;
const SPACE_WEEK_GROUP        = 38;                 // players per weekly group
const SPACE_WEEK_SQL          = `date_trunc('week', NOW() AT TIME ZONE '${SPACE_TZ}')::date`; // this Monday

function spaceSolveReward(difficulty, seconds) {
  if (seconds <= (SPACE_SLOW_AFTER_SEC[difficulty] || Infinity)) return SPACE_SOLVE_REWARD[difficulty] || 0;
  return SPACE_SLOW_REWARD[difficulty] || 0;
}

// Hard and Expert: 2 or more hearts lost = 1 g less (never below 0)
function spaceHeartPenalty(difficulty, heartsLost) {
  return (difficulty === "hard" || difficulty === "expert") && heartsLost >= 2 ? 1 : 0;
}

// ── HELPERS ────────────────────────────────────────────────────────────────
function spaceGetIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (cf) return cf.trim();
  const xf = req.headers["x-forwarded-for"];
  let ip = xf ? xf.split(",")[0].trim() : req.socket?.remoteAddress || req.ip;
  if (ip?.startsWith("::ffff:")) ip = ip.slice(7);
  return ip || "unknown";
}

function spaceUserDto(p) {
  return { id: p.id, username: p.username, palladium: p.palladium_grams, pro: p.is_pro === true };
}

function spacePuzzleDto(p) {
  return { id: p.id, difficulty: p.difficulty, size: p.size, regions: p.regions, solution: p.solution };
}

function spaceParseUuid(raw) {
  const s = String(raw || "");
  return SPACE_UUID_RE.test(s) ? s.toLowerCase() : null;
}

function spaceCleanName(raw) {
  return String(raw || "").normalize("NFC").replace(/\s+/g, " ").trim();
}

// Signed links for several photo paths at once -> { path: url }
async function spaceAvatarLinks(paths) {
  const links = {};
  const list = (paths || []).filter(Boolean);
  if (!list.length) return links;
  try {
    const { data } = await supabase.storage.from(SPACE_AVATAR_BUCKET).createSignedUrls(list, SPACE_AVATAR_LINK_SEC);
    for (const l of data || []) if (l && l.path && l.signedUrl) links[l.path] = l.signedUrl;
  } catch (e) { /* no photos: the app shows first letters */ }
  return links;
}

async function spaceAvatarLink(filePath) {
  if (!filePath) return "";
  const links = await spaceAvatarLinks([filePath]);
  return links[filePath] || "";
}

async function spaceRemoveAvatar(filePath) {
  if (!filePath || !filePath.startsWith("avatars/")) return;
  try {
    await supabase.storage.from(SPACE_AVATAR_BUCKET).remove([filePath]);
  } catch (e) { /* ignore */ }
}

const spaceServerError = res =>
  res.status(500).json({ resStatus: false, resMessage: "Server error", resErrorCode: 99 });

// ── RATE LIMITER ───────────────────────────────────────────────────────────
const spaceRateStore = Object.create(null);
function spaceRateLimit(limitPerMinute) {
  return function (req, res, next) {
    const key = spaceGetIp(req) + "|" + limitPerMinute;
    const now = Date.now();
    const w = spaceRateStore[key];
    if (!w || now - w.start > 60_000) {
      spaceRateStore[key] = { count: 1, start: now };
      return next();
    }
    w.count++;
    if (w.count > limitPerMinute) {
      return res.status(429).json({ resStatus: false, resMessage: "Too many requests", resErrorCode: 429 });
    }
    next();
  };
}

// ── AUTH MIDDLEWARE (Bearer token) ─────────────────────────────────────────
async function spaceRequireAuth(req, res, next) {
  const header = req.headers["authorization"] || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!SPACE_TOKEN_RE.test(token)) {
    return res.status(401).json({ resStatus: false, resMessage: "Unauthorized", resErrorCode: 1 });
  }
  try {
    const r = await pool.query(
      `SELECT id AS session_id, expires_at, user_id FROM spacedoku_sessions WHERE token = $1 LIMIT 1`,
      [token]
    );
    if (!r.rowCount) {
      return res.status(401).json({ resStatus: false, resMessage: "Invalid session", resErrorCode: 2 });
    }
    const session = r.rows[0];
    if (new Date(session.expires_at) < new Date()) {
      await pool.query(`DELETE FROM spacedoku_sessions WHERE id = $1`, [session.session_id]);
      return res.status(401).json({ resStatus: false, resMessage: "Session expired", resErrorCode: 3 });
    }
    req.spaceUser = { id: session.user_id, sessionId: session.session_id };
    next();
  } catch (err) {
    return spaceServerError(res);
  }
}

// ══════════════════════════════════════════════════════════════════════════
//  AUTH
// ══════════════════════════════════════════════════════════════════════════

// Unity sends the Play Games server auth code; we exchange it with Google.
router.post("/auth/google", spaceRateLimit(10), async (req, res) => {
  const code = String(req.body?.serverAuthCode || "").trim();
  if (!code || code.length > 2048) {
    return res.status(400).json({ resStatus: false, resMessage: "Missing auth code", resErrorCode: 1 });
  }
  if (!SPACE_WEB_CLIENT_ID || !SPACE_WEB_CLIENT_SECRET) {
    return res.status(500).json({ resStatus: false, resMessage: "Server not configured", resErrorCode: 98 });
  }

  let accessToken;
  try {
    const tokenRes = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        code,
        client_id: SPACE_WEB_CLIENT_ID,
        client_secret: SPACE_WEB_CLIENT_SECRET,
        redirect_uri: "",
        grant_type: "authorization_code"
      }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }
    );
    accessToken = tokenRes.data?.access_token;
  } catch (err) {
    return res.status(401).json({ resStatus: false, resMessage: "Google verification failed", resErrorCode: 2 });
  }
  if (!accessToken) {
    return res.status(401).json({ resStatus: false, resMessage: "Google verification failed", resErrorCode: 2 });
  }

  let playerId, displayName;
  try {
    const playerRes = await axios.get(
      "https://games.googleapis.com/games/v1/players/me",
      { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10000 }
    );
    playerId = String(playerRes.data?.playerId || "").trim();
    displayName = String(playerRes.data?.displayName || "Player").trim().slice(0, 60) || "Player";
  } catch (err) {
    return res.status(401).json({ resStatus: false, resMessage: "Player lookup failed", resErrorCode: 3 });
  }
  if (!playerId) {
    return res.status(401).json({ resStatus: false, resMessage: "Player lookup failed", resErrorCode: 3 });
  }

  try {
    // Username is set from Google only on the first login.
    const profile = await pool.query(
      `INSERT INTO spacedoku_profiles (google_play_id, username, invite_until)
       VALUES ($1, $2, NOW() + INTERVAL '7 days')
       ON CONFLICT (google_play_id) DO UPDATE SET last_login_at = NOW()
         RETURNING id, username, palladium_grams, is_pro`,
      [playerId, displayName]
    );
    const userId = profile.rows[0].id;
    const del = await pool.query(`SELECT deletion_requested FROM spacedoku_profiles WHERE id = $1`, [userId]);
    if (del.rows[0].deletion_requested) {
      return res.status(403).json({ resStatus: false, resErrorCode: 10,
        resMessage: "This account is scheduled for deletion. Write to drysoftware1@gmail.com to restore it." });
    }
    await pool.query(`DELETE FROM spacedoku_sessions WHERE user_id = $1 AND expires_at < NOW()`, [userId]);

    const token = crypto.randomBytes(64).toString("hex");
    await pool.query(
      `INSERT INTO spacedoku_sessions (user_id, token, expires_at) VALUES ($1, $2, $3)`,
      [userId, token, new Date(Date.now() + SPACE_SESSION_MS)]
    );
    return res.status(200).json({ resStatus: true, resMessage: "Logged in", token, user: spaceUserDto(profile.rows[0]) });
  } catch (err) {
    return spaceServerError(res);
  }
});

router.get("/auth/me", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, username, palladium_grams, is_pro FROM spacedoku_profiles WHERE id = $1`,
      [req.spaceUser.id]
    );
    if (!r.rowCount) {
      return res.status(401).json({ resStatus: false, resMessage: "Unauthorized", resErrorCode: 1 });
    }
    return res.status(200).json({ resStatus: true, user: spaceUserDto(r.rows[0]) });
  } catch (err) {
    return spaceServerError(res);
  }
});

// ══════════════════════════════════════════════════════════════════════════
//  PUZZLES
// ══════════════════════════════════════════════════════════════════════════

// GET /puzzle?difficulty=easy -> a random puzzle the player hasn't solved yet.
router.get("/puzzle", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
  const difficulty = String(req.query.difficulty || "");
  if (!SPACE_DIFFICULTIES.includes(difficulty)) {
    return res.status(400).json({ resStatus: false, resMessage: "Invalid difficulty", resErrorCode: 1 });
  }
  try {
    // Free players: the free puzzles of each level, then 1 a day (spacedoku_pro.js)
    if (!(await spaceProApi.isPro(req.spaceUser.id))) {
      const fp = await spaceProApi.freePuzzle(res, req.spaceUser.id, difficulty);
      if (!fp) return;
      await pool.query(
        `INSERT INTO spacedoku_puzzle_issues (user_id, puzzle_id, issued_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id, puzzle_id) DO UPDATE SET issued_at = NOW()`,
        [req.spaceUser.id, fp.id]
      );
      return res.status(200).json({ resStatus: true, puzzle: spacePuzzleDto(fp) });
    }
    let r = await pool.query(
      `SELECT p.id, p.difficulty, p.size, p.regions, p.solution
       FROM spacedoku_puzzles p
       WHERE p.difficulty = $1
         AND NOT EXISTS (SELECT 1 FROM spacedoku_solved_logs l WHERE l.user_id = $2 AND l.puzzle_id = p.id)
       ORDER BY random() LIMIT 1`,
      [difficulty, req.spaceUser.id]
    );
    if (!r.rowCount) {
      // Everything solved: any puzzle of this level
      r = await pool.query(
        `SELECT id, difficulty, size, regions, solution FROM spacedoku_puzzles
         WHERE difficulty = $1 ORDER BY random() LIMIT 1`,
        [difficulty]
      );
    }
    if (!r.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "No puzzles", resErrorCode: 2 });
    }
    const p = r.rows[0];
    await pool.query(
      `INSERT INTO spacedoku_puzzle_issues (user_id, puzzle_id, issued_at) VALUES ($1, $2, NOW())
       ON CONFLICT (user_id, puzzle_id) DO UPDATE SET issued_at = NOW()`,
      [req.spaceUser.id, p.id]
    );
    return res.status(200).json({ resStatus: true, puzzle: spacePuzzleDto(p) });
  } catch (err) {
    return spaceServerError(res);
  }
});

// POST /solve { puzzleId, seconds } -> keeps the best time; the first solve earns palladium.
router.post("/solve", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
  const me = req.spaceUser.id;
  const puzzleId = Number(req.body?.puzzleId);
  const seconds = Number(req.body?.seconds);
  const heartsLost = Math.min(3, Math.max(0, Number(req.body?.heartsLost) | 0));
  if (!Number.isInteger(puzzleId) || puzzleId <= 0 ||
      !Number.isInteger(seconds) || seconds < SPACE_MIN_SOLVE_SEC || seconds > SPACE_MAX_SOLVE_SEC) {
    return res.status(400).json({ resStatus: false, resMessage: "Invalid solve", resErrorCode: 1 });
  }
  const client = await pool.connect();
  try {
    const puz = await client.query(`SELECT difficulty FROM spacedoku_puzzles WHERE id = $1`, [puzzleId]);
    if (!puz.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Puzzle not found", resErrorCode: 2 });
    }
    const difficulty = puz.rows[0].difficulty;

    // Given out by the server, and the claimed time fits since then (+60 s slack)?
    const issue = await client.query(
      `SELECT EXTRACT(EPOCH FROM (NOW() - issued_at))::int AS since
       FROM spacedoku_puzzle_issues WHERE user_id = $1 AND puzzle_id = $2`,
      [me, puzzleId]
    );
    const issued = issue.rowCount > 0;
    if (issued && seconds > issue.rows[0].since + 60) {
      return res.status(400).json({ resStatus: false, resMessage: "Invalid solve", resErrorCode: 3 });
    }

    await client.query("BEGIN");
    const r = await client.query(
      `INSERT INTO spacedoku_solved_logs (user_id, puzzle_id, time_seconds)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, puzzle_id)
       DO UPDATE SET time_seconds = LEAST(spacedoku_solved_logs.time_seconds, EXCLUDED.time_seconds)
       RETURNING time_seconds, (xmax = 0) AS first`,
      [me, puzzleId, seconds]
    );
    const first = r.rows[0].first;
    const signal = issued ? await spaceSignalsApi.solved(client, me, Number(req.body?.signal) | 0) : 0;   // story (spacedoku_signals.js)
    let reward = 0;
    // Beat me link or Radio Tower game ("RT:<post id>"): paid in spacedoku_challenge.js
    const code = String(req.body?.challenge || "").toUpperCase();
    const challenge = code && issued
      ? await spaceChallengeApi.solve(client, me, puzzleId, seconds, difficulty, first, code, heartsLost) : null;
    if (challenge) {
      reward = challenge.reward;
    } else if (first && issued) {
      reward = Math.max(0, spaceSolveReward(difficulty, seconds) - spaceHeartPenalty(difficulty, heartsLost));
      if (reward > 0) {
        await client.query(`UPDATE spacedoku_profiles SET palladium_grams = palladium_grams + $2 WHERE id = $1`, [me, reward]);
        await client.query(
          `INSERT INTO spacedoku_palladium_ledger (user_id, amount, source, puzzle_id) VALUES ($1, $2, 'solve', $3)`,
          [me, reward, puzzleId]
        );
      }
      await client.query(
        `UPDATE spacedoku_solved_logs SET reward_claimed = TRUE WHERE user_id = $1 AND puzzle_id = $2`,
        [me, puzzleId]
      );
    }
    const bal = await client.query(`SELECT palladium_grams FROM spacedoku_profiles WHERE id = $1`, [me]);
    await client.query("COMMIT");
    if (issued) await spaceWeekAddPoints(me, reward); // joins the weekly group, even with 0 points
    const achievements = await spaceAchApi.award(me);   // new ones: "New achievement!" (spacedoku_achievements.js)

    return res.status(200).json({
      resStatus: true,
      first,
      best: r.rows[0].time_seconds,
      reward,
      palladium: bal.rows[0].palladium_grams,
      achievements,
      challengePlayed: !!challenge && !challenge.daily,
      daily: !!(challenge && challenge.daily),
      challengeWon: challenge ? challenge.won : false,
      prize: challenge ? challenge.prize : 0,
      signal
    });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (e) { /* not in a transaction */ }
    return spaceServerError(res);
  } finally {
    client.release();
  }
});

// GET /stats -> solved puzzles and best time per level (menu buttons)
router.get("/stats", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT p.difficulty,
              COUNT(*)::int AS puzzles,
              COUNT(l.puzzle_id)::int AS solved,
              COALESCE(MIN(l.time_seconds), 0)::int AS best
       FROM spacedoku_puzzles p
       LEFT JOIN spacedoku_solved_logs l ON l.puzzle_id = p.id AND l.user_id = $1
       GROUP BY p.difficulty`,
      [req.spaceUser.id]
    );
    const stats = SPACE_DIFFICULTIES.map(d => {
      const row = r.rows.find(x => x.difficulty === d);
      return { difficulty: d, solved: row ? row.solved : 0, puzzles: row ? row.puzzles : 0, bestSeconds: row ? row.best : 0 };
    });
    return res.status(200).json({ resStatus: true, stats });
  } catch (err) {
    return spaceServerError(res);
  }
});

// ══════════════════════════════════════════════════════════════════════════
//  WEEKLY RACE (same as Sudoku Town): groups of 38, Monday 00:00 Riga reset,
//  palladium prizes. Race points = palladium earned from solves this week.
// ══════════════════════════════════════════════════════════════════════════
function spaceWeekReward(rank) {
  if (rank === 1) return 7;
  if (rank === 2) return 6;
  if (rank === 3) return 5;
  if (rank === 4) return 4;
  if (rank <= 10) return 3;
  if (rank <= 20) return 2;
  if (rank <= 30) return 1;
  return 0;
}

// The first solve of the week puts the player in a group:
// Monday = first group with room or a new one; from Tuesday = the smallest group.
async function spaceWeekAddPoints(userId, points) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7301)");
    const wk = (await client.query(
      `SELECT to_char(${SPACE_WEEK_SQL}, 'YYYY-MM-DD') AS w,
              (NOW() AT TIME ZONE '${SPACE_TZ}') < (${SPACE_WEEK_SQL} + 1) AS monday`
    )).rows[0];
    const mem = await client.query(
      `SELECT group_id FROM spacedoku_week_members WHERE week_start = $1 AND user_id = $2`,
      [wk.w, userId]
    );
    if (!mem.rowCount) {
      const groups = await client.query(
        `SELECT g.id, COUNT(m.user_id)::int AS n
         FROM spacedoku_week_groups g
         LEFT JOIN spacedoku_week_members m ON m.group_id = g.id
         WHERE g.week_start = $1
         GROUP BY g.id ORDER BY g.id`,
        [wk.w]
      );
      let gid = null;
      if (wk.monday) {
        const open = groups.rows.find(g => g.n < SPACE_WEEK_GROUP);
        if (open) gid = open.id;
      } else if (groups.rowCount) {
        gid = groups.rows.reduce((a, b) => (b.n < a.n ? b : a)).id;
      }
      if (!gid) {
        gid = (await client.query(
          `INSERT INTO spacedoku_week_groups (week_start) VALUES ($1) RETURNING id`, [wk.w]
        )).rows[0].id;
      }
      await client.query(
        `INSERT INTO spacedoku_week_members (week_start, user_id, group_id, points) VALUES ($1, $2, $3, $4)`,
        [wk.w, userId, gid, points]
      );
    } else if (points > 0) {
      await client.query(
        `UPDATE spacedoku_week_members SET points = points + $3, reached_at = NOW()
         WHERE week_start = $1 AND user_id = $2`,
        [wk.w, userId, points]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (e2) { /* ignore */ }
    console.error("SpaceDoku week points error:", e.message);
  } finally {
    client.release();
  }
}

// Ends finished weeks: ranks every group, saves the results, adds the palladium.
async function spaceWeekFinish() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7302)");
    const groups = await client.query(
      `SELECT id, to_char(week_start, 'YYYY-MM-DD') AS w FROM spacedoku_week_groups
       WHERE finalized = FALSE AND week_start < ${SPACE_WEEK_SQL} ORDER BY id`
    );
    for (const g of groups.rows) {
      const m = await client.query(
        `SELECT user_id, points FROM spacedoku_week_members WHERE group_id = $1
         ORDER BY points DESC, reached_at ASC, user_id ASC`,
        [g.id]
      );
      let rank = 0;
      for (const r of m.rows) {
        rank++;
        const pd = r.points >= 1 ? spaceWeekReward(rank) : 0;
        const ins = await client.query(
          `INSERT INTO spacedoku_week_results (week_start, user_id, group_id, rank, group_size, points, palladium)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
          [g.w, r.user_id, g.id, rank, m.rowCount, r.points, pd]
        );
        if (ins.rowCount && pd > 0) {
          await client.query(`UPDATE spacedoku_profiles SET palladium_grams = palladium_grams + $2 WHERE id = $1`, [r.user_id, pd]);
          await client.query(
            `INSERT INTO spacedoku_palladium_ledger (user_id, amount, source) VALUES ($1, $2, 'race')`,
            [r.user_id, pd]
          );
        }
      }
      await client.query(`UPDATE spacedoku_week_groups SET finalized = TRUE WHERE id = $1`, [g.id]);
    }
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (e2) { /* ignore */ }
    console.error("SpaceDoku week finish error:", e.message);
  } finally {
    client.release();
  }
}
setTimeout(spaceWeekFinish, 100 * 1000);
setInterval(spaceWeekFinish, 10 * 60 * 1000);

function spaceEndsIn(sec) {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return d + " d " + h + " h";
  if (h > 0) return h + " h " + m + " m";
  return m + " m";
}

// Monday popup: last week's result, once.
router.get("/week/last", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `UPDATE spacedoku_week_results SET seen = TRUE
       WHERE user_id = $1 AND seen = FALSE
       RETURNING week_start, rank, group_size, points, palladium`,
      [req.spaceUser.id]
    );
    if (!r.rowCount) return res.status(200).json({ resStatus: true, has: false });
    const last = r.rows.reduce((a, b) => (b.week_start > a.week_start ? b : a));
    const bal = await pool.query(`SELECT palladium_grams FROM spacedoku_profiles WHERE id = $1`, [req.spaceUser.id]);
    return res.status(200).json({
      resStatus: true,
      has: true,
      rank: last.rank,
      groupSize: last.group_size,
      points: last.points,
      palladium: last.palladium,
      total: bal.rowCount ? bal.rows[0].palladium_grams : 0
    });
  } catch (err) {
    return spaceServerError(res);
  }
});

// GET /leaderboard -> your group of 38 this week: rank, photo, name, title, this week's palladium, prize
router.get("/leaderboard", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
  const me = req.spaceUser.id;
  const scope = req.query.scope === "friends" ? "friends" : "group";
  try {
    const wk = (await pool.query(
      `SELECT GREATEST(0, EXTRACT(EPOCH FROM
                (((${SPACE_WEEK_SQL} + 7)::timestamp AT TIME ZONE '${SPACE_TZ}') - NOW())))::int AS ends,
              (SELECT group_id FROM spacedoku_week_members
               WHERE week_start = ${SPACE_WEEK_SQL} AND user_id = $1) AS gid,
              (SELECT COUNT(*) FROM spacedoku_week_groups g
               WHERE g.week_start = ${SPACE_WEEK_SQL}
                 AND g.id <= (SELECT group_id FROM spacedoku_week_members
                              WHERE week_start = ${SPACE_WEEK_SQL} AND user_id = $1))::int AS gno`,
      [me]
    )).rows[0];

    let rows = [];
    if (scope === "friends") {
      rows = await spaceFriendBoard(me);   // spacedoku_friends_board.js
    } else if (wk.gid) {
      rows = (await pool.query(
        `SELECT m.user_id, m.points, u.username, u.avatar_path, u.is_pro, ${SPACE_EARNED_SQL("u.id")} AS earned,
                ROW_NUMBER() OVER (ORDER BY m.points DESC, m.reached_at ASC, m.user_id ASC)::int AS rnk
         FROM spacedoku_week_members m JOIN spacedoku_profiles u ON u.id = m.user_id
         WHERE m.group_id = $1 AND NOT u.deletion_requested
         ORDER BY rnk`,
        [wk.gid]
      )).rows;
    }
    const links = await spaceAvatarLinks(rows.map(x => x.avatar_path));
    const out = rows.map(x => {
      const t = spaceTitleInfo(x.earned);
      return {
        rank: x.rnk,
        userId: x.user_id,
        name: x.username,
        avatarUrl: links[x.avatar_path] || "",
        grams: x.points,
        prize: scope === "group" && x.points >= 1 ? spaceWeekReward(x.rnk) : 0,
        isMe: x.user_id === me,
        pro: x.is_pro === true,
        title: t.title,
        titleShort: t.titleShort
      };
    });
    return res.status(200).json({
      resStatus: true,
      scope,
      joined: !!wk.gid,
      groupSize: out.length,
      groupNo: wk.gno || 0,
      rows: out,
      endsIn: spaceEndsIn(wk.ends)
    });
  } catch (err) {
    return spaceServerError(res);
  }
});

// ══════════════════════════════════════════════════════════════════════════
//  PROFILE: photo, name, title, palladium, solved per level
// ══════════════════════════════════════════════════════════════════════════
async function spaceSendProfile(req, res, userId) {
  try {
    const u = await pool.query(
      `SELECT id, username, avatar_path, palladium_grams, is_pro, deletion_requested FROM spacedoku_profiles WHERE id = $1`,
      [userId]
    );
    if (!u.rowCount || (u.rows[0].deletion_requested && userId !== req.spaceUser.id)) {
      return res.status(404).json({ resStatus: false, resMessage: "Player not found", resErrorCode: 2 });
    }
    const p = u.rows[0];
    const st = await pool.query(
      `SELECT pz.difficulty,
              COUNT(*)::int AS puzzles,
              COUNT(l.puzzle_id)::int AS solved,
              COALESCE(MIN(l.time_seconds), 0)::int AS best,
              COALESCE(SUM(l.time_seconds), 0)::int AS total
       FROM spacedoku_puzzles pz
       LEFT JOIN spacedoku_solved_logs l ON l.puzzle_id = pz.id AND l.user_id = $1
       GROUP BY pz.difficulty`,
      [userId]
    );
    const stats = SPACE_DIFFICULTIES.map(d => {
      const row = st.rows.find(x => x.difficulty === d);
      return {
        difficulty: d,
        solved: row ? row.solved : 0,
        bestSeconds: row ? row.best : 0,
        totalSeconds: row ? row.total : 0,
        puzzles: row ? row.puzzles : 0
      };
    });
    const earned = (await pool.query(`SELECT ${SPACE_EARNED_SQL("$1")} AS n`, [p.id])).rows[0].n;
    const friends = await spaceFriendsApi.profileBits(req.spaceUser.id, p.id);   // spacedoku_friends.js
    if (p.id === req.spaceUser.id) await spaceAchApi.award(p.id);   // own profile: award anything already earned
    const ach = await spaceAchApi.profileList(p.id, req.spaceUser.id);
    return res.status(200).json({
      resStatus: true,
      profile: {
        id: p.id,
        name: p.username,
        avatarUrl: await spaceAvatarLink(p.avatar_path),
        isMe: p.id === req.spaceUser.id,
        palladium: p.palladium_grams,
        pro: p.is_pro === true,
        freeLeft: p.id === req.spaceUser.id ? await spaceProApi.freeLeft(p.id) : [],
        freeToday: p.id === req.spaceUser.id ? await spaceProApi.freeToday(p.id) : false,
        canBuyPalladium: p.id === req.spaceUser.id ? await spaceProApi.canBuyPalladium(p.id) : false,
        totalSolved: stats.reduce((a, s) => a + s.solved, 0),
        stats,
        earned,
        ...spaceTitleInfo(earned),
        ...friends,
        achievements: ach.list,
        achievementCount: ach.count,
        achievementTotal: ach.total
      }
    });
  } catch (err) {
    return spaceServerError(res);
  }
}

router.get("/profile", spaceRateLimit(30), spaceRequireAuth, (req, res) => spaceSendProfile(req, res, req.spaceUser.id));

router.get("/profile/:id", spaceRateLimit(60), spaceRequireAuth, (req, res) => {
  const id = spaceParseUuid(req.params.id);
  if (!id) return res.status(400).json({ resStatus: false, resMessage: "Invalid player", resErrorCode: 1 });
  return spaceSendProfile(req, res, id);
});

// Body: { name }. 3–20 letters/digits (space . _ - inside). Max 10 players per name.
router.post("/profile/name", spaceRateLimit(10), spaceRequireAuth, async (req, res) => {
  const name = spaceCleanName(req.body?.name);
  if (!SPACE_NAME_RE.test(name)) {
    return res.status(400).json({ resStatus: false, resMessage: "Use 3–20 letters or numbers", resErrorCode: 1 });
  }
  try {
    if (await spaceFriendsApi.editLocked(req.spaceUser.id)) {
      return res.status(403).json({ resStatus: false, resMessage: "Your name and photo are locked by an admin", resErrorCode: 20 });
    }
    const same = await pool.query(
      `SELECT COUNT(*)::int AS n FROM spacedoku_profiles WHERE lower(username) = lower($1) AND id <> $2`,
      [name, req.spaceUser.id]
    );
    if (same.rows[0].n >= SPACE_NAME_MAX_SAME) {
      return res.status(409).json({ resStatus: false, resMessage: "Too many players use this name. Try another one", resErrorCode: 2 });
    }
    await pool.query(`UPDATE spacedoku_profiles SET username = $1, name_changed = TRUE WHERE id = $2`, [name, req.spaceUser.id]);
    return res.status(200).json({ resStatus: true, resMessage: "Saved", name });
  } catch (err) {
    return spaceServerError(res);
  }
});

// Body: raw image bytes. Saved as a 512×512 JPEG, under 200 KB, no metadata.
router.post(
  "/profile/photo",
  spaceRateLimit(6),
  spaceRequireAuth,
  express.raw({ type: () => true, limit: "8mb" }),
  async (req, res) => {
    if (await spaceFriendsApi.editLocked(req.spaceUser.id)) {
      return res.status(403).json({ resStatus: false, resMessage: "Your name and photo are locked by an admin", resErrorCode: 20 });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) {
      return res.status(400).json({ resStatus: false, resMessage: "No photo", resErrorCode: 1 });
    }
    let jpg;
    try {
      let quality = 82;
      do {
        jpg = await sharp(req.body, { limitInputPixels: 50_000_000 })
          .rotate()
          .resize(SPACE_AVATAR_SIZE, SPACE_AVATAR_SIZE, { fit: "cover", position: "attention" })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
        quality -= 15;
      } while (jpg.length > SPACE_AVATAR_MAX_BYTES && quality > 30);
    } catch (err) {
      return res.status(400).json({ resStatus: false, resMessage: "This photo can't be read", resErrorCode: 2 });
    }
    if (jpg.length > SPACE_AVATAR_MAX_BYTES) {
      return res.status(400).json({ resStatus: false, resMessage: "Photo is too big", resErrorCode: 3 });
    }
    const filePath = `avatars/${req.spaceUser.id}_${Date.now()}.jpg`;
    try {
      const { error } = await supabase.storage
        .from(SPACE_AVATAR_BUCKET)
        .upload(filePath, jpg, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
      if (error) {
        return res.status(502).json({ resStatus: false, resMessage: "Upload failed, try again", resErrorCode: 4 });
      }
      const old = await pool.query(`SELECT avatar_path FROM spacedoku_profiles WHERE id = $1`, [req.spaceUser.id]);
      await pool.query(`UPDATE spacedoku_profiles SET avatar_path = $1 WHERE id = $2`, [filePath, req.spaceUser.id]);
      await spaceRemoveAvatar(old.rows[0]?.avatar_path);
      return res.status(200).json({ resStatus: true, resMessage: "Saved", avatarUrl: await spaceAvatarLink(filePath) });
    } catch (err) {
      return spaceServerError(res);
    }
  }
);

router.delete("/profile/photo", spaceRateLimit(6), spaceRequireAuth, async (req, res) => {
  try {
    const old = await pool.query(`SELECT avatar_path FROM spacedoku_profiles WHERE id = $1`, [req.spaceUser.id]);
    await pool.query(`UPDATE spacedoku_profiles SET avatar_path = NULL WHERE id = $1`, [req.spaceUser.id]);
    await spaceRemoveAvatar(old.rows[0]?.avatar_path);
    return res.status(200).json({ resStatus: true, resMessage: "Removed", avatarUrl: "" });
  } catch (err) {
    return spaceServerError(res);
  }
});

// PRO + shop (spacedoku_pro.js)
const spaceProApi = require("./spacedoku_pro")({ router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, SPACE_TZ });

// Friends + messages + report/block (spacedoku_friends.js → spacedoku_report.js)
const spaceFriendsApi = require("./spacedoku_friends")({
  router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, spaceAvatarLinks, spaceRemoveAvatar,
  spaceTitleInfo, spaceProApi, SPACE_EARNED_SQL, SPACE_TZ
});

// Beat me links + Radio Tower (spacedoku_challenge.js → spacedoku_radio.js)
const spaceChallengeApi = require("./spacedoku_challenge")({
  router, pool, spaceRateLimit, spaceRequireAuth, spaceAvatarLinks, spaceTitleInfo, spaceProApi,
  SPACE_EARNED_SQL, SPACE_TZ, SPACE_MIN_SOLVE_SEC, SPACE_MAX_SOLVE_SEC, SPACE_SOLVE_REWARD,
  spaceSolveReward, SPACE_SLOW_AFTER_SEC
});

// Invite links + support chat (spacedoku_invite.js, spacedoku_support.js)
require("./spacedoku_invite")({ router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, SPACE_TZ });
require("./spacedoku_support")({ router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, spaceAvatarLinks, SPACE_TZ });

// Achievements + congratulations (spacedoku_achievements.js)
const spaceAchApi = require("./spacedoku_achievements")({
  router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, spaceAvatarLinks, SPACE_TITLES, SPACE_DIFFICULTIES, SPACE_TZ
});

// Delete account + admin deletion requests (spacedoku_account.js)
require("./spacedoku_account")({
  router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, spaceAvatarLinks, spaceRemoveAvatar, SPACE_TZ
});

// Freeze: PRO pays 1 g to keep a game (spacedoku_freeze.js)
require("./spacedoku_freeze")({ router, pool, spaceRateLimit, spaceRequireAuth, spaceProApi });
const spaceSignalsApi = require("./spacedoku_signals")({ router, pool, spaceRateLimit, spaceRequireAuth, spaceProApi });

// Leaderboard Friends tab (spacedoku_friends_board.js)
const spaceFriendBoard = require("./spacedoku_friends_board")({ pool, SPACE_EARNED_SQL, SPACE_WEEK_SQL });

module.exports = router;
