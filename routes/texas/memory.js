// Texas: flip cards (also closes the untangle + dialogue games)
const express = require("express");
const { pool } = require("../../db");
const { texasEntry, texasLoadQuestion } = require("./grading");
const { texasParseId } = require("./helpers");
const { texasProgress } = require("./state");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  MEMORY GAME (app version 7+): 10 words + their pictures = 20 cards.
//  Pictures: texas_pictures/0001.png … (number = texas_memory_words.id).
//  Lesson 1: words 1–10. Later lessons: 7 new words (continuing, wraps around) + 3 earlier ones.
const TEXAS_MEMORY_PAIRS = 8;
const TEXAS_MEMORY_NEW = 6;
const TEXAS_MEMORY_POINTS = 10; // all or nothing: finish = 10, skip = 0

async function texasMemoryCards(exId, appVersion) {
  // The lesson's own words first: picture = file name in texas_pictures (or the id)
  const texasMwOwn = await pool.query(
    `SELECT id, word, picture FROM texas_memory_words
     WHERE is_active = TRUE AND exercise_id = $1 ORDER BY id LIMIT ${TEXAS_MEMORY_PAIRS}`,
    [exId]
  );
  if (texasMwOwn.rowCount) {
    return texasMwOwn.rows.map(w => (w.picture || String(w.id).padStart(4, "0")) + "|" + w.word);
  }
  const texasMwRows = await pool.query(
    `SELECT id, word FROM texas_memory_words WHERE is_active = TRUE AND exercise_id IS NULL ORDER BY id`
  );
  const words = texasMwRows.rows;
  const n = words.length;
  if (!n) return [];
  const texasMwPos = await pool.query(
    `SELECT COUNT(*)::int AS i FROM texas_exercises
     WHERE is_active = TRUE AND min_app_version <= $2
       AND sort_order < (SELECT sort_order FROM texas_exercises WHERE id = $1)`,
    [exId, appVersion]
  );
  const lesson = texasMwPos.rows[0] ? texasMwPos.rows[0].i : 0;
  const pairs = Math.min(TEXAS_MEMORY_PAIRS, n);
  const picked = [];
  const take = idx => {
    const w = words[((idx % n) + n) % n];
    if (!picked.includes(w) && picked.length < pairs) picked.push(w);
  };

  if (lesson === 0) {
    for (let k = 0; k < pairs; k++) take(k);
  } else {
    const start = TEXAS_MEMORY_PAIRS + (lesson - 1) * TEXAS_MEMORY_NEW;
    for (let k = 0; k < TEXAS_MEMORY_NEW; k++) take(start + k);
    // review words: from the ones already met in earlier lessons, a new mix every time
    const met = words.slice(0, Math.min(n, start)).filter(w => !picked.includes(w));
    for (let k = met.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [met[k], met[j]] = [met[j], met[k]];
    }
    while (picked.length < pairs && met.length) picked.push(met.pop());
    for (let k = 0; picked.length < pairs && k < n; k++) take(k);
  }
  // "0007|skriet" -> picture 0007.png + the word
  return picked.map(w => String(w.id).padStart(4, "0") + "|" + w.word);
}

// Body: { questionId, completed }  -> finished = 10 points, skipped = 0
router.post("/exercises/:id/memory", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasMmExId = texasParseId(req.params.id);
  const texasMmQid = Number(req.body?.questionId);
  if (!texasMmExId || !Number.isInteger(texasMmQid)) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
  }
  const texasMmProg = texasProgress.get(req.texasUser.id + ":" + texasMmExId);
  if (!texasMmProg) {
    return res.status(409).json({ resStatus: false, resMessage: "Dersin süresi doldu, yeniden başlat", resErrorCode: 2 });
  }
  try {
    const q = await texasLoadQuestion(texasMmExId, texasMmQid);
    if (!q || (q.type !== "memory" && q.type !== "untangle" && q.type !== "fill_dialogue")) {
      return res.status(404).json({ resStatus: false, resMessage: "Soru bulunamadı", resErrorCode: 3 });
    }
    const entry = texasEntry(texasMmProg, texasMmQid);
    if (!entry.done) {
      entry.done = true;
      entry.correct = !!req.body?.completed;
      entry.points = entry.correct ? TEXAS_MEMORY_POINTS : 0;
      entry.skipped = !entry.correct; // SKIP: no crown for this lesson
    }
    return res.status(200).json({ resStatus: true, correct: entry.correct, done: true, points: entry.points });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router, texasMemoryCards };
