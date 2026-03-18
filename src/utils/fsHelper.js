const fs = require('fs/promises')
const path = require('path')

async function copyPath(src, dest) {
  const stat = await fs.stat(src)
  if (stat.isDirectory()) {
    await copyDir(src, dest)
  } else {
    await fs.copyFile(src, dest)
  }
}

async function copyDir(src, dest) {
  await fs.mkdir(dest, { recursive: true })
  const entries = await fs.readdir(src, { withFileTypes: true })
  for (const entry of entries) {
    await copyPath(path.join(src, entry.name), path.join(dest, entry.name))
  }
}

async function removePath(p) {
  await fs.rm(p, { recursive: true, force: true })
}

module.exports = { copyPath, removePath }
