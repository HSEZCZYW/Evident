const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { SessionStats } = require('./stats.cjs');

const THREAD_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ROLLOUT = /^rollout-.*-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;
const LIST_TTL_MS = 4000;

function regularPath(value) {
  if (process.platform !== 'win32') return value;
  return value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

function isUnder(folder, file) {
  const relative = path.relative(folder, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function uniqueThreadTitle(rows, displayedTitle) {
  const normalize = (value) => value?.normalize('NFC').replace(/\s+/g, ' ').trim() || '';
  const title = normalize(displayedTitle);
  if (!title) return null;
  const prefix = title.match(/^(.{12,}?)(?:…|\.\.\.)$/u)?.[1];
  const matches = rows.filter((row) => {
    const label = normalize(row.title);
    return label === title || (prefix && label.startsWith(prefix));
  });
  return matches.length === 1 && THREAD_ID.test(matches[0].id) ? matches[0].id : null;
}

class RolloutReader {
  constructor(row) {
    this.file = row.file;
    this.id = row.id;
    this.reset();
  }

  reset() {
    this.stats = new SessionStats(this.id);
    this.offset = 0;
    this.remainder = '';
    this.decoder = new StringDecoder('utf8');
    this.fileKey = null;
    this.mtime = null;
  }

  async read() {
    const stat = await fsp.stat(this.file);
    const key = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    if (this.fileKey !== key || stat.size < this.offset ||
      (stat.size === this.offset && this.mtime !== stat.mtimeMs)) this.reset();
    this.fileKey = key;
    this.mtime = stat.mtimeMs;
    if (stat.size > this.offset) {
      const stream = fs.createReadStream(this.file, { start: this.offset, end: stat.size - 1 });
      for await (const chunk of stream) {
        const lines = (this.remainder + this.decoder.write(chunk)).split('\n');
        this.remainder = lines.pop();
        this.offset += chunk.length;
        for (const line of lines) {
          if (!line.trim()) continue;
          let entry;
          try {
            entry = JSON.parse(line);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            continue;
          }
          this.stats.ingest(entry);
        }
      }
    }
    return this.stats.snapshot();
  }
}

class Sessions {
  constructor(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
    this.home = path.resolve(home);
    this.roots = ['sessions', 'archived_sessions'].map((name) => path.join(this.home, name));
    this.rows = [];
    this.refreshAfter = 0;
    this.lastRequested = null;
    this.readers = new Map();
  }

  async stateIndex(read) {
    const names = await fsp.readdir(this.home);
    const versions = names.map((name) => /^state_(\d+)\.sqlite$/.exec(name)).filter(Boolean);
    versions.sort((a, b) => Number(b[1]) - Number(a[1]));
    if (!versions.length) return null;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(this.home, versions[0][0]), { readOnly: true });
    try {
      const fields = db.prepare('pragma table_info(threads)').all().map((row) => row.name);
      return read(db, fields);
    } finally {
      db.close();
    }
  }

  async resolveTitle(title) {
    try {
      return await this.stateIndex((db, fields) => {
        const label = fields.includes('name') ? "coalesce(nullif(name, ''), title)" : 'title';
        const rows = db.prepare(`select id, ${label} as title from threads
          where coalesce(source, '') not like '%"subagent"%'`).all();
        return uniqueThreadTitle(rows, title);
      });
    } catch {
      return null;
    }
  }

  async indexedRows(requested) {
    return await this.stateIndex((db, fields) => {
      const order = fields.includes('recency_at_ms') ? 'coalesce(recency_at_ms, updated_at * 1000)' : 'updated_at * 1000';
      const label = fields.includes('name') ? "coalesce(nullif(name, ''), title)" : 'title';
      const model = fields.includes('model') ? 'model' : 'NULL';
      const select = `select id, rollout_path as file, ${label} as title, cwd, archived,
        ${model} as model, ${order} as touched from threads`;
      const list = db.prepare(`${select} where archived = ? and coalesce(source, '') not like '%"subagent"%'
        order by ${order} desc limit ?`);
      const selected = requested ? db.prepare(`${select} where id = ?`).get(requested) : null;
      return [...list.all(0, 60), ...list.all(1, 20), ...(selected ? [selected] : [])];
    }) ?? [];
  }

  async discoveredRows() {
    const matches = [];
    for (const [index, root] of this.roots.entries()) {
      try {
        for await (const relative of fsp.glob('**/rollout-*.jsonl', { cwd: root })) {
          const match = ROLLOUT.exec(path.basename(relative));
          if (match) matches.push({ id: match[1], file: path.join(root, relative), archived: index });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return matches.sort((a, b) => path.basename(b.file).localeCompare(path.basename(a.file))).slice(0, 80);
  }

  async describe(row) {
    if (!row.file || !THREAD_ID.test(row.id)) return null;
    const file = path.resolve(regularPath(row.file));
    if (!this.roots.some((root) => isUnder(root, file))) return null;
    if (ROLLOUT.exec(path.basename(file))?.[1].toLowerCase() !== row.id.toLowerCase()) return null;
    try {
      const realPath = regularPath(await fsp.realpath(file));
      if (!this.roots.some((root) => isUnder(root, realPath))) return null;
      const stat = await fsp.stat(realPath);
      if (!stat.isFile()) return null;
      return {
        id: row.id,
        file: realPath,
        title: row.title?.trim().replace(/\s+/g, ' ').slice(0, 140) || `会话 ${row.id.slice(-8)}`,
        project: row.cwd ? path.basename(regularPath(row.cwd)) : '',
        archived: Boolean(row.archived),
        model: row.model,
        touched: Math.max(row.touched ?? 0, stat.mtimeMs),
      };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async refresh(requested) {
    if (Date.now() < this.refreshAfter &&
      (!requested || this.lastRequested === requested || this.rows.some((row) => row.id === requested))) return;
    let indexed;
    try {
      indexed = await this.indexedRows(requested);
    } catch {
      indexed = [];
    }
    let rows = (await Promise.all(indexed.map((row) => this.describe(row)))).filter(Boolean);
    if (!rows.length) {
      rows = (await Promise.all((await this.discoveredRows()).map((row) => this.describe(row)))).filter(Boolean);
    }
    this.rows = [...new Map(rows.map((row) => [row.id, row])).values()];
    this.rows.sort((a, b) => Number(a.archived) - Number(b.archived) || b.touched - a.touched);
    this.lastRequested = requested;
    this.refreshAfter = Date.now() + LIST_TTL_MS;
  }

  async snapshot(requested) {
    const id = typeof requested === 'string' && THREAD_ID.test(requested) ? requested : null;
    await this.refresh(id);
    const selected = id ? this.rows.find((row) => row.id === id) : this.rows[0];
    const threads = this.rows.map(({ file, ...row }) => row);
    if (!selected) return { threads, selected: null, stats: null };
    const reader = this.readers.get(selected.file) ?? new RolloutReader(selected);
    this.readers.delete(selected.file);
    this.readers.set(selected.file, reader);
    if (this.readers.size > 4) this.readers.delete(this.readers.keys().next().value);
    try {
      return { threads, selected: selected.id, stats: await reader.read() };
    } catch (error) {
      if (error.code === 'ENOENT') this.refreshAfter = 0;
      return { threads, selected: selected.id, stats: null, unavailable: true };
    }
  }
}

module.exports = { RolloutReader, Sessions, THREAD_ID, uniqueThreadTitle };
