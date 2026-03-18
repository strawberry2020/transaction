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

describe('GET /dirs', () => {
  test('读取不存在的目录返回 404', async () => {
    const res = await request.get('/dirs/no-such-dir')
    expect(res.status).toBe(404)
  })

  test('列出目录内容', async () => {
    const dir = path.join(rootDir, 'listed')
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), '')
    await fs.mkdir(path.join(dir, 'sub'))

    const res = await request.get('/dirs/listed')
    expect(res.status).toBe(200)
    const entries = res.body.data.entries
    expect(entries).toEqual(
      expect.arrayContaining([
        { name: 'a.txt', type: 'file' },
        { name: 'sub', type: 'directory' },
      ])
    )
  })
})

// ─── 创建 ─────────────────────────────────────────────────────────────────────

describe('POST /dirs', () => {
  test('创建目录返回 201', async () => {
    const res = await request.post('/dirs/mydir')
    expect(res.status).toBe(201)
    const stat = await fs.stat(path.join(rootDir, 'mydir'))
    expect(stat.isDirectory()).toBe(true)
  })

  test('递归创建嵌套目录', async () => {
    const res = await request.post('/dirs/a/b/c')
    expect(res.status).toBe(201)
    const stat = await fs.stat(path.join(rootDir, 'a/b/c'))
    expect(stat.isDirectory()).toBe(true)
  })

  test('重复创建同名目录返回 409', async () => {
    await request.post('/dirs/dupdir')
    const res = await request.post('/dirs/dupdir')
    expect(res.status).toBe(409)
  })
})

// ─── 移动/重命名 ──────────────────────────────────────────────────────────────

describe('PUT /dirs', () => {
  test('移动目录到新路径', async () => {
    await request.post('/dirs/src-dir')
    await request.post('/files/src-dir/file.txt').send({ content: 'content' })

    const res = await request
      .put('/dirs/src-dir')
      .send({ destination: 'dest-dir' })
    expect(res.status).toBe(200)

    // 源路径消失，目标路径存在
    await expect(fs.stat(path.join(rootDir, 'src-dir'))).rejects.toThrow()
    const stat = await fs.stat(path.join(rootDir, 'dest-dir'))
    expect(stat.isDirectory()).toBe(true)

    // 内部文件随目录一起迁移
    const content = await fs.readFile(path.join(rootDir, 'dest-dir/file.txt'), 'utf8')
    expect(content).toBe('content')
  })

  test('移动不存在的目录返回 404', async () => {
    const res = await request.put('/dirs/ghost').send({ destination: 'new-ghost' })
    expect(res.status).toBe(404)
  })

  test('缺少 destination 参数返回 400', async () => {
    await request.post('/dirs/need-dest')
    const res = await request.put('/dirs/need-dest').send({})
    expect(res.status).toBe(400)
  })
})

// ─── 删除 ─────────────────────────────────────────────────────────────────────

describe('DELETE /dirs', () => {
  test('递归删除目录', async () => {
    await request.post('/dirs/del-dir')
    await request.post('/files/del-dir/child.txt').send({ content: 'x' })

    const res = await request.delete('/dirs/del-dir')
    expect(res.status).toBe(200)
    await expect(fs.stat(path.join(rootDir, 'del-dir'))).rejects.toThrow()
  })

  test('删除不存在的目录返回 404', async () => {
    const res = await request.delete('/dirs/no-dir')
    expect(res.status).toBe(404)
  })
})
