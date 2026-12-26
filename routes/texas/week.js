// Texas: weekly race + leaderboard
const express = require("express");
const { pool, supabase } = require("../../db");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_LINK_SEC, TEXAS_TZ } = require("./config");
const { texasAchCheck } = require("./achievements");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  WEEKLY RACE: groups of 38, Monday 00:00 Istanbul reset, palladium rewards
const TEXAS_WEEK_GROUP = 38;        // Monday: groups fill up to 38, then a new group opens
const TEXAS_REPLAY_SHARE = 0.3;     // replaying a finished lesson gives 30% of its points
const TEXAS_WEEK_SQL = `date_trunc('week', NOW() AT TIME ZONE '${TEXAS_TZ}')::date`; // this Monday

// Palladium (grams) for a place in the group. Needs at least 1 point.
function texasWeekReward(rank) {
  if (rank === 1) return 7;
  if (rank === 2) return 6;
  if (rank === 3) return 5;
  if (rank === 4) return 4;
  if (rank <= 10) return 3;
  if (rank <= 20) return 2;
  if (rank <= 30) return 1;
  return 0;
}

// Adds race points. The first lesson of the week puts the player in a group:
// Monday = first group with room (< 38) or a new one; from Tuesday = the smallest group.
async function texasWeekAddPoints(userId, points) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7201)"); // one join at a time
    const wk = (await client.query(
      `SELECT to_char(${TEXAS_WEEK_SQL}, 'YYYY-MM-DD') AS w,
              (NOW() AT TIME ZONE '${TEXAS_TZ}') < (${TEXAS_WEEK_SQL} + 1) AS monday`
    )).rows[0];
    const mem = await client.query(
      `SELECT group_id FROM texas_week_members WHERE week_start = $1 AND user_id = $2`,
      [wk.w, userId]
    );
    if (!mem.rowCount) {
      const groups = await client.query(
        `SELECT g.id, COUNT(m.user_id)::int AS n
         FROM texas_week_groups g
         LEFT JOIN texas_week_members m ON m.group_id = g.id
         WHERE g.week_start = $1
         GROUP BY g.id ORDER BY g.id`,
        [wk.w]
      );
      let gid = null;
      if (wk.monday) {
        const open = groups.rows.find(g => g.n < TEXAS_WEEK_GROUP);
        if (open) gid = open.id;
      } else if (groups.rowCount) {
        gid = groups.rows.reduce((a, b) => (b.n < a.n ? b : a)).id;
      }
      if (!gid) {
        gid = (await client.query(
          `INSERT INTO texas_week_groups (week_start) VALUES ($1) RETURNING id`, [wk.w]
        )).rows[0].id;
      }
      await client.query(
        `INSERT INTO texas_week_members (week_start, user_id, group_id, points) VALUES ($1, $2, $3, $4)`,
        [wk.w, userId, gid, points]
      );
    } else if (points > 0) {
      await client.query(
        `UPDATE texas_week_members SET points = points + $3, reached_at = NOW()
         WHERE week_start = $1 AND user_id = $2`,
        [wk.w, userId, points]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (e2) { /* ignore */ }
    console.error("Texas week points error:", e.message);
  } finally {
    client.release();
  }
}

// Ends finished weeks: ranks every group, saves the results, adds the palladium.
async function texasWeekFinish() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7202)");
    const texasWkDone = []; // players whose result was just saved (palladium / race achievements)
    const groups = await client.query(
      `SELECT id, to_char(week_start, 'YYYY-MM-DD') AS w FROM texas_week_groups
       WHERE finalized = FALSE AND week_start < ${TEXAS_WEEK_SQL} ORDER BY id`
    );
    for (const g of groups.rows) {
      const m = await client.query(
        `SELECT user_id, points FROM texas_week_members WHERE group_id = $1
         ORDER BY points DESC, reached_at ASC, user_id ASC`,
        [g.id]
      );
      let rank = 0;
      for (const r of m.rows) {
        rank++;
        const pd = r.points >= 1 ? texasWeekReward(rank) : 0;
        const ins = await client.query(
          `INSERT INTO texas_week_results (week_start, user_id, group_id, rank, group_size, points, palladium)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
          [g.w, r.user_id, g.id, rank, m.rowCount, r.points, pd]
        );
        if (ins.rowCount) texasWkDone.push(r.user_id);
        if (ins.rowCount && pd > 0) {
          await client.query(`UPDATE texas_users SET palladium = palladium + $2 WHERE id = $1`, [r.user_id, pd]);
        }
      }
      await client.query(`UPDATE texas_week_groups SET finalized = TRUE WHERE id = $1`, [g.id]);
    }
    await client.query("COMMIT");
    for (const uid of texasWkDone) texasAchCheck(uid);
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (e2) { /* ignore */ }
    console.error("Texas week finish error:", e.message);
  } finally {
    client.release();
  }
}
setTimeout(texasWeekFinish, 90 * 1000);
setInterval(texasWeekFinish, 10 * 60 * 1000);

// Your place in this week's group (0 = not playing this week yet).
async function texasWeekRank(userId) {
  const r = await pool.query(
    `WITH me AS (
       SELECT group_id FROM texas_week_members WHERE week_start = ${TEXAS_WEEK_SQL} AND user_id = $1
     ), ranked AS (
       SELECT m.user_id, ROW_NUMBER() OVER (ORDER BY m.points DESC, m.reached_at ASC, m.user_id ASC)::int AS rnk
       FROM texas_week_members m JOIN me ON m.group_id = me.group_id
     )
     SELECT rnk FROM ranked WHERE user_id = $1`,
    [userId]
  );
  return r.rowCount ? r.rows[0].rnk : 0;
}

// Monday popup: last week's result, once (marked as seen when sent).
router.get("/week/last", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `UPDATE texas_week_results SET seen = TRUE
       WHERE user_id = $1 AND seen = FALSE
       RETURNING week_start, rank, group_size, points, palladium`,
      [req.texasUser.id]
    );
    if (!r.rowCount) return res.status(200).json({ resStatus: true, has: false });
    const last = r.rows.reduce((a, b) => (b.week_start > a.week_start ? b : a));
    const tot = await pool.query(`SELECT palladium FROM texas_users WHERE id = $1`, [req.texasUser.id]);
    return res.status(200).json({
      resStatus: true,
      has: true,
      rank: last.rank,
      groupSize: last.group_size,
      points: last.points,
      palladium: last.palladium,
      total: tot.rowCount ? tot.rows[0].palladium : 0
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

//  LEADERBOARD
// Weekly leaderboard: your group this week, with the palladium each place would win now.
router.get("/leaderboard", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  const texasLbMeId = req.texasUser.id;
  try {
    const texasLbWeek = (await pool.query(
      `SELECT GREATEST(0, EXTRACT(EPOCH FROM
                (((${TEXAS_WEEK_SQL} + 7)::timestamp AT TIME ZONE '${TEXAS_TZ}') - NOW())))::int AS ends,
              (SELECT group_id FROM texas_week_members
               WHERE week_start = ${TEXAS_WEEK_SQL} AND user_id = $1) AS gid`,
      [texasLbMeId]
    )).rows[0];

    if (!texasLbWeek.gid) {
      return res.status(200).json({
        resStatus: true, entries: [], me: { rank: 0, total: 0, palladium: 0 },
        endsInSec: texasLbWeek.ends, groupSize: 0
      });
    }

    const texasLbRows = await pool.query(
      `SELECT m.user_id AS id, COALESCE(u.custom_name, u.display_name) AS display_name, u.avatar_path,
              m.points AS total,
              ROW_NUMBER() OVER (ORDER BY m.points DESC, m.reached_at ASC, m.user_id ASC)::int AS rnk
       FROM texas_week_members m
       JOIN texas_users u ON u.id = m.user_id
       WHERE m.group_id = $1
       ORDER BY rnk`,
      [texasLbWeek.gid]
    );

    // Signed links for the photos on this page (one call for all of them).
    const texasLbPaths = texasLbRows.rows.map(r => r.avatar_path).filter(Boolean);
    const texasLbLinks = {};
    if (texasLbPaths.length) {
      try {
        const { data } = await supabase.storage
          .from(TEXAS_AVATAR_BUCKET)
          .createSignedUrls(texasLbPaths, TEXAS_AVATAR_LINK_SEC);
        for (const l of data || []) if (l && l.path && l.signedUrl) texasLbLinks[l.path] = l.signedUrl;
      } catch (e) { /* no photos: the app shows first letters */ }
    }

    const texasLbEntries = [];
    let texasLbMe = { rank: 0, total: 0, palladium: 0 };
    for (const r of texasLbRows.rows) {
      const pd = r.total >= 1 ? texasWeekReward(r.rnk) : 0;
      const isMe = Number(r.id) === Number(texasLbMeId);
      if (isMe) texasLbMe = { rank: r.rnk, total: r.total, palladium: pd };
      texasLbEntries.push({
        rank: r.rnk,
        userId: Number(r.id),
        displayName: r.display_name,
        avatarUrl: texasLbLinks[r.avatar_path] || "",
        total: r.total,
        palladium: pd,
        isMe
      });
    }

    return res.status(200).json({
      resStatus: true, entries: texasLbEntries, me: texasLbMe,
      endsInSec: texasLbWeek.ends, groupSize: texasLbRows.rowCount
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router, TEXAS_REPLAY_SHARE, texasWeekAddPoints, texasWeekRank };
