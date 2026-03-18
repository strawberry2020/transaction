const fs = require('fs/promises')
const path = require('path')
const os = require('os')

/**
 * 创建隔离的测试目录，并在测试前后设置/还原环境变量。
 * 每个测试套件独立使用一个临时目录，避免相互干扰。
 */
async function setupTestEnv() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tx-test-'))
  const rootDir = path.join(tmpDir, 'data')
  const txDir = path.join(tmpDir, '.tx')
  await fs.mkdir(rootDir, { recursive: true })
  await fs.mkdir(txDir, { recursive: true })
  return { tmpDir, rootDir, txDir }
}

async function cleanupTestEnv(tmpDir) {
  await fs.rm(tmpDir, { recursive: true, force: true })
}

module.exports = { setupTestEnv, cleanupTestEnv }
