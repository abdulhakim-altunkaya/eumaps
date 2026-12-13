// Sirenhead Doku: FRIENDS + MESSAGES (same as Sudoku Town).
// Friends: request → accept (one row per pair). Free players can have 10 friends, PRO players 100.
// 20 new friend requests a month per player. Declining is silent: the sender still sees "Requested".
// Messages: friends only, max 200 characters, 10 a minute. Free players can read; PRO players can write.
// Report + block: spacedoku_report.js (loaded here).
// Loaded from spacedoku.js: require("./spacedoku_friends")({ ...helpers }).

module.exports = function spaceDokuFriends(h) {
  const {
    router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, spaceAvatarLinks, spaceRemoveAvatar,
    spaceTitleInfo, spaceProApi, SPACE_EARNED_SQL, SPACE_TZ
  } = h;

  const REQUESTS_PER_MONTH = 20;
  const ACTIONS = ["request", "accept", "decline", "cancel", "remove"];
  const MSG_MAX = 200;
  const MSG_PAGE = 50;          // newest messages shown in a conversation
  const MSG_PER_MINUTE = 10;    // per sender

  const err = (res, code, msg, n) => res.status(code).json({ resStatus: false, resMessage: msg, resErrorCode: n });

  // Report + block (spacedoku_report.js)
  const report = require("./spacedoku_report")({
    router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, spaceAvatarLinks, spaceRemoveAvatar,
    spaceTitleInfo, SPACE_EARNED_SQL, SPACE_TZ
  });

  // ── helpers ────────────────────────────────────────────────────────────────
  // "me" | "none" | "sent" (I asked) | "incoming" (they asked) | "friends"
  async function friendState(me, other) {
    if (me === other) return "me";
    const r = await pool.query(
      `SELECT user_id, status, cancelled_at FROM spacedoku_friendships
       WHERE LEAST(user_id, friend_id) = LEAST($1::uuid, $2::uuid)
         AND GREATEST(user_id, friend_id) = GREATEST($1::uuid, $2::uuid)`,
      [me, other]
    );
    if (!r.rowCount) return "none";
    const f = r.rows[0];
    if (f.status === "accepted") return "friends";
    if (f.cancelled_at) return "none"; // a withdrawn request
    return f.user_id === me ? "sent" : "incoming";
  }

  async function friendCount(userId) {
    const r = await pool.query(
      `SELECT COUNT(*)::int AS n FROM spacedoku_friendships
       WHERE status = 'accepted' AND (user_id = $1 OR friend_id = $1)`,
      [userId]
    );
    return r.rows[0].n;
  }

  // Both players must have a free friend slot.
  async function checkCapacity(me, other) {
    const r = await pool.query(
      `SELECT id, is_pro, (CASE WHEN is_pro THEN 100 ELSE 10 END) AS cap FROM spacedoku_profiles WHERE id = ANY($1::uuid[])`,
      [[me, other]]
    );
    for (const row of r.rows) {
      const n = await friendCount(row.id);
      if (n >= row.cap) {
        if (row.id !== me) return { text: "Their friends list is full", pro: false };
        return row.is_pro
          ? { text: `Your friends list is full (${row.cap})`, pro: false }
          : { text: `Free players can have ${row.cap} friends. PRO players can have 100.`, pro: true };
      }
    }
    return null;
  }

  // Own lists: friends (with unread messages), incoming requests, and requests you declined
  // (only you see those; the sender still sees "Requested"). Each with a photo link.
  async function friendLists(me) {
    const r = await pool.query(
      `WITH pairs AS (
         SELECT CASE WHEN user_id = $1 THEN friend_id ELSE user_id END AS other,
                status, user_id = $1 AS mine, declined_at IS NOT NULL AS declined,
                COALESCE(accepted_at, created_at) AS at
         FROM spacedoku_friendships
         WHERE (user_id = $1 OR friend_id = $1) AND cancelled_at IS NULL
       )
       SELECT p.other AS id, p.status, p.mine, p.declined, u.username AS name, u.avatar_path, u.is_pro,
              ${SPACE_EARNED_SQL("u.id")} AS earned,
              (SELECT COUNT(*) FROM spacedoku_solved_logs l WHERE l.user_id = u.id)::int AS solved,
              (SELECT COUNT(*) FROM spacedoku_messages m
               WHERE m.sender_id = u.id AND m.receiver_id = $1 AND m.read_at IS NULL)::int AS unread
       FROM pairs p JOIN spacedoku_profiles u ON u.id = p.other
       WHERE (p.status = 'accepted' OR (p.status = 'pending' AND NOT p.mine)) AND NOT u.deletion_requested
       ORDER BY (p.status = 'accepted'), solved DESC, p.at DESC
       LIMIT 200`,
      [me]
    );
    const links = await spaceAvatarLinks(r.rows.map(x => x.avatar_path));
    const dto = x => {
      const t = spaceTitleInfo(x.earned);
      return {
        userId: x.id, name: x.name, avatarUrl: links[x.avatar_path] || "",
        solved: x.solved || 0, unread: x.unread || 0,
        friendState: x.status === "accepted" ? "friends" : "incoming",
        pro: x.is_pro === true, title: t.title, titleShort: t.titleShort
      };
    };
    return {
      friends: r.rows.filter(x => x.status === "accepted").map(dto),
      requests: r.rows.filter(x => x.status === "pending" && !x.declined).map(dto),
      declined: r.rows.filter(x => x.status === "pending" && x.declined).map(dto)
    };
  }

  // Friend part of a profile (spacedoku.js → spaceSendProfile). me = who is looking.
  async function profileBits(me, userId) {
    const u = await pool.query(
      `SELECT is_pro, is_admin FROM spacedoku_profiles WHERE id = $1`, [userId]
    );
    const row = u.rows[0] || {};
    const state = await friendState(me, userId);
    const own = state === "me";
    const lists = own ? await friendLists(userId) : { friends: [], requests: [], declined: [] };
    return {
      friendCapacity: row.is_pro ? 100 : 10,
      friendCount: await friendCount(userId),
      friendState: state,
      friends: lists.friends,
      requests: lists.requests,
      declined: lists.declined,
      blocked: own ? await report.blockedList(userId) : [],   // players you blocked
      iBlocked: !own && await report.iBlocked(me, userId),
      admin: own && row.is_admin === true                     // own profile: the Reports button
    };
  }

  // Name and photo locked by an admin?
  async function editLocked(userId) {
    const r = await pool.query(`SELECT edit_locked FROM spacedoku_profiles WHERE id = $1`, [userId]);
    return r.rowCount > 0 && r.rows[0].edit_locked === true;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  FRIENDS
  // ══════════════════════════════════════════════════════════════════════════
  // POST /friends/:id/request | accept | decline | cancel | remove  -> { state }
  router.post("/friends/:id/:action", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const other = spaceParseUuid(req.params.id);
    const action = String(req.params.action || "");
    const me = req.spaceUser.id;
    if (!other || !ACTIONS.includes(action)) return err(res, 400, "Invalid request", 1);
    if (other === me) return err(res, 400, "That's you", 2);
    const pair = `LEAST(user_id, friend_id) = LEAST($1::uuid, $2::uuid)
       AND GREATEST(user_id, friend_id) = GREATEST($1::uuid, $2::uuid)`;
    try {
      const exists = await pool.query(`SELECT id FROM spacedoku_profiles WHERE id = $1`, [other]);
      if (!exists.rowCount) return err(res, 404, "Player not found", 3);
      const now = await friendState(me, other);
      if (action === "request" || action === "accept") {
        const blocked = await report.blockState(me, other);
        if (blocked) return err(res, 403, blocked === "me" ? "You blocked this player. Unblock them first." : "This player can't be added.", 6);
      }

      if (action === "request" && now === "none") {
        const log = await pool.query(
          `SELECT COUNT(*)::int AS n, MIN(created_at) AS first FROM spacedoku_friend_request_log
           WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days'`,
          [me]
        );
        if (log.rows[0].n >= REQUESTS_PER_MONTH) {
          const next = new Date(new Date(log.rows[0].first).getTime() + 30 * 24 * 60 * 60 * 1000);
          const day = next.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: SPACE_TZ });
          return err(res, 403, "You can send " + REQUESTS_PER_MONTH + " friend requests a month. Next one on " + day + ".", 4);
        }
        const full = await checkCapacity(me, other);
        if (full) return err(res, 403, full.text, full.pro ? 77 : 5);
        // A withdrawn request comes back (if they declined it, it stays declined); otherwise a new row
        const back = await pool.query(
          `UPDATE spacedoku_friendships
           SET status = 'pending', created_at = NOW(), cancelled_at = NULL,
               declined_at = CASE WHEN user_id = $1 THEN declined_at ELSE NULL END,
               user_id = $1, friend_id = $2
           WHERE ${pair} AND status = 'pending' AND cancelled_at IS NOT NULL`,
          [me, other]
        );
        if (!back.rowCount) {
          await pool.query(
            `INSERT INTO spacedoku_friendships (user_id, friend_id, status) VALUES ($1, $2, 'pending') ON CONFLICT DO NOTHING`,
            [me, other]
          );
        }
        await pool.query(`INSERT INTO spacedoku_friend_request_log (user_id, to_id) VALUES ($1, $2)`, [me, other]);
      } else if ((action === "request" || action === "accept") && now === "incoming") {
        // They already asked: asking back means yes. Works for declined requests too.
        const full = await checkCapacity(me, other);
        if (full) return err(res, 403, full.text, full.pro ? 77 : 5);
        await pool.query(
          `UPDATE spacedoku_friendships SET status = 'accepted', accepted_at = NOW(), declined_at = NULL
           WHERE user_id = $2 AND friend_id = $1 AND status = 'pending' AND cancelled_at IS NULL`,
          [me, other]
        );
      } else if (action === "decline" && now === "incoming") {
        // Only the receiver knows: it moves to their Declined list, the sender still sees "Requested".
        await pool.query(
          `UPDATE spacedoku_friendships SET declined_at = COALESCE(declined_at, NOW())
           WHERE user_id = $2 AND friend_id = $1 AND status = 'pending' AND cancelled_at IS NULL`,
          [me, other]
        );
      } else if (action === "cancel" && now === "sent") {
        // Kept as withdrawn, so a declined request can't be sent again as a fresh one
        await pool.query(
          `UPDATE spacedoku_friendships SET cancelled_at = NOW()
           WHERE user_id = $1 AND friend_id = $2 AND status = 'pending' AND cancelled_at IS NULL`,
          [me, other]
        );
      } else if (action === "remove" && now === "friends") {
        await pool.query(`DELETE FROM spacedoku_friendships WHERE ${pair} AND status = 'accepted'`, [me, other]);
      }
      return res.status(200).json({ resStatus: true, state: await friendState(me, other) });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // GET /users/search?q=an -> up to 20 players whose name contains the text (never you), with friend state
  router.get("/users/search", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const q = String(req.query.q || "").trim().slice(0, 20);
    if (q.length < 2) return res.status(200).json({ resStatus: true, users: [] });
    const esc = q.replace(/[\\%_]/g, c => "\\" + c); // % and _ are typed letters, not wildcards
    try {
      const r = await pool.query(
        `SELECT u.id, u.username AS name, u.avatar_path,
                (SELECT COUNT(*) FROM spacedoku_solved_logs l WHERE l.user_id = u.id)::int AS solved,
                f.user_id AS requester, f.status, f.cancelled_at
         FROM spacedoku_profiles u
         LEFT JOIN spacedoku_friendships f
           ON LEAST(f.user_id, f.friend_id) = LEAST(u.id, $3::uuid)
          AND GREATEST(f.user_id, f.friend_id) = GREATEST(u.id, $3::uuid)
         WHERE u.id <> $3 AND u.username ILIKE $1 AND NOT u.deletion_requested
         ORDER BY (u.username ILIKE $2) DESC, solved DESC, u.id
         LIMIT 20`,
        ["%" + esc + "%", esc + "%", me]
      );
      const links = await spaceAvatarLinks(r.rows.map(x => x.avatar_path));
      const state = x => !x.status || (x.status !== "accepted" && x.cancelled_at) ? "none"
        : x.status === "accepted" ? "friends"
        : x.requester === me ? "sent" : "incoming";
      return res.status(200).json({
        resStatus: true,
        users: r.rows.map(x => ({
          userId: x.id, name: x.name, avatarUrl: links[x.avatar_path] || "",
          solved: x.solved || 0, friendState: state(x)
        }))
      });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  //  MESSAGES
  // ══════════════════════════════════════════════════════════════════════════
  // "14:05" today, "27 Oct 14:05" earlier (Riga time)
  const MSG_TIME = `CASE
      WHEN (m.created_at AT TIME ZONE '${SPACE_TZ}')::date = (NOW() AT TIME ZONE '${SPACE_TZ}')::date
      THEN to_char(m.created_at AT TIME ZONE '${SPACE_TZ}', 'HH24:MI')
      ELSE to_char(m.created_at AT TIME ZONE '${SPACE_TZ}', 'FMDD Mon HH24:MI') END`;

  // Unread messages from current friends only (a removed friend's old messages don't keep a dot)
  const MSG_FROM_FRIEND = `EXISTS (
      SELECT 1 FROM spacedoku_friendships f
      WHERE f.status = 'accepted'
        AND LEAST(f.user_id, f.friend_id) = LEAST(m.sender_id, m.receiver_id)
        AND GREATEST(f.user_id, f.friend_id) = GREATEST(m.sender_id, m.receiver_id))`;

  const msgDto = (m, me) => ({ id: Number(m.id), mine: m.sender_id === me, text: m.body, time: m.t });

  // Messages screen: your friends (newest chat first) with the last message, time and unread count.
  router.get("/messages", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    try {
      const r = await pool.query(
        `WITH fr AS (
           SELECT CASE WHEN user_id = $1 THEN friend_id ELSE user_id END AS other
           FROM spacedoku_friendships
           WHERE status = 'accepted' AND (user_id = $1 OR friend_id = $1)
         ), last AS (
           SELECT DISTINCT ON (LEAST(m.sender_id, m.receiver_id), GREATEST(m.sender_id, m.receiver_id))
                  CASE WHEN m.sender_id = $1 THEN m.receiver_id ELSE m.sender_id END AS other,
                  m.id, m.sender_id, m.body,
                  CASE
                    WHEN (m.created_at AT TIME ZONE '${SPACE_TZ}')::date = (NOW() AT TIME ZONE '${SPACE_TZ}')::date
                    THEN to_char(m.created_at AT TIME ZONE '${SPACE_TZ}', 'HH24:MI')
                    WHEN (m.created_at AT TIME ZONE '${SPACE_TZ}')::date = (NOW() AT TIME ZONE '${SPACE_TZ}')::date - 1
                    THEN 'Yesterday'
                    ELSE to_char(m.created_at AT TIME ZONE '${SPACE_TZ}', 'FMDD Mon')
                  END AS t
           FROM spacedoku_messages m
           WHERE m.sender_id = $1 OR m.receiver_id = $1
           ORDER BY LEAST(m.sender_id, m.receiver_id), GREATEST(m.sender_id, m.receiver_id), m.id DESC
         )
         SELECT fr.other AS id, u.username AS name, u.avatar_path,
                l.id AS last_id, l.sender_id, l.body, l.t,
                (SELECT COUNT(*) FROM spacedoku_messages x
                 WHERE x.sender_id = fr.other AND x.receiver_id = $1 AND x.read_at IS NULL)::int AS unread
         FROM fr
         JOIN spacedoku_profiles u ON u.id = fr.other AND NOT u.deletion_requested
         LEFT JOIN last l ON l.other = fr.other
         ORDER BY l.id DESC NULLS LAST, name
         LIMIT 200`,
        [me]
      );
      const links = await spaceAvatarLinks(r.rows.map(x => x.avatar_path));
      const person = x => ({ userId: x.id, name: x.name, avatarUrl: links[x.avatar_path] || "", unread: x.unread || 0 });
      return res.status(200).json({
        resStatus: true,
        chats: r.rows.filter(x => x.last_id).map(x => ({ ...person(x), text: x.body, mine: x.sender_id === me, time: x.t })),
        friends: r.rows.map(person)
      });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // Red dots: unread messages + friend requests waiting for you.
  router.get("/messages/unread", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    try {
      const r = await pool.query(
        `SELECT
           (SELECT COUNT(*) FROM spacedoku_messages m
            WHERE m.receiver_id = $1 AND m.read_at IS NULL AND ${MSG_FROM_FRIEND})::int AS messages,
           (SELECT COUNT(*) FROM spacedoku_friendships
            WHERE friend_id = $1 AND status = 'pending' AND declined_at IS NULL AND cancelled_at IS NULL)::int AS requests`,
        [req.spaceUser.id]
      );
      const x = r.rows[0] || { messages: 0, requests: 0 };
      return res.status(200).json({ resStatus: true, messages: x.messages, requests: x.requests, total: x.messages + x.requests });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // Conversation with a friend (newest 50, oldest first). Marks their messages as read.
  router.get("/messages/:id", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    const other = spaceParseUuid(req.params.id);
    const me = req.spaceUser.id;
    if (!other || other === me) return err(res, 400, "Invalid request", 1);
    try {
      if (await friendState(me, other) !== "friends") return err(res, 403, "Only friends can send messages", 2);
      const r = await pool.query(
        `SELECT * FROM (
           SELECT m.id, m.sender_id, m.body, ${MSG_TIME} AS t
           FROM spacedoku_messages m
           WHERE LEAST(m.sender_id, m.receiver_id) = LEAST($1::uuid, $2::uuid)
             AND GREATEST(m.sender_id, m.receiver_id) = GREATEST($1::uuid, $2::uuid)
           ORDER BY m.id DESC
           LIMIT ${MSG_PAGE}
         ) x ORDER BY id`,
        [me, other]
      );
      await pool.query(
        `UPDATE spacedoku_messages SET read_at = NOW() WHERE sender_id = $2 AND receiver_id = $1 AND read_at IS NULL`,
        [me, other]
      );
      return res.status(200).json({ resStatus: true, messages: r.rows.map(m => msgDto(m, me)) });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // Body: { text }  -> { message }
  router.post("/messages/:id", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const other = spaceParseUuid(req.params.id);
    const me = req.spaceUser.id;
    if (!other || other === me) return err(res, 400, "Invalid request", 1);
    const text = String(req.body?.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) return err(res, 400, "Write something first", 3);
    if ([...text].length > MSG_MAX) return err(res, 400, "Max 200 characters", 4);
    try {
      if (!(await spaceProApi.isPro(me))) {
        return spaceProApi.proError(res, "Free players can read messages. PRO players can write to friends.");
      }
      if (await friendState(me, other) !== "friends") return err(res, 403, "Only friends can send messages", 2);
      const recent = await pool.query(
        `SELECT COUNT(*)::int AS n FROM spacedoku_messages WHERE sender_id = $1 AND created_at > NOW() - INTERVAL '1 minute'`,
        [me]
      );
      if (recent.rows[0].n >= MSG_PER_MINUTE) return err(res, 429, "Slow down a little", 5);
      const ins = await pool.query(
        `INSERT INTO spacedoku_messages (sender_id, receiver_id, body) VALUES ($1, $2, $3)
         RETURNING id, sender_id, body, to_char(created_at AT TIME ZONE '${SPACE_TZ}', 'HH24:MI') AS t`,
        [me, other, text]
      );
      return res.status(200).json({ resStatus: true, message: msgDto(ins.rows[0], me) });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  return { friendState, friendCount, profileBits, editLocked };
};
