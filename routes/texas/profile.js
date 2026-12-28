// Texas: profile, name, photo
const express = require("express");
const sharp = require("sharp");
const { pool, supabase } = require("../../db");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_MAX_BYTES, TEXAS_AVATAR_SIZE, TEXAS_TZ } = require("./config");
const { texasAchCheck, texasAchDto } = require("./achievements");
const { texasBlockedList, texasBlockState } = require("./blocks");
const {
  texasAppVersion, texasAvatarLink, texasDaySql, texasLongDateSql, texasParseId
} = require("./helpers");
const { texasFriendLists, texasFriendState } = require("./friends");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

const TEXAS_NAME_MAX_SAME = 10; // max players sharing one name
const TEXAS_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,18}[\p{L}\p{N}.]$/u; // 3–20 chars

function texasCleanName(raw) {
  return String(raw || "").normalize("NFC").replace(/\s+/g, " ").trim();
}

// Locked by an admin after a report: name and photo can't be changed
async function texasEditLocked(userId) {
  const r = await pool.query(`SELECT edit_locked FROM texas_users WHERE id = $1`, [userId]);
  return r.rowCount > 0 && r.rows[0].edit_locked === true;
}

function texasPeriod(row, prefix) {
  return {
    minutes: Math.round((row[prefix + "_sec"] || 0) / 60),
    lessons: row[prefix + "_lessons"] || 0,
    points: row[prefix + "_points"] || 0
  };
}

// Profile of any player (own or from the leaderboard).
async function texasSendProfile(req, res, texasPrUid) {
  const texasPrVer = texasAppVersion(req);
  try {
    const texasPrUser = await pool.query(
      `SELECT id, COALESCE(custom_name, display_name) AS name, avatar_path, streak_days, best_streak, palladium, is_admin,
              (streak_last_date >= (NOW() AT TIME ZONE '${TEXAS_TZ}')::date - 1) AS streak_alive
       FROM texas_users WHERE id = $1`,
      [texasPrUid]
    );
    if (!texasPrUser.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Oyuncu bulunamadı", resErrorCode: 1 });
    }
    const u = texasPrUser.rows[0];

    // Lessons per level (same filter as /levels) + crowns (90%+ without bonuses).
    const texasPrLevels = await pool.query(
      `SELECT l.id, l.code, l.title, l.sort_order,
              COUNT(e.id)::int AS total,
              COUNT(e.id) FILTER (WHERE COALESCE(s.attempts, 0) > 0)::int AS done,
              COUNT(e.id) FILTER (WHERE COALESCE(s.attempts, 0) > 0
                AND s.best_correct * 100 >= 90 * 10 * (SELECT COUNT(*) FROM texas_questions q
                                                     WHERE q.exercise_id = e.id AND q.min_app_version <= $2))::int AS crowns
       FROM texas_levels l
       JOIN texas_exercises e ON e.level_id = l.id AND e.is_active = TRUE AND e.min_app_version <= $2
       LEFT JOIN texas_scores s ON s.exercise_id = e.id AND s.user_id = $1
       GROUP BY l.id
       ORDER BY l.sort_order`,
      [texasPrUid, texasPrVer]
    );
    const texasPrLvRows = texasPrLevels.rows;
    const texasPrLevel =
      texasPrLvRows.find(l => l.done < l.total) || texasPrLvRows[texasPrLvRows.length - 1] || null;
    const texasPrCrowns = texasPrLvRows.reduce((n, l) => n + l.crowns, 0);

    // Time / lessons / points: today, this week (Mon–Sun), this month, all time. Istanbul days.
    const texasPrStats = await pool.query(
      `WITH t AS (SELECT (NOW() AT TIME ZONE '${TEXAS_TZ}')::date AS today),
       x AS (
         SELECT seconds, points, correct_count, question_count,
                (created_at AT TIME ZONE '${TEXAS_TZ}')::date AS d
         FROM texas_lesson_log WHERE user_id = $1
       )
       SELECT
         COALESCE(SUM(seconds) FILTER (WHERE d = t.today), 0)::int AS today_sec,
         COUNT(*) FILTER (WHERE d = t.today)::int AS today_lessons,
         COALESCE(SUM(points) FILTER (WHERE d = t.today), 0)::int AS today_points,
         COALESCE(SUM(seconds) FILTER (WHERE d >= date_trunc('week', t.today)::date), 0)::int AS week_sec,
         COUNT(*) FILTER (WHERE d >= date_trunc('week', t.today)::date)::int AS week_lessons,
         COALESCE(SUM(points) FILTER (WHERE d >= date_trunc('week', t.today)::date), 0)::int AS week_points,
         COALESCE(SUM(seconds) FILTER (WHERE d >= date_trunc('month', t.today)::date), 0)::int AS month_sec,
         COUNT(*) FILTER (WHERE d >= date_trunc('month', t.today)::date)::int AS month_lessons,
         COALESCE(SUM(points) FILTER (WHERE d >= date_trunc('month', t.today)::date), 0)::int AS month_points,
         COALESCE(SUM(seconds), 0)::int AS all_sec,
         COALESCE(SUM(correct_count), 0)::int AS all_correct,
         COALESCE(SUM(question_count), 0)::int AS all_questions,
         (t.today - date_trunc('week', t.today)::date)::int AS today_index
       FROM t LEFT JOIN x ON TRUE
       GROUP BY t.today`,
      [texasPrUid]
    );
    const st = texasPrStats.rows[0] || {};

    const texasPrWeek = await pool.query(
      `WITH t AS (SELECT date_trunc('week', (NOW() AT TIME ZONE '${TEXAS_TZ}')::date)::date AS mon)
       SELECT g.d::date AS d, COALESCE(SUM(l.seconds), 0)::int AS sec
       FROM t, generate_series(t.mon, t.mon + 6, INTERVAL '1 day') AS g(d)
       LEFT JOIN texas_lesson_log l
         ON l.user_id = $1 AND (l.created_at AT TIME ZONE '${TEXAS_TZ}')::date = g.d::date
       GROUP BY g.d ORDER BY g.d`,
      [texasPrUid]
    );

    const texasPrRank = await pool.query(
      `WITH totals AS (SELECT user_id, SUM(best_score)::int AS total FROM texas_scores GROUP BY user_id),
       ranked AS (SELECT user_id, total, RANK() OVER (ORDER BY total DESC)::int AS rnk FROM totals)
       SELECT total, rnk FROM ranked WHERE user_id = $1`,
      [texasPrUid]
    );
    const rk = texasPrRank.rows[0] || { total: 0, rnk: 0 };

    const texasPrAch = await pool.query(
      `SELECT a.id, a.code, ${texasDaySql("(a.earned_at AT TIME ZONE '" + TEXAS_TZ + "')")} AS d,
              (SELECT COUNT(*) FROM texas_achievement_cheers c WHERE c.achievement_id = a.id)::int AS cheers,
              EXISTS (SELECT 1 FROM texas_achievement_cheers c
                      WHERE c.achievement_id = a.id AND c.user_id = $2) AS cheered
       FROM texas_achievements a WHERE a.user_id = $1
       ORDER BY a.earned_at DESC, a.id DESC LIMIT 7`,
      [texasPrUid, req.texasUser.id]
    );

    // Last lesson played + its place on the home path (same order as /levels: level, then lesson).
    const texasPrLast = await pool.query(
      `WITH path AS (
         SELECT e.id, e.title,
                (ROW_NUMBER() OVER (ORDER BY l.sort_order, e.sort_order, e.id) - 1)::int AS pos
         FROM texas_exercises e
         JOIN texas_levels l ON l.id = e.level_id
         WHERE e.is_active = TRUE AND e.min_app_version <= $2
       )
       SELECT p.title, p.pos, g.correct_count, g.question_count,
              ${texasLongDateSql("(g.created_at AT TIME ZONE '" + TEXAS_TZ + "')")} AS d
       FROM texas_lesson_log g
       JOIN path p ON p.id = g.exercise_id
       WHERE g.user_id = $1
       ORDER BY g.created_at DESC, g.id DESC
       LIMIT 1`,
      [texasPrUid, texasPrVer]
    );
    const lastL = texasPrLast.rows[0] || null;

    const texasPrFriendState = await texasFriendState(req.texasUser.id, u.id);
    const texasPrLists = texasPrFriendState === "me" ? await texasFriendLists(u.id) : { friends: [], requests: [], declined: [] };
    const texasPrIsMe = texasPrFriendState === "me";
    const texasPrBlocked = texasPrIsMe ? await texasBlockedList(u.id) : [];
    const texasPrIBlocked = !texasPrIsMe && (await texasBlockState(req.texasUser.id, u.id)) === "me";
    // Admins: how many reported players are waiting
    const texasPrReports = texasPrIsMe && u.is_admin
      ? (await pool.query(
          `SELECT COUNT(DISTINCT reported_id)::int AS n FROM texas_player_reports WHERE status = 'new'`)).rows[0].n
      : 0;
    // Unread messages from this friend (dot on the message button)
    const texasPrUnread = texasPrFriendState === "friends"
      ? (await pool.query(
          `SELECT COUNT(*)::int AS n FROM texas_messages WHERE sender_id = $1 AND receiver_id = $2 AND read_at IS NULL`,
          [u.id, req.texasUser.id])).rows[0].n
      : 0;

    const texasPrStreak = u.streak_alive ? u.streak_days : 0;
    return res.status(200).json({
      resStatus: true,
      profile: {
        id: u.id,
        name: u.name,
        avatarUrl: await texasAvatarLink(u.avatar_path),
        isMe: u.id === req.texasUser.id,
        levelCode: texasPrLevel ? texasPrLevel.code : "",
        levelTitle: texasPrLevel ? texasPrLevel.title : "",
        lessonsDone: texasPrLevel ? texasPrLevel.done : 0,
        lessonsTotal: texasPrLevel ? texasPrLevel.total : 0,
        today: texasPeriod(st, "today"),
        week: texasPeriod(st, "week"),
        month: texasPeriod(st, "month"),
        weekMinutes: texasPrWeek.rows.map(r => Math.round(r.sec / 60)),
        todayIndex: st.today_index || 0,
        crowns: texasPrCrowns,
        accuracy: st.all_questions > 0 ? Math.round((100 * st.all_correct) / st.all_questions) : 0,
        streak: texasPrStreak,
        bestStreak: Math.max(u.best_streak || 0, texasPrStreak),
        totalMinutes: Math.round((st.all_sec || 0) / 60),
        totalPoints: rk.total || 0,
        rank: rk.rnk || 0,
        palladium: u.palladium || 0,
        achievements: texasPrAch.rows
          .map(a => {
            const dto = texasAchDto(a.code, a.d);
            return dto ? { ...dto, id: Number(a.id), cheers: a.cheers, cheered: a.cheered } : null;
          })
          .filter(Boolean),
        lastTitle: lastL ? lastL.title : "",
        lastPos: lastL ? lastL.pos : -1,
        lastDate: lastL ? lastL.d : "",
        lastPct: lastL && lastL.question_count > 0
          ? Math.round((100 * lastL.correct_count) / lastL.question_count) : -1,
        unread: texasPrUnread,
        friendState: texasPrFriendState,
        friends: texasPrLists.friends,
        requests: texasPrLists.requests,
        declined: texasPrLists.declined,
        blocked: texasPrBlocked,
        iBlocked: texasPrIBlocked,
        isAdmin: texasPrIsMe && u.is_admin === true,
        reports: texasPrReports
      }
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
}

router.get("/profile", texasRateLimit(30), texasRequireAuth, (req, res) =>
  texasSendProfile(req, res, req.texasUser.id));

router.get("/profile/:id", texasRateLimit(60), texasRequireAuth, (req, res) => {
  const texasPuId = texasParseId(req.params.id);
  if (!texasPuId) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz oyuncu", resErrorCode: 1 });
  }
  return texasSendProfile(req, res, texasPuId);
});

// Body: { name }. 3–20 letters/digits (space . _ - inside). Max 10 players per name.
router.post("/profile/name", texasRateLimit(10), texasRequireAuth, async (req, res) => {
  const texasNmName = texasCleanName(req.body?.name);
  if (!TEXAS_NAME_RE.test(texasNmName)) {
    return res.status(400).json({
      resStatus: false,
      resMessage: "3–20 harf veya rakam kullan",
      resErrorCode: 1
    });
  }
  try {
    if (await texasEditLocked(req.texasUser.id)) {
      return res.status(403).json({ resStatus: false, resMessage: "İsmin ve fotoğrafın kilitli", resErrorCode: 20 });
    }
    const texasNmCount = await pool.query(
      `SELECT COUNT(*)::int AS n FROM texas_users
       WHERE lower(COALESCE(custom_name, display_name)) = lower($1) AND id <> $2`,
      [texasNmName, req.texasUser.id]
    );
    if (texasNmCount.rows[0].n >= TEXAS_NAME_MAX_SAME) {
      return res.status(409).json({
        resStatus: false,
        resMessage: "Bu ismi çok fazla oyuncu kullanıyor. Başka bir isim dene",
        resErrorCode: 2
      });
    }
    await pool.query(`UPDATE texas_users SET custom_name = $1 WHERE id = $2`, [texasNmName, req.texasUser.id]);
    texasAchCheck(req.texasUser.id, texasAppVersion(req));
    return res.status(200).json({ resStatus: true, resMessage: "Kaydedildi", name: texasNmName });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Body: raw image bytes (jpg/png/webp/heic). Saved as a 256×256 JPEG, well under 200 KB, no metadata.
router.post("/profile/photo", texasRateLimit(6), texasRequireAuth, express.raw({ type: () => true, limit: "8mb" }),
  async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 100) {
      return res.status(400).json({ resStatus: false, resMessage: "Fotoğraf yok", resErrorCode: 1 });
    }
    let texasPhJpg;
    try {
      if (await texasEditLocked(req.texasUser.id)) {
        return res.status(403).json({ resStatus: false, resMessage: "İsmin ve fotoğrafın kilitli", resErrorCode: 20 });
      }
      let texasPhQuality = 82;
      do {
        texasPhJpg = await sharp(req.body, { limitInputPixels: 50_000_000 })
          .rotate()
          .resize(TEXAS_AVATAR_SIZE, TEXAS_AVATAR_SIZE, { fit: "cover", position: "attention" })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality: texasPhQuality, mozjpeg: true })
          .toBuffer();
        texasPhQuality -= 15;
      } while (texasPhJpg.length > TEXAS_AVATAR_MAX_BYTES && texasPhQuality > 30);
    } catch (err) {
      return res.status(400).json({ resStatus: false, resMessage: "Bu fotoğraf okunamıyor", resErrorCode: 2 });
    }
    if (texasPhJpg.length > TEXAS_AVATAR_MAX_BYTES) {
      return res.status(400).json({ resStatus: false, resMessage: "Fotoğraf çok büyük", resErrorCode: 3 });
    }

    const texasPhPath = `avatars/${req.texasUser.id}_${Date.now()}.jpg`;
    try {
      const { error: texasPhUpErr } = await supabase.storage
        .from(TEXAS_AVATAR_BUCKET)
        .upload(texasPhPath, texasPhJpg, { contentType: "image/jpeg", cacheControl: "31536000", upsert: false });
      if (texasPhUpErr) {
        return res.status(502).json({ resStatus: false, resMessage: "Yüklenemedi, tekrar dene", resErrorCode: 4 });
      }
      const texasPhOld = await pool.query(`SELECT avatar_path FROM texas_users WHERE id = $1`, [req.texasUser.id]);
      await pool.query(`UPDATE texas_users SET avatar_path = $1 WHERE id = $2`, [texasPhPath, req.texasUser.id]);
      texasAchCheck(req.texasUser.id, texasAppVersion(req));
      await texasRemoveAvatar(texasPhOld.rows[0]?.avatar_path);
      const texasPhUrl = await texasAvatarLink(texasPhPath);

      return res.status(200).json({ resStatus: true, resMessage: "Kaydedildi", avatarUrl: texasPhUrl });
    } catch (err) {
      return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
    }
  }
);

router.delete("/profile/photo", texasRateLimit(6), texasRequireAuth, async (req, res) => {
  try {
    const texasPdOld = await pool.query(`SELECT avatar_path FROM texas_users WHERE id = $1`, [req.texasUser.id]);
    await pool.query(`UPDATE texas_users SET avatar_path = NULL WHERE id = $1`, [req.texasUser.id]);
    await texasRemoveAvatar(texasPdOld.rows[0]?.avatar_path);
    return res.status(200).json({ resStatus: true, resMessage: "Silindi", avatarUrl: "" });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Deletes an old avatar file from storage. Failures are ignored (the DB no longer points to it).
async function texasRemoveAvatar(filePath) {
  if (!filePath || !filePath.startsWith("avatars/")) return;
  try {
    await supabase.storage.from(TEXAS_AVATAR_BUCKET).remove([filePath]);
  } catch (e) { /* ignore */ }
}

module.exports = { router, texasRemoveAvatar };
