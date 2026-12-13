// LEADERBOARD "Friends" tab: you + your friends, ranked by this week's race points.
// Used by GET /leaderboard?scope=friends in spacedoku.js.
module.exports = function ({ pool, SPACE_EARNED_SQL, SPACE_WEEK_SQL }) {
  return async function friendRows(me) {
    const r = await pool.query(
      `WITH ppl AS (
         SELECT $1::uuid AS id
         UNION
         SELECT CASE WHEN user_id = $1 THEN friend_id ELSE user_id END
         FROM spacedoku_friendships WHERE status = 'accepted' AND (user_id = $1 OR friend_id = $1)
       )
       SELECT p.id AS user_id, COALESCE(m.points, 0) AS points, u.username, u.avatar_path, u.is_pro,
              ${SPACE_EARNED_SQL("u.id")} AS earned,
              ROW_NUMBER() OVER (ORDER BY COALESCE(m.points, 0) DESC, m.reached_at ASC NULLS LAST, p.id ASC)::int AS rnk
       FROM ppl p
       JOIN spacedoku_profiles u ON u.id = p.id AND NOT u.deletion_requested
       LEFT JOIN spacedoku_week_members m ON m.user_id = p.id AND m.week_start = ${SPACE_WEEK_SQL}
       ORDER BY rnk`,
      [me]
    );
    return r.rows;
  };
};
