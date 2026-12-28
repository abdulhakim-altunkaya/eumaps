// Texas: block players
// Block: ends the friendship / friend request. While blocked, neither player can send the other a friend
// request or a message, and they don't find each other in the friend search. Leaderboards stay as they are.
// The blocked player isn't told. Unblock any time (friends screen or their profile).
const express = require("express");
const { pool, supabase } = require("../../db");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_LINK_SEC } = require("./config");
const { texasParseId } = require("./helpers");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

// "me" = I blocked them · "them" = only they blocked me · null = no block
async function texasBlockState(me, other) {
  const r = await pool.query(
    `SELECT blocker_id FROM texas_blocks
     WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
    [me, other]
  );
  if (!r.rowCount) return null;
  return r.rows.some(x => Number(x.blocker_id) === Number(me)) ? "me" : "them";
}

async function texasBlock(me, other) {
  await pool.query(
    `INSERT INTO texas_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [me, other]
  );
  await pool.query(
    `DELETE FROM texas_friends
     WHERE LEAST(requester_id, addressee_id) = LEAST($1::bigint, $2::bigint)
       AND GREATEST(requester_id, addressee_id) = GREATEST($1::bigint, $2::bigint)`,
    [me, other]
  );
}

// { path: signed link } for a list of players
async function texasAvatarLinks(paths) {
  const list = paths.filter(Boolean);
  const links = {};
  if (!list.length) return links;
  try {
    const { data } = await supabase.storage.from(TEXAS_AVATAR_BUCKET).createSignedUrls(list, TEXAS_AVATAR_LINK_SEC);
    for (const l of data || []) if (l && l.path && l.signedUrl) links[l.path] = l.signedUrl;
  } catch (e) { /* no photos: first letters */ }
  return links;
}

// Players I blocked (own friends screen), newest first
async function texasBlockedList(me) {
  const r = await pool.query(
    `SELECT u.id, COALESCE(u.custom_name, u.display_name) AS name, u.avatar_path
     FROM texas_blocks b JOIN texas_users u ON u.id = b.blocked_id
     WHERE b.blocker_id = $1
     ORDER BY b.created_at DESC LIMIT 200`,
    [me]
  );
  const links = await texasAvatarLinks(r.rows.map(x => x.avatar_path));
  return r.rows.map(x => ({
    userId: Number(x.id), name: x.name, avatarUrl: links[x.avatar_path] || "", points: 0, streak: 0, unread: 0
  }));
}

// The player in the link (:id), or null after sending an error
async function texasOtherPlayer(req, res) {
  const other = texasParseId(req.params.id);
  if (!other) {
    res.status(400).json({ resStatus: false, resMessage: "Geçersiz oyuncu", resErrorCode: 1 });
    return null;
  }
  if (Number(other) === Number(req.texasUser.id)) {
    res.status(400).json({ resStatus: false, resMessage: "Bu sensin", resErrorCode: 2 });
    return null;
  }
  const r = await pool.query(`SELECT id FROM texas_users WHERE id = $1`, [other]);
  if (!r.rowCount) {
    res.status(404).json({ resStatus: false, resMessage: "Oyuncu bulunamadı", resErrorCode: 3 });
    return null;
  }
  return other;
}

router.post("/block/:id", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  try {
    const texasBlOther = await texasOtherPlayer(req, res);
    if (!texasBlOther) return;
    await texasBlock(req.texasUser.id, texasBlOther);
    return res.status(200).json({ resStatus: true });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// They are not friends again after this; either player can send a new request.
router.post("/unblock/:id", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  const texasUbOther = texasParseId(req.params.id);
  if (!texasUbOther) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz oyuncu", resErrorCode: 1 });
  }
  try {
    await pool.query(`DELETE FROM texas_blocks WHERE blocker_id = $1 AND blocked_id = $2`,
      [req.texasUser.id, texasUbOther]);
    return res.status(200).json({ resStatus: true });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router, texasAvatarLinks, texasBlock, texasBlockedList, texasBlockState, texasOtherPlayer };
