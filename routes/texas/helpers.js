// Texas: small shared functions
const { supabase } = require("../../db");
const { TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_LINK_SEC } = require("./config");

function texasGetIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (cf) return cf.trim();
  const xf = req.headers["x-forwarded-for"];
  let ip = xf ? xf.split(",")[0].trim() : req.socket?.remoteAddress || req.ip;
  if (ip?.startsWith("::ffff:")) ip = ip.slice(7);
  return ip || "unknown";
}

function texasAppVersion(req) {
  const v = parseInt(req.query.appVersion, 10);
  return Number.isInteger(v) && v > 0 ? v : 1;
}

// Short forms count the same as long forms: "don't" = "do not", "I'm" = "I am".
function texasExpand(s) {
  return s
    .replace(/\bcan't\b/g, "cannot").replace(/\bcan not\b/g, "cannot")
    .replace(/\bwon't\b/g, "will not").replace(/\bshan't\b/g, "shall not")
    .replace(/n't\b/g, " not")
    .replace(/\blet's\b/g, "let us")
    .replace(/\b(i)'m\b/g, "$1 am")
    .replace(/\b(you|we|they)'re\b/g, "$1 are")
    .replace(/\b(i|you|we|they)'ve\b/g, "$1 have")
    .replace(/\b(i|you|he|she|it|we|they|there|that)'ll\b/g, "$1 will")
    .replace(/\b(i|you|he|she|we|they)'d\b/g, "$1 would")
    .replace(/\b(he|she|it|that|there|here|what|where|who|when|how)'s\b/g, "$1 is");
}

// Strict spelling: ı and i are different letters here (toLowerCase turns I into i, never into ı).
function texasNormalize(s) {
  return texasExpand(String(s || "").normalize("NFC").replace(/[’‘`´]/g, "'").toLowerCase())
    .replace(/(^|[^\p{L}])'|'(?=[^\p{L}]|$)/gu, "$1") // quotes, not the apostrophe inside a word
    .replace(/[.,!?;:"“”()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function texasParseId(raw) {
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 && String(n) === String(raw) ? n : null;
}

// Grammar rule card -> always the same shape for the app
function texasRuleDto(r) {
  const o = r && typeof r === "object" ? r : {};
  return {
    title: String(o.title || ""),
    intro: String(o.intro || ""),
    rows: Array.isArray(o.rows) ? o.rows.map(String) : [],
    note: String(o.note || ""),
    audio: String(o.audio || "")   // optional 🔊 on the first grammar card
  };
}

// Private bucket: the DB keeps the file path, the app gets a short-lived signed link.
async function texasAvatarLink(filePath) {
  if (!filePath) return "";
  try {
    const { data, error } = await supabase.storage
      .from(TEXAS_AVATAR_BUCKET)
      .createSignedUrl(filePath, TEXAS_AVATAR_LINK_SEC);
    return error || !data ? "" : data.signedUrl;
  } catch (e) {
    return "";
  }
}

// Turkish short dates inside SQL: "26 Ara"  (x = a timestamp expression in Istanbul time)
const TEXAS_MONTHS_SHORT = "ARRAY['Oca','Şub','Mar','Nis','May','Haz','Tem','Ağu','Eyl','Eki','Kas','Ara']";
const TEXAS_MONTHS_LONG  = "ARRAY['Ocak','Şubat','Mart','Nisan','Mayıs','Haziran','Temmuz','Ağustos','Eylül','Ekim','Kasım','Aralık']";
function texasDaySql(x) {
  return `(EXTRACT(DAY FROM ${x})::int || ' ' || (${TEXAS_MONTHS_SHORT})[EXTRACT(MONTH FROM ${x})::int])`;
}
function texasLongDateSql(x) {
  return `(EXTRACT(DAY FROM ${x})::int || ' ' || (${TEXAS_MONTHS_LONG})[EXTRACT(MONTH FROM ${x})::int] || ' ' || EXTRACT(YEAR FROM ${x})::int)`;
}

module.exports = {
  texasGetIp, texasAppVersion, texasNormalize, texasParseId, texasRuleDto, texasAvatarLink,
  texasDaySql, texasLongDateSql
};
