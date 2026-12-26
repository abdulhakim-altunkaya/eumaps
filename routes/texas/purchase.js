// Texas: full version (texas_full)
const express = require("express");
const { pool } = require("../../db");
const { texasAchCheck } = require("./achievements");
const { texasAppVersion } = require("./helpers");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  FULL VERSION (€7 one-time Google Play purchase: texas_full)
//  Free: the first 3 lessons on the path. Everything else needs is_full.
const { JWT: TexasPlayJWT } = require("google-auth-library");
const TEXAS_PACKAGE = "com.texas.app";
const TEXAS_FULL_PRODUCT = "texas_full";
const TEXAS_FREE_LESSONS = 3;
const TEXAS_PLAY_API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + TEXAS_PACKAGE;

// Google Play Developer API client (service account from .env)
let texasPlayClient = null;
function texasPlay() {
  if (!texasPlayClient) {
    texasPlayClient = new TexasPlayJWT({
      email: process.env.TEXAS_PLAY_CLIENT_EMAIL,
      key: String(process.env.TEXAS_PLAY_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
      scopes: ["https://www.googleapis.com/auth/androidpublisher"]
    });
  }
  return texasPlayClient;
}

async function texasIsFull(userId) {
  const r = await pool.query(`SELECT is_full FROM texas_users WHERE id = $1`, [userId]);
  return r.rowCount > 0 && r.rows[0].is_full === true;
}

// Ids of the free lessons: the first 3 on the path (same order as the home screen)
async function texasFreeExerciseIds(appVersion) {
  const r = await pool.query(
    `SELECT e.id
     FROM texas_exercises e
     JOIN texas_levels l ON l.id = e.level_id
     WHERE e.is_active = TRUE AND e.min_app_version <= $1
     ORDER BY l.sort_order, e.sort_order, e.id
     LIMIT ${TEXAS_FREE_LESSONS}`,
    [appVersion]
  );
  return new Set(r.rows.map(x => Number(x.id)));
}

// Body: { productId, purchaseToken, orderId }  -> { full: true }
// Checks the purchase with Google, links it to this account (one purchase = one account),
// acknowledges it (unacknowledged purchases are refunded after 3 days) and unlocks.
router.post("/purchase", texasRateLimit(20), texasRequireAuth, async (req, res) => {
  const texasPuProduct = String(req.body?.productId || "");
  const texasPuToken = String(req.body?.purchaseToken || "");
  const texasPuMe = req.texasUser.id;
  if (texasPuProduct !== TEXAS_FULL_PRODUCT || texasPuToken.length < 20 || texasPuToken.length > 4096) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz satın alma", resErrorCode: 1 });
  }
  const texasPuUrl = TEXAS_PLAY_API + "/purchases/products/" + encodeURIComponent(texasPuProduct) +
    "/tokens/" + encodeURIComponent(texasPuToken);
  try {
    let texasPuInfo;
    try {
      texasPuInfo = (await texasPlay().request({ url: texasPuUrl, method: "GET" })).data;
    } catch (e) {
      const code = e?.response?.status;
      if (code === 400 || code === 404 || code === 410) {
        return res.status(400).json({ resStatus: false, resMessage: "Google bu satın almayı bulamadı", resErrorCode: 2 });
      }
      return res.status(502).json({ resStatus: false, resMessage: "Google Play'e ulaşılamadı, tekrar dene", resErrorCode: 3 });
    }

    // 0 = purchased, 1 = canceled, 2 = pending (e.g. cash payment not done yet)
    if (texasPuInfo.purchaseState === 2) {
      return res.status(409).json({ resStatus: false, resMessage: "Ödeme hâlâ bekliyor", resErrorCode: 4 });
    }
    if (texasPuInfo.purchaseState !== 0) {
      return res.status(409).json({ resStatus: false, resMessage: "Bu satın alma iptal edildi", resErrorCode: 5 });
    }

    // Link the token to this account; a token already linked to another account is refused
    await pool.query(
      `INSERT INTO texas_purchases (user_id, product_id, order_id, purchase_token)
       VALUES ($1, $2, $3, $4) ON CONFLICT (purchase_token) DO NOTHING`,
      [texasPuMe, texasPuProduct, texasPuInfo.orderId || null, texasPuToken]
    );
    const texasPuRow = await pool.query(
      `SELECT user_id, state FROM texas_purchases WHERE purchase_token = $1`, [texasPuToken]
    );
    const texasPuOwner = texasPuRow.rows[0];
    if (!texasPuOwner || Number(texasPuOwner.user_id) !== Number(texasPuMe)) {
      return res.status(409).json({ resStatus: false, resMessage: "Bu satın alma başka bir Texas hesabına ait", resErrorCode: 6 });
    }
    if (texasPuOwner.state === "voided") {
      return res.status(409).json({ resStatus: false, resMessage: "Bu satın alma iade edildi", resErrorCode: 7 });
    }

    // Acknowledge with Google (once)
    if (texasPuInfo.acknowledgementState === 0) {
      try {
        await texasPlay().request({ url: texasPuUrl + ":acknowledge", method: "POST", data: {} });
      } catch (e) { /* the app confirms too; Google retries pending purchases */ }
    }

    await pool.query(`UPDATE texas_users SET is_full = TRUE WHERE id = $1`, [texasPuMe]);
    texasAchCheck(texasPuMe, texasAppVersion(req));
    return res.status(200).json({ resStatus: true, full: true });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Refunds / chargebacks: once a day ask Google for voided purchases (last 30 days) and lock those accounts again.
async function texasCheckVoided() {
  if (!process.env.TEXAS_PLAY_CLIENT_EMAIL) return;
  try {
    const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
    let pageToken = "";
    do {
      const url = TEXAS_PLAY_API + "/purchases/voidedpurchases?startTime=" + since +
        (pageToken ? "&token=" + encodeURIComponent(pageToken) : "");
      const data = (await texasPlay().request({ url, method: "GET" })).data || {};
      for (const v of data.voidedPurchases || []) {
        const r = await pool.query(
          `UPDATE texas_purchases SET state = 'voided', voided_at = NOW()
           WHERE purchase_token = $1 AND state <> 'voided' RETURNING user_id`,
          [v.purchaseToken]
        );
        for (const row of r.rows) {
          await pool.query(
            `UPDATE texas_users SET is_full = FALSE
             WHERE id = $1 AND NOT EXISTS (
               SELECT 1 FROM texas_purchases WHERE user_id = $1 AND state = 'purchased')`,
            [row.user_id]
          );
        }
      }
      pageToken = data.tokenPagination?.nextPageToken || "";
    } while (pageToken);
  } catch (e) {
    console.error("Texas voided purchases check failed:", e?.response?.status || e.message);
  }
}
setTimeout(texasCheckVoided, 60 * 1000);
setInterval(texasCheckVoided, 24 * 60 * 60 * 1000);

module.exports = { router, TEXAS_FREE_LESSONS, texasIsFull, texasFreeExerciseIds };
