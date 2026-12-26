// Texas: question reports
const express = require("express");
const { pool } = require("../../db");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  REPORTS (🚩 on a question)
const TEXAS_REPORT_CATEGORIES = ["translation", "audio", "spelling", "other"];

router.post("/reports", texasRateLimit(10), texasRequireAuth, async (req, res) => {
  const texasRepQuestionId = Number(req.body?.questionId);
  const texasRepCategory = String(req.body?.category || "");
  const texasRepMessage = String(req.body?.message || "").trim().slice(0, 1000);
  const texasRepAppVersion = parseInt(req.body?.appVersion, 10);

  if (!TEXAS_REPORT_CATEGORIES.includes(texasRepCategory)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz kategori", resErrorCode: 1 });
  }
  if (!Number.isInteger(texasRepQuestionId) || texasRepQuestionId <= 0) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz soru", resErrorCode: 2 });
  }

  try {
    await pool.query(
      `INSERT INTO texas_reports (user_id, question_id, category, message, app_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        req.texasUser.id,
        texasRepQuestionId,
        texasRepCategory,
        texasRepMessage,
        Number.isInteger(texasRepAppVersion) ? texasRepAppVersion : null
      ]
    );
    return res.status(200).json({ resStatus: true, resMessage: "Teşekkürler" });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router };
