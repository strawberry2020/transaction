const fs = require('fs/promises')
const path = require('path')
const { ROOT_DIR } = require('../config')
const txService = require('./transactionService')

// Execute fn within a transaction. If txId provided, join it; otherwise auto-commit.
async function withTx(txId, fn) {
  if (txId) {
    txService.getActive(txId) // validate up front
    return fn(txId)
  }
  const tx = await txService.begin()
  try {
    const result = await fn(tx.id)
    await txService.commit(tx.id)
    return result
  } catch (err) {
    try { await txService.rollback(tx.id) } catch { /* ignore */ }
    throw err
  }
}

function makeErr(msg, status) {
  const err = new Error(msg)
  err.status = status
  return err
}

async function readFile(absPath) {
  try {
    const content = await fs.readFile(absPath, 'utf8')
    return { content }
  } catch (err) {
    if (err.code === 'ENOENT') throw makeErr('File not found', 404)
    throw err
  }
}

async function createFile(absPath, content, txId) {
  return withTx(txId, async (tid) => {
    try {
      await fs.stat(absPath)
      throw makeErr('File already exists', 409)
    } catch (err) {
      if (err.status === 409) throw err
      if (err.code !== 'ENOENT') throw err
    }

    txService.acquireLock(tid, absPath)
    await fs.mkdir(path.dirname(absPath), { recursive: true })
    await fs.writeFile(absPath, content, 'utf8')

    await txService.addOperation(tid, {
      type: 'create',
      path: path.relative(ROOT_DIR, absPath),
      absPath,
      backed_up: false,
      applied: true,
    })
  })
}

async function updateFile(absPath, content, txId) {
  return withTx(txId, async (tid) => {
    try {
      await fs.stat(absPath)
    } catch {
      throw makeErr('File not found', 404)
    }

    txService.acquireLock(tid, absPath)
    const backupKey = await txService.backupIfNeeded(tid, absPath)
    await fs.writeFile(absPath, content, 'utf8')

    await txService.addOperation(tid, {
      type: 'update',
      path: path.relative(ROOT_DIR, absPath),
      absPath,
      backupKey,
      backed_up: backupKey !== null,
      applied: true,
    })
  })
}

async function deleteFile(absPath, txId) {
  return withTx(txId, async (tid) => {
    try {
      await fs.stat(absPath)
    } catch {
      throw makeErr('File not found', 404)
    }

    txService.acquireLock(tid, absPath)
    const backupKey = await txService.backupIfNeeded(tid, absPath)
    await fs.unlink(absPath)

    await txService.addOperation(tid, {
      type: 'delete',
      path: path.relative(ROOT_DIR, absPath),
      absPath,
      backupKey,
      backed_up: backupKey !== null,
      applied: true,
    })
  })
}

module.exports = { readFile, createFile, updateFile, deleteFile }
