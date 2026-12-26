// Texas: match the pairs
const express = require("express");
const { texasEntry, texasLoadQuestion } = require("./grading");
const { texasParseId } = require("./helpers");
const { texasProgress } = require("./state");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  MATCH THE PAIRS (app version 6+)
//  options = 5 words on the left, then 10 chips. accepted_answers = right chip (0-9) per left word.
const TEXAS_MATCH_TRIES = 3;

function texasMatchKey(q) {
  return Array.isArray(q.accepted_answers) ? q.accepted_answers.map(Number) : [];
}

// 2 points per right pair (pairs placed by a hint give nothing); 1st check x1, 2nd x0.5, 3rd x0.2
function texasMatchPoints(entry, key, chips) {
  const factor = entry.tries <= 1 ? 1 : entry.tries === 2 ? 0.5 : 0.2;
  const hinted = entry.hintSlots || [];
  let n = 0;
  key.forEach((k, i) => { if (chips[i] === k && !hinted.includes(i)) n++; });
  return Math.round(n * 2 * factor);
}

function texasMatchText(q) {
  const key = texasMatchKey(q);
  const opts = Array.isArray(q.options) ? q.options : [];
  const left = opts.slice(0, key.length);
  const chips = opts.slice(key.length);
  return left.map((w, i) => w + " · " + (chips[key[i]] ?? "")).join("\n");
}

// Body: { questionId, chips: [chip index per slot], giveUp }
router.post("/exercises/:id/match", texasRateLimit(120), texasRequireAuth, async (req, res) => {
  const texasMtExId = texasParseId(req.params.id);
  const texasMtQid = Number(req.body?.questionId);
  if (!texasMtExId || !Number.isInteger(texasMtQid)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  const texasMtProg = texasProgress.get(req.texasUser.id + ":" + texasMtExId);
  if (!texasMtProg) {
    return res.status(409).json({ resStatus: false, resMessage: "Dersin süresi doldu, yeniden başlat", resErrorCode: 2 });
  }
  try {
    const q = await texasLoadQuestion(texasMtExId, texasMtQid);
    if (!q || q.type !== "match") {
      return res.status(404).json({ resStatus: false, resMessage: "Soru bulunamadı", resErrorCode: 3 });
    }
    const key = texasMatchKey(q);
    const entry = texasEntry(texasMtProg, texasMtQid);
    if (entry.done) {
      return res.status(200).json({ resStatus: true, correct: entry.correct, done: true, wrongCount: 0, correctChips: key });
    }
    if (req.body?.giveUp) {
      entry.done = true;
      entry.skipped = true; // no crown for this lesson
      return res.status(200).json({ resStatus: true, correct: false, done: true, wrongCount: 0, correctChips: key });
    }
    const chips = Array.isArray(req.body?.chips) ? req.body.chips.map(Number) : [];
    if (chips.length !== key.length) {
      return res.status(400).json({ resStatus: false, resMessage: "Bütün boşlukları doldur", resErrorCode: 4 });
    }
    entry.tries++;
    const wrong = key.reduce((n, k, i) => n + (chips[i] === k ? 0 : 1), 0);
    if (wrong === 0) {
      entry.done = true;
      entry.correct = true;
      entry.points = texasMatchPoints(entry, key, chips);
      return res.status(200).json({ resStatus: true, correct: true, done: true, wrongCount: 0, correctChips: [] });
    }
    if (entry.tries >= TEXAS_MATCH_TRIES) {
      entry.done = true;
      entry.points = texasMatchPoints(entry, key, chips);
      return res.status(200).json({ resStatus: true, correct: false, done: true, wrongCount: wrong, correctChips: key });
    }
    // Not over: only say how many are wrong, never which ones.
    return res.status(200).json({ resStatus: true, correct: false, done: false, wrongCount: wrong, correctChips: [] });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router, texasMatchKey, texasMatchText };
