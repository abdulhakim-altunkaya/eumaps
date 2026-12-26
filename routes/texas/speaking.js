// Texas: pronunciation check
const express = require("express");
const axios = require("axios");
const {
  TEXAS_POINTS_AFTER_HINT, TEXAS_POINTS_FIRST, TEXAS_POINTS_SECOND, texasEntry, texasLoadQuestion
} = require("./grading");
const { texasNormalize, texasParseId } = require("./helpers");
const { texasProgress } = require("./state");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const router = express.Router();

//  SPEAKING (app version 4+): the app sends a short WAV, the local
//  speech service (texas_asr, 127.0.0.1:8765) turns it into text,
//  and we compare that with the expected English.
const TEXAS_ASR_URL = "http://127.0.0.1:8765/transcribe_raw?lang=en";
const TEXAS_SPEAK_PASS = 0.6; // 60% of letters must match

// The speech service often writes numbers as digits ("5" for "five"): compare both ways.
const TEXAS_NUM = {};
["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
 "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"].forEach((w, i) => { TEXAS_NUM[w] = i; });
["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].forEach((w, i) => { TEXAS_NUM[w] = (i + 2) * 10; });

// "Twenty-one apples" -> "21 apples", "five five five" -> "555"
function texasDigits(s) {
  const out = [];
  let tens = false; // the last word was twenty, thirty…
  for (const w of s.split(" ")) {
    const n = Object.prototype.hasOwnProperty.call(TEXAS_NUM, w) ? TEXAS_NUM[w] : null;
    if (n === null) { out.push(w); tens = false; continue; }
    if (tens && n >= 1 && n <= 9) out[out.length - 1] = String(Number(out[out.length - 1]) + n);
    else out.push(String(n));
    tens = n >= 20;
  }
  return out.join(" ").replace(/(?<=\d) (?=\d)/g, "");
}

// Lowercase, no punctuation, no hyphens
function texasLoose(s) {
  return texasNormalize(String(s || "").replace(/[-–—]/g, " ")).replace(/'/g, "");
}

function texasSpeakScore(heard, expected) {
  const a = texasLoose(heard);
  const b = texasLoose(expected);
  return Math.max(texasSimilarity(a, b), texasSimilarity(texasDigits(a), texasDigits(b)));
}

function texasSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}
// Body: raw WAV bytes. Query: ?questionId=123
router.post("/exercises/:id/speak", texasRateLimit(30), texasRequireAuth,
 express.raw({ type: () => true, limit: "2mb" }),
  async (req, res) => {
    const texasSpkExId = texasParseId(req.params.id);
    const texasSpkQid = Number(req.query.questionId);
    if (!texasSpkExId || !Number.isInteger(texasSpkQid)) {
      return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length < 1000) {
      return res.status(400).json({ resStatus: false, resMessage: "Kayıt yok", resErrorCode: 4 });
    }
    const texasSpkProg = texasProgress.get(req.texasUser.id + ":" + texasSpkExId);
    if (!texasSpkProg) {
      return res.status(409).json({ resStatus: false, resMessage: "Dersin süresi doldu, yeniden başlat", resErrorCode: 2 });
    }
    try {
      const q = await texasLoadQuestion(texasSpkExId, texasSpkQid);
      if (!q || !Array.isArray(q.accepted_answers) || !q.accepted_answers.length) {
        return res.status(404).json({ resStatus: false, resMessage: "Soru bulunamadı", resErrorCode: 3 });
      }

      const entry = texasEntry(texasSpkProg, texasSpkQid);
      const expected = String(q.accepted_answers[0]);
      if (entry.done) {
        return res.status(200).json({ resStatus: true, correct: entry.correct, done: true, heard: "", correctAnswer: expected, correctIndex: -1 });
      }

      let heard = "";
      try {
        const asr = await axios.post(TEXAS_ASR_URL, req.body, {
          headers: { "Content-Type": "application/octet-stream" },
          timeout: 20000,
          maxBodyLength: 3 * 1024 * 1024
        });
        heard = String(asr.data?.text || "");
      } catch (e) {
        return res.status(503).json({ resStatus: false, resMessage: "Konuşma kontrolü meşgul, tekrar dene", resErrorCode: 5 });
      }

      const best = Math.max(...q.accepted_answers.map(x => texasSpeakScore(heard, x)));
      entry.tries++;
      if (best >= TEXAS_SPEAK_PASS) {
        entry.done = true;
        entry.correct = true;
        entry.points = entry.hinted ? TEXAS_POINTS_AFTER_HINT : (entry.tries === 1 ? TEXAS_POINTS_FIRST : TEXAS_POINTS_SECOND);
        return res.status(200).json({ resStatus: true, correct: true, done: true, heard, correctAnswer: "", correctIndex: -1 });
      }
      if (entry.hinted || entry.tries >= 3) {
        entry.done = true;
        return res.status(200).json({ resStatus: true, correct: false, done: true, heard, correctAnswer: expected, correctIndex: -1 });
      }
      return res.status(200).json({ resStatus: true, correct: false, done: false, heard, correctAnswer: "", correctIndex: -1 });
    } catch (err) {
      return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
    }
  }
);

module.exports = { router };
