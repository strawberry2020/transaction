# 项目结构说明

## 目录结构

```
transaction/
├── src/
│   ├── app.js                        # 应用入口
│   ├── config.js                     # 全局配置
│   ├── routes/
│   │   ├── files.js                  # 文件路由
│   │   ├── dirs.js                   # 目录路由
│   │   └── transactions.js           # 事务路由
│   ├── services/
│   │   ├── transactionService.js     # 事务核心逻辑
│   │   ├── fileService.js            # 文件 CRUD 业务逻辑
│   │   └── dirService.js             # 目录 CRUD 业务逻辑
│   ├── middleware/
│   │   ├── pathGuard.js              # 路径安全校验
│   │   └── errorHandler.js           # 统一错误处理
│   └── utils/
│       ├── walHelper.js              # WAL 原子读写
│       └── fsHelper.js               # 文件系统工具函数
├── data/                             # 文件存储根目录（运行时自动创建）
├── .tx/                              # 事务临时目录（运行时自动创建）
│   └── <txId>/
│       ├── wal.json                  # 事务操作日志
│       └── backup/                   # 原文件备份（按相对路径存放）
├── package.json
├── REQUIREMENTS.md                   # 需求文档
└── PROJECT.md                        # 本文件
```

---

## 文件职责说明

### 入口与配置

**`src/app.js`**
应用启动入口。负责：
- 创建 `data/` 根目录
- 调用 `transactionService.recover()` 执行崩溃恢复
- 挂载三组路由和错误处理中间件
- 监听端口

**`src/config.js`**
全局常量，支持通过环境变量覆盖：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `ROOT_DIR` | `<cwd>/data` | 文件存储根目录 |
| `TX_DIR` | `<cwd>/.tx` | 事务临时目录 |
| `TX_TIMEOUT_MS` | `60000` | 事务超时时间（毫秒） |
| `MAX_FILE_SIZE` | `100mb` | 请求体大小限制 |
| `PORT` | `3000` | 监听端口 |

---

### 路由层（`src/routes/`）

路由层只做三件事：解析请求参数、调用 Service、格式化响应。不包含业务逻辑。

**`files.js`** — 文件路由

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/files/*` | 读取文件内容 |
| POST | `/files/*` | 创建文件（文件已存在返回 409） |
| PUT | `/files/*` | 覆盖更新文件（文件不存在返回 404） |
| DELETE | `/files/*` | 删除文件 |

**`dirs.js`** — 目录路由

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/dirs/*` | 列出目录内容 |
| POST | `/dirs/*` | 创建目录（支持递归） |
| PUT | `/dirs/*` | 移动/重命名目录，body: `{ destination }` |
| DELETE | `/dirs/*` | 递归删除目录 |

**`transactions.js`** — 事务路由

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/transactions` | 开启事务，返回 `{ id, status, createdAt }` |
| GET | `/transactions/:id` | 查询事务状态及操作列表 |
| POST | `/transactions/:id/commit` | 提交事务 |
| POST | `/transactions/:id/rollback` | 回滚事务 |

---

### 服务层（`src/services/`）

**`transactionService.js`** — 事务核心

所有事务状态维护在内存中（`transactions` Map），同时持久化到 `.tx/<txId>/wal.json`。

主要职责：
- `begin()` — 创建事务，启动超时计时器，写初始 WAL
- `acquireLock(txId, absPath)` — 对路径加悲观锁，同时检查路径前缀/后缀冲突（防止锁定目录被子路径操作）
- `backupIfNeeded(txId, absPath)` — 首次修改某路径前备份原文件；跳过条件：已备份过、或该文件是本事务创建的
- `addOperation(txId, op)` — 追加 WAL 操作记录并持久化
- `commit(txId)` — 状态改为 `committing`，写 WAL `committed`，释放锁，清理备份目录
- `rollback(txId)` — 按 WAL 逆序 undo 所有 `applied: true` 的操作，释放锁，清理目录
- `recover()` — 启动时扫描 `.tx/`，对 `active`/`rolling_back` 状态的事务执行回滚

事务状态流转：
```
active → committing → committed
active → rolling_back → rolledback
active → rolling_back → rolledback  （超时自动触发）
```

**`fileService.js`** — 文件业务逻辑

每个写操作流程：
1. 加锁（`acquireLock`）
2. 按需备份（`backupIfNeeded`）
3. 执行文件操作
4. 记录 WAL（`addOperation`）

不携带 `X-Transaction-Id` 时，自动创建临时事务，执行后立即提交（失败则回滚）。

**`dirService.js`** — 目录业务逻辑

与 fileService 模式相同。目录移动（PUT）拆分为两条 WAL 记录：`delete`（源路径，有备份）+ `create`（目标路径，无备份）。

---

### 中间件（`src/middleware/`）

**`pathGuard.js`**
- 将请求路径解析为 `ROOT_DIR` 下的绝对路径
- 拒绝路径穿越（`../../` 等）
- 拒绝访问 `.tx/` 内部目录

**`errorHandler.js`**
统一错误响应格式：
```json
{ "success": false, "data": null, "error": "错误信息" }
```

状态码映射：

| 状态码 | 含义 |
|--------|------|
| 400 | 路径非法、参数缺失 |
| 404 | 文件/目录/事务不存在 |
| 409 | 文件已存在，或事务已结束 |
| 423 | 路径被其他事务锁定 |
| 500 | 未预期的服务器错误 |

---

### 工具层（`src/utils/`）

**`walHelper.js`**
原子写 WAL：先写 `wal.json.tmp`，再 `rename` 为 `wal.json`。
保证即使写入中途崩溃，也不会产生损坏的 WAL 文件。

**`fsHelper.js`**
- `copyPath(src, dest)` — 递归复制文件或目录
- `removePath(p)` — 强制递归删除

---

## 事务使用示例

### 不使用事务（自动提交）

```bash
# 直接创建文件，立即生效
curl -X POST http://localhost:3000/files/hello.txt \
  -H "Content-Type: application/json" \
  -d '{"content": "hello world"}'
```

### 使用事务（多步原子操作）

```bash
# 1. 开启事务
TX=$(curl -s -X POST http://localhost:3000/transactions | jq -r '.data.id')

# 2. 事务内创建文件
curl -X POST http://localhost:3000/files/a.txt \
  -H "Content-Type: application/json" \
  -H "X-Transaction-Id: $TX" \
  -d '{"content": "file a"}'

# 3. 事务内更新另一个文件
curl -X PUT http://localhost:3000/files/b.txt \
  -H "Content-Type: application/json" \
  -H "X-Transaction-Id: $TX" \
  -d '{"content": "updated b"}'

# 4. 提交（两步操作原子生效）
curl -X POST http://localhost:3000/transactions/$TX/commit

# 或回滚（两步操作全部撤销）
curl -X POST http://localhost:3000/transactions/$TX/rollback
```

---

## 启动方式

```bash
# 安装依赖
npm install

# 生产启动
npm start

# 开发模式（文件变更自动重启）
npm run dev

# 自定义配置
ROOT_DIR=/var/mydata PORT=8080 TX_TIMEOUT_MS=30000 npm start
```
