// Texas: checking answers, hints, points
const { pool } = require("../../db");
const { texasNormalize } = require("./helpers");

// Which lessons a review / final draws from (r = review/final row, s = source lesson)
const TEXAS_MIX_SCOPE = `s.kind = 'lesson' AND s.is_active = TRUE AND s.level_id = r.level_id AND (
  (r.kind = 'review' AND s.sort_order < r.sort_order AND s.sort_order > COALESCE(
     (SELECT MAX(p.sort_order) FROM texas_exercises p
      WHERE p.level_id = r.level_id AND p.kind = 'review' AND p.is_active = TRUE AND p.sort_order < r.sort_order), 0))
  OR r.kind = 'final')`;

const TEXAS_POINTS_FIRST = 10;
const TEXAS_POINTS_SECOND = 5;
const TEXAS_POINTS_AFTER_HINT = 2;

function texasGrade(q, a) {
  let correct = false;
  let correctAnswer = "";
  if (q.correct_index !== null && q.correct_index !== undefined) {
    correct = !!a && Number(a.choiceIndex) === q.correct_index;
    correctAnswer = Array.isArray(q.options) ? String(q.options[q.correct_index] ?? "") : "";
  } else if (Array.isArray(q.accepted_answers) && q.accepted_answers.length) {
    const typed = texasNormalize(a?.text);
    correct = !!typed && q.accepted_answers.some(x => texasNormalize(x) === typed);
    correctAnswer = String(q.accepted_answers[0]);
  }
  return { correct, correctAnswer };
}

// "Hello" -> "H … o"
function texasLetterHint(answer) {
  const chars = Array.from(String(answer || "").normalize("NFC"));
  const isLetter = c => /\p{L}/u.test(c);
  const letters = chars.map((c, i) => (isLetter(c) ? i : -1)).filter(i => i >= 0);
  if (!letters.length) return String(answer || "");
  const first = letters[0];
  const last = letters[letters.length - 1];
  return letters.length === 1 ? chars[first] : chars[first] + " … " + chars[last];
}

// Listening hint: "I speak English." -> "I   s _ e _ _   E _ _ l _ _ _ ."  (~30% of letters)
function texasPartialHint(answer, seed) {
  const chars = Array.from(String(answer || "").normalize("NFC"));
  const isLetter = c => /\p{L}/u.test(c);
  const letters = chars.map((c, i) => (isLetter(c) ? i : -1)).filter(i => i >= 0);
  if (!letters.length) return String(answer || "");
  const shown = new Set();
  chars.forEach((c, i) => { if (isLetter(c) && (i === 0 || !isLetter(chars[i - 1]))) shown.add(i); });
  const target = Math.max(1, Math.round(letters.length * 0.3));
  const rest = letters.filter(i => !shown.has(i));
  let s = (Number(seed) || 1) >>> 0;
  while (shown.size < target && rest.length) {
    s = (s * 1103515245 + 12345) >>> 0;
    shown.add(rest.splice(s % rest.length, 1)[0]);
  }
  return chars
    .map((c, i) => (c === " " ? " " : !isLetter(c) ? c : shown.has(i) ? c : "_"))
    .join(" ");
}

async function texasLoadQuestion(exId, questionId) {
  const r = await pool.query(
    `SELECT q.id, q.type, q.options, q.correct_index, q.accepted_answers
     FROM texas_questions q
     WHERE q.id = $1 AND (q.exercise_id = $2 OR EXISTS (
       SELECT 1 FROM texas_exercises r JOIN texas_exercises s ON s.id = q.exercise_id
       WHERE r.id = $2 AND ${TEXAS_MIX_SCOPE}))`,
    [questionId, exId]
  );
  return r.rowCount ? r.rows[0] : null;
}

function texasEntry(prog, questionId) {
  if (!prog[questionId]) prog[questionId] = { tries: 0, hinted: false, done: false, correct: false, points: 0 };
  return prog[questionId];
}

function texasReveal(q) {
  const g = texasGrade(q, null);
  const isChoice = q.correct_index !== null && q.correct_index !== undefined;
  return { correctAnswer: g.correctAnswer, correctIndex: isChoice ? q.correct_index : -1 };
}

module.exports = {
  TEXAS_MIX_SCOPE, TEXAS_POINTS_FIRST, TEXAS_POINTS_SECOND, TEXAS_POINTS_AFTER_HINT, texasGrade,
  texasLetterHint, texasPartialHint, texasLoadQuestion, texasEntry, texasReveal
};
