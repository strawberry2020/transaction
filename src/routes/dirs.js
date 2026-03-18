const express = require('express')
const router = express.Router()
const { resolveSafePath } = require('../middleware/pathGuard')
const dirService = require('../services/dirService')

function getTxId(req) {
  return req.headers['x-transaction-id'] || null
}

// GET /dirs/* — list directory
router.get('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    const entries = await dirService.listDir(absPath)
    res.json({ success: true, data: { entries }, error: null })
  } catch (err) {
    next(err)
  }
})

// POST /dirs/* — create directory
router.post('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    await dirService.createDir(absPath, getTxId(req))
    res.status(201).json({ success: true, data: { path: req.params[0] }, error: null })
  } catch (err) {
    next(err)
  }
})

// PUT /dirs/* — move/rename directory, body: { destination }
router.put('/*', async (req, res, next) => {
  try {
    const srcAbsPath = resolveSafePath(req.params[0])
    const { destination } = req.body || {}
    if (!destination) {
      const err = new Error('destination is required')
      err.status = 400
      throw err
    }
    const destAbsPath = resolveSafePath(destination)
    await dirService.moveDir(srcAbsPath, destAbsPath, getTxId(req))
    res.json({ success: true, data: { from: req.params[0], to: destination }, error: null })
  } catch (err) {
    next(err)
  }
})

// DELETE /dirs/* — delete directory recursively
router.delete('/*', async (req, res, next) => {
  try {
    const absPath = resolveSafePath(req.params[0])
    await dirService.deleteDir(absPath, getTxId(req))
    res.json({ success: true, data: { path: req.params[0] }, error: null })
  } catch (err) {
    next(err)
  }
})

module.exports = router
