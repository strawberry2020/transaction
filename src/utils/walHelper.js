const fs = require('fs/promises')
const path = require('path')
const { TX_DIR } = require('../config')

function walPath(txId) {
  return path.join(TX_DIR, txId, 'wal.json')
}

// Atomic write: write to .tmp then rename to ensure no partial reads
async function writeWAL(txId, data) {
  const final = walPath(txId)
  const tmp = final + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(data, null, 2))
  await fs.rename(tmp, final)
}

async function readWAL(txId) {
  const content = await fs.readFile(walPath(txId), 'utf8')
  return JSON.parse(content)
}

module.exports = { writeWAL, readWAL }
