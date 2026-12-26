// Texas: lessons being played right now (kept in memory, cleared on restart).
const texasStartTimes = new Map(); // "userId:exerciseId" -> { at, limitSec }
const texasProgress   = new Map(); // "userId:exerciseId" -> { questionId: { tries, hinted, done, correct, points } }
const texasMixes      = new Map(); // "userId:exerciseId" -> [questionId, ...] picked for this review / final

module.exports = { texasStartTimes, texasProgress, texasMixes };
