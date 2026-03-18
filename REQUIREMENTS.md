# 文件系统事务性 Web API 需求文档

## 项目概述

实现一组 Node.js Web API 接口，支持对服务器文件和文件夹进行带事务语义的 CRUD 操作。

---

## 功能需求

### 1. 文件操作接口

| 操作 | 方法 | 路径 | 说明 |
|------|------|------|------|
| 读取文件 | GET | `/files/:path` | 读取指定路径文件内容 |
| 创建文件 | POST | `/files/:path` | 在指定路径创建新文件 |
| 更新文件 | PUT | `/files/:path` | 覆盖更新指定文件内容 |
| 删除文件 | DELETE | `/files/:path` | 删除指定文件 |

### 2. 文件夹操作接口

| 操作 | 方法 | 路径 | 说明 |
|------|------|------|------|
| 读取目录 | GET | `/dirs/:path` | 列出目录下文件和子目录 |
| 创建目录 | POST | `/dirs/:path` | 创建目录（支持递归创建） |
| 更新目录 | PUT | `/dirs/:path` | 重命名或移动目录 |
| 删除目录 | DELETE | `/dirs/:path` | 删除目录（支持递归删除） |

### 3. 事务接口

| 操作 | 方法 | 路径 | 说明 |
|------|------|------|------|
| 开启事务 | POST | `/transactions` | 创建一个新事务，返回 `transactionId` |
| 提交事务 | POST | `/transactions/:id/commit` | 原子执行事务内所有操作 |
| 回滚事务 | POST | `/transactions/:id/rollback` | 撤销事务，恢复原始状态 |
| 查询事务 | GET | `/transactions/:id` | 查看事务状态及操作列表 |

---

## 事务语义设计

### 事务生命周期

```
开启事务 → 注册操作（文件/目录 CRUD 携带 transactionId）→ 提交 / 回滚
```

### 隔离策略

- **读操作**：直接读取当前文件系统，无额外开销（Read-Committed 级别）。
- **写操作**：直接写入目标路径，但首次修改某文件前先将原文件备份到 `.tx/<transactionId>/backup/`（延迟备份，同一文件多次修改只备份一次）。

### WAL 日志结构

每个事务在 `.tx/<transactionId>/wal.json` 中维护操作日志，记录每步操作及其状态：

```json
{
  "transactionId": "txn_abc123",
  "status": "active",
  "operations": [
    { "seq": 1, "type": "update", "path": "/data/a.txt", "backed_up": true, "applied": true },
    { "seq": 2, "type": "create", "path": "/data/b.txt", "backed_up": false, "applied": true },
    { "seq": 3, "type": "delete", "path": "/data/c.txt", "backed_up": true, "applied": false }
  ]
}
```

### 写操作流程（成功路径，无额外复制开销）

1. 对目标路径加文件锁。
2. 若为首次修改该文件（update/delete），将原文件复制到备份目录，WAL 记录 `backed_up: true`。
3. 直接对目标路径执行操作（写入/删除），WAL 记录 `applied: true`。
4. 释放锁（提交前锁可持续持有，视并发策略而定）。

### 提交流程

1. 将 WAL 状态标记为 `committed`。
2. 清理备份目录 `.tx/<transactionId>/`。
3. 释放所有持有的锁。

> 提交几乎零开销，无需任何文件复制或 rename。

### 回滚流程（按 WAL 逆序执行）

- **create**（`applied: true`）：删除已创建的文件/目录。
- **update**（`backed_up: true, applied: true`）：用备份文件覆盖目标路径（atomic rename）。
- **delete**（`backed_up: true, applied: false` 或 `applied: true`）：从备份恢复文件/目录。

### 崩溃恢复

服务启动时扫描 `.tx/` 目录，对所有未完成事务：
- 状态为 `committed` 但备份未清理 → 清理备份即可。
- 状态为 `active` → 视为未提交，执行回滚流程。

### 并发控制

- 同一路径同时只允许一个活跃写事务（悲观锁）。
- 事务超时自动回滚（默认 60 秒）。

---

## 接口规范

### 请求方式

- 携带事务的操作：请求 Header 或 Body 中传递 `X-Transaction-Id`。
- 不携带事务 ID 的操作：立即生效（自动提交）。

### 统一响应格式

```json
{
  "success": true,
  "data": {},
  "error": null
}
```

### 错误码

| 错误码 | 含义 |
|--------|------|
| 400 | 请求参数错误 |
| 404 | 文件/目录不存在 |
| 409 | 路径冲突（已存在同名文件） |
| 423 | 资源被其他事务锁定 |
| 500 | 服务器内部错误 |
| 504 | 事务超时已自动回滚 |

---

## 安全需求

- **路径校验**：禁止路径穿越攻击（如 `../../etc/passwd`），所有路径限定在配置的根目录（`ROOT_DIR`）内。
- **文件大小限制**：单文件上传不超过配置值（默认 100MB）。
- **并发限制**：单客户端最多同时持有 N 个活跃事务（默认 5 个）。

---

## 技术选型建议

| 模块 | 推荐方案 |
|------|----------|
| Web 框架 | Express 或 Fastify |
| 文件操作 | Node.js `fs/promises` |
| 文件锁 | `proper-lockfile` 或自实现基于 rename 的原子锁 |
| WAL 日志 | 本地 `.tx/<txId>/wal.json`（同一文件系统，保证 rename 原子性） |
| 事务状态存储 | 内存 Map（单进程）或 Redis（多进程/集群） |
| 日志 | `pino` 或 `winston` |

---

## 目录结构（建议）

```
transaction/
├── src/
│   ├── routes/
│   │   ├── files.js        # 文件路由
│   │   ├── dirs.js         # 目录路由
│   │   └── transactions.js # 事务路由
│   ├── services/
│   │   ├── fileService.js      # 文件读写逻辑
│   │   ├── dirService.js       # 目录操作逻辑
│   │   └── transactionService.js # 事务管理核心
│   ├── middleware/
│   │   ├── pathGuard.js    # 路径安全校验
│   │   └── errorHandler.js # 统一错误处理
│   └── app.js              # 应用入口
├── .tx/                    # 事务临时目录（运行时生成）
├── package.json
└── REQUIREMENTS.md
```

---

## 非功能需求

- 单文件操作（无事务）P99 响应时间 < 100ms。
- 支持水平扩展（事务状态迁移至 Redis 后可多实例部署）。
- 所有操作需记录审计日志（操作类型、路径、事务ID、时间戳）。
