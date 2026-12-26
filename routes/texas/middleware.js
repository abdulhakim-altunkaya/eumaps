// Texas: rate limit + login check
const { pool } = require("../../db");
const { TEXAS_TOKEN_RE } = require("./config");
const { texasGetIp } = require("./helpers");

// ── RATE LIMITER ───────────────────────────────────────────────────────────
const texasRateStore = Object.create(null);
function texasRateLimit(limitPerMinute) {
  return function (req, res, next) {
    const key = texasGetIp(req) + "|" + limitPerMinute;
    const now = Date.now();
    const w = texasRateStore[key];
    if (!w || now - w.start > 60_000) {
      texasRateStore[key] = { count: 1, start: now };
      return next();
    }
    w.count++;
    if (w.count > limitPerMinute) {
      return res.status(429).json({ resStatus: false, resMessage: "Çok fazla istek, biraz bekle", resErrorCode: 429 });
    }
    next();
  };
}

// ── AUTH MIDDLEWARE (Bearer token) ─────────────────────────────────────────
async function texasRequireAuth(req, res, next) {
  const texasAuthHeader = req.headers["authorization"] || "";
  const texasAuthToken = texasAuthHeader.startsWith("Bearer ") ? texasAuthHeader.slice(7).trim() : "";
  if (!TEXAS_TOKEN_RE.test(texasAuthToken)) {
    return res.status(401).json({ resStatus: false, resMessage: "Giriş yapmalısın", resErrorCode: 1 });
  }
  try {
    const texasAuthResult = await pool.query(
      `SELECT s.id AS session_id, s.expires_at, u.id AS user_id,
              COALESCE(u.custom_name, u.display_name) AS display_name
       FROM texas_sessions s
       JOIN texas_users u ON u.id = s.user_id
       WHERE s.token = $1 LIMIT 1`,
      [texasAuthToken]
    );
    if (!texasAuthResult.rowCount) {
      return res.status(401).json({ resStatus: false, resMessage: "Oturum geçersiz, tekrar giriş yap", resErrorCode: 2 });
    }
    const texasSession = texasAuthResult.rows[0];
    if (new Date(texasSession.expires_at) < new Date()) {
      await pool.query(`DELETE FROM texas_sessions WHERE id = $1`, [texasSession.session_id]);
      return res.status(401).json({ resStatus: false, resMessage: "Oturum süresi doldu, tekrar giriş yap", resErrorCode: 3 });
    }
    req.texasUser = {
      id: texasSession.user_id,
      displayName: texasSession.display_name,
      sessionId: texasSession.session_id
    };
    next();
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
}

module.exports = { texasRateLimit, texasRequireAuth };
