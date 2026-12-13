// Sirenhead Doku: FREEZE (same as Sudoku Town). PRO players pay 1 g palladium to keep a game in progress;
// the app saves the game on the phone. Spending never lowers titles (they use palladium earned).
// Loaded from routes/spacedoku/spacedoku.js: require("./spacedoku_freeze")({ ...helpers }).
module.exports = function spaceFreeze({ router, pool, spaceRateLimit, spaceRequireAuth, spaceProApi }) {
  const FREEZE_COST = 1;

  // POST /freeze { puzzleId } -> { palladium } (new balance)
  router.post("/freeze", spaceRateLimit(20), spaceRequireAuth, async (req, res) => {
    const me = req.spaceUser.id;
    const puzzleId = Number(req.body?.puzzleId);
    if (!Number.isInteger(puzzleId) || puzzleId <= 0) {
      return res.status(400).json({ resStatus: false, resMessage: "Invalid puzzle", resErrorCode: 1 });
    }
    if (!(await spaceProApi.isPro(me))) {
      return spaceProApi.proError(res, "Freezing a game is for PRO players.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const paid = await client.query(
        `UPDATE spacedoku_profiles SET palladium_grams = palladium_grams - $2
         WHERE id = $1 AND palladium_grams >= $2
         RETURNING palladium_grams`,
        [me, FREEZE_COST]
      );
      if (!paid.rowCount) {
        await client.query("ROLLBACK");
        return res.status(402).json({
          resStatus: false, resErrorCode: 2,
          resMessage: "You need " + FREEZE_COST + " g palladium to freeze a game"
        });
      }
      await client.query(
        `INSERT INTO spacedoku_palladium_spends (user_id, amount, reason, puzzle_id)
         VALUES ($1, $2, 'freeze', (SELECT id FROM spacedoku_puzzles WHERE id = $3))`,
        [me, FREEZE_COST, puzzleId]
      );
      await client.query("COMMIT");
      return res.status(200).json({ resStatus: true, palladium: paid.rows[0].palladium_grams });
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch (e) { /* already closed */ }
      return res.status(500).json({ resStatus: false, resMessage: "Server error", resErrorCode: 99 });
    } finally {
      client.release();
    }
  });
};
