// Texas: İngilizce Öğren, Konuş. Mounted in server.js at /api/texas
const express = require("express");
const path = require("path");
const router = express.Router();

// Sound files and flip-card pictures (public, cached 30 days). Pictures are shared with Langas.
router.use("/audio", express.static(path.join(__dirname, "..", "..", "texas_audio"), { maxAge: "30d", index: false }));
router.use("/pictures", express.static(path.join(__dirname, "..", "..", "langas_pictures"), { maxAge: "30d", index: false }));

router.use(require("./auth").router);
router.use(require("./purchase").router);
router.use(require("./lessons").router);
router.use(require("./check").router);
router.use(require("./match").router);
router.use(require("./memory").router);
router.use(require("./submit").router);
router.use(require("./speaking").router);
router.use(require("./profile").router);
router.use(require("./achievements").router);
router.use(require("./friends").router);
router.use(require("./messages").router);
router.use(require("./week").router);
router.use(require("./reports").router);
router.use(require("./blocks").router);
router.use(require("./player_reports").router);

module.exports = router;
