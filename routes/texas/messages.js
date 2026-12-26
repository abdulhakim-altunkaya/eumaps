// Texas: short messages between friends
const express = require("express");
const { pool, supabase } = require("../../db");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_LINK_SEC, TEXAS_TZ } = require("./config");
const { texasAchCheck } = require("./achievements");
const { texasAppVersion, texasDaySql, texasParseId } = require("./helpers");
const { texasFriendState } = require("./friends");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  MESSAGES (friends only, short notes up to 200 characters — not a chat app)
const TEXAS_MSG_MAX = 200;
const TEXAS_MSG_PAGE = 50;           // newest messages shown in a conversation
const TEXAS_MSG_PER_MINUTE = 10;     // per sender

const TEXAS_MSG_DAY = texasDaySql(`(m.created_at AT TIME ZONE '${TEXAS_TZ}')`);

// "14:05" today, "27 Eki 14:05" earlier (Istanbul time)
const TEXAS_MSG_TIME = `CASE
    WHEN (m.created_at AT TIME ZONE '${TEXAS_TZ}')::date = (NOW() AT TIME ZONE '${TEXAS_TZ}')::date
    THEN to_char(m.created_at AT TIME ZONE '${TEXAS_TZ}', 'HH24:MI')
    ELSE ${TEXAS_MSG_DAY} || ' ' || to_char(m.created_at AT TIME ZONE '${TEXAS_TZ}', 'HH24:MI') END`;

// Unread messages from current friends only (a removed friend's old messages don't keep a dot)
const TEXAS_MSG_FROM_FRIEND = `EXISTS (
    SELECT 1 FROM texas_friends f
    WHERE f.status = 'accepted'
      AND LEAST(f.requester_id, f.addressee_id) = LEAST(m.sender_id, m.receiver_id)
      AND GREATEST(f.requester_id, f.addressee_id) = GREATEST(m.sender_id, m.receiver_id))`;

function texasMsgDto(m, me) {
  return { id: Number(m.id), mine: Number(m.sender_id) === Number(me), text: m.body, time: m.t };
}

// Messages screen: your friends (newest chat first) with the last message, time and unread count.
router.get("/messages", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasIbMe = req.texasUser.id;
  try {
    const texasIbRows = await pool.query(
      `WITH fr AS (
         SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS other
         FROM texas_friends
         WHERE status = 'accepted' AND (requester_id = $1 OR addressee_id = $1)
       ), last AS (
         SELECT DISTINCT ON (LEAST(m.sender_id, m.receiver_id), GREATEST(m.sender_id, m.receiver_id))
                CASE WHEN m.sender_id = $1 THEN m.receiver_id ELSE m.sender_id END AS other,
                m.id, m.sender_id, m.body,
                CASE
                  WHEN (m.created_at AT TIME ZONE '${TEXAS_TZ}')::date = (NOW() AT TIME ZONE '${TEXAS_TZ}')::date
                  THEN to_char(m.created_at AT TIME ZONE '${TEXAS_TZ}', 'HH24:MI')
                  WHEN (m.created_at AT TIME ZONE '${TEXAS_TZ}')::date = (NOW() AT TIME ZONE '${TEXAS_TZ}')::date - 1
                  THEN 'Dün'
                  ELSE ${TEXAS_MSG_DAY}
                END AS t
         FROM texas_messages m
         WHERE m.sender_id = $1 OR m.receiver_id = $1
         ORDER BY LEAST(m.sender_id, m.receiver_id), GREATEST(m.sender_id, m.receiver_id), m.id DESC
       )
       SELECT fr.other AS id, COALESCE(u.custom_name, u.display_name) AS name, u.avatar_path,
              l.id AS last_id, l.sender_id, l.body, l.t,
              (SELECT COUNT(*) FROM texas_messages x
               WHERE x.sender_id = fr.other AND x.receiver_id = $1 AND x.read_at IS NULL)::int AS unread
       FROM fr
       JOIN texas_users u ON u.id = fr.other
       LEFT JOIN last l ON l.other = fr.other
       ORDER BY l.id DESC NULLS LAST, name
       LIMIT 200`,
      [texasIbMe]
    );

    const texasIbPaths = texasIbRows.rows.map(r => r.avatar_path).filter(Boolean);
    const texasIbLinks = {};
    if (texasIbPaths.length) {
      try {
        const { data } = await supabase.storage
          .from(TEXAS_AVATAR_BUCKET)
          .createSignedUrls(texasIbPaths, TEXAS_AVATAR_LINK_SEC);
        for (const l of data || []) if (l && l.path && l.signedUrl) texasIbLinks[l.path] = l.signedUrl;
      } catch (e) { /* no photos: first letters */ }
    }

    const texasIbPerson = r => ({
      userId: Number(r.id), name: r.name, avatarUrl: texasIbLinks[r.avatar_path] || "", unread: r.unread || 0
    });
    return res.status(200).json({
      resStatus: true,
      chats: texasIbRows.rows.filter(r => r.last_id).map(r => ({
        ...texasIbPerson(r),
        text: r.body,
        mine: Number(r.sender_id) === Number(texasIbMe),
        time: r.t
      })),
      friends: texasIbRows.rows.map(texasIbPerson)
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Red dot on the home screen: unread messages + friend requests waiting for you.
router.get("/messages/unread", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  try {
    const texasMuRow = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM texas_messages m
          WHERE m.receiver_id = $1 AND m.read_at IS NULL AND ${TEXAS_MSG_FROM_FRIEND})::int AS messages,
         (SELECT COUNT(*) FROM texas_friends
          WHERE addressee_id = $1 AND status = 'pending' AND declined_at IS NULL)::int AS requests`,
      [req.texasUser.id]
    );
    const x = texasMuRow.rows[0] || { messages: 0, requests: 0 };
    return res.status(200).json({
      resStatus: true, messages: x.messages, requests: x.requests, total: x.messages + x.requests
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Conversation with a friend (newest 50, oldest first). Marks their messages as read.
router.get("/messages/:id", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasMgOther = texasParseId(req.params.id);
  const texasMgMe = req.texasUser.id;
  if (!texasMgOther || Number(texasMgOther) === Number(texasMgMe)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  try {
    if (await texasFriendState(texasMgMe, texasMgOther) !== "friends") {
      return res.status(403).json({ resStatus: false, resMessage: "Sadece arkadaşlar mesaj gönderebilir", resErrorCode: 2 });
    }
    const texasMgRows = await pool.query(
      `SELECT * FROM (
         SELECT m.id, m.sender_id, m.body, ${TEXAS_MSG_TIME} AS t
         FROM texas_messages m
         WHERE LEAST(m.sender_id, m.receiver_id) = LEAST($1::bigint, $2::bigint)
           AND GREATEST(m.sender_id, m.receiver_id) = GREATEST($1::bigint, $2::bigint)
         ORDER BY m.id DESC
         LIMIT ${TEXAS_MSG_PAGE}
       ) x ORDER BY id`,
      [texasMgMe, texasMgOther]
    );
    await pool.query(
      `UPDATE texas_messages SET read_at = NOW()
       WHERE sender_id = $2 AND receiver_id = $1 AND read_at IS NULL`,
      [texasMgMe, texasMgOther]
    );
    return res.status(200).json({ resStatus: true, messages: texasMgRows.rows.map(m => texasMsgDto(m, texasMgMe)) });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Body: { text }  -> { message }
router.post("/messages/:id", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  const texasMsOther = texasParseId(req.params.id);
  const texasMsMe = req.texasUser.id;
  if (!texasMsOther || Number(texasMsOther) === Number(texasMsMe)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  const texasMsText = String(req.body?.text ?? "").replace(/\s+/g, " ").trim();
  if (!texasMsText) {
    return res.status(400).json({ resStatus: false, resMessage: "Önce bir şey yaz", resErrorCode: 3 });
  }
  if ([...texasMsText].length > TEXAS_MSG_MAX) {
    return res.status(400).json({ resStatus: false, resMessage: "En fazla 200 karakter", resErrorCode: 4 });
  }
  try {
    if (await texasFriendState(texasMsMe, texasMsOther) !== "friends") {
      return res.status(403).json({ resStatus: false, resMessage: "Sadece arkadaşlar mesaj gönderebilir", resErrorCode: 2 });
    }
    const texasMsRecent = await pool.query(
      `SELECT COUNT(*)::int AS n FROM texas_messages
       WHERE sender_id = $1 AND created_at > NOW() - INTERVAL '1 minute'`,
      [texasMsMe]
    );
    if (texasMsRecent.rows[0].n >= TEXAS_MSG_PER_MINUTE) {
      return res.status(429).json({ resStatus: false, resMessage: "Biraz yavaşla", resErrorCode: 5 });
    }
    const texasMsIns = await pool.query(
      `INSERT INTO texas_messages (sender_id, receiver_id, body) VALUES ($1, $2, $3)
       RETURNING id, sender_id, body, to_char(created_at AT TIME ZONE '${TEXAS_TZ}', 'HH24:MI') AS t`,
      [texasMsMe, texasMsOther, texasMsText]
    );
    texasAchCheck(texasMsMe, texasAppVersion(req));
    return res.status(200).json({ resStatus: true, message: texasMsgDto(texasMsIns.rows[0], texasMsMe) });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router };
