// Sirenhead Doku: SIGNALS (story). 10 fragments hidden in the puzzle music, for PRO players.
// Every player gets 10 random puzzle numbers: one in each block of 100 solves (1-100, 101-200 ... 901-1000).
// All solves count (also before PRO). From that number on, the fragment's track plays on the next puzzle
// until the player solves one with it; solving it receives the signal. At 1000 solves all 10 are received.
// Missed ones play one by one, lowest first. Texts: table spacedoku_signals.
// Loaded from routes/spacedoku/spacedoku.js: require("./spacedoku_signals")({ ...helpers }).
module.exports = function spaceSignals({ router, pool, spaceRateLimit, spaceRequireAuth, spaceProApi }) {
  const SIGNALS = 10;
  const BLOCK = 100;
  const LAST = SIGNALS * BLOCK;   // 1000

  function newPlan() {
    const at = [];
    for (let k = 0; k < SIGNALS; k++) at.push(k * BLOCK + 1 + Math.floor(Math.random() * BLOCK));
    return at;
  }

  // The plan (made on first use) + solved puzzles. db: pool or a client inside a transaction.
  async function load(db, me) {
    await db.query(
      `INSERT INTO spacedoku_signal_plans (user_id, solve_at) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`,
      [me, newPlan()]
    );
    const r = await db.query(
      `SELECT p.solve_at, p.received,
              (SELECT COUNT(*)::int FROM spacedoku_solved_logs WHERE user_id = $1) AS solved
       FROM spacedoku_signal_plans p WHERE p.user_id = $1`,
      [me]
    );
    return r.rows[0];
  }

  // The signal whose track plays on the next puzzle: the lowest one not received whose number is reached.
  function due(plan, solvedSoFar) {
    for (let k = 0; k < SIGNALS; k++) {
      const id = k + 1;
      if (!plan.received.includes(id) && plan.solve_at[k] <= solvedSoFar + 1) return id;
    }
    return 0;
  }

  async function receiveAll(db, me) {
    const all = Array.from({ length: SIGNALS }, (_, i) => i + 1);
    await db.query(`UPDATE spacedoku_signal_plans SET received = $2 WHERE user_id = $1`, [me, all]);
    return all;
  }

  // Called by /solve inside its transaction, after the solve is saved.
  // signalId: the fragment that played in this puzzle (0 = none). Returns the received signal id or 0.
  async function solved(client, me, signalId) {
    if (!(await spaceProApi.isPro(me))) return 0;
    const plan = await load(client, me);
    if (plan.solved >= LAST && plan.received.length < SIGNALS) {
      const before = plan.received;
      await receiveAll(client, me);
      return Number.isInteger(signalId) && signalId > 0 && !before.includes(signalId) ? signalId : 0;
    }
    // the app asked for the due signal before this solve (solved - 1 if it was a new puzzle, solved if a replay)
    if (!Number.isInteger(signalId) || signalId < 1 || signalId > SIGNALS) return 0;
    if (due(plan, plan.solved - 1) !== signalId && due(plan, plan.solved) !== signalId) return 0;
    await client.query(
      `UPDATE spacedoku_signal_plans SET received = array_append(received, $2)
       WHERE user_id = $1 AND NOT ($2 = ANY(received))`,
      [me, signalId]
    );
    return signalId;
  }

  // GET /signals -> { pro, solved, last, total, due, received: [{ id, date, time, station, text }] }
  router.get("/signals", spaceRateLimit(60), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    try {
      const pro = await spaceProApi.isPro(me);
      const plan = await load(pool, me);
      let received = pro ? plan.received : [];
      if (pro && plan.solved >= LAST && received.length < SIGNALS) received = await receiveAll(pool, me);
      const rows = received.length
        ? (await pool.query(
            `SELECT id, stamp_date, stamp_time, station, transcript FROM spacedoku_signals WHERE id = ANY($1::int[])`,
            [received]
          )).rows
        : [];
      const list = received.slice().sort((a, b) => a - b).map(id => {
        const s = rows.find(x => x.id === id);
        return {
          id,
          date: s ? s.stamp_date : "",
          time: s ? s.stamp_time : "",
          station: s ? s.station : "",
          text: s ? s.transcript : ""
        };
      });
      return res.status(200).json({
        resStatus: true,
        pro,
        solved: plan.solved,
        last: LAST,
        total: SIGNALS,
        due: pro ? due(plan, plan.solved) : 0,
        received: list
      });
    } catch (err) {
      return res.status(500).json({ resStatus: false, resMessage: "Server error", resErrorCode: 500 });
    }
  });

  return { solved };
};
