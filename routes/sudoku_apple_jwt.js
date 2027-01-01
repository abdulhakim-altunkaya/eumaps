// Sudoku Town: small JWT helpers for Apple (Sign in with Apple + App Store Server API). No extra packages.
// Used by routes/sudoku_apple.js and routes/sudoku_apple_shop.js.

const crypto = require("crypto");

const b64url = buf => Buffer.from(buf).toString("base64url");

// ES256 token signed with an Apple .p8 key
function es256Jwt(kid, payload, pem) {
  const head = b64url(JSON.stringify({ alg: "ES256", kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), { key: pem, dsaEncoding: "ieee-p1363" });
  return head + "." + body + "." + b64url(sig);
}

// "a.b.c" -> { header, payload, signed, signature }. Throws on a broken token.
function jwtParts(token) {
  const p = String(token || "").split(".");
  if (p.length !== 3) throw new Error("Not a JWT");
  return {
    header: JSON.parse(Buffer.from(p[0], "base64url").toString("utf8")),
    payload: JSON.parse(Buffer.from(p[1], "base64url").toString("utf8")),
    signed: p[0] + "." + p[1],
    signature: Buffer.from(p[2], "base64url")
  };
}

module.exports = { es256Jwt, jwtParts };
