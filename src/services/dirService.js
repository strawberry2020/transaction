const fs = require('fs/promises')
const path = require('path')
const { ROOT_DIR } = require('../config')
const txService = require('./transactionService')
const { removePath } = require('../utils/fsHelper')

async function withTx(txId, fn) {
  if (txId) {
    txService.getActive(txId)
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

async function listDir(absPath) {
  try {
    const entries = await fs.readdir(absPath, { withFileTypes: true })
    return entries.map(e => ({
      name: e.name,
      type: e.isDirectory() ? 'directory' : 'file',
    }))
  } catch (err) {
    if (err.code === 'ENOENT') throw makeErr('Directory not found', 404)
    throw err
  }
}

async function createDir(absPath, txId) {
  return withTx(txId, async (tid) => {
    try {
      await fs.stat(absPath)
      throw makeErr('Directory already exists', 409)
    } catch (err) {
      if (err.status === 409) throw err
      if (err.code !== 'ENOENT') throw err
    }

    txService.acquireLock(tid, absPath)
    await fs.mkdir(absPath, { recursive: true })

    await txService.addOperation(tid, {
      type: 'create',
      path: path.relative(ROOT_DIR, absPath),
      absPath,
      backed_up: false,
      applied: true,
    })
  })
}

async function moveDir(srcAbsPath, destAbsPath, txId) {
  return withTx(txId, async (tid) => {
    try {
      await fs.stat(srcAbsPath)
    } catch {
      throw makeErr('Directory not found', 404)
    }

    txService.acquireLock(tid, srcAbsPath)
    txService.acquireLock(tid, destAbsPath)

    // Backup the source directory before moving
    const backupKey = await txService.backupIfNeeded(tid, srcAbsPath)

    await fs.mkdir(path.dirname(destAbsPath), { recursive: true })
    await fs.rename(srcAbsPath, destAbsPath)

    // Record src as deleted (backed up), dest as created (no original)
    await txService.addOperation(tid, {
      type: 'delete',
      path: path.relative(ROOT_DIR, srcAbsPath),
      absPath: srcAbsPath,
      backupKey,
      backed_up: backupKey !== null,
      applied: true,
    })
    await txService.addOperation(tid, {
      type: 'create',
      path: path.relative(ROOT_DIR, destAbsPath),
      absPath: destAbsPath,
      backed_up: false,
      applied: true,
    })
  })
}

async function deleteDir(absPath, txId) {
  return withTx(txId, async (tid) => {
    try {
      await fs.stat(absPath)
    } catch {
      throw makeErr('Directory not found', 404)
    }

    txService.acquireLock(tid, absPath)
    const backupKey = await txService.backupIfNeeded(tid, absPath)
    await removePath(absPath)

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

module.exports = { listDir, createDir, moveDir, deleteDir }
