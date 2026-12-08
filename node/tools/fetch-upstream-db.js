// Downloads the upstream DB dumps (schema + reference data) into sql/upstream/, which is git-ignored:
// sweetriverfish/WarRock-Chapter-1-Server has no license, so this repo links to its files instead of shipping them.
// Pinned to one commit and checked by SHA-256 (they run as the DB root user). Usage: node node/tools/fetch-upstream-db.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COMMIT = '26818ccb1ce0211f13a06b9eb60e5ff00cda4950';
const FILES = {
  'LoginServer.SQL': 'ec54bb126e9973d8f0c956bda7c39283fefd2878577dddc349f343bcb74f05c3',
  'GameServer.SQL': '157172fff327edb1ede8c6b6208d741ef5582ee1d402118d0ec424389cc9478f',
};
const dir = path.join(__dirname, '..', '..', 'sql', 'upstream');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

(async () => {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, hash] of Object.entries(FILES)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && sha(fs.readFileSync(file)) === hash) continue;
    const url = `https://raw.githubusercontent.com/sweetriverfish/WarRock-Chapter-1-Server/${COMMIT}/Databases/${name}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (sha(buf) !== hash) throw new Error(`${name}: SHA-256 mismatch, not saved`);
    fs.writeFileSync(file, buf);
    console.log(`${name}: downloaded`);
  }
  console.log(`Upstream dumps ready in ${dir}`);
})().catch((err) => {
  console.error(`fetch-upstream-db: ${err.message}`);
  process.exit(1);
});
