// Texas: badges + congratulations
const express = require("express");
const { pool, supabase } = require("../../db");
const { TEXAS_ACHIEVEMENTS } = require("./achievements_list");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_LINK_SEC, TEXAS_TZ } = require("./config");
const { texasAppVersion, texasParseId } = require("./helpers");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

const TEXAS_ACH_BY_CODE = Object.fromEntries(TEXAS_ACHIEVEMENTS.map(a => [a.code, a]));
const TEXAS_ACH_ALL_VERSIONS = 1000000; // checks outside a lesson count every lesson

function texasAchDto(code, date) {
  const a = TEXAS_ACH_BY_CODE[code];
  return a ? { code: a.code, title: a.title, text: a.text, icon: a.icon, color: a.color, date: date || "" } : null;
}

// Saves every achievement the player now qualifies for, returns only the new ones.
// lesson = { perfect, lightning } after a lesson, null otherwise. Never throws.
async function texasAwardAchievements(userId, appVersion, lesson) {
  try {
    const r = await pool.query(
      `WITH qc AS (
         SELECT e.id, e.rule IS NOT NULL AS grammar,
                (SELECT COUNT(*) FROM texas_questions q WHERE q.exercise_id = e.id AND q.min_app_version <= $2) AS n
         FROM texas_exercises e WHERE e.is_active = TRUE AND e.min_app_version <= $2
       ), lg AS (
         SELECT created_at AT TIME ZONE '${TEXAS_TZ}' AS t, correct_count, question_count
         FROM texas_lesson_log WHERE user_id = $1
       ), me AS (
         SELECT avatar_path IS NOT NULL AS photo, custom_name IS NOT NULL AS named,
                COALESCE(palladium, 0) AS pd, COALESCE(is_full, FALSE) AS paid,
                GREATEST(streak_days, best_streak) AS streak
         FROM texas_users WHERE id = $1
       )
       SELECT
         (SELECT COUNT(*) FROM qc)::int AS total,
         (SELECT COUNT(*) FROM qc WHERE grammar)::int AS g_total,
         COUNT(s.exercise_id) FILTER (WHERE s.attempts > 0)::int AS done,
         COUNT(s.exercise_id) FILTER (WHERE s.attempts > 0 AND qc.grammar)::int AS g_done,
         COUNT(s.exercise_id) FILTER (WHERE s.attempts > 0 AND s.best_correct * 100 >= 90 * 10 * qc.n)::int AS crowns,
         (SELECT COALESCE(SUM(seconds), 0) FROM texas_lesson_log WHERE user_id = $1)::int AS secs,
         (SELECT streak FROM me)::int AS streak,
         (SELECT COUNT(*) FROM lg WHERE question_count > 0 AND correct_count >= question_count)::int AS perfects,
         (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM lg GROUP BY t::date) d)::int AS day_max,
         EXISTS (SELECT 1 FROM lg WHERE EXTRACT(HOUR FROM t) < 8) AS early,
         EXISTS (SELECT 1 FROM lg WHERE EXTRACT(HOUR FROM t) >= 23) AS night,
         (SELECT COUNT(*) FROM texas_scores WHERE user_id = $1 AND attempts >= 2)::int AS replays,
         (SELECT COUNT(*) FROM texas_friends
          WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1))::int AS friends,
         EXISTS (SELECT 1 FROM texas_messages WHERE sender_id = $1) AS messaged,
         EXISTS (SELECT 1 FROM texas_achievement_cheers WHERE user_id = $1) AS cheered,
         (SELECT photo FROM me) AS photo,
         (SELECT named FROM me) AS named,
         (SELECT pd FROM me)::int AS pd,
         (SELECT paid FROM me) AS paid,
         EXISTS (SELECT 1 FROM texas_week_results WHERE user_id = $1 AND rank <= 3 AND points >= 1) AS podium,
         EXISTS (SELECT 1 FROM texas_week_results WHERE user_id = $1 AND rank = 1 AND points >= 1) AS champion,
         (SELECT COUNT(*) FROM texas_week_results WHERE user_id = $1)::int AS races
       FROM qc LEFT JOIN texas_scores s ON s.exercise_id = qc.id AND s.user_id = $1`,
      [userId, appVersion]
    );
    const st = r.rows[0] || {};
    const earned = [];
    const add = (cond, code) => { if (cond) earned.push(code); };
    add(st.done >= 1, "lessons_1");
    add(st.done >= 5, "lessons_5");
    add(st.done >= 10, "lessons_10");
    add(st.done >= 25, "lessons_25");
    add(st.done >= 50, "lessons_50");
    add(st.done >= 75, "lessons_75");
    add(st.done >= 100, "lessons_100");
    add(st.crowns >= 1, "crown_1");
    add(st.crowns >= 5, "crown_5");
    add(st.crowns >= 10, "crown_10");
    add(st.crowns >= 25, "crown_25");
    add(st.crowns >= 50, "crown_50");
    add(st.crowns >= 100, "crown_100");
    add((lesson && lesson.perfect) || st.perfects >= 1, "perfect_1");
    add(st.perfects >= 5, "perfect_5");
    add(st.perfects >= 25, "perfect_25");
    add(lesson && lesson.lightning, "lightning_1");
    add(st.streak >= 3, "streak_3");
    add(st.streak >= 7, "streak_7");
    add(st.streak >= 14, "streak_14");
    add(st.streak >= 30, "streak_30");
    add(st.streak >= 60, "streak_60");
    add(st.streak >= 100, "streak_100");
    add(st.secs >= 60 * 60, "time_60");
    add(st.secs >= 300 * 60, "time_300");
    add(st.secs >= 600 * 60, "time_600");
    add(st.secs >= 1500 * 60, "time_1500");
    add(st.day_max >= 5, "day_5");
    add(st.day_max >= 10, "day_10");
    add(st.early, "early_bird");
    add(st.night, "night_owl");
    add(st.replays >= 1, "replay_1");
    add(st.replays >= 10, "replay_10");
    add(st.g_done >= 1, "grammar_1");
    add(st.g_total > 0 && st.g_done >= st.g_total, "grammar_all");
    add(st.friends >= 1, "friend_1");
    add(st.friends >= 5, "friend_5");
    add(st.friends >= 10, "friend_10");
    add(st.messaged, "message_1");
    add(st.cheered, "cheer_1");
    add(st.photo, "photo_1");
    add(st.named, "name_1");
    add(st.pd >= 1, "pd_1");
    add(st.pd >= 10, "pd_10");
    add(st.pd >= 50, "pd_50");
    add(st.pd >= 100, "pd_100");
    add(st.podium, "podium_1");
    add(st.champion, "champion_1");
    add(st.races >= 4, "racer_4");
    add(st.total > 0 && st.done >= st.total, "lessons_all");
    add(st.paid, "supporter");
    if (!earned.length) return [];

    const ins = await pool.query(
      `INSERT INTO texas_achievements (user_id, code)
       SELECT $1, unnest($2::text[])
       ON CONFLICT (user_id, code) DO NOTHING
       RETURNING code`,
      [userId, earned]
    );
    const fresh = new Set(ins.rows.map(x => x.code));
    // Keep the list order (easy ones first) for the result screen.
    return earned.filter(c => fresh.has(c)).map(c => texasAchDto(c, "")).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// After a friend / message / cheer / photo / name / purchase / weekly reset: check right away, in the background.
function texasAchCheck(userId, appVersion) {
  texasAwardAchievements(userId, appVersion || TEXAS_ACH_ALL_VERSIONS, null).catch(() => {});
}

// Who congratulated this achievement (owner only), newest first.
function texasAgo(date) {
  const texasAgMin = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 60000));
  if (texasAgMin < 1) return "az önce";
  if (texasAgMin < 60) return texasAgMin + " dk önce";
  const texasAgH = Math.floor(texasAgMin / 60);
  if (texasAgH < 24) return texasAgH + " sa önce";
  const texasAgD = Math.floor(texasAgH / 24);
  if (texasAgD === 1) return "dün";
  return texasAgD + " gün önce";
}

router.get("/achievements/:id/cheers", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasCwId = texasParseId(req.params.id);
  if (!texasCwId) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz başarı", resErrorCode: 1 });
  }
  try {
    const texasCwOwner = await pool.query(`SELECT user_id FROM texas_achievements WHERE id = $1`, [texasCwId]);
    if (!texasCwOwner.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Başarı bulunamadı", resErrorCode: 2 });
    }
    if (Number(texasCwOwner.rows[0].user_id) !== Number(req.texasUser.id)) {
      return res.status(403).json({ resStatus: false, resMessage: "Sadece kendi başarıların için", resErrorCode: 3 });
    }
    const texasCwRows = await pool.query(
      `SELECT u.id, COALESCE(u.custom_name, u.display_name) AS name, u.avatar_path, c.created_at
       FROM texas_achievement_cheers c
       JOIN texas_users u ON u.id = c.user_id
       WHERE c.achievement_id = $1
       ORDER BY c.created_at DESC
       LIMIT 100`,
      [texasCwId]
    );
    const texasCwPaths = texasCwRows.rows.map(r => r.avatar_path).filter(Boolean);
    const texasCwLinks = {};
    if (texasCwPaths.length) {
      try {
        const { data } = await supabase.storage
          .from(TEXAS_AVATAR_BUCKET)
          .createSignedUrls(texasCwPaths, TEXAS_AVATAR_LINK_SEC);
        for (const l of data || []) if (l && l.path && l.signedUrl) texasCwLinks[l.path] = l.signedUrl;
      } catch (e) { /* no photos: the app shows first letters */ }
    }
    return res.status(200).json({
      resStatus: true,
      people: texasCwRows.rows.map(r => ({
        userId: Number(r.id),
        name: r.name,
        avatarUrl: texasCwLinks[r.avatar_path] || "",
        ago: texasAgo(r.created_at)
      }))
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Congratulate another player's achievement; calling it again takes it back.
router.post("/achievements/:id/cheer", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasChId = texasParseId(req.params.id);
  if (!texasChId) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz başarı", resErrorCode: 1 });
  }
  try {
    const texasChRow = await pool.query(`SELECT user_id FROM texas_achievements WHERE id = $1`, [texasChId]);
    if (!texasChRow.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Başarı bulunamadı", resErrorCode: 2 });
    }
    if (Number(texasChRow.rows[0].user_id) === Number(req.texasUser.id)) {
      return res.status(400).json({ resStatus: false, resMessage: "Kendini tebrik edemezsin", resErrorCode: 3 });
    }
    const texasChDel = await pool.query(
      `DELETE FROM texas_achievement_cheers WHERE achievement_id = $1 AND user_id = $2`,
      [texasChId, req.texasUser.id]
    );
    if (!texasChDel.rowCount) {
      await pool.query(
        `INSERT INTO texas_achievement_cheers (achievement_id, user_id) VALUES ($1, $2)
         ON CONFLICT (achievement_id, user_id) DO NOTHING`,
        [texasChId, req.texasUser.id]
      );
      texasAchCheck(req.texasUser.id, texasAppVersion(req));
    }
    const texasChCount = await pool.query(
      `SELECT COUNT(*)::int AS n FROM texas_achievement_cheers WHERE achievement_id = $1`,
      [texasChId]
    );
    return res.status(200).json({
      resStatus: true,
      cheered: texasChDel.rowCount === 0,
      cheers: texasChCount.rows[0].n
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router, texasAchDto, texasAwardAchievements, texasAchCheck };
