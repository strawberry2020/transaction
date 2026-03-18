const path = require('path')
const { ROOT_DIR, TX_DIR } = require('../config')

function resolveSafePath(userPath) {
  if (!userPath) {
    const err = new Error('Path is required')
    err.status = 400
    throw err
  }

  // Resolve against ROOT_DIR, normalize to prevent traversal
  const normalized = path.normalize('/' + userPath)
  const resolved = path.resolve(ROOT_DIR, normalized.slice(1))

  // Must be within ROOT_DIR
  if (resolved !== ROOT_DIR && !resolved.startsWith(ROOT_DIR + path.sep)) {
    const err = new Error('Path traversal not allowed')
    err.status = 400
    throw err
  }

  // Must not target the .tx/ internal directory
  if (resolved === TX_DIR || resolved.startsWith(TX_DIR + path.sep)) {
    const err = new Error('Access to internal .tx directory is not allowed')
    err.status = 400
    throw err
  }

  return resolved
}

module.exports = { resolveSafePath }
