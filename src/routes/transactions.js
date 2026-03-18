const express = require('express')
const router = express.Router()
const txService = require('../services/transactionService')

// POST /transactions — begin a new transaction
router.post('/', async (req, res, next) => {
  try {
    const tx = await txService.begin()
    res.status(201).json({ success: true, data: tx, error: null })
  } catch (err) {
    next(err)
  }
})

// GET /transactions/:id — query transaction status
router.get('/:id', (req, res, next) => {
  try {
    const info = txService.getInfo(req.params.id)
    res.json({ success: true, data: info, error: null })
  } catch (err) {
    next(err)
  }
})

// POST /transactions/:id/commit
router.post('/:id/commit', async (req, res, next) => {
  try {
    const result = await txService.commit(req.params.id)
    res.json({ success: true, data: result, error: null })
  } catch (err) {
    next(err)
  }
})

// POST /transactions/:id/rollback
router.post('/:id/rollback', async (req, res, next) => {
  try {
    const result = await txService.rollback(req.params.id)
    res.json({ success: true, data: result, error: null })
  } catch (err) {
    next(err)
  }
})

module.exports = router
