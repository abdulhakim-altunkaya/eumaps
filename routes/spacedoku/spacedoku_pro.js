// Sirenhead Doku: FREE vs PRO + Google Play purchases (same rules as Sudoku Town).
// Free: the first 50 puzzles of each level, then 1 more puzzle a day (any level whose free ones are done),
// Radio Tower play for the first 30 days, 1 Beat me link sent + 1 played a day,
// 10 friends, read messages only, no freeze. PRO (€4, one-time): everything, 100 friends.
// Palladium pack: 20 g for €8, 1 a day. A free player who buys it also becomes PRO.
// Gift PRO (€4, pro_gift, can be bought many times): any player gives PRO to a free player and they become
// friends (if both lists have room). Receiver already PRO by then = the payment is refunded at once.
// Purchases are checked with Google (service account) before anything is granted. Refunds arrive from Google
// (Real-time developer notifications → Pub/Sub push → POST /shop/rtdn) and are taken back right away.
// Loaded from spacedoku.js: const spaceProApi = require("./spacedoku_pro")({ ...helpers }).

const https = require("https");
const crypto = require("crypto");

module.exports = function spaceDokuPro(h) {
  const { router, pool, spaceRateLimit, spaceRequireAuth, spaceParseUuid, SPACE_TZ } = h;

  const PACKAGE           = "com.spacedoku.app";
  const PRO_PRODUCT       = "pro_unlock";
  const PALLADIUM_PRODUCT = "palladium_20";
  const GIFT_PRODUCT      = "pro_gift";
  const PALLADIUM_GRAMS   = 20;
  const FREE_PUZZLES      = 50;     // per level: the 50 lowest puzzle ids
  const FREE_RADIO_DAYS   = 30;     // free players can play Radio Tower posts this long after first sign-in
  const FREE_FRIENDS      = 10;
  const PRO_FRIENDS       = 100;
  const PRO_CODE          = 77;      // resErrorCode: the app shows the "Get PRO" popup
  const DIFFS             = ["easy", "medium", "hard", "expert"];
  const TODAY_SQL         = `(NOW() AT TIME ZONE '${SPACE_TZ}')::date`;

  const err = (res, code, msg, n) => res.status(code).json({ resStatus: false, resMessage: msg, resErrorCode: n });
  const proError = (res, msg) => err(res, 403, msg, PRO_CODE);

  // Friend limit as a column expression (u = spacedoku_profiles alias, or no alias)
  const CAPACITY_SQL = (alias) => {
    const p = alias ? alias + "." : "";
    return `(CASE WHEN ${p}is_pro THEN ${PRO_FRIENDS} ELSE ${FREE_FRIENDS} END)`;
  };

  // The free puzzles of one difficulty ($n = difficulty parameter)
  const FREE_IDS_SQL = (param) =>
    `(SELECT id FROM spacedoku_puzzles WHERE difficulty = ${param} ORDER BY id LIMIT ${FREE_PUZZLES})`;

  async function isPro(userId) {
    const r = await pool.query(`SELECT is_pro FROM spacedoku_profiles WHERE id = $1`, [userId]);
    return r.rowCount > 0 && r.rows[0].is_pro === true;
  }

  // Free puzzles left per level: [easy, medium, hard, expert]
  async function freeLeft(userId) {
    const r = await pool.query(
      `SELECT s.difficulty, COUNT(l.puzzle_id)::int AS solved
       FROM (SELECT id, difficulty, ROW_NUMBER() OVER (PARTITION BY difficulty ORDER BY id) AS rn
             FROM spacedoku_puzzles) s
       LEFT JOIN spacedoku_solved_logs l ON l.puzzle_id = s.id AND l.user_id = $1
       WHERE s.rn <= ${FREE_PUZZLES}
       GROUP BY s.difficulty`,
      [userId]
    );
    const solved = {};
    for (const row of r.rows) solved[row.difficulty] = row.solved;
    return DIFFS.map(d => Math.max(0, FREE_PUZZLES - (solved[d] || 0)));
  }

  async function canBuyPalladium(userId) {
    const r = await pool.query(
      `SELECT 1 FROM spacedoku_purchases
       WHERE user_id = $1 AND product_id = $2 AND (created_at AT TIME ZONE '${SPACE_TZ}')::date = ${TODAY_SQL}`,
      [userId, PALLADIUM_PRODUCT]
    );
    return r.rowCount === 0;
  }

  // Free player: still inside the first 30 days?
  async function radioOpen(userId) {
    const r = await pool.query(
      `SELECT is_pro OR created_at > NOW() - INTERVAL '${FREE_RADIO_DAYS} days' AS ok
       FROM spacedoku_profiles WHERE id = $1`, [userId]
    );
    return r.rowCount > 0 && r.rows[0].ok === true;
  }

  // ---------- Google Play Developer API (service account, no extra packages) ----------
  function request(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = https.request(
        { method, hostname: u.hostname, path: u.pathname + u.search, headers },
        res => {
          let data = "";
          res.on("data", c => (data += c));
          res.on("end", () => {
            let json = null;
            try { json = JSON.parse(data); } catch (e) { /* not JSON */ }
            resolve({ status: res.statusCode, json });
          });
        }
      );
      req.on("error", reject);
      req.setTimeout(15000, () => req.destroy(new Error("timeout")));
      if (body) req.write(body);
      req.end();
    });
  }

  const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  let tokenCache = { value: null, exp: 0 };

  async function accessToken() {
    const now = Math.floor(Date.now() / 1000);
    if (tokenCache.value && tokenCache.exp > now + 60) return tokenCache.value;
    const email = process.env.SPACEDOKU_GOOGLE_PLAY_CLIENT_EMAIL;
    const key = (process.env.SPACEDOKU_GOOGLE_PLAY_PRIVATE_KEY || "").replace(/\\n/g, "\n");
    if (!email || !key) throw new Error("Google Play service account is not set");
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    }));
    const sig = b64url(crypto.createSign("RSA-SHA256").update(head + "." + claims).sign(key));
    const body = "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") +
                 "&assertion=" + head + "." + claims + "." + sig;
    const r = await request("POST", "https://oauth2.googleapis.com/token",
      { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) }, body);
    if (r.status !== 200 || !r.json?.access_token) throw new Error("Google sign-in failed");
    tokenCache = { value: r.json.access_token, exp: now + (r.json.expires_in || 3600) };
    return tokenCache.value;
  }

  // -> Google's purchase record (purchaseState 0 = purchased) or null
  async function googlePurchase(productId, token) {
    const t = await accessToken();
    const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
                `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}`;
    const r = await request("GET", url, { Authorization: "Bearer " + t });
    return r.status === 200 ? r.json : null;
  }

  // Cancels and refunds an order (gift for someone who is PRO already). true = done.
  async function googleRefund(orderId) {
    if (!orderId) return false;
    try {
      const t = await accessToken();
      const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
                  `/orders/${encodeURIComponent(orderId)}:refund?revoke=true`;
      const r = await request("POST", url, { Authorization: "Bearer " + t, "Content-Length": 0 });
      return r.status >= 200 && r.status < 300;
    } catch (e) {
      return false;
    }
  }

  // Unity receipt → { token, productId }. Unity wraps Google's purchase JSON in "Payload" → "json".
  function readReceipt(receipt, fallbackToken) {
    let token = null, productId = null;
    try {
      const r = JSON.parse(receipt);
      const payload = typeof r.Payload === "string" ? JSON.parse(r.Payload) : r.Payload;
      const inner = payload && (typeof payload.json === "string" ? JSON.parse(payload.json) : payload.json);
      token = inner?.purchaseToken || r.TransactionID || null;
      productId = inner?.productId || null;
    } catch (e) { /* not a Unity receipt */ }
    return { token: token || fallbackToken || null, productId };
  }

  async function shopState(userId) {
    const r = await pool.query(`SELECT is_pro, palladium_grams FROM spacedoku_profiles WHERE id = $1`, [userId]);
    const p = r.rows[0] || {};
    return { pro: p.is_pro === true, palladium: p.palladium_grams || 0, canBuyPalladium: await canBuyPalladium(userId) };
  }

  // GET /shop -> { pro, palladium, canBuyPalladium }
  router.get("/shop", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    try {
      return res.status(200).json({ resStatus: true, ...(await shopState(req.spaceUser.id)) });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // POST /shop/verify { productId, receipt, transactionId } -> { pro, palladium, canBuyPalladium }.
  // Checked with Google first. The same purchase twice = granted once (the app retries until it's confirmed).
  router.post("/shop/verify", spaceRateLimit(20), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const asked = String(req.body?.productId || "");
    const { token, productId: fromReceipt } = readReceipt(String(req.body?.receipt || ""), String(req.body?.transactionId || ""));
    const productId = fromReceipt || asked;
    if (!token || (productId !== PRO_PRODUCT && productId !== PALLADIUM_PRODUCT && productId !== GIFT_PRODUCT)) {
      return err(res, 400, "Invalid purchase", 1);
    }
    let giftTo = null;
    if (productId === GIFT_PRODUCT) {
      giftTo = spaceParseUuid(req.body?.giftTo);
      if (!giftTo || giftTo === me) return err(res, 400, "Who is the gift for?", 6);
    }

    let g;
    try {
      g = await googlePurchase(productId, token);
    } catch (e) {
      return err(res, 503, "Couldn't check the purchase with Google. Try again later.", 2);
    }
    if (!g) return err(res, 400, "Google doesn't know this purchase.", 3);
    if (g.purchaseState !== 0) return err(res, 409, "This payment isn't finished yet.", 4);

    if (giftTo) return verifyGift(res, me, giftTo, token, g);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO spacedoku_purchases (user_id, product_id, purchase_token, order_id, grams, made_pro)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (purchase_token) DO NOTHING RETURNING id`,
        [me, productId, token, g.orderId || null, productId === PALLADIUM_PRODUCT ? PALLADIUM_GRAMS : 0]
      );
      if (!ins.rowCount) {
        // Already granted: fine for the same player (a retry), refused for anyone else
        const old = await client.query(`SELECT user_id FROM spacedoku_purchases WHERE purchase_token = $1`, [token]);
        await client.query("ROLLBACK");
        if (old.rows[0]?.user_id !== me) return err(res, 409, "This purchase belongs to another player.", 5);
        return res.status(200).json({ resStatus: true, ...(await shopState(me)) });
      }

      const was = (await client.query(`SELECT is_pro FROM spacedoku_profiles WHERE id = $1 FOR UPDATE`, [me])).rows[0];
      const makesPro = !was.is_pro;   // PRO itself, or a free player's palladium pack ("sweet mistake")
      if (makesPro) {
        await client.query(`UPDATE spacedoku_profiles SET is_pro = TRUE WHERE id = $1`, [me]);
        await client.query(`UPDATE spacedoku_purchases SET made_pro = TRUE WHERE id = $1`, [ins.rows[0].id]);
      }
      if (productId === PALLADIUM_PRODUCT) {
        await client.query(
          `UPDATE spacedoku_profiles SET palladium_grams = palladium_grams + $2 WHERE id = $1`, [me, PALLADIUM_GRAMS]
        );
        await client.query(
          `INSERT INTO spacedoku_palladium_ledger (user_id, amount, source) VALUES ($1, $2, 'purchase')`,
          [me, PALLADIUM_GRAMS]
        );
      }
      await client.query("COMMIT");
      return res.status(200).json({ resStatus: true, ...(await shopState(me)) });
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (e2) { /* closed */ }
      return err(res, 500, "Server error", 99);
    } finally {
      client.release();
    }
  });

  // ---------- GIFT PRO ----------
  // Both friends lists have room? Then the giver and the receiver become friends (any old request row is reused).
  async function giftFriends(client, giver, receiver) {
    const pair = await client.query(
      `SELECT id, status FROM spacedoku_friendships
       WHERE LEAST(user_id, friend_id) = LEAST($1::uuid, $2::uuid)
         AND GREATEST(user_id, friend_id) = GREATEST($1::uuid, $2::uuid)`,
      [giver, receiver]
    );
    if (pair.rowCount && pair.rows[0].status === "accepted") return true;
    const blocked = await client.query(
      `SELECT 1 FROM spacedoku_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
      [giver, receiver]
    );
    if (blocked.rowCount) return false;   // blocked meanwhile (report): the gift stays, no friendship
    const room = await client.query(
      `SELECT u.id, ${CAPACITY_SQL("u")} AS cap,
              (SELECT COUNT(*) FROM spacedoku_friendships f
               WHERE f.status = 'accepted' AND (f.user_id = u.id OR f.friend_id = u.id))::int AS n
       FROM spacedoku_profiles u WHERE u.id = ANY($1::uuid[])`,
      [[giver, receiver]]
    );
    if (room.rows.some(r => r.n >= r.cap)) return false;
    if (pair.rowCount) {
      await client.query(
        `UPDATE spacedoku_friendships SET status = 'accepted', accepted_at = NOW(), declined_at = NULL, cancelled_at = NULL
         WHERE id = $1`, [pair.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO spacedoku_friendships (user_id, friend_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())`,
        [giver, receiver]
      );
    }
    return true;
  }

  // g = Google's purchase record (already checked). Answers { ...shop, gift: { name, friends, refunded } }.
  async function verifyGift(res, me, giftTo, token, g) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const old = await client.query(
        `SELECT p.user_id, p.refunded_at, gf.friends, u.username
         FROM spacedoku_purchases p
         LEFT JOIN spacedoku_gifts gf ON gf.purchase_id = p.id
         LEFT JOIN spacedoku_profiles u ON u.id = p.gift_to
         WHERE p.purchase_token = $1`, [token]
      );
      if (old.rowCount) {
        // Already handled (the app retries until Google is told it's done)
        await client.query("ROLLBACK");
        const o = old.rows[0];
        if (o.user_id !== me) return err(res, 409, "This purchase belongs to another player.", 5);
        return res.status(200).json({
          resStatus: true, ...(await shopState(me)),
          gift: { name: o.username || "", friends: o.friends === true, refunded: !!o.refunded_at }
        });
      }
      const rec = await client.query(
        `SELECT username, is_pro FROM spacedoku_profiles WHERE id = $1 FOR UPDATE`, [giftTo]
      );
      if (!rec.rowCount) {
        await client.query("ROLLBACK");
        return err(res, 404, "Player not found", 7);
      }
      const r = rec.rows[0];

      if (r.is_pro) {
        // Became PRO meanwhile: no gift, the payment goes back
        const back = await googleRefund(g.orderId);
        await client.query(
          `INSERT INTO spacedoku_purchases (user_id, product_id, purchase_token, order_id, gift_to, refunded_at)
           VALUES ($1, $2, $3, $4, $5, ${back ? "NOW()" : "NULL"})`,
          [me, GIFT_PRODUCT, token, g.orderId || null, giftTo]
        );
        await client.query("COMMIT");
        return res.status(200).json({
          resStatus: true, ...(await shopState(me)),
          gift: { name: r.username, friends: false, refunded: true, refundFailed: !back }
        });
      }

      const ins = await client.query(
        `INSERT INTO spacedoku_purchases (user_id, product_id, purchase_token, order_id, gift_to, made_pro)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id`,
        [me, GIFT_PRODUCT, token, g.orderId || null, giftTo]
      );
      await client.query(`UPDATE spacedoku_profiles SET is_pro = TRUE WHERE id = $1`, [giftTo]);
      const friends = await giftFriends(client, me, giftTo);
      await client.query(
        `INSERT INTO spacedoku_gifts (purchase_id, giver_id, receiver_id, friends) VALUES ($1, $2, $3, $4)`,
        [ins.rows[0].id, me, giftTo, friends]
      );
      await client.query("COMMIT");
      return res.status(200).json({
        resStatus: true, ...(await shopState(me)),
        gift: { name: r.username, friends, refunded: false }
      });
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (e2) { /* closed */ }
      return err(res, 500, "Server error", 99);
    } finally {
      client.release();
    }
  }

  // GET /shop/gift/:id -> { name, pro } checked right before paying
  router.get("/shop/gift/:id", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const id = spaceParseUuid(req.params.id);
    if (!id || id === req.spaceUser.id) return err(res, 400, "Invalid player", 1);
    try {
      const r = await pool.query(
        `SELECT username, is_pro FROM spacedoku_profiles WHERE id = $1`, [id]
      );
      if (!r.rowCount) return err(res, 404, "Player not found", 2);
      const blocked = await pool.query(
        `SELECT 1 FROM spacedoku_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
        [req.spaceUser.id, id]
      );
      if (blocked.rowCount) return err(res, 403, "You can't send a gift to this player.", 3);
      return res.status(200).json({ resStatus: true, name: r.rows[0].username, pro: r.rows[0].is_pro === true });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // GET /shop/gifts -> popups when the app opens:
  //  received: PRO gifts you got · full: gifts you gave while your friends list was full
  router.get("/shop/gifts", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    try {
      const got = await pool.query(
        `SELECT g.id, g.giver_id, u.username AS name,
                EXISTS (SELECT 1 FROM spacedoku_friendships f WHERE f.status = 'accepted'
                        AND LEAST(f.user_id, f.friend_id) = LEAST(g.giver_id, g.receiver_id)
                        AND GREATEST(f.user_id, f.friend_id) = GREATEST(g.giver_id, g.receiver_id)) AS friends
         FROM spacedoku_gifts g
         JOIN spacedoku_purchases p ON p.id = g.purchase_id AND p.refunded_at IS NULL
         JOIN spacedoku_profiles u ON u.id = g.giver_id
         WHERE g.receiver_id = $1 AND NOT g.receiver_seen
         ORDER BY g.id`, [me]
      );
      const full = await pool.query(
        `SELECT g.id, u.username AS name
         FROM spacedoku_gifts g
         JOIN spacedoku_profiles u ON u.id = g.receiver_id
         JOIN spacedoku_profiles me ON me.id = g.giver_id
         WHERE g.giver_id = $1 AND NOT g.friends AND NOT g.giver_seen AND NOT me.is_pro
         ORDER BY g.id`, [me]
      );
      return res.status(200).json({
        resStatus: true,
        received: got.rows.map(x => ({ id: Number(x.id), fromId: x.giver_id, fromName: x.name, friends: x.friends })),
        full: full.rows.map(x => ({ id: Number(x.id), name: x.name }))
      });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // POST /shop/gifts/seen { received: [ids], full: [ids] }
  router.post("/shop/gifts/seen", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const ids = v => (Array.isArray(v) ? v.map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 50) : []);
    try {
      const a = ids(req.body?.received), b = ids(req.body?.full);
      if (a.length) await pool.query(
        `UPDATE spacedoku_gifts SET receiver_seen = TRUE WHERE receiver_id = $1 AND id = ANY($2::bigint[])`, [me, a]);
      if (b.length) await pool.query(
        `UPDATE spacedoku_gifts SET giver_seen = TRUE WHERE giver_id = $1 AND id = ANY($2::bigint[])`, [me, b]);
      return res.status(200).json({ resStatus: true });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // Refund → take it back: palladium (not below 0) and PRO if this purchase gave it (and no other one did).
  async function refund(token) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query(
        `UPDATE spacedoku_purchases SET refunded_at = NOW()
         WHERE purchase_token = $1 AND refunded_at IS NULL
         RETURNING user_id, product_id, grams, made_pro, gift_to`, [token]
      );
      if (!r.rowCount) { await client.query("ROLLBACK"); return; }
      const p = r.rows[0];
      if (p.grams > 0) {
        await client.query(
          `UPDATE spacedoku_profiles SET palladium_grams = GREATEST(0, palladium_grams - $2) WHERE id = $1`,
          [p.user_id, p.grams]
        );
      }
      if (p.made_pro) {
        // A gift's PRO belongs to the receiver. Still PRO if another purchase or gift (not refunded) made them PRO.
        const owner = p.gift_to || p.user_id;
        const other = await client.query(
          `SELECT 1 FROM spacedoku_purchases
           WHERE made_pro AND refunded_at IS NULL
             AND ((user_id = $1 AND gift_to IS NULL) OR gift_to = $1)`, [owner]
        );
        if (!other.rowCount) await client.query(`UPDATE spacedoku_profiles SET is_pro = FALSE WHERE id = $1`, [owner]);
      } else if (p.product_id === PRO_PRODUCT) {
        // PRO bought while already PRO through a palladium pack: refund of that one changes nothing
      }
      await client.query("COMMIT");
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (e2) { /* closed */ }
    } finally {
      client.release();
    }
  }

  // POST /shop/rtdn?token=SECRET  (Google Cloud Pub/Sub push). Always answers 200 so Google doesn't resend.
  router.post("/shop/rtdn", async (req, res) => {
    const secret = process.env.SPACEDOKU_RTDN_TOKEN;
    if (!secret || req.query.token !== secret) return res.status(403).end();
    try {
      const data = req.body?.message?.data;
      const msg = data ? JSON.parse(Buffer.from(data, "base64").toString("utf8")) : null;
      if (msg && msg.packageName === PACKAGE && msg.voidedPurchaseNotification?.purchaseToken) {
        await refund(msg.voidedPurchaseNotification.purchaseToken);
      }
    } catch (e) { /* bad message: ignore */ }
    return res.status(200).end();
  });

  // GET /puzzle for a free player: the next unsolved free puzzle of the level, or a PRO error (sent here).
  // -> puzzle row, or null when the answer was already sent.
  async function freePuzzle(res, userId, difficulty) {
    const r = await pool.query(
      `SELECT p.id, p.difficulty, p.size, p.regions, p.solution
       FROM spacedoku_puzzles p
       WHERE p.id IN ${FREE_IDS_SQL("$1")}
         AND NOT EXISTS (SELECT 1 FROM spacedoku_solved_logs l WHERE l.user_id = $2 AND l.puzzle_id = p.id)
       ORDER BY p.id LIMIT 1`,
      [difficulty, userId]
    );
    if (r.rowCount) return r.rows[0];
    return dailyFreePuzzle(res, userId, difficulty);
  }

  // Free puzzles of this level done: today's extra puzzle (1 a day, any level), or a PRO error (sent here).
  async function dailyFreePuzzle(res, userId, difficulty) {
    const today = await pool.query(
      `SELECT p.id, p.difficulty, p.size, p.regions, p.solution,
              EXISTS (SELECT 1 FROM spacedoku_solved_logs l WHERE l.user_id = $1 AND l.puzzle_id = p.id) AS solved
       FROM spacedoku_free_daily d JOIN spacedoku_puzzles p ON p.id = d.puzzle_id
       WHERE d.user_id = $1 AND d.day = ${TODAY_SQL}`,
      [userId]
    );
    if (today.rowCount) {
      const t = today.rows[0];
      if (t.solved) {
        proError(res, "You've played today's free puzzle. Come back tomorrow, or get PRO to play every puzzle.");
        return null;
      }
      if (t.difficulty !== difficulty) {
        proError(res, "Today's free puzzle is waiting in " + t.difficulty[0].toUpperCase() + t.difficulty.slice(1) +
          ". Get PRO to play every puzzle.");
        return null;
      }
      const { solved, ...puzzle } = t;
      return puzzle;
    }
    const r = await pool.query(
      `SELECT p.id, p.difficulty, p.size, p.regions, p.solution
       FROM spacedoku_puzzles p
       WHERE p.difficulty = $1
         AND p.id NOT IN ${FREE_IDS_SQL("$1")}
         AND NOT EXISTS (SELECT 1 FROM spacedoku_solved_logs l WHERE l.user_id = $2 AND l.puzzle_id = p.id)
       ORDER BY random() LIMIT 1`,
      [difficulty, userId]
    );
    if (!r.rowCount) {
      proError(res, "Get PRO to play every puzzle.");
      return null;
    }
    const ins = await pool.query(
      `INSERT INTO spacedoku_free_daily (user_id, day, puzzle_id) VALUES ($1, ${TODAY_SQL}, $2)
       ON CONFLICT (user_id, day) DO NOTHING`,
      [userId, r.rows[0].id]
    );
    if (!ins.rowCount) return dailyFreePuzzle(res, userId, difficulty);   // taken a moment ago (two taps)
    return r.rows[0];
  }

  // Free player: is today's extra puzzle still there? (not taken yet, or taken and not solved yet)
  async function freeToday(userId) {
    const r = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM spacedoku_solved_logs l WHERE l.user_id = $1 AND l.puzzle_id = d.puzzle_id) AS solved
       FROM spacedoku_free_daily d WHERE d.user_id = $1 AND d.day = ${TODAY_SQL}`,
      [userId]
    );
    return r.rowCount === 0 || r.rows[0].solved === false;
  }

  return { isPro, freeLeft, freeToday, freePuzzle, canBuyPalladium, radioOpen, proError, CAPACITY_SQL, FREE_IDS_SQL, FREE_PUZZLES };
};
