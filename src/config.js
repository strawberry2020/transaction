const path = require('path')

module.exports = {
  ROOT_DIR: process.env.ROOT_DIR
    ? path.resolve(process.env.ROOT_DIR)
    : path.join(process.cwd(), 'data'),
  TX_DIR: process.env.TX_DIR ? path.resolve(process.env.TX_DIR) : path.join(process.cwd(), '.tx'),
  TX_TIMEOUT_MS: parseInt(process.env.TX_TIMEOUT_MS || '60000'),
  MAX_FILE_SIZE: process.env.MAX_FILE_SIZE || '100mb',
  PORT: parseInt(process.env.PORT || '3000'),
}
