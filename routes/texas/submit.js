// Texas: end of a lesson: score, streak, race points
const express = require("express");
const { pool } = require("../../db");
const {
  TEXAS_FAST_BONUS, TEXAS_FAST_MS, TEXAS_FINAL_PASS, TEXAS_MAX_ANSWERS, TEXAS_POINTS_PER_CORRECT,
  TEXAS_TIME_BONUS, TEXAS_TIME_LIMIT_MS
} = require("./config");
const { TEXAS_REPLAY_SHARE, texasWeekAddPoints } = require("./week");
const { texasAppVersion, texasParseId } = require("./helpers");
const { texasAwardAchievements } = require("./achievements");
const { texasGrade } = require("./grading");
const { texasMatchText } = require("./match");
const { texasMixes, texasProgress, texasStartTimes } = require("./state");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

// Grade answers on the server, keep best score.
// Body: { answers: [ { questionId, choiceIndex, text } ] }  (choiceIndex -1 when unused)
router.post("/exercises/:id/submit", texasRateLimit(30), texasRequireAuth, async (req, res) => {
  const texasSubExId = texasParseId(req.params.id);
  if (!texasSubExId) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz ders", resErrorCode: 1 });
  }
  const texasSubAnswers = req.body?.answers;
  if (!Array.isArray(texasSubAnswers) || texasSubAnswers.length > TEXAS_MAX_ANSWERS) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz cevaplar", resErrorCode: 2 });
  }

  const texasSubAnswerMap = new Map();
  for (const a of texasSubAnswers) {
    const qid = Number(a?.questionId);
    if (Number.isInteger(qid)) texasSubAnswerMap.set(qid, a);
  }

  try {
    const texasSubExRow = await pool.query(
      `SELECT id, kind FROM texas_exercises WHERE id = $1 AND is_active = TRUE`,
      [texasSubExId]
    );
    if (!texasSubExRow.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Ders bulunamadı", resErrorCode: 3 });
    }

    const texasSubKind = texasSubExRow.rows[0].kind || "lesson";
    let texasSubQuestions;
    if (texasSubKind === "lesson") {
      texasSubQuestions = await pool.query(
        `SELECT id, type, options, correct_index, accepted_answers
         FROM texas_questions WHERE exercise_id = $1 AND min_app_version <= $2 ORDER BY sort_order`,
        [texasSubExId, texasAppVersion(req)]
      );
    } else {
      const texasSubMix = texasMixes.get(req.texasUser.id + ":" + texasSubExId);
      if (!texasSubMix) {
        return res.status(409).json({ resStatus: false, resMessage: "Dersin süresi doldu, yeniden başlat", resErrorCode: 4 });
      }
      texasMixes.delete(req.texasUser.id + ":" + texasSubExId);
      texasSubQuestions = await pool.query(
        `SELECT id, type, options, correct_index, accepted_answers
         FROM texas_questions WHERE id::bigint = ANY($1::bigint[])
         ORDER BY array_position($1::bigint[], id::bigint)`,
        [texasSubMix]
      );
    }

    const texasSubProg = texasProgress.get(req.texasUser.id + ":" + texasSubExId);
    texasProgress.delete(req.texasUser.id + ":" + texasSubExId);

    let texasSubScore = 0;
    const texasSubResults = texasSubQuestions.rows.map(q => {
      const g = texasGrade(q, texasSubAnswerMap.get(q.id));
      const entry = texasSubProg ? texasSubProg[q.id] : null;
      const texasSubAnswerText = q.type === "match" ? texasMatchText(q) : g.correctAnswer;
      if (entry && entry.done) {
        // App v4+: points come from the instant checks (1st try 10, 2nd 5, after hint 2).
        texasSubScore += entry.points;
        return { questionId: q.id, correct: entry.correct, correctAnswer: texasSubAnswerText };
      }
      if (q.type === "match") return { questionId: q.id, correct: false, correctAnswer: texasSubAnswerText };
      if (g.correct) texasSubScore += TEXAS_POINTS_PER_CORRECT;
      return { questionId: q.id, correct: g.correct, correctAnswer: texasSubAnswerText };
    });

    const texasSubMax = texasSubQuestions.rowCount * TEXAS_POINTS_PER_CORRECT;

    const texasSubKey = req.texasUser.id + ":" + texasSubExId;
    const texasSubStart = texasStartTimes.get(texasSubKey);
    texasStartTimes.delete(texasSubKey);
    const texasSubLimitMs = (texasSubStart ? texasSubStart.limitSec : TEXAS_TIME_LIMIT_MS / 1000) * 1000;
    const texasSubFastMs = texasSubLimitMs > TEXAS_TIME_LIMIT_MS ? 5 * 60 * 1000 : TEXAS_FAST_MS;
    const texasSubTook = texasSubStart ? Date.now() - texasSubStart.at : Infinity;
    const texasSubBonus =
      texasSubTook <= texasSubLimitMs + 10000 &&
      texasSubMax > 0 &&
      texasSubScore * 2 >= texasSubMax
        ? TEXAS_TIME_BONUS
        : 0;
    const texasSubSpeed =
      texasSubBonus > 0 &&
      texasSubTook <= texasSubFastMs + 5000 &&
      texasSubScore * 5 >= texasSubMax * 4
        ? TEXAS_FAST_BONUS
        : 0;

    // Any skipped question (SKIP, "Continue" instead of a hint, "Can't speak now") or one never answered
    // means no crown (best_correct stays under 90%). Wrong answers only lower the score.
    const texasSubSkipped = texasSubQuestions.rows.some(q => {
      const e = texasSubProg ? texasSubProg[q.id] : null;
      return !e || !e.done || e.skipped;
    });
    const texasSubCrownScore = texasSubSkipped
      ? Math.min(texasSubScore, Math.floor(texasSubMax * 0.89)) : texasSubScore;

    const texasSubBest = await pool.query(
      `INSERT INTO texas_scores (user_id, exercise_id, best_score, best_correct, attempts)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (user_id, exercise_id)
       DO UPDATE SET best_score   = GREATEST(texas_scores.best_score, EXCLUDED.best_score),
                     best_correct = GREATEST(texas_scores.best_correct, EXCLUDED.best_correct),
                     attempts     = texas_scores.attempts + 1,
                     updated_at   = NOW()
       RETURNING best_score, best_correct, attempts`,
      [req.texasUser.id, texasSubExId, texasSubScore + texasSubBonus + texasSubSpeed, texasSubCrownScore]
    );

    await pool.query(
      `UPDATE texas_users SET
         streak_days = CASE
           WHEN streak_last_date = (NOW() AT TIME ZONE 'Europe/Istanbul')::date THEN streak_days
           WHEN streak_last_date = (NOW() AT TIME ZONE 'Europe/Istanbul')::date - 1 THEN streak_days + 1
           ELSE 1
         END,
         streak_last_date = (NOW() AT TIME ZONE 'Europe/Istanbul')::date
       WHERE id = $1`,
      [req.texasUser.id]
    );

    // Weekly race: full points for a new lesson, 30% for a replay
    const texasSubTotal = texasSubScore + texasSubBonus + texasSubSpeed;
    await texasWeekAddPoints(req.texasUser.id,
      texasSubBest.rows[0].attempts > 1 ? Math.round(texasSubTotal * TEXAS_REPLAY_SHARE) : texasSubTotal);

    // Profile stats: best streak + time spent (capped at the lesson limit + 1 minute).
    await pool.query(`UPDATE texas_users SET best_streak = GREATEST(best_streak, streak_days) WHERE id = $1`,
      [req.texasUser.id]);
    const texasSubSeconds = texasSubStart
      ? Math.round(Math.min(texasSubTook, texasSubLimitMs + 60000) / 1000)
      : 0;
    await pool.query(
      `INSERT INTO texas_lesson_log (user_id, exercise_id, seconds, points, correct_count, question_count)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.texasUser.id, texasSubExId, texasSubSeconds, texasSubScore + texasSubBonus + texasSubSpeed,
       texasSubResults.filter(r => r.correct).length, texasSubQuestions.rowCount]
    );

    const texasSubNewAch = await texasAwardAchievements(req.texasUser.id, texasAppVersion(req), {
      perfect: texasSubResults.length > 0 && texasSubResults.every(r => r.correct),
      lightning: texasSubSpeed > 0
    });

    return res.status(200).json({
      resStatus: true,
      score: texasSubScore,
      maxScore: texasSubMax,
      timeBonus: texasSubBonus,
      speedBonus: texasSubSpeed,
      bestScore: texasSubBest.rows[0].best_score,
      bestCorrect: texasSubBest.rows[0].best_correct,
      kind: texasSubKind,
      passed: texasSubKind !== "final" ||
        texasSubResults.filter(r => r.correct).length >= Math.ceil(texasSubResults.length * TEXAS_FINAL_PASS),
      results: texasSubResults,
      achievements: texasSubNewAch
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

module.exports = { router };
