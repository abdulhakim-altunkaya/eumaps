// Sirenhead Doku: BEAT ME links (same as Sudoku Town). After a solve the player shares a link to the same
// puzzle; one player tries to beat their time within 30 days. The link costs the sender 2 g
// (spacedoku_radio.js): the receiver wins it by beating the time, otherwise it goes back.
// Also pays challenge games inside /solve: Beat me links, Radio Tower games ("RT:<post id>") and the
// Puzzle of the Day ("DAY:<YYYY-MM-DD>", spacedoku_daily.js).
// Loaded from spacedoku.js: require("./spacedoku_challenge")({ ...helpers }).

const crypto = require("crypto");

module.exports = function spaceDokuChallenge(h) {
  const {
    router, pool, spaceRateLimit, spaceRequireAuth, spaceAvatarLinks, spaceTitleInfo, spaceProApi,
    SPACE_EARNED_SQL, SPACE_TZ, SPACE_MIN_SOLVE_SEC, SPACE_MAX_SOLVE_SEC, SPACE_SOLVE_REWARD,
    spaceSolveReward, SPACE_SLOW_AFTER_SEC
  } = h;

  const CHALLENGE_URL      = "https://vilnius-riga.app/sirenheaddoku/c/";
  const CHALLENGE_DAYS     = 30;
  const CHALLENGE_MAX      = 1;    // one player per link
  const CHALLENGE_CODE_RE  = /^[A-Z2-9]{8}$/;
  const CHALLENGE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I

  const err = (res, code, msg, n) => res.status(code).json({ resStatus: false, resMessage: msg, resErrorCode: n });

  function challengeCode() {
    const bytes = crypto.randomBytes(8);
    let s = "";
    for (let i = 0; i < 8; i++) s += CHALLENGE_ALPHABET[bytes[i] % CHALLENGE_ALPHABET.length];
    return s;
  }

  // Challenge reward: like a first solve (no "slow = half"); already solved = half, at least 1 g.
  function challengeReward(difficulty, alreadySolved) {
    const full = SPACE_SOLVE_REWARD[difficulty] || 0;
    return alreadySolved ? Math.max(1, Math.floor(full / 2)) : full;
  }

  // Radio Tower + link payments (spacedoku_radio.js)
  const radio = require("./spacedoku_radio")({
    router, pool, spaceRateLimit, spaceRequireAuth, spaceChallengeReward: challengeReward, spaceChallengeCode: challengeCode,
    spaceAvatarLinks, spaceTitleInfo, SPACE_EARNED_SQL, SPACE_TZ, SPACE_MAX_SOLVE_SEC, SPACE_CHALLENGE_DAYS: CHALLENGE_DAYS,
    spaceProApi
  });

  // Puzzle of the Day (spacedoku_daily.js)
  const daily = require("./spacedoku_daily")({
    router, pool, spaceRateLimit, spaceRequireAuth, spaceAvatarLinks, spaceSolveReward,
    SPACE_SLOW_AFTER_SEC, SPACE_MAX_SOLVE_SEC, SPACE_TZ
  });

  // POST /challenge { puzzleId, seconds } -> { code, url, palladium }. Only for a puzzle the sender has solved.
  router.post("/challenge", spaceRateLimit(20), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const puzzleId = Number(req.body?.puzzleId);
    const seconds = Number(req.body?.seconds);
    if (!Number.isInteger(puzzleId) || puzzleId <= 0 ||
        !Number.isInteger(seconds) || seconds < SPACE_MIN_SOLVE_SEC || seconds > SPACE_MAX_SOLVE_SEC) {
      return err(res, 400, "Invalid challenge", 1);
    }
    try {
      const solved = await pool.query(
        `SELECT time_seconds FROM spacedoku_solved_logs WHERE user_id = $1 AND puzzle_id = $2`, [me, puzzleId]
      );
      if (!solved.rowCount) return err(res, 400, "Solve this puzzle first", 2);
      const time = Math.max(seconds, solved.rows[0].time_seconds); // never faster than the saved time
      // New link: 2 g from the sender; free 1 a day, PRO 3 a day (spacedoku_radio.js)
      const made = await radio.createLink(me, puzzleId, time);
      if (made.error) return err(res, made.status, made.error, made.code);
      return res.status(200).json({
        resStatus: true, code: made.linkCode, url: CHALLENGE_URL + made.linkCode, palladium: made.palladium
      });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // Why a player can't accept (null = can). r = challenge row + counts for this player.
  function blockReason(r, me) {
    if (r.sender_id === me) return "This is your own challenge. Share it with friends!";
    if (r.blocked_pair) return "You can't play this challenge.";
    if (r.my_play && r.my_finished) return "You already played this challenge.";
    if (r.my_play) return null;                      // accepted but not finished: can go back in
    if (r.played_puzzle) return "You already played this puzzle as a challenge.";
    if (r.expired) return "This challenge has expired.";
    if (r.plays >= CHALLENGE_MAX) return "Someone already took this challenge.";
    return null;
  }

  const CHALLENGE_SELECT = `
    SELECT c.id, c.code, c.sender_id, c.puzzle_id, c.sender_seconds, c.stake, u.username AS sender_name,
           u.avatar_path AS sender_avatar, ${SPACE_EARNED_SQL("u.id")} AS sender_earned,
           s.difficulty, s.size, s.regions, s.solution,
           c.expires_at < NOW() AS expired,
           (SELECT COUNT(*) FROM spacedoku_challenge_plays p WHERE p.challenge_id = c.id)::int AS plays,
           EXISTS (SELECT 1 FROM spacedoku_challenge_plays p WHERE p.challenge_id = c.id AND p.receiver_id = $2) AS my_play,
           EXISTS (SELECT 1 FROM spacedoku_challenge_plays p WHERE p.challenge_id = c.id AND p.receiver_id = $2
                   AND p.finished_at IS NOT NULL) AS my_finished,
           EXISTS (SELECT 1 FROM spacedoku_challenge_plays p WHERE p.receiver_id = $2 AND p.puzzle_id = c.puzzle_id) AS played_puzzle,
           EXISTS (SELECT 1 FROM spacedoku_solved_logs l WHERE l.user_id = $2 AND l.puzzle_id = c.puzzle_id) AS already_solved,
           EXISTS (SELECT 1 FROM spacedoku_blocks b WHERE (b.blocker_id = c.sender_id AND b.blocked_id = $2)
                   OR (b.blocker_id = $2 AND b.blocked_id = c.sender_id)) AS blocked_pair
    FROM spacedoku_challenges c
    JOIN spacedoku_profiles u ON u.id = c.sender_id
    JOIN spacedoku_puzzles s ON s.id = c.puzzle_id
    WHERE c.code = $1`;

  // GET /challenge/:code -> what the "Accept challenge?" card shows.
  router.get("/challenge/:code", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const code = String(req.params.code || "").toUpperCase();
    if (!CHALLENGE_CODE_RE.test(code)) return err(res, 404, "Challenge not found", 2);
    try {
      const r = await pool.query(CHALLENGE_SELECT, [code, me]);
      if (!r.rowCount) return err(res, 404, "Challenge not found", 2);
      const c = r.rows[0];
      const links = await spaceAvatarLinks([c.sender_avatar]);
      const t = spaceTitleInfo(c.sender_earned);
      return res.status(200).json({
        resStatus: true,
        code: c.code,
        senderName: c.sender_name,
        senderAvatar: links[c.sender_avatar] || "",
        senderTitle: t.title,
        senderTitleShort: t.titleShort,
        difficulty: c.difficulty,
        seconds: c.sender_seconds,
        stake: c.stake,
        alreadySolved: c.already_solved,
        reward: challengeReward(c.difficulty, c.already_solved),
        resume: c.my_play && !c.my_finished,
        blocked: blockReason(c, me) || ""
      });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // POST /challenge/:code/accept -> { puzzle, seconds, startedAgo }.
  // Going back into an unfinished challenge keeps the clock from the first accept.
  router.post("/challenge/:code/accept", spaceRateLimit(30), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const code = String(req.params.code || "").toUpperCase();
    if (!CHALLENGE_CODE_RE.test(code)) return err(res, 404, "Challenge not found", 2);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const lock = await client.query(`SELECT id FROM spacedoku_challenges WHERE code = $1 FOR UPDATE`, [code]);
      if (!lock.rowCount) {
        await client.query("ROLLBACK");
        return err(res, 404, "Challenge not found", 2);
      }
      const c = (await client.query(CHALLENGE_SELECT, [code, me])).rows[0];
      const block = blockReason(c, me);
      if (block) {
        await client.query("ROLLBACK");
        return err(res, 409, block, 3);
      }
      // Free players: 1 new Beat me link a day (going back into an unfinished one is fine)
      if (!c.my_play && !(await spaceProApi.isPro(me))) {
        const today = await client.query(
          `SELECT COUNT(*)::int AS n FROM spacedoku_challenge_plays
           WHERE receiver_id = $1 AND (accepted_at AT TIME ZONE '${SPACE_TZ}')::date = (NOW() AT TIME ZONE '${SPACE_TZ}')::date`,
          [me]
        );
        if (today.rows[0].n >= 1) {
          await client.query("ROLLBACK");
          return spaceProApi.proError(res, "Free players can play 1 challenge link a day. PRO players can play them all.");
        }
      }
      let startedAgo = 0;
      if (c.my_play) {
        const p = await client.query(
          `SELECT EXTRACT(EPOCH FROM (NOW() - accepted_at))::int AS ago
           FROM spacedoku_challenge_plays WHERE challenge_id = $1 AND receiver_id = $2`, [c.id, me]
        );
        startedAgo = p.rows[0].ago;
      } else {
        await client.query(
          `INSERT INTO spacedoku_challenge_plays (challenge_id, receiver_id, puzzle_id) VALUES ($1, $2, $3)`,
          [c.id, me, c.puzzle_id]
        );
        await client.query(
          `INSERT INTO spacedoku_puzzle_issues (user_id, puzzle_id, issued_at) VALUES ($1, $2, NOW())
           ON CONFLICT (user_id, puzzle_id) DO UPDATE SET issued_at = NOW()`, [me, c.puzzle_id]
        );
      }
      await client.query("COMMIT");
      return res.status(200).json({
        resStatus: true,
        code: c.code,
        senderName: c.sender_name,
        seconds: c.sender_seconds,
        stake: c.stake,
        startedAgo: Math.min(startedAgo, SPACE_MAX_SOLVE_SEC),
        alreadySolved: c.already_solved,
        reward: challengeReward(c.difficulty, c.already_solved),
        puzzle: { id: c.puzzle_id, difficulty: c.difficulty, size: c.size, regions: c.regions, solution: c.solution }
      });
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (e2) { /* already closed */ }
      return err(res, 500, "Server error", 99);
    } finally {
      client.release();
    }
  });

  // GET /challenges/results -> finished plays of my links that I haven't seen yet (oldest first).
  router.get("/challenges/results", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    try {
      const r = await pool.query(
        `SELECT p.id, u.username AS name, u.avatar_path, p.seconds, p.won, c.sender_seconds, c.stake
         FROM spacedoku_challenge_plays p
         JOIN spacedoku_challenges c ON c.id = p.challenge_id
         JOIN spacedoku_profiles u ON u.id = p.receiver_id
         WHERE c.sender_id = $1 AND p.finished_at IS NOT NULL AND p.sender_seen = FALSE
         ORDER BY p.finished_at ASC LIMIT 20`, [req.spaceUser.id]
      );
      return res.status(200).json({
        resStatus: true,
        results: r.rows.map(x => ({
          id: Number(x.id), name: x.name, seconds: x.seconds, senderSeconds: x.sender_seconds, won: x.won, stake: x.stake || 0
        }))
      });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // POST /challenges/results/seen { upTo } -> marks results up to this id as seen.
  router.post("/challenges/results/seen", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    const upTo = Number(req.body?.upTo);
    if (!Number.isInteger(upTo) || upTo <= 0) return err(res, 400, "Invalid id", 1);
    try {
      await pool.query(
        `UPDATE spacedoku_challenge_plays p SET sender_seen = TRUE
         FROM spacedoku_challenges c
         WHERE c.id = p.challenge_id AND c.sender_id = $1 AND p.id <= $2 AND p.finished_at IS NOT NULL`,
        [req.spaceUser.id, upTo]
      );
      return res.status(200).json({ resStatus: true });
    } catch (e) {
      return err(res, 500, "Server error", 99);
    }
  });

  // Inside /solve's transaction. code = "RT:<post id>" (Radio Tower), "DAY:<date>" (Puzzle of the Day)
  // or a Beat me link code. Returns null when it is not an unfinished game of this puzzle, else { reward, won, prize, daily }.
  // Everything is paid here (palladium, ledger, reward_claimed).
  async function solve(client, me, puzzleId, seconds, difficulty, first, code, heartsLost) {
    if (code.startsWith("DAY:")) {
      const dy = await daily.solve(client, me, puzzleId, seconds, difficulty, first, code.slice(4), heartsLost);
      return dy ? { reward: dy.reward, won: false, prize: 0, daily: true } : null;
    }
    if (code.startsWith("RT:")) {
      const rt = await radio.solve(client, me, puzzleId, seconds, difficulty, first, Number(code.slice(3)));
      return rt ? { reward: rt.reward + rt.prize, won: rt.won, prize: rt.prize } : null;
    }
    if (!CHALLENGE_CODE_RE.test(code)) return null;
    const ch = await client.query(
      `SELECT p.id, c.sender_seconds, c.id AS cid, c.sender_id, c.stake, c.settled FROM spacedoku_challenge_plays p
       JOIN spacedoku_challenges c ON c.id = p.challenge_id
       WHERE c.code = $1 AND p.receiver_id = $2 AND p.puzzle_id = $3 AND p.finished_at IS NULL
       FOR UPDATE OF p, c`,
      [code, me, puzzleId]
    );
    if (!ch.rowCount) return null;
    const won = seconds <= ch.rows[0].sender_seconds;
    let reward = challengeReward(difficulty, !first);
    // the sender's 2 g: to the receiver when they win, back to the sender when they don't
    reward += await radio.settleLink(client, ch.rows[0], won);
    await client.query(
      `UPDATE spacedoku_challenge_plays SET finished_at = NOW(), seconds = $2, won = $3, reward = $4 WHERE id = $1`,
      [ch.rows[0].id, seconds, won, reward]
    );
    await client.query(`UPDATE spacedoku_profiles SET palladium_grams = palladium_grams + $2 WHERE id = $1`, [me, reward]);
    await client.query(
      `INSERT INTO spacedoku_palladium_ledger (user_id, amount, source, puzzle_id) VALUES ($1, $2, 'solve', $3)`,
      [me, reward, puzzleId]
    );
    if (first) {
      await client.query(
        `UPDATE spacedoku_solved_logs SET reward_claimed = TRUE WHERE user_id = $1 AND puzzle_id = $2`, [me, puzzleId]
      );
    }
    return { reward, won, prize: 0 };
  }

  return { solve };
};
