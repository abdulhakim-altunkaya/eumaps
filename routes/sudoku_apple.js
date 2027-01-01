// Sudoku Town: SIGN IN WITH APPLE (iPhone app).
// POST /auth/apple { identityToken, authorizationCode } -> { token, user } (same answer as /auth/google).
// The identity token is checked with Apple's public keys. sub = the player's Apple user id (sudoku_profiles.apple_user_id).
// The authorization code is traded for a refresh token, so deleting the account can revoke the Apple link
// (Apple requires this). Without the Sign in with Apple key in .env, sign-in still works; only that step is skipped.
// A deleted account's Apple link becomes "deleted:<id>", so the same Apple ID then starts a new account.
// Loaded from routes/sudoku.js: const sudokuAppleApi = require("./sudoku_apple")({ ...helpers }).

const crypto = require("crypto");
const axios = require("axios");
const { es256Jwt, jwtParts } = require("./sudoku_apple_jwt");

module.exports = function sudokuApple(h) {
  const { router, pool, sudokuRateLimit, sudokuProfileDto, SUDOKU_PROFILE_COLS, SUDOKU_SESSION_MS } = h;

  const BUNDLE = "com.sudokutown.app";
  const ISSUER = "https://appleid.apple.com";
  const err = (res, code, msg, n) => res.status(code).json({ resStatus: false, resMessage: msg, resErrorCode: n });

  // Apple's public keys, kept 1 hour (fetched again at once for an unknown key id)
  let keys = { list: [], at: 0 };
  async function appleKey(kid) {
    const fresh = Date.now() - keys.at < 60 * 60 * 1000;
    const known = fresh && keys.list.find(x => x.kid === kid);
    if (known) return known;
    const r = await axios.get(ISSUER + "/auth/keys", { timeout: 10000 });
    keys = { list: r.data?.keys || [], at: Date.now() };
    return keys.list.find(x => x.kid === kid) || null;
  }

  // identity token -> Apple user id (sub). Throws if it isn't a valid Sudoku Town token from Apple.
  async function verifyIdentity(idToken) {
    const { header, payload, signed, signature } = jwtParts(idToken);
    if (header.alg !== "RS256") throw new Error("alg");
    const jwk = await appleKey(header.kid);
    if (!jwk) throw new Error("key");
    const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
    if (!crypto.verify("RSA-SHA256", Buffer.from(signed), key, signature)) throw new Error("signature");
    const now = Math.floor(Date.now() / 1000);
    if (payload.iss !== ISSUER || payload.aud !== BUNDLE || !(payload.exp > now)) throw new Error("claims");
    const sub = String(payload.sub || "").trim();
    if (!sub || sub.length > 255) throw new Error("sub");
    return sub;
  }

  // Sign in with Apple key (.env) -> client secret, or null when it isn't set
  function clientSecret() {
    const team = process.env.SUDOKU_APPLE_TEAM_ID;
    const kid = process.env.SUDOKU_APPLE_SIGNIN_KEY_ID;
    const pem = (process.env.SUDOKU_APPLE_SIGNIN_PRIVATE_KEY || "").replace(/\\n/g, "\n");
    if (!team || !kid || !pem) return null;
    const now = Math.floor(Date.now() / 1000);
    return es256Jwt(kid, { iss: team, iat: now, exp: now + 300, aud: ISSUER, sub: BUNDLE }, pem);
  }

  const form = o => new URLSearchParams(o).toString();
  const FORM = { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 };

  // authorization code -> refresh token (null when not possible)
  async function refreshToken(code) {
    const secret = clientSecret();
    if (!secret || !code) return null;
    try {
      const r = await axios.post(ISSUER + "/auth/token",
        form({ client_id: BUNDLE, client_secret: secret, code, grant_type: "authorization_code" }), FORM);
      return r.data?.refresh_token || null;
    } catch (e) {
      return null;
    }
  }

  // Account deleted (sudoku_account.js): Apple removes Sudoku Town from the player's Apple ID. Never throws.
  async function revoke(token) {
    const secret = clientSecret();
    if (!secret || !token) return false;
    try {
      await axios.post(ISSUER + "/auth/revoke",
        form({ client_id: BUNDLE, client_secret: secret, token, token_type_hint: "refresh_token" }), FORM);
      return true;
    } catch (e) {
      return false;
    }
  }

  router.post("/auth/apple", sudokuRateLimit(10), async (req, res) => {
    const idToken = String(req.body?.identityToken || "").trim();
    const code = String(req.body?.authorizationCode || "").trim().slice(0, 1024);
    if (!idToken || idToken.length > 4096) return err(res, 400, "Missing Apple sign-in", 1);

    let appleId;
    try {
      appleId = await verifyIdentity(idToken);
    } catch (e) {
      return err(res, 401, "Apple verification failed", 2);
    }

    try {
      // The app asks Apple for no name: "Player" until the player renames
      const profile = await pool.query(
        `INSERT INTO sudoku_profiles (apple_user_id, username, invite_until)
         VALUES ($1, 'Player', NOW() + INTERVAL '7 days')
         ON CONFLICT (apple_user_id)
         DO UPDATE SET last_login_at = NOW()
         RETURNING ${SUDOKU_PROFILE_COLS}, deletion_requested`,
        [appleId]
      );
      const p = profile.rows[0];
      if (p.deletion_requested) {
        return err(res, 403, "This account is scheduled for deletion. Write to drysoftware1@gmail.com to restore it.", 10);
      }

      const refresh = await refreshToken(code);
      if (refresh) await pool.query(`UPDATE sudoku_profiles SET apple_refresh_token = $2 WHERE id = $1`, [p.id, refresh]);

      await pool.query(`DELETE FROM sudoku_sessions WHERE user_id = $1 AND expires_at < NOW()`, [p.id]);
      const token = crypto.randomBytes(64).toString("hex");
      await pool.query(
        `INSERT INTO sudoku_sessions (user_id, token, expires_at) VALUES ($1, $2, $3)`,
        [p.id, token, new Date(Date.now() + SUDOKU_SESSION_MS)]
      );
      return res.status(200).json({ resStatus: true, resMessage: "Logged in", token, user: sudokuProfileDto(p) });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  return { revoke };
};
