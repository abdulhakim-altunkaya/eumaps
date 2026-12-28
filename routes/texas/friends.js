// Texas: friend requests + player search
const express = require("express");
const { pool, supabase } = require("../../db");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_LINK_SEC, TEXAS_TZ } = require("./config");
const { texasAchCheck } = require("./achievements");
const { texasBlockState } = require("./blocks");
const { texasAppVersion, texasParseId } = require("./helpers");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  FRIENDS (request + accept). One row per pair of players.
const TEXAS_FRIEND_ACTIONS = ["request", "accept", "decline", "cancel", "remove"];
const TEXAS_FRIEND_REQUESTS_PER_MONTH = 20; // new requests per player, rolling 30 days

// "me" | "none" | "sent" (I asked) | "incoming" (they asked) | "friends"
async function texasFriendState(me, other) {
  if (Number(me) === Number(other)) return "me";
  const r = await pool.query(
    `SELECT requester_id, status FROM texas_friends
     WHERE LEAST(requester_id, addressee_id) = LEAST($1::bigint, $2::bigint)
       AND GREATEST(requester_id, addressee_id) = GREATEST($1::bigint, $2::bigint)`,
    [me, other]
  );
  if (!r.rowCount) return "none";
  const f = r.rows[0];
  if (f.status === "cancelled") return "none";
  if (f.status === "accepted") return "friends";
  return Number(f.requester_id) === Number(me) ? "sent" : "incoming";
}

// Own profile: friends (with points + streak) and incoming requests, each with a photo link.
async function texasFriendLists(me) {
  const r = await pool.query(
    `WITH pairs AS (
       SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS other,
              status, requester_id = $1 AS mine, COALESCE(accepted_at, created_at) AS at,
              declined_at IS NOT NULL AS declined
       FROM texas_friends
       WHERE requester_id = $1 OR addressee_id = $1
     )
     SELECT p.other AS id, p.status, p.mine, p.declined,
            COALESCE(u.custom_name, u.display_name) AS name, u.avatar_path,
            COALESCE((SELECT SUM(best_score) FROM texas_scores s WHERE s.user_id = u.id), 0)::int AS points,
            CASE WHEN u.streak_last_date >= (NOW() AT TIME ZONE 'Europe/Istanbul')::date - 1
                 THEN u.streak_days ELSE 0 END AS streak,
            (SELECT COUNT(*) FROM texas_messages m
             WHERE m.sender_id = u.id AND m.receiver_id = $1 AND m.read_at IS NULL)::int AS unread
     FROM pairs p JOIN texas_users u ON u.id = p.other
     WHERE p.status = 'accepted' OR (p.status = 'pending' AND NOT p.mine)
     ORDER BY (p.status = 'accepted'), points DESC, p.at DESC
     LIMIT 100`,
    [me]
  );
  const texasFlPaths = r.rows.map(x => x.avatar_path).filter(Boolean);
  const texasFlLinks = {};
  if (texasFlPaths.length) {
    try {
      const { data } = await supabase.storage
        .from(TEXAS_AVATAR_BUCKET)
        .createSignedUrls(texasFlPaths, TEXAS_AVATAR_LINK_SEC);
      for (const l of data || []) if (l && l.path && l.signedUrl) texasFlLinks[l.path] = l.signedUrl;
    } catch (e) { /* no photos: first letters */ }
  }
  const dto = x => ({
    userId: Number(x.id), name: x.name, avatarUrl: texasFlLinks[x.avatar_path] || "",
    points: x.points || 0, streak: x.streak || 0, unread: x.unread || 0
  });
  return {
    friends: r.rows.filter(x => x.status === "accepted").map(dto),
    requests: r.rows.filter(x => x.status === "pending" && !x.mine && !x.declined).map(dto),
    declined: r.rows.filter(x => x.status === "pending" && !x.mine && x.declined).map(dto) // only you see these
  };
}

// POST /friends/:id/request | accept | decline | cancel | remove  -> { state }
router.post("/friends/:id/:action", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  const texasFrOther = texasParseId(req.params.id);
  const texasFrAction = String(req.params.action || "");
  const texasFrMe = req.texasUser.id;
  if (!texasFrOther || !TEXAS_FRIEND_ACTIONS.includes(texasFrAction)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  if (Number(texasFrOther) === Number(texasFrMe)) {
    return res.status(400).json({ resStatus: false, resMessage: "Bu sensin", resErrorCode: 2 });
  }
  try {
    const texasFrUser = await pool.query(`SELECT id FROM texas_users WHERE id = $1`, [texasFrOther]);
    if (!texasFrUser.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Oyuncu bulunamadı", resErrorCode: 3 });
    }
    if (texasFrAction === "request" || texasFrAction === "accept") {
      const texasFrBlock = await texasBlockState(texasFrMe, texasFrOther);
      if (texasFrBlock) {
        return res.status(403).json({
          resStatus: false, resErrorCode: 8,
          resMessage: texasFrBlock === "me" ? "Önce bu oyuncunun engelini kaldır" : "Bu oyuncuya istek gönderilemiyor"
        });
      }
    }
    const texasFrNow = await texasFriendState(texasFrMe, texasFrOther);
    const texasFrPair = `LEAST(requester_id, addressee_id) = LEAST($1::bigint, $2::bigint)
       AND GREATEST(requester_id, addressee_id) = GREATEST($1::bigint, $2::bigint)`;

    if (texasFrAction === "request") {
      if (texasFrNow === "none") {
        const texasFrLog = await pool.query(
          `SELECT COUNT(*)::int AS n, MIN(created_at) AS first FROM texas_friend_request_log
           WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days'`,
          [texasFrMe]
        );
        if (texasFrLog.rows[0].n >= TEXAS_FRIEND_REQUESTS_PER_MONTH) {
          const texasFrNext = new Date(new Date(texasFrLog.rows[0].first).getTime() + 30 * 24 * 60 * 60 * 1000);
          const texasFrDay = texasFrNext.toLocaleDateString("tr-TR", { day: "numeric", month: "short", timeZone: TEXAS_TZ });
          return res.status(403).json({
            resStatus: false, resErrorCode: 7,
            resMessage: "Ayda " + TEXAS_FRIEND_REQUESTS_PER_MONTH + " arkadaşlık isteği gönderebilirsin. Sonraki istek: " + texasFrDay + "."
          });
        }
        // A cancelled request comes back (if they declined it, it stays declined); otherwise a new row
        const texasFrBack = await pool.query(
          `UPDATE texas_friends
           SET status = 'pending', created_at = NOW(),
               declined_at = CASE WHEN requester_id = $1 THEN declined_at ELSE NULL END,
               requester_id = $1, addressee_id = $2
           WHERE ${texasFrPair} AND status = 'cancelled'`,
          [texasFrMe, texasFrOther]
        );
        if (!texasFrBack.rowCount) {
          await pool.query(
            `INSERT INTO texas_friends (requester_id, addressee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [texasFrMe, texasFrOther]
          );
        }
        await pool.query(`INSERT INTO texas_friend_request_log (user_id, to_id) VALUES ($1, $2)`,
          [texasFrMe, texasFrOther]);
      } else if (texasFrNow === "incoming") {
        // They already asked: asking back means yes.
        await pool.query(
          `UPDATE texas_friends SET status = 'accepted', accepted_at = NOW()
           WHERE requester_id = $2 AND addressee_id = $1 AND status = 'pending'`,
          [texasFrMe, texasFrOther]
        );
      }
    } else if (texasFrAction === "accept") {
      if (texasFrNow === "incoming") {
        await pool.query(
          `UPDATE texas_friends SET status = 'accepted', accepted_at = NOW()
           WHERE requester_id = $2 AND addressee_id = $1 AND status = 'pending'`,
          [texasFrMe, texasFrOther]
        );
      }
    } else if (texasFrAction === "decline") {
      // Only the receiver knows: the request moves to her Declined list, the sender still sees "sent".
      if (texasFrNow === "incoming") {
        await pool.query(
          `UPDATE texas_friends SET declined_at = COALESCE(declined_at, NOW())
           WHERE requester_id = $2 AND addressee_id = $1 AND status = 'pending'`,
          [texasFrMe, texasFrOther]);
      }
    } else if (texasFrAction === "cancel") {
      if (texasFrNow === "sent") {
        await pool.query(
          `UPDATE texas_friends SET status = 'cancelled'
           WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'`,
          [texasFrMe, texasFrOther]);
      }
    } else if (texasFrAction === "remove") {
      if (texasFrNow === "friends") {
        await pool.query(`DELETE FROM texas_friends WHERE ${texasFrPair} AND status = 'accepted'`,
          [texasFrMe, texasFrOther]);
      }
    }
    texasAchCheck(texasFrMe, texasAppVersion(req));
    texasAchCheck(texasFrOther, texasAppVersion(req));
    return res.status(200).json({ resStatus: true, state: await texasFriendState(texasFrMe, texasFrOther) });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// GET /users/search?q=an -> up to 20 players whose name contains the text (never you, never a blocked player), with friend state
router.get("/users/search", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  const texasSrMe = req.texasUser.id;
  const texasSrQ = String(req.query.q || "").trim().slice(0, 20);
  if (texasSrQ.length < 2) return res.status(200).json({ resStatus: true, users: [] });
  const texasSrEsc = texasSrQ.replace(/[\\%_]/g, c => "\\" + c); // % and _ are typed letters, not wildcards
  try {
    const r = await pool.query(
      `SELECT u.id, COALESCE(u.custom_name, u.display_name) AS name, u.avatar_path,
              COALESCE((SELECT SUM(best_score) FROM texas_scores s WHERE s.user_id = u.id), 0)::int AS points,
              f.requester_id, f.status
       FROM texas_users u
       LEFT JOIN texas_friends f
         ON LEAST(f.requester_id, f.addressee_id) = LEAST(u.id, $3::bigint)
        AND GREATEST(f.requester_id, f.addressee_id) = GREATEST(u.id, $3::bigint)
       WHERE u.id <> $3 AND COALESCE(u.custom_name, u.display_name) ILIKE $1
         AND NOT EXISTS (SELECT 1 FROM texas_blocks b
                         WHERE (b.blocker_id = $3 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $3))
       ORDER BY (COALESCE(u.custom_name, u.display_name) ILIKE $2) DESC, points DESC, u.id
       LIMIT 20`,
      ["%" + texasSrEsc + "%", texasSrEsc + "%", texasSrMe]
    );
    const texasSrPaths = r.rows.map(x => x.avatar_path).filter(Boolean);
    const texasSrLinks = {};
    if (texasSrPaths.length) {
      try {
        const { data } = await supabase.storage
          .from(TEXAS_AVATAR_BUCKET)
          .createSignedUrls(texasSrPaths, TEXAS_AVATAR_LINK_SEC);
        for (const l of data || []) if (l && l.path && l.signedUrl) texasSrLinks[l.path] = l.signedUrl;
      } catch (e) { /* no photos: first letters */ }
    }
    const texasSrState = x => !x.status || x.status === "cancelled" ? "none"
      : x.status === "accepted" ? "friends"
      : Number(x.requester_id) === Number(texasSrMe) ? "sent" : "incoming";
    return res.status(200).json({
      resStatus: true,
      users: r.rows.map(x => ({
        userId: Number(x.id), name: x.name, avatarUrl: texasSrLinks[x.avatar_path] || "",
        points: x.points || 0, friendState: texasSrState(x)
      }))
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router, texasFriendState, texasFriendLists };
