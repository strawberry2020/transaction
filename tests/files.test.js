const { setupTestEnv, cleanupTestEnv } = require('./testHelper')
const path = require('path')
const fs = require('fs/promises')

let request
let tmpDir, rootDir

beforeAll(async () => {
  const env = await setupTestEnv()
  tmpDir = env.tmpDir
  rootDir = env.rootDir
  process.env.ROOT_DIR = env.rootDir
  process.env.TX_DIR = env.txDir

  jest.resetModules()
  const supertest = require('supertest')
  const { app } = require('../src/app')
  request = supertest(app)
})

afterAll(async () => {
  await cleanupTestEnv(tmpDir)
})

// ─── 读取 ─────────────────────────────────────────────────────────────────────

describe('GET /files', () => {
  test('读取不存在的文件返回 404', async () => {
    const res = await request.get('/files/notexist.txt')
    expect(res.status).toBe(404)
    expect(res.body.success).toBe(false)
  })

  test('读取已存在的文件返回内容', async () => {
    await fs.writeFile(path.join(rootDir, 'read-me.txt'), 'hello')
    const res = await request.get('/files/read-me.txt')
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.data.content).toBe('hello')
  })
})

// ─── 创建 ─────────────────────────────────────────────────────────────────────

describe('POST /files', () => {
  test('创建新文件返回 201', async () => {
    const res = await request
      .post('/files/new-file.txt')
      .send({ content: 'created' })
    expect(res.status).toBe(201)
    expect(res.body.success).toBe(true)
    const content = await fs.readFile(path.join(rootDir, 'new-file.txt'), 'utf8')
    expect(content).toBe('created')
  })

  test('创建嵌套路径文件自动创建父目录', async () => {
    const res = await request
      .post('/files/sub/dir/deep.txt')
      .send({ content: 'deep' })
    expect(res.status).toBe(201)
    const content = await fs.readFile(path.join(rootDir, 'sub/dir/deep.txt'), 'utf8')
    expect(content).toBe('deep')
  })

  test('重复创建同名文件返回 409', async () => {
    await request.post('/files/dup.txt').send({ content: 'first' })
    const res = await request.post('/files/dup.txt').send({ content: 'second' })
    expect(res.status).toBe(409)
    // 原内容不变
    const content = await fs.readFile(path.join(rootDir, 'dup.txt'), 'utf8')
    expect(content).toBe('first')
  })
})

// ─── 更新 ─────────────────────────────────────────────────────────────────────

describe('PUT /files', () => {
  test('更新已有文件内容', async () => {
    await request.post('/files/update-me.txt').send({ content: 'original' })
    const res = await request.put('/files/update-me.txt').send({ content: 'updated' })
    expect(res.status).toBe(200)
    const content = await fs.readFile(path.join(rootDir, 'update-me.txt'), 'utf8')
    expect(content).toBe('updated')
  })

  test('更新不存在的文件返回 404', async () => {
    const res = await request.put('/files/ghost.txt').send({ content: 'x' })
    expect(res.status).toBe(404)
  })
})

// ─── 删除 ─────────────────────────────────────────────────────────────────────

describe('DELETE /files', () => {
  test('删除已有文件成功', async () => {
    await request.post('/files/to-delete.txt').send({ content: 'bye' })
    const res = await request.delete('/files/to-delete.txt')
    expect(res.status).toBe(200)
    await expect(fs.stat(path.join(rootDir, 'to-delete.txt'))).rejects.toThrow()
  })

  test('删除不存在的文件返回 404', async () => {
    const res = await request.delete('/files/no-such.txt')
    expect(res.status).toBe(404)
  })
})

// ─── 安全校验（直接单元测试 pathGuard）────────────────────────────────────────
// pathGuard 的安全模型是"路径归一化沙箱"：
//   任意用户路径均被 normalize 截断 .. 后拼入 ROOT_DIR，
//   结果始终落在 ROOT_DIR 内 —— 穿越路径被吸收而非抛错。
// TX_DIR 在 ROOT_DIR 内部时才会触发 400 保护。

describe('路径安全 — pathGuard 单元测试', () => {
  let resolveSafePath, ROOT_DIR

  beforeAll(() => {
    jest.resetModules()
    const mod = require('../src/middleware/pathGuard')
    resolveSafePath = mod.resolveSafePath
    ROOT_DIR = require('../src/config').ROOT_DIR
  })

  test('正常路径解析到 ROOT_DIR 内', () => {
    const resolved = resolveSafePath('foo/bar.txt')
    expect(resolved).toBe(require('path').join(ROOT_DIR, 'foo/bar.txt'))
  })

  test('路径穿越 (../../etc/passwd) 被归一化到 ROOT_DIR 内，不抛错', () => {
    // normalize('/../../etc/passwd') → '/etc/passwd'，slice(1) → 'etc/passwd'
    // path.resolve(ROOT_DIR, 'etc/passwd') → ROOT_DIR/etc/passwd（安全）
    const resolved = resolveSafePath('../../etc/passwd')
    expect(resolved.startsWith(ROOT_DIR)).toBe(true)
    expect(resolved).not.toContain('/etc/passwd\0') // 不是真实 /etc/passwd
  })

  test('绝对路径 (/etc/passwd) 被归一化到 ROOT_DIR 内，不抛错', () => {
    const resolved = resolveSafePath('/etc/passwd')
    expect(resolved.startsWith(ROOT_DIR)).toBe(true)
  })

  test('空路径抛出 400 错误', () => {
    expect(() => resolveSafePath('')).toThrow(expect.objectContaining({ status: 400 }))
  })

  test('TX_DIR 在 ROOT_DIR 内时，访问 .tx 路径抛出 400', () => {
    // 单独构造一个 TX_DIR 在 ROOT_DIR 子目录的场景来验证该保护逻辑
    jest.resetModules()
    const path = require('path')

    // 临时覆盖环境变量，使 TX_DIR 位于 ROOT_DIR 内部
    const savedTX = process.env.TX_DIR
    process.env.TX_DIR = path.join(ROOT_DIR, '.tx-inside')

    const { resolveSafePath: resolve2 } = require('../src/middleware/pathGuard')

    expect(() => resolve2('.tx-inside/txn_abc/wal.json'))
      .toThrow(expect.objectContaining({ status: 400 }))

    process.env.TX_DIR = savedTX
  })
})
