// Texas: report players (name, photo, messages). Question mistakes are in reports.js.
// Admins (texas_users.is_admin) see one card per reported player:
//   photo = delete the photo · name = back to "Oyuncu 12" · lock / unlock = name and photo can't be changed · close = done
const express = require("express");
const { pool } = require("../../db");
const { TEXAS_TZ } = require("./config");
const { texasAvatarLinks, texasBlock, texasOtherPlayer } = require("./blocks");
const { texasDaySql } = require("./helpers");
const { texasRateLimit, texasRequireAuth } = require("./middleware");
const { texasRemoveAvatar } = require("./profile");
const router = express.Router();

const TEXAS_PR_REASONS = { messages: "mesaj", photo: "fotoğraf", name: "isim", other: "diğer" };
const TEXAS_PR_NOTE_MAX = 200;
const TEXAS_PR_PER_DAY = 20;     // reports per player
const TEXAS_PR_NOTES_SHOWN = 5;  // newest notes on a card

async function texasRequireAdmin(req, res, next) {
  try {
    const r = await pool.query(`SELECT is_admin FROM texas_users WHERE id = $1`, [req.texasUser.id]);
    if (!r.rowCount || r.rows[0].is_admin !== true) {
      return res.status(403).json({ resStatus: false, resMessage: "İzin yok", resErrorCode: 1 });
    }
    next();
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
}

// Body: { reason, note, block }. A second report about the same player updates the open one.
router.post("/players/:id/report", texasRateLimit(10), texasRequireAuth, async (req, res) => {
  const texasPrMe = req.texasUser.id;
  const texasPrReason = String(req.body?.reason || "");
  const texasPrNote = [...String(req.body?.note ?? "").replace(/\s+/g, " ").trim()].slice(0, TEXAS_PR_NOTE_MAX).join("");
  if (!Object.prototype.hasOwnProperty.call(TEXAS_PR_REASONS, texasPrReason)) {
    return res.status(400).json({ resStatus: false, resMessage: "Önce bir sebep seç", resErrorCode: 4 });
  }
  try {
    const texasPrOther = await texasOtherPlayer(req, res);
    if (!texasPrOther) return;
    const texasPrToday = await pool.query(
      `SELECT COUNT(*)::int AS n FROM texas_player_reports
       WHERE reporter_id = $1 AND created_at > NOW() - INTERVAL '1 day'`,
      [texasPrMe]
    );
    if (texasPrToday.rows[0].n >= TEXAS_PR_PER_DAY) {
      return res.status(429).json({ resStatus: false, resMessage: "Bugün çok fazla bildirim gönderdin", resErrorCode: 5 });
    }
    await pool.query(
      `INSERT INTO texas_player_reports (reporter_id, reported_id, reason, note) VALUES ($1, $2, $3, $4)
       ON CONFLICT (reporter_id, reported_id) WHERE status = 'new'
       DO UPDATE SET reason = EXCLUDED.reason, note = EXCLUDED.note, created_at = NOW()`,
      [texasPrMe, texasPrOther, texasPrReason, texasPrNote]
    );
    if (req.body?.block === true) await texasBlock(texasPrMe, texasPrOther);
    return res.status(200).json({ resStatus: true, resMessage: "Teşekkürler" });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Admin: reported players (newest report first) + locked players
router.get("/admin/player-reports", texasRateLimit(30), texasRequireAuth, texasRequireAdmin, async (req, res) => {
  try {
    const texasPlRows = await pool.query(
      `SELECT r.reported_id AS id, r.reason, r.note,
              COALESCE(w.custom_name, w.display_name, 'Silinmiş oyuncu') AS by_name,
              ${texasDaySql(`(r.created_at AT TIME ZONE '${TEXAS_TZ}')`)} || ' '
                || to_char(r.created_at AT TIME ZONE '${TEXAS_TZ}', 'HH24:MI') AS t,
              COALESCE(u.custom_name, u.display_name) AS name, u.avatar_path, u.edit_locked
       FROM texas_player_reports r
       JOIN texas_users u ON u.id = r.reported_id
       LEFT JOIN texas_users w ON w.id = r.reporter_id
       WHERE r.status = 'new'
       ORDER BY r.created_at DESC, r.id DESC LIMIT 500`
    );
    const texasPlLocked = await pool.query(
      `SELECT id, COALESCE(custom_name, display_name) AS name, avatar_path
       FROM texas_users WHERE edit_locked ORDER BY id DESC LIMIT 200`
    );
    const links = await texasAvatarLinks([...texasPlRows.rows, ...texasPlLocked.rows].map(x => x.avatar_path));

    const players = new Map();
    for (const x of texasPlRows.rows) {
      const id = Number(x.id);
      if (!players.has(id)) {
        players.set(id, {
          userId: id, name: x.name, avatarUrl: links[x.avatar_path] || "", locked: x.edit_locked === true,
          count: 0, reasons: {}, notes: []
        });
      }
      const p = players.get(id);
      p.count++;
      p.reasons[x.reason] = (p.reasons[x.reason] || 0) + 1;
      if (x.note && p.notes.length < TEXAS_PR_NOTES_SHOWN) p.notes.push({ text: x.note, by: x.by_name + " · " + x.t });
    }
    return res.status(200).json({
      resStatus: true,
      players: [...players.values()].map(({ reasons, ...p }) => ({
        ...p,
        summary: p.count + " bildirim · " + Object.keys(TEXAS_PR_REASONS)
          .filter(k => reasons[k]).map(k => reasons[k] + " " + TEXAS_PR_REASONS[k]).join(", ")
      })),
      locked: texasPlLocked.rows.map(x => ({
        userId: Number(x.id), name: x.name, avatarUrl: links[x.avatar_path] || ""
      }))
    });
  } catch (err) {
    return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
  }
});

// Admin: photo | name | lock | unlock | close
router.post("/admin/player-reports/:id/:action", texasRateLimit(60), texasRequireAuth, texasRequireAdmin,
  async (req, res) => {
    const texasPaAction = String(req.params.action || "");
    if (!["photo", "name", "lock", "unlock", "close"].includes(texasPaAction)) {
      return res.status(400).json({ resStatus: false, resMessage: "Geçersiz istek", resErrorCode: 1 });
    }
    try {
      const texasPaOther = await texasOtherPlayer(req, res);
      if (!texasPaOther) return;
      if (texasPaAction === "photo") {
        const old = await pool.query(`SELECT avatar_path FROM texas_users WHERE id = $1`, [texasPaOther]);
        await pool.query(`UPDATE texas_users SET avatar_path = NULL WHERE id = $1`, [texasPaOther]);
        await texasRemoveAvatar(old.rows[0]?.avatar_path);
      } else if (texasPaAction === "name") {
        await pool.query(`UPDATE texas_users SET custom_name = 'Oyuncu ' || id WHERE id = $1`, [texasPaOther]);
      } else if (texasPaAction === "close") {
        await pool.query(`UPDATE texas_player_reports SET status = 'closed' WHERE reported_id = $1 AND status = 'new'`,
          [texasPaOther]);
      } else {
        await pool.query(`UPDATE texas_users SET edit_locked = $2 WHERE id = $1`, [texasPaOther, texasPaAction === "lock"]);
      }
      return res.status(200).json({ resStatus: true });
    } catch (err) {
      return res.status(500).json({ resStatus: false, resMessage: "Sunucu hatası, tekrar dene", resErrorCode: 99 });
    }
  });

module.exports = { router };
