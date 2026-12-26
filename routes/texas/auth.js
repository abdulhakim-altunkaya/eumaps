// Texas: sign-in with Google Play Games
const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const { pool } = require("../../db");
const { TEXAS_SESSION_MS, TEXAS_WEB_CLIENT_ID, TEXAS_WEB_CLIENT_SECRET } = require("./config");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

// Unity sends the Play Games server auth code; we exchange it with Google.
router.post("/auth/google", texasRateLimit(10), async (req, res) => {
  const texasLoginCode = String(req.body?.serverAuthCode || "").trim();
  if (!texasLoginCode || texasLoginCode.length > 2048) {
    return res.status(400).json({ resStatus: false, resMessage: "Giriş kodu eksik", resErrorCode: 1 });
  }
  if (!TEXAS_WEB_CLIENT_ID || !TEXAS_WEB_CLIENT_SECRET) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu ayarları eksik", resErrorCode: 98 });
  }

  let texasLoginAccessToken;
  try {
    const texasLoginTokenRes = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        code: texasLoginCode,
        client_id: TEXAS_WEB_CLIENT_ID,
        client_secret: TEXAS_WEB_CLIENT_SECRET,
        redirect_uri: "",
        grant_type: "authorization_code"
      }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }
    );
    texasLoginAccessToken = texasLoginTokenRes.data?.access_token;
  } catch (err) {
    return res.status(401).json({ resStatus: false, resMessage: "Google girişi doğrulanamadı", resErrorCode: 2 });
  }
  if (!texasLoginAccessToken) {
    return res.status(401).json({ resStatus: false, resMessage: "Google girişi doğrulanamadı", resErrorCode: 2 });
  }

  let texasLoginPlayerId, texasLoginDisplayName;
  try {
    const texasLoginPlayerRes = await axios.get(
      "https://games.googleapis.com/games/v1/players/me",
      { headers: { Authorization: `Bearer ${texasLoginAccessToken}` }, timeout: 10000 }
    );
    texasLoginPlayerId = String(texasLoginPlayerRes.data?.playerId || "").trim();
    texasLoginDisplayName = String(texasLoginPlayerRes.data?.displayName || "Oyuncu").trim().slice(0, 60) || "Oyuncu";
  } catch (err) {
    return res.status(401).json({ resStatus: false, resMessage: "Oyuncu bilgisi alınamadı", resErrorCode: 3 });
  }
  if (!texasLoginPlayerId) {
    return res.status(401).json({ resStatus: false, resMessage: "Oyuncu bilgisi alınamadı", resErrorCode: 3 });
  }

  try {
    const texasLoginUser = await pool.query(
      `INSERT INTO texas_users (google_player_id, display_name)
       VALUES ($1, $2)
       ON CONFLICT (google_player_id)
       DO UPDATE SET display_name = EXCLUDED.display_name, last_login_at = NOW()
       RETURNING id, COALESCE(custom_name, display_name) AS display_name`,
      [texasLoginPlayerId, texasLoginDisplayName]
    );
    const texasLoginUserId = texasLoginUser.rows[0].id;

    await pool.query(`DELETE FROM texas_sessions WHERE user_id = $1 AND expires_at < NOW()`, [texasLoginUserId]);

    const texasLoginToken = crypto.randomBytes(64).toString("hex");
    await pool.query(
      `INSERT INTO texas_sessions (user_id, token, expires_at) VALUES ($1, $2, $3)`,
      [texasLoginUserId, texasLoginToken, new Date(Date.now() + TEXAS_SESSION_MS)]
    );

    return res.status(200).json({
      resStatus: true,
      resMessage: "Giriş yapıldı",
      token: texasLoginToken,
      user: { id: texasLoginUserId, displayName: texasLoginUser.rows[0].display_name }
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

router.get("/auth/me", texasRateLimit(60), texasRequireAuth, (req, res) => {
  return res.status(200).json({
    resStatus: true,
    user: { id: req.texasUser.id, displayName: req.texasUser.displayName }
  });
});

router.post("/auth/logout", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  try {
    await pool.query(`DELETE FROM texas_sessions WHERE id = $1`, [req.texasUser.sessionId]);
    return res.status(200).json({ resStatus: true, resMessage: "Çıkış yapıldı" });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router };
