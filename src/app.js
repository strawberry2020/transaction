const express = require('express')
const fs = require('fs/promises')
const { PORT, ROOT_DIR } = require('./config')
const { recover } = require('./services/transactionService')
const filesRouter = require('./routes/files')
const dirsRouter = require('./routes/dirs')
const transactionsRouter = require('./routes/transactions')
const errorHandler = require('./middleware/errorHandler')

const app = express()

app.use(express.json({ limit: process.env.MAX_FILE_SIZE || '100mb' }))

app.use('/files', filesRouter)
app.use('/dirs', dirsRouter)
app.use('/transactions', transactionsRouter)

// 404 for unknown routes
app.use((req, res) => {
  res.status(404).json({ success: false, data: null, error: 'Not found' })
})

app.use(errorHandler)

async function start() {
  await fs.mkdir(ROOT_DIR, { recursive: true })
  await recover()
  app.listen(PORT, () => {
    console.log(`[server] Listening on port ${PORT}`)
    console.log(`[server] ROOT_DIR: ${ROOT_DIR}`)
  })
}

// Only auto-start when run directly (not when required by tests)
if (require.main === module) {
  start().catch(err => {
    console.error('[server] Failed to start:', err)
    process.exit(1)
  })
}

module.exports = { app, start }
