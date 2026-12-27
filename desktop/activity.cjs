'use strict'

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}

function transact(db, work, start) {
  if (db.isTransaction) return work()
  db.exec(start)
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const atomic = (db, work) => transact(db, work, 'BEGIN IMMEDIATE')
const snapshot = (db, work) => transact(db, work, 'BEGIN')

function pidIsLive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function attach(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS evident_activity(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, project TEXT NOT NULL,
      resource TEXT NOT NULL, pid INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0
    )
  `)
}

function list(db, kind) {
  if (!hasTable(db, 'evident_activity')) return []
  return db.prepare('SELECT * FROM evident_activity WHERE kind=?').all(kind).filter(({ pid }) => pidIsLive(pid))
}

function claim(db, { id, kind, project, resource }) {
  // The caller holds a write transaction while checking conflicts and inserting.
  if (list(db, kind).some((entry) => entry.project === project && entry.resource === resource))
    throw Error('对应操作正在运行')
  db.prepare('INSERT INTO evident_activity(id,kind,project,resource,pid) VALUES (?,?,?,?,?)')
    .run(id, kind, project, resource, process.pid)
}

function release(db, id) {
  db.prepare('DELETE FROM evident_activity WHERE id=? AND pid=?').run(id, process.pid)
}

function discardStale(db, kind) {
  const rows = db.prepare('SELECT id,pid FROM evident_activity WHERE kind=?').all(kind)
  const remove = db.prepare('DELETE FROM evident_activity WHERE id=?')
  for (const row of rows) if (!pidIsLive(row.pid)) remove.run(row.id)
}

function cancel(db, kind, project, id) {
  return atomic(db, () => {
    if (!list(db, kind).some((entry) => entry.project === project && entry.id === id)) return false
    db.prepare('UPDATE evident_activity SET cancelled=1 WHERE id=?').run(id)
    return true
  })
}

function watch(db, id, onCancel) {
  const read = db.prepare('SELECT cancelled FROM evident_activity WHERE id=?')
  const check = () => {
    if (!read.get(id)?.cancelled) return false
    onCancel()
    return true
  }
  const timer = setInterval(check, 200)
  timer.unref()
  return { check, close: () => clearInterval(timer) }
}

module.exports = { hasTable, atomic, snapshot, pidIsLive, attach, list, claim, release, discardStale, cancel, watch }
