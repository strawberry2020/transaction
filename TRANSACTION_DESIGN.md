# 事务机制设计详解

## 目录

1. [核心问题](#1-核心问题)
2. [设计思路：WAL + 延迟备份](#2-设计思路wal--延迟备份)
3. [核心数据结构](#3-核心数据结构)
4. [四种操作的事务化流程](#4-四种操作的事务化流程)
5. [提交与回滚](#5-提交与回滚)
6. [场景验证](#6-场景验证)
7. [崩溃恢复](#7-崩溃恢复)
8. [并发控制](#8-并发控制)
9. [正确性论证](#9-正确性论证)

---

## 1. 核心问题

文件系统本身不提供事务语义。多步操作（如"更新 A，删除 B，创建 C"）天然存在以下风险：

- **部分失败**：操作执行到一半时进程崩溃，文件处于中间状态
- **并发冲突**：两个请求同时修改同一文件，互相覆盖
- **无法撤销**：一旦 `write()` / `unlink()` 执行，无法直接反悔

要在文件系统上实现事务，需要自己实现三个保证：

| 保证 | 含义 |
|------|------|
| **原子性 (Atomicity)** | 一组操作要么全部生效，要么全部不生效 |
| **隔离性 (Isolation)** | 事务执行期间，其他事务看不到中间状态 |
| **持久性 (Durability)** | 提交后数据不因崩溃丢失 |

---

## 2. 设计思路：WAL + 延迟备份

### 2.1 为什么不用写时复制（Copy-on-Write）

直觉上，最安全的方法是在提交之前把所有修改写到临时目录，提交时再原子地替换到目标路径。但这个方案在 **成功路径** 上效率低：

```
写时复制（CoW）的成功路径：
  写操作  → 复制原文件到临时区  → 写新内容到临时区
  提交    → 将临时区文件 rename 到目标路径（每个文件都要操作一次）
```

大多数事务都会成功，却要为每次写操作付出一次完整的文件复制代价。

### 2.2 WAL + 延迟备份的思路

借鉴数据库的 **WAL（Write-Ahead Log，预写日志）** 思想，调整策略：

- **写操作直接作用于目标文件**，不绕路
- 但在首次修改某文件之前，先把**原始文件备份**到 `.tx/<txId>/backup/`
- 每步操作同步记录到 **WAL 日志**（`.tx/<txId>/wal.json`）
- **提交**时只需标记 WAL 状态、清理备份目录，无需任何文件复制
- **回滚**时用备份恢复原始内容

```
WAL + 延迟备份的成功路径：
  写操作  → 备份原文件（仅首次）→ 直接写目标文件  → 记录 WAL
  提交    → 标记 WAL 为 committed → 删除备份目录
```

提交的开销从"N 次文件 rename"降为"一次 JSON 写入 + 一次目录删除"。

### 2.3 关键洞察：备份是为回滚准备的

```
只有在需要回滚时，备份才会被用到。
在成功路径（占绝大多数）上，备份目录从未被读取，直接被清理。
```

这与 CoW 的方向正好相反：CoW 把成本放在写入时，WAL 把成本放在回滚时。由于回滚是少数情况，整体效率更高。

---

## 3. 核心数据结构

### 3.1 内存状态

```
transactions: Map<txId, TxState>

TxState {
  id: string           // 如 "txn_a1b2c3d4e5f6"
  status: string       // "active" | "committing" | "committed" |
                       // "rolling_back" | "rolledback"
  operations: Op[]     // WAL 操作列表（有序）
  locks: Set<absPath>  // 本事务持有的路径锁
  timer: Timeout       // 超时自动回滚计时器
}

pathLocks: Map<absPath, txId>   // 全局路径锁注册表
```

### 3.2 WAL 文件（磁盘持久化）

路径：`.tx/<txId>/wal.json`

```json
{
  "transactionId": "txn_a1b2c3d4e5f6",
  "status": "active",
  "createdAt": "2026-03-18T10:00:00.000Z",
  "operations": [
    {
      "seq": 1,
      "type": "update",
      "path": "docs/readme.txt",
      "absPath": "/data/docs/readme.txt",
      "backupKey": "docs/readme.txt",
      "backed_up": true,
      "applied": true
    },
    {
      "seq": 2,
      "type": "create",
      "path": "docs/new.txt",
      "absPath": "/data/docs/new.txt",
      "backed_up": false,
      "applied": true
    }
  ]
}
```

字段含义：

| 字段 | 说明 |
|------|------|
| `seq` | 操作顺序号，回滚时逆序使用 |
| `type` | `create` / `update` / `delete` |
| `backupKey` | 备份文件的相对路径（在 `.tx/<txId>/backup/` 下） |
| `backed_up` | 是否已备份原文件 |
| `applied` | 是否已实际执行到文件系统 |

### 3.3 磁盘目录布局

```
.tx/
└── txn_a1b2c3d4e5f6/
    ├── wal.json              ← 事务日志（原子写入）
    └── backup/
        └── docs/
            └── readme.txt   ← readme.txt 的原始内容备份
```

备份路径完整保留原文件的相对目录结构，便于回滚时精确还原。

---

## 4. 四种操作的事务化流程

以下用 `data/` 表示 ROOT_DIR，`.tx/T1/` 表示事务 T1 的目录。

### 4.1 CREATE（创建文件）

```
前置：文件不存在

步骤：
  1. acquireLock(T1, /data/new.txt)   加锁
  2. fs.mkdir(parent, recursive)      确保父目录存在
  3. fs.writeFile(/data/new.txt, ...)  直接写入目标位置
  4. addOperation({ type:'create', backed_up:false, applied:true })

磁盘变化：
  /data/new.txt  ← [新建]
  .tx/T1/wal.json  ← 追加 create 记录

注意：create 操作不需要备份（没有"原文件"）
```

### 4.2 UPDATE（更新文件）

```
前置：/data/readme.txt 内容为 "original"

步骤：
  1. acquireLock(T1, /data/readme.txt)
  2. backupIfNeeded(T1, /data/readme.txt)
       → 复制 /data/readme.txt → .tx/T1/backup/readme.txt
  3. fs.writeFile(/data/readme.txt, "modified")   直接写目标
  4. addOperation({ type:'update', backupKey:'readme.txt',
                    backed_up:true, applied:true })

磁盘变化：
  /data/readme.txt     ← "modified"（已更新）
  .tx/T1/backup/readme.txt  ← "original"（备份）
  .tx/T1/wal.json      ← 追加 update 记录
```

### 4.3 DELETE（删除文件）

```
前置：/data/old.txt 存在

步骤：
  1. acquireLock(T1, /data/old.txt)
  2. backupIfNeeded(T1, /data/old.txt)
       → 复制 /data/old.txt → .tx/T1/backup/old.txt
  3. fs.unlink(/data/old.txt)
  4. addOperation({ type:'delete', backupKey:'old.txt',
                    backed_up:true, applied:true })

磁盘变化：
  /data/old.txt        ← [已删除]
  .tx/T1/backup/old.txt ← 内容备份（供回滚用）
  .tx/T1/wal.json      ← 追加 delete 记录
```

### 4.4 MOVE DIR（移动目录）

移动目录被拆解为两个 WAL 记录（源路径 delete + 目标路径 create）：

```
前置：/data/src/ 目录存在

步骤：
  1. acquireLock(T1, /data/src)
  2. acquireLock(T1, /data/dst)
  3. backupIfNeeded(T1, /data/src)
       → 递归复制 /data/src/ → .tx/T1/backup/src/
  4. fs.rename(/data/src, /data/dst)   OS 级原子移动
  5. addOperation({ type:'delete', absPath:/data/src,
                    backupKey:'src', backed_up:true })
  6. addOperation({ type:'create', absPath:/data/dst,
                    backed_up:false })

回滚时：
  逆序：先 undo create（删除 /data/dst），
        再 undo delete（从备份恢复 /data/src）
```

---

## 5. 提交与回滚

### 5.1 提交（Commit）

```
T1 提交时：

  1. 状态检查：tx.status === 'active' → 改为 'committing'（防止超时竞争）
  2. 持久化 WAL：写入 { status: 'committed', operations: [...] }
  3. releaseLocks(T1)     释放所有路径锁
  4. rm -rf .tx/T1/       清理备份目录
  5. 从内存 Map 删除 T1

开销分析：
  - 1 次 JSON 写文件（WAL 标记）
  - 1 次目录删除
  - 无任何文件复制或 rename
```

### 5.2 回滚（Rollback）

```
T1 回滚时（假设 WAL 中有 N 条记录）：

  1. 状态改为 'rolling_back'
  2. 逆序遍历 operations（seq N → 1）：
     对每条 applied:true 的记录执行 undoOperation()
  3. releaseLocks(T1)
  4. rm -rf .tx/T1/
  5. 从内存 Map 删除 T1

undoOperation 逻辑：
  type=create  → fs.rm(absPath)           删除我们创建的文件
  type=update  → 从 backup 还原原始文件
  type=delete  → 从 backup 还原被删文件
```

### 5.3 WAL 原子写入

WAL 文件本身的写入也需要保证原子性，否则写一半崩溃会产生损坏的日志：

```
写 WAL 的流程：
  1. 写入 wal.json.tmp（临时文件）
  2. fs.rename(wal.json.tmp, wal.json)   ← 同一文件系统上的 rename 是原子操作

这样即使步骤 1 写到一半崩溃，wal.json 仍保持上一个完整版本。
```

---

## 6. 场景验证

下面通过具体场景，逐步追踪文件系统状态和 WAL 状态，验证各种情况下的正确性。

---

### 场景 A：简单提交（正常流程）

**目标**：在一个事务中创建 `a.txt`，更新 `b.txt`，然后提交。

**初始状态**：
```
/data/b.txt = "old"
```

**执行步骤**：

```
POST /transactions             → T1 创建
  内存: T1 { status:active, ops:[] }
  磁盘: .tx/T1/wal.json = { status:"active", operations:[] }

POST /files/a.txt  [X-Transaction-Id: T1]  content="hello"
  加锁: T1 锁定 /data/a.txt
  写入: /data/a.txt = "hello"
  WAL:  ops=[{ seq:1, type:create, path:a.txt, backed_up:false, applied:true }]

PUT  /files/b.txt  [X-Transaction-Id: T1]  content="new"
  加锁: T1 锁定 /data/b.txt
  备份: /data/b.txt → .tx/T1/backup/b.txt = "old"
  写入: /data/b.txt = "new"
  WAL:  ops=[..., { seq:2, type:update, path:b.txt,
                    backupKey:b.txt, backed_up:true, applied:true }]

POST /transactions/T1/commit
  WAL 写入 status:"committed"
  释放锁
  删除 .tx/T1/
```

**最终状态**：
```
/data/a.txt = "hello"   ✓ 新文件存在
/data/b.txt = "new"     ✓ 内容已更新
.tx/T1/                 ✓ 已清理（不存在）
```

---

### 场景 B：多步回滚（原子性验证）

**目标**：三步操作执行完成后回滚，所有变更全部撤销。

**初始状态**：
```
/data/a.txt = "a-original"
/data/b.txt = "b-original"
（c.txt 不存在）
```

**执行步骤**：

```
POST /transactions  → T1

PUT    /files/a.txt  → content="a-modified"
  备份: .tx/T1/backup/a.txt = "a-original"
  写入: /data/a.txt = "a-modified"
  WAL: seq=1, type=update, backed_up=true

DELETE /files/b.txt
  备份: .tx/T1/backup/b.txt = "b-original"
  删除: /data/b.txt（不存在）
  WAL: seq=2, type=delete, backed_up=true

POST   /files/c.txt  → content="c-new"
  写入: /data/c.txt = "c-new"
  WAL: seq=3, type=create, backed_up=false

── 此刻文件系统状态 ──
/data/a.txt = "a-modified"
/data/b.txt  不存在
/data/c.txt = "c-new"
.tx/T1/backup/a.txt = "a-original"
.tx/T1/backup/b.txt = "b-original"

POST /transactions/T1/rollback
  逆序 undo：
  seq=3 (create c.txt):   fs.rm(/data/c.txt)
  seq=2 (delete b.txt):   从备份还原 /data/b.txt = "b-original"
  seq=1 (update a.txt):   从备份还原 /data/a.txt = "a-original"
  释放锁，删除 .tx/T1/
```

**最终状态**：
```
/data/a.txt = "a-original"  ✓ 恢复原值
/data/b.txt = "b-original"  ✓ 恢复存在
/data/c.txt  不存在          ✓ 创建被撤销
```

---

### 场景 C：同一文件先 CREATE 后 UPDATE（边界情况）

**目标**：事务内先创建文件，再修改同一文件，然后回滚。期望文件最终不存在（因为它在事务开始前不存在）。

**初始状态**：
```
（file.txt 不存在）
```

**执行步骤**：

```
POST /transactions  → T1

POST /files/file.txt  content="v1"
  写入: /data/file.txt = "v1"
  WAL: seq=1, type=create, backed_up=false, applied=true

PUT  /files/file.txt  content="v2"
  backupIfNeeded 检查：
    ops 中存在 { path:file.txt, type:create, applied:true }
    → 这个文件是本事务创建的，没有"原始文件"可备份
    → 跳过备份，返回 null
  写入: /data/file.txt = "v2"
  WAL: seq=2, type=update, backed_up=false, applied=true

── 此刻文件系统 ──
/data/file.txt = "v2"
.tx/T1/backup/   （空，没有备份）

POST /transactions/T1/rollback
  逆序 undo：
  seq=2 (update, backed_up=false):
    backed_up 为 false → 不还原（文件的"原始状态"是不存在）
  seq=1 (create):
    fs.rm(/data/file.txt)   ← 删除事务中创建的文件
  释放锁，删除 .tx/T1/
```

**最终状态**：
```
/data/file.txt  不存在  ✓ 与事务开始前一致
```

**为什么正确**：`backupIfNeeded` 在备份前检查 WAL，若该路径已有 `create` 操作，则跳过备份。回滚时 `update` 的 undo 因 `backed_up=false` 而跳过，`create` 的 undo 删除文件，净效果是文件消失。

---

### 场景 D：同一文件多次 UPDATE（备份幂等性）

**目标**：事务内连续更新同一文件三次，备份只发生一次，保存的是真正的原始内容。

**初始状态**：
```
/data/log.txt = "day1"
```

**执行步骤**：

```
POST /transactions  → T1

PUT /files/log.txt  content="day2"
  backupIfNeeded：ops 中无 log.txt 记录 → 执行备份
    .tx/T1/backup/log.txt = "day1"
  写入: /data/log.txt = "day2"
  WAL: seq=1, type=update, backed_up=true

PUT /files/log.txt  content="day3"
  backupIfNeeded：ops 中已有 {path:log.txt, backed_up:true}
    → 已备份，跳过（关键！不会覆盖 "day1" 的备份）
  写入: /data/log.txt = "day3"
  WAL: seq=2, type=update, backed_up=false（此次未备份）

PUT /files/log.txt  content="day4"
  backupIfNeeded：同上，跳过
  写入: /data/log.txt = "day4"
  WAL: seq=3, type=update, backed_up=false

.tx/T1/backup/log.txt = "day1"   ← 始终是第一次备份的原始内容

POST /transactions/T1/rollback
  seq=3 (backed_up=false): 跳过
  seq=2 (backed_up=false): 跳过
  seq=1 (backed_up=true):  从备份还原 /data/log.txt = "day1"
```

**最终状态**：
```
/data/log.txt = "day1"  ✓ 恢复到事务开始前的原始值
```

**为什么正确**：`backupIfNeeded` 通过检查 WAL 中是否已存在 `backed_up:true` 的记录来防止重复备份。第一次备份捕获的是真正的原始内容，后续操作不会覆盖它。

---

### 场景 E：并发事务锁冲突

**目标**：两个事务同时想修改同一文件，第二个被拒绝。

**初始状态**：
```
/data/counter.txt = "0"
```

**执行步骤**：

```
POST /transactions  → T1
POST /transactions  → T2

PUT /files/counter.txt  [T1]  content="1"
  T1 加锁 /data/counter.txt
  pathLocks = { /data/counter.txt → T1 }
  备份，写入，记录 WAL
  → 200 OK

PUT /files/counter.txt  [T2]  content="2"
  acquireLock(T2, /data/counter.txt)
  检查 pathLocks：/data/counter.txt 已被 T1 持有
  → 抛出 423 Locked

── 此刻文件系统 ──
/data/counter.txt = "1"   （T1 的修改，未提交）

POST /transactions/T1/commit
  WAL 标记 committed
  releaseLocks(T1)
  pathLocks = {}           ← 锁已释放

PUT /files/counter.txt  [T2]  content="2"
  acquireLock(T2, ...): 无冲突，成功
  备份 "1"，写入 "2"，记录 WAL

POST /transactions/T2/commit
```

**最终状态**：
```
/data/counter.txt = "2"  ✓ 两个事务串行执行，无数据竞争
```

---

### 场景 F：目录锁保护子路径

**目标**：事务 T1 锁定了 `/data/project/`，事务 T2 不能修改其中的任何文件。

```
T1: DELETE /dirs/project          → T1 锁定 /data/project
    pathLocks = { /data/project → T1 }

T2: PUT /files/project/main.py    → 尝试锁定 /data/project/main.py
    acquireLock 检查：
      遍历 pathLocks，发现 /data/project 是 /data/project/main.py 的前缀
      → 路径冲突，抛出 423 Locked

T2: DELETE /dirs/project/src      → 尝试锁定 /data/project/src
    同样因前缀冲突 → 423

反向也成立：
T1: PUT /files/project/sub/a.txt  → 锁定 /data/project/sub/a.txt
T2: DELETE /dirs/project          → 尝试锁定 /data/project
    检查：/data/project/sub/a.txt 以 /data/project/ 开头
    → 子路径已被 T1 锁定，冲突 → 423
```

**冲突检测逻辑（代码）**：
```javascript
// 三种冲突情形：
absPath === lockedPath                      // 完全相同
absPath.startsWith(lockedPath + path.sep)   // 请求路径是已锁路径的子项
lockedPath.startsWith(absPath + path.sep)   // 请求路径是已锁路径的父项
```

---

## 7. 崩溃恢复

### 7.1 崩溃可能发生的时机

```
时机 1：写操作进行中（备份完成，但 writeFile 未完成）
时机 2：部分操作已完成，部分未完成
时机 3：已调用 commit，但备份清理未完成
```

### 7.2 恢复策略

服务启动时扫描 `.tx/` 目录，对每个发现的子目录读取 `wal.json`：

```
WAL status = "committed"
  → 说明提交已成功，只是清理工作未完成
  → 直接删除 .tx/<txId>/ 目录即可

WAL status = "active" 或 "rolling_back"
  → 说明事务未完成（崩溃发生在提交之前，或回滚过程中）
  → 执行回滚：逆序 undo 所有 applied:true 的操作

WAL 文件损坏或不存在
  → 无法安全恢复，记录警告并跳过
```

### 7.3 场景：崩溃发生在两步操作之间

```
事务 T1 有三步操作：
  seq=1 update a.txt   applied:true  ← 已执行
  seq=2 delete b.txt   applied:true  ← 已执行
  seq=3 create c.txt   applied:false ← 崩溃发生在这里

服务重启后 recover() 读取 WAL：
  逆序遍历：
  seq=3: applied=false → 跳过（未执行，无需 undo）
  seq=2: applied=true  → 从备份还原 b.txt
  seq=1: applied=true  → 从备份还原 a.txt

结果：文件系统恢复到事务开始前的状态  ✓
```

### 7.4 为什么 WAL 原子写入是关键

如果 WAL 写入不是原子的，可能出现如下损坏：

```
正在写 wal.json（写到一半崩溃）：
  { "operations": [{ "seq":1, ... }, { "seq":2, ...  ← 截断
```

恢复时读取损坏的 JSON 会失败，整个事务无法恢复。

解决方案（写 WAL 时先写 tmp，再 rename）：
```
写 wal.json.tmp → rename(wal.json.tmp, wal.json)
```
`rename` 在同一文件系统上是原子操作。崩溃只会发生在 tmp 写入中或 rename 之前，此时 `wal.json` 仍是上一个完整版本，不会损坏。

---

## 8. 并发控制

### 8.1 悲观锁机制

本实现采用 **悲观锁（Pessimistic Locking）**：写操作立即加锁，持有到事务结束。

```
加锁：第一次对某路径写操作时
持有：直到 commit 或 rollback
释放：commit/rollback 时统一释放
```

**为何选悲观锁而非乐观锁**？

文件操作不像数据库行读取那样轻量。冲突检测需要在 commit 时比较"我读的版本是否还是最新的"，对文件来说需要保存读取时的 inode/mtime，实现复杂且不可靠。悲观锁实现简单，且文件系统的冲突场景下重试代价较高。

### 8.2 超时自动回滚

事务创建时启动计时器（默认 60 秒）：

```javascript
tx.timer = setTimeout(async () => {
  if (tx.status === 'active') {
    await rollback(txId)  // 自动回滚，释放所有锁
  }
}, TX_TIMEOUT_MS)
```

防止客户端断连或崩溃后锁被永久持有，阻塞其他事务。

### 8.3 状态机防止竞争

commit 和超时回滚可能同时触发。通过状态机保证只有一方能进入：

```
active → committing     （commit 方先抢到）
active → rolling_back   （rollback/超时 方先抢到）
```

`getActive()` 检查 `status === 'active'`，非 active 状态直接抛错。由于 JavaScript 是单线程的，状态变更（`tx.status = 'committing'`）是同步操作，在 await 之前完成，不存在并发修改同一状态的情况。

---

## 9. 正确性论证

### 9.1 原子性

**命题**：事务要么完全生效，要么完全不生效。

**论证**：
- **提交路径**：所有操作在提交前已经全部 applied 到文件系统。提交只是清理备份，不存在"一半提交"的状态。
- **回滚路径**：逆序 undo 所有 applied 操作，每一步都将文件恢复到操作前的状态。即使 undo 过程中崩溃，重启后 recover 会继续 rollback（WAL status 仍为 rolling_back）。
- **崩溃路径**：崩溃后 WAL 记录了哪些操作已 applied，recover 精确 undo 这些操作。

### 9.2 隔离性（Read-Committed 级别）

**命题**：事务执行期间，外部观察者只能看到已提交的数据，不能看到中间状态。

**论证**：
- 写操作直接修改目标文件，**中间状态确实是可见的**（例如 a.txt 已改但 b.txt 未改）。
- 这符合 **Read-Committed** 隔离级别，与多数数据库的默认隔离级别一致。
- 若需要更强的隔离（Snapshot Isolation），需在读操作时也检查是否有活跃事务持有该路径的锁，本实现未做到这一点，属于已知限制。

### 9.3 持久性

**命题**：提交后，数据不因进程崩溃丢失。

**论证**：
- 写操作使用 `fs.writeFile()`，数据写入操作系统缓冲区。
- 提交时 WAL 先标记为 committed，再清理备份。若崩溃发生在标记后、清理前，recover 会发现 committed 状态并跳过回滚。
- 注意：本实现未调用 `fsync()`，数据持久性依赖操作系统的磁盘刷新策略。生产级实现若需保证掉电安全，需在关键写操作后调用 `fsync()`。

### 9.4 备份幂等性

**命题**：同一文件在一个事务中无论被修改多少次，备份的始终是事务开始前的原始内容。

**论证**：`backupIfNeeded` 在执行备份前检查 WAL，若该路径已有 `backed_up:true` 的记录，立即返回。第一次修改执行备份时，文件内容尚未被本事务改动（因为备份在 writeFile 之前执行），所以备份的一定是原始内容。后续修改跳过备份，不会覆盖原始备份。
