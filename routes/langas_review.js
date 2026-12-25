// Langas content review page (temporary tool — delete when the review is finished)
// Page:   /api/langas-review?k=KEY
// Data:   /api/langas-review/data?unit=N   (header X-Review-Key)
const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const path = require("path");
const { pool } = require("../db");

// SHA-256 of the review key (the key itself is not stored here)
const REVIEW_KEY_HASH = "63fc0b69dd1fc8ac15002e4a3a62b15568bf7c6f733b929b35fba4acae0a5b14";

function reviewKeyOk(raw) {
  const given = crypto.createHash("sha256").update(String(raw || "")).digest();
  const want = Buffer.from(REVIEW_KEY_HASH, "hex");
  return crypto.timingSafeEqual(given, want);
}

function reviewAuth(req, res, next) {
  if (reviewKeyOk(req.get("X-Review-Key") || req.query.k)) return next();
  return res.status(404).send("Not found");
}

// All active exercises in app order, with their unit number
async function reviewExercises() {
  const r = await pool.query(
    `SELECT id, sort_order, title, kind, rule FROM langas_exercises
     WHERE is_active = TRUE ORDER BY sort_order, id`
  );
  let unit = 1;
  return r.rows.map(x => {
    const row = { ...x, unit };
    if (x.kind === "review") unit++;
    return row;
  });
}

router.get("/", reviewAuth, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "..", "langas_review", "review.html"));
});

router.get("/data", reviewAuth, async (req, res) => {
  try {
    const all = await reviewExercises();
    const units = [...new Set(all.map(x => x.unit))];
    const unit = parseInt(req.query.unit, 10) || 1;
    const exs = all.filter(x => x.unit === unit);
    const ids = exs.map(x => x.id);
    const qs = await pool.query(
      `SELECT id, exercise_id, sort_order, prompt, options, correct_index, type,
              media_url, accepted_answers, instruction, lv_prompt
       FROM langas_questions WHERE exercise_id = ANY($1::int[])
       ORDER BY exercise_id, sort_order, id`, [ids]
    );
    const mem = await pool.query(
      `SELECT id, exercise_id, word, picture FROM langas_memory_words
       WHERE is_active = TRUE AND exercise_id = ANY($1::int[]) ORDER BY id`, [ids]
    );
    const notes = await pool.query(
      `SELECT item_key, note, status FROM langas_review_notes WHERE exercise_id = ANY($1::int[])`, [ids]
    );
    res.json({ units, unit, exercises: exs, questions: qs.rows, memory: mem.rows, notes: notes.rows });
  } catch (e) {
    console.error("langas-review data", e);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/note", reviewAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const itemKey = String(b.itemKey || "").slice(0, 60);
    const exerciseId = parseInt(b.exerciseId, 10);
    const status = b.status === "ok" ? "ok" : "open";
    const note = String(b.note || "").slice(0, 4000);
    const label = String(b.label || "").slice(0, 300);
    if (!itemKey || !Number.isInteger(exerciseId)) return res.status(400).json({ error: "Bad request" });
    await pool.query(
      `INSERT INTO langas_review_notes (item_key, exercise_id, label, note, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (item_key) DO UPDATE
       SET label = EXCLUDED.label, note = EXCLUDED.note, status = EXCLUDED.status, updated_at = NOW()`,
      [itemKey, exerciseId, label, note, status]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("langas-review note", e);
    res.status(500).json({ error: "Server error" });
  }
});

// All open notes as plain text, in app order
router.get("/export", reviewAuth, async (req, res) => {
  try {
    const all = await reviewExercises();
    const pos = new Map(all.map((x, i) => [x.id, i]));
    const r = await pool.query(
      `SELECT item_key, exercise_id, label, note FROM langas_review_notes
       WHERE status = 'open' AND note <> ''`
    );
    const rows = r.rows.sort((a, b) =>
      (pos.get(a.exercise_id) ?? 1e9) - (pos.get(b.exercise_id) ?? 1e9) ||
      a.label.localeCompare(b.label, undefined, { numeric: true }));
    const text = rows.map(n => `${n.label}\n${n.note}`).join("\n\n");
    res.type("text/plain; charset=utf-8").send(text || "No open notes.");
  } catch (e) {
    console.error("langas-review export", e);
    res.status(500).send("Server error");
  }
});

module.exports = router;
