const fs = require('fs/promises')
const path = require('path')
const { v4: uuidv4 } = require('uuid')
const { TX_DIR, TX_TIMEOUT_MS, ROOT_DIR } = require('../config')
const { writeWAL, readWAL } = require('../utils/walHelper')
const { copyPath, removePath } = require('../utils/fsHelper')

// in-memory state
const transactions = new Map() // txId -> TxState
const pathLocks = new Map()    // absPath -> txId

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeErr(msg, status) {
  const err = new Error(msg)
  err.status = status
  return err
}

function getActive(txId) {
  const tx = transactions.get(txId)
  if (!tx) throw makeErr(`Transaction ${txId} not found`, 404)
  if (tx.status !== 'active') throw makeErr(`Transaction ${txId} is ${tx.status}`, 409)
  return tx
}

// Check if any locked path conflicts with absPath (same path, prefix, or child)
function hasConflictingLock(txId, absPath) {
  for (const [lockedPath, owner] of pathLocks) {
    if (owner === txId) continue
    if (
      absPath === lockedPath ||
      absPath.startsWith(lockedPath + path.sep) ||
      lockedPath.startsWith(absPath + path.sep)
    ) {
      return owner
    }
  }
  return null
}

function acquireLock(txId, absPath) {
  getActive(txId) // throws if not active

  const conflictOwner = hasConflictingLock(txId, absPath)
  if (conflictOwner) {
    throw makeErr(`Path is locked by transaction ${conflictOwner}`, 423)
  }

  pathLocks.set(absPath, txId)
  transactions.get(txId).locks.add(absPath)
}

function releaseLocks(txId) {
  const tx = transactions.get(txId)
  if (!tx) return
  for (const p of tx.locks) {
    if (pathLocks.get(p) === txId) pathLocks.delete(p)
  }
  tx.locks.clear()
}

// Returns backupKey (relative path string) if backup was made, null if skipped
async function backupIfNeeded(txId, absPath) {
  const tx = getActive(txId)

  // Already backed up in this tx
  if (tx.operations.some(op => op.absPath === absPath && op.backed_up)) {
    return null
  }

  // Created in this tx — no pre-existing file to back up
  if (tx.operations.some(op => op.absPath === absPath && op.type === 'create' && op.applied)) {
    return null
  }

  const relPath = path.relative(ROOT_DIR, absPath)
  const backupDest = path.join(TX_DIR, txId, 'backup', relPath)

  await fs.mkdir(path.dirname(backupDest), { recursive: true })
  await copyPath(absPath, backupDest)

  return relPath // backupKey
}

async function addOperation(txId, op) {
  const tx = getActive(txId)
  op.seq = tx.operations.length + 1
  tx.operations.push(op)
  await persistWAL(tx)
}

async function persistWAL(tx) {
  await writeWAL(tx.id, {
    transactionId: tx.id,
    status: tx.status,
    operations: tx.operations,
    createdAt: tx.createdAt,
  })
}

// ─── Undo a single operation (used by rollback) ─────────────────────────────

async function undoOperation(txId, op) {
  const { type, absPath, backed_up, backupKey } = op

  if (type === 'create') {
    // Delete what we created
    await removePath(absPath)
  } else if (type === 'update' || type === 'delete') {
    if (backed_up && backupKey) {
      const backupSrc = path.join(TX_DIR, txId, 'backup', backupKey)
      await removePath(absPath)
      await fs.mkdir(path.dirname(absPath), { recursive: true })
      await copyPath(backupSrc, absPath)
    }
    // If not backed_up: was created in this tx — leave it gone
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

async function begin() {
  await fs.mkdir(TX_DIR, { recursive: true })

  const id = 'txn_' + uuidv4().replace(/-/g, '').slice(0, 16)
  await fs.mkdir(path.join(TX_DIR, id, 'backup'), { recursive: true })

  const tx = {
    id,
    status: 'active',
    operations: [],
    locks: new Set(),
    createdAt: new Date().toISOString(),
    timer: null,
  }

  await persistWAL(tx)

  tx.timer = setTimeout(async () => {
    const current = transactions.get(id)
    if (current && current.status === 'active') {
      console.log(`[tx] Transaction ${id} timed out, rolling back`)
      try { await rollback(id) } catch (e) { console.error('[tx] Timeout rollback failed:', e.message) }
    }
  }, TX_TIMEOUT_MS)

  transactions.set(id, tx)
  console.log(`[tx] begin ${id}`)
  return { id, status: 'active', createdAt: tx.createdAt }
}

async function commit(txId) {
  const tx = transactions.get(txId)
  if (!tx) throw makeErr(`Transaction ${txId} not found`, 404)
  if (tx.status !== 'active') throw makeErr(`Transaction ${txId} is ${tx.status}`, 409)

  tx.status = 'committing'
  if (tx.timer) clearTimeout(tx.timer)

  // Mark WAL as committed before cleanup (crash-safe)
  await writeWAL(txId, {
    transactionId: txId,
    status: 'committed',
    operations: tx.operations,
    createdAt: tx.createdAt,
  })

  releaseLocks(txId)
  await removePath(path.join(TX_DIR, txId))
  tx.status = 'committed'
  transactions.delete(txId)

  console.log(`[tx] commit ${txId} (${tx.operations.length} ops)`)
  return { id: txId, status: 'committed' }
}

async function rollback(txId) {
  const tx = transactions.get(txId)
  if (!tx) throw makeErr(`Transaction ${txId} not found`, 404)
  if (tx.status !== 'active') throw makeErr(`Transaction ${txId} is ${tx.status}`, 409)

  tx.status = 'rolling_back'
  if (tx.timer) clearTimeout(tx.timer)

  // Reverse applied operations in reverse order
  const ops = [...tx.operations].reverse()
  for (const op of ops) {
    if (!op.applied) continue
    try {
      await undoOperation(txId, op)
    } catch (err) {
      console.error(`[tx] Failed to undo op seq=${op.seq} in ${txId}:`, err.message)
    }
  }

  releaseLocks(txId)
  await removePath(path.join(TX_DIR, txId))
  tx.status = 'rolledback'
  transactions.delete(txId)

  console.log(`[tx] rollback ${txId}`)
  return { id: txId, status: 'rolledback' }
}

function getInfo(txId) {
  const tx = transactions.get(txId)
  if (!tx) throw makeErr(`Transaction ${txId} not found`, 404)
  return {
    id: tx.id,
    status: tx.status,
    createdAt: tx.createdAt,
    operations: tx.operations.map(({ seq, type, path: p, backed_up, applied }) => ({
      seq, type, path: p, backed_up, applied,
    })),
  }
}

// ─── Crash Recovery ──────────────────────────────────────────────────────────

async function recover() {
  await fs.mkdir(TX_DIR, { recursive: true })

  let entries
  try {
    entries = await fs.readdir(TX_DIR, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const txId = entry.name

    let data
    try {
      data = await readWAL(txId)
    } catch (err) {
      console.warn(`[recover] Cannot read WAL for ${txId}, skipping:`, err.message)
      continue
    }

    if (data.status === 'committed') {
      // Cleanup leftover backup dir after a crash during cleanup
      await removePath(path.join(TX_DIR, txId))
      console.log(`[recover] Cleaned up committed tx ${txId}`)
    } else if (data.status === 'active' || data.status === 'rolling_back') {
      console.log(`[recover] Rolling back incomplete tx ${txId} (was: ${data.status})`)
      // Reconstruct in memory so rollback() can use the WAL ops
      const tx = {
        id: txId,
        status: 'active',
        operations: data.operations || [],
        locks: new Set(),
        createdAt: data.createdAt,
        timer: null,
      }
      transactions.set(txId, tx)
      try {
        await rollback(txId)
      } catch (err) {
        console.error(`[recover] Rollback failed for ${txId}:`, err.message)
      }
    }
  }
}

module.exports = {
  begin,
  getActive,
  acquireLock,
  backupIfNeeded,
  addOperation,
  commit,
  rollback,
  getInfo,
  recover,
}
