// Texas: all fixed settings in one place.
const TEXAS_TZ = "Europe/Istanbul";
const TEXAS_WEB_CLIENT_ID     = process.env.TEXAS_GOOGLE_WEB_CLIENT_ID;
const TEXAS_WEB_CLIENT_SECRET = process.env.TEXAS_GOOGLE_WEB_CLIENT_SECRET;
const TEXAS_SESSION_MS        = 1000 * 60 * 60 * 24 * 365; // 1 year
const TEXAS_TOKEN_RE          = /^[a-f0-9]{128}$/;

// Scoring + time
const TEXAS_POINTS_PER_CORRECT = 10;
const TEXAS_MAX_ANSWERS        = 100;
const TEXAS_TIME_LIMIT_MS      = 7 * 60 * 1000;
const TEXAS_TIME_BONUS         = 20;
const TEXAS_FAST_MS            = 4 * 60 * 1000;
const TEXAS_FAST_BONUS         = 20;

// Unit reviews + final test: questions mixed from the unit's lessons / all of the level
const TEXAS_REVIEW_QUESTIONS = 25;
const TEXAS_FINAL_QUESTIONS  = 40;
const TEXAS_FINAL_PASS       = 0.8;   // 80% correct to pass the final test
const TEXAS_REVIEW_LIMIT_SEC = 540;
const TEXAS_FINAL_LIMIT_SEC  = 900;

// Profile photos (private bucket)
const TEXAS_AVATAR_BUCKET    = "texas_storage";
const TEXAS_AVATAR_SIZE      = 512;           // px, square
const TEXAS_AVATAR_MAX_BYTES = 200 * 1024;
const TEXAS_AVATAR_LINK_SEC  = 60 * 60 * 24;  // signed photo links live 24 h

module.exports = {
  TEXAS_TZ, TEXAS_WEB_CLIENT_ID, TEXAS_WEB_CLIENT_SECRET, TEXAS_SESSION_MS, TEXAS_TOKEN_RE,
  TEXAS_POINTS_PER_CORRECT, TEXAS_MAX_ANSWERS, TEXAS_TIME_LIMIT_MS, TEXAS_TIME_BONUS, TEXAS_FAST_MS,
  TEXAS_FAST_BONUS, TEXAS_REVIEW_QUESTIONS, TEXAS_FINAL_QUESTIONS, TEXAS_FINAL_PASS,
  TEXAS_REVIEW_LIMIT_SEC, TEXAS_FINAL_LIMIT_SEC, TEXAS_AVATAR_BUCKET, TEXAS_AVATAR_SIZE,
  TEXAS_AVATAR_MAX_BYTES, TEXAS_AVATAR_LINK_SEC
};
