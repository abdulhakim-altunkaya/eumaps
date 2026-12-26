// Texas: instant check + hints
const express = require("express");
const {
  TEXAS_POINTS_AFTER_HINT, TEXAS_POINTS_FIRST, TEXAS_POINTS_SECOND, texasEntry, texasGrade,
  texasLetterHint, texasLoadQuestion, texasPartialHint, texasReveal
} = require("./grading");
const { texasMatchKey } = require("./match");
const { texasParseId } = require("./helpers");
const { texasProgress } = require("./state");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

// Body: { questionId, choiceIndex, text, giveUp }
router.post("/exercises/:id/check", texasRateLimit(120), texasRequireAuth, async (req, res) => {
  const texasChkExId = texasParseId(req.params.id);
  const texasChkQid = Number(req.body?.questionId);
  if (!texasChkExId || !Number.isInteger(texasChkQid)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  const texasChkProg = texasProgress.get(req.texasUser.id + ":" + texasChkExId);
  if (!texasChkProg) {
    return res.status(409).json({ resStatus: false, resMessage: "Dersin süresi doldu, yeniden başlat", resErrorCode: 2 });
  }
  try {
    const q = await texasLoadQuestion(texasChkExId, texasChkQid);
    if (!q) return res.status(404).json({ resStatus: false, resMessage: "Soru bulunamadı", resErrorCode: 3 });

    const entry = texasEntry(texasChkProg, texasChkQid);
    if (entry.done) {
      return res.status(200).json({ resStatus: true, correct: entry.correct, done: true, ...texasReveal(q) });
    }
    if (req.body?.giveUp) {
      entry.done = true;
      entry.skipped = true; // no crown for this lesson
      return res.status(200).json({ resStatus: true, correct: false, done: true, ...texasReveal(q) });
    }

    entry.tries++;
    const g = texasGrade(q, req.body);
    if (g.correct) {
      entry.done = true;
      entry.correct = true;
      entry.points = entry.hinted ? TEXAS_POINTS_AFTER_HINT : (entry.tries === 1 ? TEXAS_POINTS_FIRST : TEXAS_POINTS_SECOND);
      return res.status(200).json({ resStatus: true, correct: true, done: true, correctAnswer: "", correctIndex: -1 });
    }
    if (entry.hinted || entry.tries >= 3) {
      entry.done = true;
      return res.status(200).json({ resStatus: true, correct: false, done: true, ...texasReveal(q) });
    }
    return res.status(200).json({ resStatus: true, correct: false, done: false, correctAnswer: "", correctIndex: -1 });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Body: { questionId }  -> choice: removeIndices (2 wrong options); typing: hint text
router.post("/exercises/:id/hint", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasHntExId = texasParseId(req.params.id);
  const texasHntQid = Number(req.body?.questionId);
  if (!texasHntExId || !Number.isInteger(texasHntQid)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  const texasHntProg = texasProgress.get(req.texasUser.id + ":" + texasHntExId);
  if (!texasHntProg) {
    return res.status(409).json({ resStatus: false, resMessage: "Dersin süresi doldu, yeniden başlat", resErrorCode: 2 });
  }
  try {
    const q = await texasLoadQuestion(texasHntExId, texasHntQid);
    if (!q) return res.status(404).json({ resStatus: false, resMessage: "Soru bulunamadı", resErrorCode: 3 });

    texasEntry(texasHntProg, texasHntQid).hinted = true;

    // Sentence builder: the hint shows the first 2 words
    if (q.type === "build") {
      const words = String((q.accepted_answers || [])[0] || "").split(/\s+/).filter(Boolean);
      return res.status(200).json({ resStatus: true, hint: words.slice(0, 2).join(" ") + " …", removeIndices: [] });
    }

    // Match: put up to 2 right chips into slots that are empty or wrong (no points for them)
    if (q.type === "match") {
      const key = texasMatchKey(q);
      const chips = Array.isArray(req.body?.chips) ? req.body.chips.map(Number) : [];
      const entry = texasEntry(texasHntProg, texasHntQid);
      const open = key.map((_, i) => i).filter(i => chips[i] !== key[i]);
      const give = open.slice(0, 2);
      entry.hintSlots = (entry.hintSlots || []).concat(give);
      return res.status(200).json({
        resStatus: true, hint: "", removeIndices: [],
        matchSlots: give, matchChips: give.map(i => key[i])
      });
    }

    const isChoice = q.correct_index !== null && q.correct_index !== undefined;
    const listenText =
      (q.type === "listen" || q.type === "listen_write") &&
      Array.isArray(q.accepted_answers) && q.accepted_answers.length
        ? texasPartialHint(q.accepted_answers[0], q.id)
        : "";
    if (isChoice) {
      const wrong = (Array.isArray(q.options) ? q.options : [])
        .map((_, i) => i)
        .filter(i => i !== q.correct_index)
        .sort((a, b) => ((q.id * 7 + a * 13) % 11) - ((q.id * 7 + b * 13) % 11));
      return res.status(200).json({ resStatus: true, hint: listenText, removeIndices: wrong.slice(0, 2) });
    }
    if (listenText) {
      return res.status(200).json({ resStatus: true, hint: listenText, removeIndices: [] });
    }
    const answer = Array.isArray(q.accepted_answers) && q.accepted_answers.length ? q.accepted_answers[0] : "";
    return res.status(200).json({ 
      resStatus: true, hint: texasLetterHint(answer), removeIndices: [] 
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router };
