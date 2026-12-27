'use strict'

const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { DatabaseSync } = require('node:sqlite')

function defaultUserData() {
  if (process.env.EVIDENT_USER_DATA) return path.resolve(process.env.EVIDENT_USER_DATA)
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Evident')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Evident')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Evident')
}

function defaultDbPath() {
  if (process.env.EVIDENT_DB) return path.resolve(process.env.EVIDENT_DB)
  return path.join(defaultUserData(), 'research.sqlite')
}

/**
 * A deliberately read-only view of the Evident database.
 *
 * Store (store.cjs) is the application's read/write owner: its constructor
 * creates tables and interrupts pending jobs. A CLI or headless agent must
 * not do that just to answer a query, so this class uses SQLite read-only
 * mode and only exposes SELECT operations.
 */
class ReadOnlyStore {
  constructor(dbPath) {
    this.path = path.resolve(dbPath)
    if (!fs.existsSync(this.path)) {
      const error = new Error('Evident database not found: ' + this.path)
      error.code = 'DB_NOT_FOUND'
      throw error
    }
    this.db = new DatabaseSync(this.path, { readOnly: true })
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA query_only = ON')
  }

  close() {
    this.db.close()
  }

  list() {
    return this.db
      .prepare(
        "SELECT id,json_extract(data,'$.name') AS name,json_extract(data,'$.updated') AS updated," +
          "json_array_length(data,'$.runs') AS runs,json_array_length(data,'$.papers') AS papers," +
          "json_extract(data,'$.example') AS example FROM projects ORDER BY updated DESC",
      )
      .all()
  }

  get(id) {
    const row = this.db.prepare('SELECT data FROM projects WHERE id=?').get(id)
    if (!row) {
      const error = new Error('Project not found: ' + id)
      error.code = 'PROJECT_NOT_FOUND'
      throw error
    }
    return JSON.parse(row.data)
  }

  jobs(projectId) {
    const rows = projectId
      ? this.db.prepare('SELECT data FROM jobs WHERE project=? ORDER BY rowid DESC').all(projectId)
      : this.db.prepare('SELECT data FROM jobs ORDER BY rowid DESC').all()
    return rows.map((row) => JSON.parse(row.data))
  }

  pref(key) {
    return this.db.prepare('SELECT value FROM prefs WHERE key=?').get(key)?.value
  }
}

module.exports = { ReadOnlyStore, defaultDbPath, defaultUserData }
