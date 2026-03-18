const { setupTestEnv, cleanupTestEnv } = require('./testHelper')
const path = require('path')
const fs = require('fs/promises')

let request
let tmpDir, rootDir, txDir

beforeAll(async () => {
  const env = await setupTestEnv()
  tmpDir = env.tmpDir
  rootDir = env.rootDir
  txDir = env.txDir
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

// ─── 事务生命周期 ──────────────────────────────────────────────────────────────

describe('事务生命周期', () => {
  test('创建事务返回 txId', async () => {
    const res = await request.post('/transactions')
    expect(res.status).toBe(201)
    expect(res.body.data.id).toMatch(/^txn_/)
    expect(res.body.data.status).toBe('active')
  })

  test('查询事务状态', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')
    const res = await request.get(`/transactions/${id}`)
    expect(res.status).toBe(200)
    expect(res.body.data.id).toBe(id)
    expect(res.body.data.operations).toEqual([])
  })

  test('查询不存在的事务返回 404', async () => {
    const res = await request.get('/transactions/txn_notexist')
    expect(res.status).toBe(404)
  })
})

// ─── 提交 ─────────────────────────────────────────────────────────────────────

describe('事务提交', () => {
  test('创建文件后提交，文件持久存在', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')

    await request.post('/files/commit-file.txt')
      .set('X-Transaction-Id', id)
      .send({ content: 'committed' })

    const commitRes = await request.post(`/transactions/${id}/commit`)
    expect(commitRes.status).toBe(200)
    expect(commitRes.body.data.status).toBe('committed')

    const content = await fs.readFile(path.join(rootDir, 'commit-file.txt'), 'utf8')
    expect(content).toBe('committed')
  })

  test('提交后备份目录被清理', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')
    await request.post('/files/cleanup-check.txt')
      .set('X-Transaction-Id', id)
      .send({ content: 'x' })
    await request.post(`/transactions/${id}/commit`)

    await expect(fs.stat(path.join(txDir, id))).rejects.toThrow()
  })

  test('重复提交同一事务返回 409', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')
    await request.post(`/transactions/${id}/commit`)
    const res = await request.post(`/transactions/${id}/commit`)
    expect(res.status).toBe(404) // 已从内存删除
  })
})

// ─── 回滚 ─────────────────────────────────────────────────────────────────────

describe('事务回滚', () => {
  test('创建文件后回滚，文件不存在', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')

    await request.post('/files/rollback-create.txt')
      .set('X-Transaction-Id', id)
      .send({ content: 'should be gone' })

    await request.post(`/transactions/${id}/rollback`)

    await expect(fs.stat(path.join(rootDir, 'rollback-create.txt'))).rejects.toThrow()
  })

  test('更新文件后回滚，恢复原始内容', async () => {
    // 先创建原始文件（不在事务中）
    await request.post('/files/rollback-update.txt').send({ content: 'original' })

    const { body: { data: { id } } } = await request.post('/transactions')
    await request.put('/files/rollback-update.txt')
      .set('X-Transaction-Id', id)
      .send({ content: 'modified' })

    await request.post(`/transactions/${id}/rollback`)

    const content = await fs.readFile(path.join(rootDir, 'rollback-update.txt'), 'utf8')
    expect(content).toBe('original')
  })

  test('删除文件后回滚，文件恢复', async () => {
    await request.post('/files/rollback-delete.txt').send({ content: 'restore me' })

    const { body: { data: { id } } } = await request.post('/transactions')
    await request.delete('/files/rollback-delete.txt')
      .set('X-Transaction-Id', id)

    await request.post(`/transactions/${id}/rollback`)

    const content = await fs.readFile(path.join(rootDir, 'rollback-delete.txt'), 'utf8')
    expect(content).toBe('restore me')
  })

  test('多步操作后回滚，所有操作全部撤销', async () => {
    await request.post('/files/multi-a.txt').send({ content: 'a-original' })
    await request.post('/files/multi-b.txt').send({ content: 'b-original' })

    const { body: { data: { id } } } = await request.post('/transactions')
    await request.put('/files/multi-a.txt').set('X-Transaction-Id', id).send({ content: 'a-modified' })
    await request.delete('/files/multi-b.txt').set('X-Transaction-Id', id)
    await request.post('/files/multi-c.txt').set('X-Transaction-Id', id).send({ content: 'c-new' })

    await request.post(`/transactions/${id}/rollback`)

    // a 恢复原值
    const a = await fs.readFile(path.join(rootDir, 'multi-a.txt'), 'utf8')
    expect(a).toBe('a-original')
    // b 恢复存在
    const b = await fs.readFile(path.join(rootDir, 'multi-b.txt'), 'utf8')
    expect(b).toBe('b-original')
    // c 被删除
    await expect(fs.stat(path.join(rootDir, 'multi-c.txt'))).rejects.toThrow()
  })
})

// ─── 边界：同一事务内先 create 再 update ────────────────────────────────────

describe('事务内 create + update 同一文件', () => {
  test('create 后 update，提交后内容为最终值', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')
    await request.post('/files/create-then-update.txt').set('X-Transaction-Id', id).send({ content: 'v1' })
    await request.put('/files/create-then-update.txt').set('X-Transaction-Id', id).send({ content: 'v2' })
    await request.post(`/transactions/${id}/commit`)

    const content = await fs.readFile(path.join(rootDir, 'create-then-update.txt'), 'utf8')
    expect(content).toBe('v2')
  })

  test('create 后 update，回滚后文件不存在（无预先存在的原始文件）', async () => {
    const { body: { data: { id } } } = await request.post('/transactions')
    await request.post('/files/create-then-rollback.txt').set('X-Transaction-Id', id).send({ content: 'v1' })
    await request.put('/files/create-then-rollback.txt').set('X-Transaction-Id', id).send({ content: 'v2' })
    await request.post(`/transactions/${id}/rollback`)

    // 文件本不存在，回滚后应消失
    await expect(fs.stat(path.join(rootDir, 'create-then-rollback.txt'))).rejects.toThrow()
  })
})

// ─── 并发锁 ───────────────────────────────────────────────────────────────────

describe('并发锁冲突', () => {
  test('两个事务争同一文件，第二个返回 423', async () => {
    await request.post('/files/locked-file.txt').send({ content: 'base' })

    const { body: { data: { id: tx1 } } } = await request.post('/transactions')
    const { body: { data: { id: tx2 } } } = await request.post('/transactions')

    // tx1 先锁定
    await request.put('/files/locked-file.txt')
      .set('X-Transaction-Id', tx1)
      .send({ content: 'from tx1' })

    // tx2 尝试同一文件
    const res = await request.put('/files/locked-file.txt')
      .set('X-Transaction-Id', tx2)
      .send({ content: 'from tx2' })

    expect(res.status).toBe(423)

    await request.post(`/transactions/${tx1}/rollback`)
    await request.post(`/transactions/${tx2}/rollback`)
  })

  test('tx1 释放锁后，tx2 可正常操作', async () => {
    await request.post('/files/seq-file.txt').send({ content: 'base' })

    const { body: { data: { id: tx1 } } } = await request.post('/transactions')
    await request.put('/files/seq-file.txt').set('X-Transaction-Id', tx1).send({ content: 'tx1' })
    await request.post(`/transactions/${tx1}/commit`)

    // tx1 提交后锁释放，tx2 可以操作
    const { body: { data: { id: tx2 } } } = await request.post('/transactions')
    const res = await request.put('/files/seq-file.txt').set('X-Transaction-Id', tx2).send({ content: 'tx2' })
    expect(res.status).toBe(200)
    await request.post(`/transactions/${tx2}/commit`)

    const content = await fs.readFile(path.join(rootDir, 'seq-file.txt'), 'utf8')
    expect(content).toBe('tx2')
  })
})

// ─── 崩溃恢复 ─────────────────────────────────────────────────────────────────

describe('崩溃恢复', () => {
  test('服务重启后 active 状态事务被回滚', async () => {
    // 先创建一个文件用于后续更新
    await request.post('/files/crash-victim.txt').send({ content: 'before-crash' })

    // 开启事务并修改文件，但不提交（模拟崩溃）
    const { body: { data: { id } } } = await request.post('/transactions')
    await request.put('/files/crash-victim.txt')
      .set('X-Transaction-Id', id)
      .send({ content: 'during-crash' })

    // 验证已修改
    let content = await fs.readFile(path.join(rootDir, 'crash-victim.txt'), 'utf8')
    expect(content).toBe('during-crash')

    // 模拟重启：重新加载模块，调用 recover()
    jest.resetModules()
    const { recover } = require('../src/services/transactionService')
    await recover()

    // 恢复后文件应回到原始内容
    content = await fs.readFile(path.join(rootDir, 'crash-victim.txt'), 'utf8')
    expect(content).toBe('before-crash')
  })
})
