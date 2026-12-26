// Texas: home path + opening a lesson
const express = require("express");
const { pool } = require("../../db");
const {
  TEXAS_FINAL_LIMIT_SEC, TEXAS_FINAL_PASS, TEXAS_FINAL_QUESTIONS, TEXAS_POINTS_PER_CORRECT,
  TEXAS_REVIEW_LIMIT_SEC, TEXAS_REVIEW_QUESTIONS, TEXAS_TIME_LIMIT_MS
} = require("./config");
const { TEXAS_FREE_LESSONS, texasFreeExerciseIds, texasIsFull } = require("./purchase");
const { TEXAS_MIX_SCOPE } = require("./grading");
const { texasAppVersion, texasParseId, texasRuleDto } = require("./helpers");
const { texasMemoryCards } = require("./memory");
const { texasMixes, texasProgress, texasStartTimes } = require("./state");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const { texasWeekRank } = require("./week");
const router = express.Router();

async function texasMixPick(exId, kind, appVersion) {
  const r = await pool.query(
    `SELECT q.id FROM texas_questions q
     JOIN texas_exercises s ON s.id = q.exercise_id
     JOIN texas_exercises r ON r.id = $1
     WHERE q.type NOT IN ('memory', 'untangle', 'fill_dialogue') AND q.min_app_version <= $2 AND s.min_app_version <= $2 AND ${TEXAS_MIX_SCOPE}
     ORDER BY random() LIMIT $3`,
    [exId, appVersion, kind === "final" ? TEXAS_FINAL_QUESTIONS : TEXAS_REVIEW_QUESTIONS]
  );
  return r.rows.map(x => Number(x.id));
}

// Levels with their exercises + this user's best scores.
router.get("/levels", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasLevelsAppVersion = texasAppVersion(req);
  try {
    const texasLevelsRows = await pool.query(
      `SELECT id, code, title FROM texas_levels ORDER BY sort_order`
    );
    const texasLevelsExRows = await pool.query(
      `SELECT e.id, e.level_id, e.title, e.icon, (e.rule IS NOT NULL) AS is_grammar, e.kind,
              (CASE e.kind
                 WHEN 'review' THEN ${TEXAS_REVIEW_QUESTIONS}
                 WHEN 'final'  THEN ${TEXAS_FINAL_QUESTIONS}
                 ELSE (SELECT COUNT(*) FROM texas_questions q WHERE q.exercise_id = e.id AND q.min_app_version <= $2)
               END)::int AS question_count,
              COALESCE(s.best_score, 0)::int AS best_score,
              COALESCE(s.best_correct, 0)::int AS best_correct,
              COALESCE(s.attempts, 0)::int AS attempts
       FROM texas_exercises e
       LEFT JOIN texas_scores s ON s.exercise_id = e.id AND s.user_id = $1
       WHERE e.is_active = TRUE AND e.min_app_version <= $2
       ORDER BY e.sort_order`,
      [req.texasUser.id, texasLevelsAppVersion]
    );

    const texasLevels = texasLevelsRows.rows.map(l => ({
      id: l.id,
      code: l.code,
      title: l.title,
      exercises: texasLevelsExRows.rows
        .filter(e => e.level_id === l.id)
        .map(e => ({
          id: e.id,
          title: e.title,
          icon: e.icon || "",
          grammar: e.is_grammar,
          kind: e.kind || "lesson",
          questionCount: e.question_count,
          maxScore: e.question_count * TEXAS_POINTS_PER_CORRECT,
          bestScore: e.best_score,
          bestCorrect: e.best_correct,
          attempts: e.attempts
        }))
    }));

    // Free players: everything after the first 3 lessons on the path is locked
    const texasLvFull = await texasIsFull(req.texasUser.id);
    let texasLvPos = 0;
    for (const l of texasLevels) {
      for (const e of l.exercises) {
        e.locked = !texasLvFull && texasLvPos >= TEXAS_FREE_LESSONS;
        texasLvPos++;
      }
    }

    const texasLevelsStats = await pool.query(
      `WITH totals AS (
         SELECT user_id, SUM(best_score)::int AS total
         FROM texas_scores GROUP BY user_id
       ), ranked AS (
         SELECT user_id, total, RANK() OVER (ORDER BY total DESC)::int AS rnk
         FROM totals
       )
       SELECT u.streak_days,
              (u.streak_last_date >= (NOW() AT TIME ZONE 'Europe/Istanbul')::date - 1) AS streak_alive,
              COALESCE(r.total, 0)::int AS total,
              COALESCE(r.rnk, 0)::int AS rnk
       FROM texas_users u
       LEFT JOIN ranked r ON r.user_id = u.id
       WHERE u.id = $1`,
      [req.texasUser.id]
    );
    const texasStatsRow = texasLevelsStats.rows[0] || {};

    return res.status(200).json({
      resStatus: true,
      levels: texasLevels,
      full: texasLvFull,
      stats: {
        streak: texasStatsRow.streak_alive ? texasStatsRow.streak_days : 0,
        points: texasStatsRow.total || 0,
        rank: await texasWeekRank(req.texasUser.id) // place in this week's group
      }
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Questions of one exercise — correct answers are NOT sent.
router.get("/exercises/:id", texasRateLimit(60), texasRequireAuth, async (req, res) => {
  const texasExId = texasParseId(req.params.id);
  if (!texasExId) {
    return res.status(400).json({ resStatus: false, resMessage: "Geçersiz ders", resErrorCode: 1 });
  }
  try {
    // Locked lesson for a free player (the app shows the unlock screen)
    if (!(await texasIsFull(req.texasUser.id))) {
      const texasExFree = await texasFreeExerciseIds(texasAppVersion(req));
      if (!texasExFree.has(Number(texasExId))) {
        return res.status(402).json({ resStatus: false, resMessage: "Bu dersi açmak için tam sürümü al", resErrorCode: 402 });
      }
    }
    const texasExRow = await pool.query(
      `SELECT id, title, rule, time_limit_sec, kind FROM texas_exercises
       WHERE id = $1 AND is_active = TRUE AND min_app_version <= $2`,
      [texasExId, texasAppVersion(req)]
    );
    if (!texasExRow.rowCount) {
      return res.status(404).json({ resStatus: false, resMessage: "Ders bulunamadı", resErrorCode: 2 });
    }
    const texasExKind = texasExRow.rows[0].kind || "lesson";
    let texasExQuestions;
    if (texasExKind === "lesson") {
      texasExQuestions = await pool.query(
        `SELECT id, type, prompt, options, media_url, instruction, accepted_answers, correct_index
         FROM texas_questions WHERE exercise_id = $1 AND min_app_version <= $2 ORDER BY sort_order`,
        [texasExId, texasAppVersion(req)]
      );
    } else {
      // Review / final: a new random mix every attempt, remembered until submit
      const texasExMix = await texasMixPick(texasExId, texasExKind, texasAppVersion(req));
      if (texasMixes.size > 20000) texasMixes.clear();
      texasMixes.set(req.texasUser.id + ":" + texasExId, texasExMix);
      texasExQuestions = await pool.query(
        `SELECT id, type, prompt, options, media_url, instruction, accepted_answers, correct_index
         FROM texas_questions WHERE id::bigint = ANY($1::bigint[])
         ORDER BY array_position($1::bigint[], id::bigint)`,
        [texasExMix]
      );
    }
    const texasExMemory = texasExQuestions.rows.some(q => q.type === "memory")
      ? await texasMemoryCards(texasExId, texasAppVersion(req))
      : [];
    if (texasStartTimes.size > 20000) texasStartTimes.clear();
    const texasExLimitSec = texasExRow.rows[0].time_limit_sec ||
      (texasExKind === "final" ? TEXAS_FINAL_LIMIT_SEC : texasExKind === "review" ? TEXAS_REVIEW_LIMIT_SEC : TEXAS_TIME_LIMIT_MS / 1000);
    texasStartTimes.set(req.texasUser.id + ":" + texasExId, { at: Date.now(), limitSec: texasExLimitSec });
    if (texasProgress.size > 20000) texasProgress.clear();
    texasProgress.set(req.texasUser.id + ":" + texasExId, {});
    const texasExDev = (await pool.query(
      `SELECT is_dev FROM texas_users WHERE id = $1`, [req.texasUser.id]
    )).rows[0]?.is_dev === true;

    return res.status(200).json({
      resStatus: true,
      exercise: {
        id: texasExRow.rows[0].id,
        title: texasExRow.rows[0].title,
        kind: texasExKind,
        passPercent: texasExKind === "final" ? Math.round(TEXAS_FINAL_PASS * 100) : 0,
        dev: texasExDev, // developer accounts: the app shows a SKIP button
        timeLimitSec: texasExLimitSec,
        rule: texasRuleDto(texasExRow.rows[0].rule),
        questions: texasExQuestions.rows.map(q => ({
          id: q.id,
          type: q.type,
          prompt: q.prompt,
          options: q.type === "memory" ? texasExMemory : (Array.isArray(q.options) ? q.options : []),
          mediaUrl: q.media_url || "",
          instruction: q.instruction || "",
          given: "",
          decoy: texasDecoy(q)
        }))
      }
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// One random wrong option of a choice question (the app's mascot clicks it). -1 = none.
function texasDecoy(q) {
  if (q.correct_index === null || q.correct_index === undefined || !Array.isArray(q.options)) return -1;
  const wrong = q.options.map((_, i) => i).filter(i => i !== q.correct_index);
  return wrong.length ? wrong[Math.floor(Math.random() * wrong.length)] : -1;
}

module.exports = { router };
