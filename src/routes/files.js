const express = require('express')
const router = express.Router()
const { resolveSafePath } = require('../middleware/pathGuard')
const fileService = require('../services/fileService')

function getTxId(req) {
  return req.headers['x-transaction-id'] || null
}

// GET /files/* — read file
router.get('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    const data = await fileService.readFile(absPath)
    res.json({ success: true, data, error: null })
  } catch (err) {
    next(err)
  }
})

// POST /files/* — create file
router.post('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    const { content = '' } = req.body
    await fileService.createFile(absPath, String(content), getTxId(req))
    res.status(201).json({ success: true, data: { path: req.params[0] }, error: null })
  } catch (err) {
    next(err)
  }
})

// PUT /files/* — update (overwrite) file
router.put('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    const { content = '' } = req.body
    await fileService.updateFile(absPath, String(content), getTxId(req))
    res.json({ success: true, data: { path: req.params[0] }, error: null })
  } catch (err) {
    next(err)
  }
})

// DELETE /files/* — delete file
router.delete('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    await fileService.deleteFile(absPath, getTxId(req))
    res.json({ success: true, data: { path: req.params[0] }, error: null })
  } catch (err) {
    next(err)
  }
})

module.exports = router
