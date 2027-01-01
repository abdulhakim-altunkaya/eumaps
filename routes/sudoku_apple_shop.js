// Sudoku Town: App Store purchases (iPhone app).
// POST /shop/verify with platform "apple" (sudoku_pro.js) calls check(): the transaction is read from Apple
// (App Store Server API, In-App Purchase key in .env). Production first, then Sandbox (TestFlight + App Review).
// Saved as purchase_token "apple:<original transaction id>", so the same purchase is granted only once.
// Refunds: App Store Server Notifications -> POST /shop/apple-notify. The message is only a hint: the
// transaction is read again from Apple and taken back only if Apple says it was refunded.
// Apple doesn't let us refund: a gift for someone who became PRO meanwhile stays paid (refundFailed).
// Loaded from routes/sudoku_pro.js.

const axios = require("axios");
const { es256Jwt, jwtParts } = require("./sudoku_apple_jwt");

module.exports = function sudokuAppleShop(h) {
  const { router, refund, BUNDLE } = h;

  const HOSTS = ["https://api.storekit.itunes.apple.com", "https://api.storekit-sandbox.itunes.apple.com"];
  let tokenCache = { value: null, exp: 0 };

  function apiToken() {
    const now = Math.floor(Date.now() / 1000);
    if (tokenCache.value && tokenCache.exp > now + 60) return tokenCache.value;
    const kid = process.env.SUDOKU_APPLE_IAP_KEY_ID;
    const issuer = process.env.SUDOKU_APPLE_IAP_ISSUER_ID;
    const pem = (process.env.SUDOKU_APPLE_IAP_PRIVATE_KEY || "").replace(/\\n/g, "\n");
    if (!kid || !issuer || !pem) throw new Error("App Store key is not set");
    const exp = now + 1200;
    tokenCache = { value: es256Jwt(kid, { iss: issuer, iat: now, exp, aud: "appstoreconnect-v1", bid: BUNDLE }, pem), exp };
    return tokenCache.value;
  }

  // Apple's transaction record, or null when Apple doesn't know it. Throws when Apple can't be reached.
  async function transaction(id) {
    const headers = { Authorization: "Bearer " + apiToken() };
    for (const host of HOSTS) {
      const r = await axios.get(host + "/inApps/v1/transactions/" + encodeURIComponent(id),
        { headers, timeout: 15000, validateStatus: () => true });
      if (r.status === 200 && r.data?.signedTransactionInfo) return jwtParts(r.data.signedTransactionInfo).payload;
      if (r.status !== 404 && r.status !== 400) throw new Error("App Store answered " + r.status);
    }
    return null;
  }

  // Unity transaction id (or receipt) -> { token, productId, orderId } or { status, error, code }
  async function check(transactionId, receipt) {
    let id = transactionId;
    if (!id) {
      try { id = String(JSON.parse(receipt).TransactionID || ""); } catch (e) { id = ""; }
    }
    if (!/^\d{1,40}$/.test(id)) return { status: 400, error: "Invalid purchase", code: 1 };
    let t;
    try {
      t = await transaction(id);
    } catch (e) {
      return { status: 503, error: "Couldn't check the purchase with Apple. Try again later.", code: 2 };
    }
    if (!t || t.bundleId !== BUNDLE) return { status: 400, error: "Apple doesn't know this purchase.", code: 3 };
    if (t.revocationDate) return { status: 409, error: "This purchase was refunded.", code: 4 };
    return { token: "apple:" + t.originalTransactionId, productId: String(t.productId || ""), orderId: String(t.transactionId) };
  }

  // POST /shop/apple-notify (App Store Server Notifications V2). Always answers 200 so Apple doesn't resend.
  router.post("/shop/apple-notify", async (req, res) => {
    try {
      const n = jwtParts(req.body?.signedPayload).payload;
      if ((n.notificationType === "REFUND" || n.notificationType === "REVOKE") && n.data?.bundleId === BUNDLE) {
        const info = jwtParts(n.data.signedTransactionInfo).payload;
        const t = await transaction(String(info.transactionId || ""));   // ask Apple, don't trust the message
        if (t && t.bundleId === BUNDLE && t.revocationDate) await refund("apple:" + t.originalTransactionId);
      }
    } catch (e) { /* bad message: ignore */ }
    return res.status(200).end();
  });

  return { check };
};
