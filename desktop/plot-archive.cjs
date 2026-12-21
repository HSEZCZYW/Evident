'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_PREFIX_UNITS = 120;
const MAX_ATTEMPTS = 100000;
const ILLEGAL_CHARS = /[<>:"/\\|?*\p{Cc}\p{Cs}]+/gu;
const RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

const ARCHIVE_RUNNER = `
# ---- archive rerender entry (reads JSON data; never evaluates it) ----
import json as _archive_json
import os as _archive_os


def _archive_write_new(target, payload):
    try:
        handle = open(target, "xb")
    except FileExistsError:
        return False
    try:
        with handle:
            handle.write(payload)
    except BaseException:
        try:
            _archive_os.unlink(target)
        except OSError:
            pass
        raise
    return True


def _archive_publish_pair(here, prefix, png_bytes, pdf_bytes):
    index = 1
    while True:
        stem = prefix + ".rerender" + ("" if index == 1 else "-" + str(index))
        png_path = _archive_os.path.join(here, stem + ".png")
        pdf_path = _archive_os.path.join(here, stem + ".pdf")
        if not _archive_write_new(png_path, png_bytes):
            index += 1
            continue
        try:
            wrote_pdf = _archive_write_new(pdf_path, pdf_bytes)
        except BaseException:
            try:
                _archive_os.unlink(png_path)
            except OSError:
                pass
            raise
        if wrote_pdf:
            return png_path, pdf_path
        try:
            _archive_os.unlink(png_path)
        except OSError:
            pass
        index += 1


def _archive_main():
    here = _archive_os.path.dirname(_archive_os.path.abspath(__file__))
    filename = _archive_os.path.basename(__file__)
    suffix = ".plot.py"
    if not filename.endswith(suffix):
        raise RuntimeError("archive script must end with .plot.py")
    prefix = filename[: -len(suffix)]
    spec_path = _archive_os.path.join(here, prefix + ".plot.json")
    with open(spec_path, "r", encoding="utf-8") as handle:
        saved = _archive_json.load(handle)
    png_bytes = draw({"config": saved["config"], "rows": saved["rows"], "format": "png"})
    pdf_bytes = draw({"config": saved["config"], "rows": saved["rows"], "format": "pdf"})
    png_path, pdf_path = _archive_publish_pair(here, prefix, png_bytes, pdf_bytes)
    print(_archive_json.dumps({"png": png_path, "pdf": pdf_path}))


if __name__ == "__main__":
    _archive_main()
`;

function trimEdges(value) {
  return value.replace(/^[\s.]+/u, '').replace(/[\s.]+$/u, '');
}

function truncateUtf16(value, maxUnits) {
  let result = '';
  let units = 0;
  for (const char of value) {
    if (units + char.length > maxUnits) break;
    result += char;
    units += char.length;
  }
  return result;
}

function sanitizeName(name) {
  if (typeof name !== 'string') {
    throw new TypeError('name must be a string');
  }
  let clean = name.normalize('NFC').replace(ILLEGAL_CHARS, '_').replace(/\.{2,}/g, '_');
  clean = trimEdges(clean);
  if (!clean) clean = 'plot';
  clean = trimEdges(truncateUtf16(clean, MAX_PREFIX_UNITS));
  if (!clean) clean = 'plot';

  const stem = clean.split('.')[0].replace(/[\s.]+$/u, '');
  if (RESERVED_NAME.test(stem)) {
    clean = trimEdges(truncateUtf16(`_${clean}`, MAX_PREFIX_UNITS));
  }
  return clean || 'plot';
}

function decodeBase64(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a base64 string`);
  }
  const compact = value.replace(/\s+/g, '');
  if (
    !compact ||
    compact.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
  ) {
    throw new TypeError(`${label} must be valid base64`);
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
  return bytes;
}

function decodePngDataUrl(value) {
  if (typeof value !== 'string') {
    throw new TypeError('png must be a PNG data URL');
  }
  const comma = value.indexOf(',');
  if (comma === -1) {
    throw new TypeError('png must be a PNG data URL');
  }
  const header = value.slice(0, comma);
  if (!/^data:image\/png(?:;[^,]*)?;base64$/i.test(header)) {
    throw new TypeError('png must be a base64 image/png data URL');
  }
  return decodeBase64(value.slice(comma + 1), 'png');
}

function buildArchiveScript(workerSource) {
  const normalized = String(workerSource).replace(/\r\n?/g, '\n');
  const entry = /^if\s+__name__\s*==\s*["']__main__["']\s*:/m.exec(normalized);
  const body = (entry ? normalized.slice(0, entry.index) : normalized).replace(/\s+$/, '');
  return `${body}\n${ARCHIVE_RUNNER}`;
}

async function writeExclusive(file, data) {
  const handle = await fs.open(file, 'wx');
  let complete = false;
  try {
    await handle.writeFile(data);
    await handle.close();
    complete = true;
  } finally {
    if (!complete) {
      try {
        await handle.close();
      } catch {
        // The handle may already be closed.
      }
      try {
        await fs.unlink(file);
      } catch {
        // Only this invocation's newly opened path is removed here.
      }
    }
  }
}

async function cleanupCreated(files) {
  let cleanupError = null;
  for (const file of files.reverse()) {
    try {
      await fs.unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT' && !cleanupError) cleanupError = error;
    }
  }
  return cleanupError;
}

async function archivePlot(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  const { dir, name, rows, config, png, pdf, source, workerPath } = options;

  if (typeof dir !== 'string' || !dir) {
    throw new TypeError('dir must be an existing absolute directory path');
  }
  if (
    !Array.isArray(rows) ||
    rows.length === 0 ||
    !rows.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
  ) {
    throw new TypeError('rows must be a non-empty array of row objects');
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('config must be an object');
  }
  if (source !== undefined && source !== null && typeof source !== 'string') {
    throw new TypeError('source must be an optional string');
  }
  if (typeof workerPath !== 'string' || !workerPath) {
    throw new TypeError('workerPath must be a path string');
  }

  const prefix = sanitizeName(name);
  const pngBytes = decodePngDataUrl(png);
  const pdfBytes = decodeBase64(pdf, 'pdf');
  const savedAt = new Date().toISOString();
  const jsonText = `${JSON.stringify({ config, rows, source: source ?? null, savedAt }, null, 2)}\n`;
  const outDir = path.resolve(dir);
  const workerSource = await fs.readFile(workerPath, 'utf8');
  const scriptText = buildArchiveScript(workerSource);

  for (let index = 1; index <= MAX_ATTEMPTS; index += 1) {
    const stem = index === 1 ? prefix : `${prefix}-${index}`;
    const paths = {
      png: path.join(outDir, `${stem}.png`),
      pdf: path.join(outDir, `${stem}.pdf`),
      config: path.join(outDir, `${stem}.plot.json`),
      script: path.join(outDir, `${stem}.plot.py`),
    };
    const created = [];
    try {
      await writeExclusive(paths.png, pngBytes);
      created.push(paths.png);
      await writeExclusive(paths.pdf, pdfBytes);
      created.push(paths.pdf);
      await writeExclusive(paths.script, scriptText);
      created.push(paths.script);
      await writeExclusive(paths.config, jsonText);
      created.push(paths.config);
      return paths;
    } catch (error) {
      const cleanupError = await cleanupCreated(created);
      if (cleanupError) {
        throw new Error('Archive failed and its created files could not be fully cleaned up', {
          cause: error,
        });
      }
      if (error && error.code === 'EEXIST') continue;
      throw error;
    }
  }

  throw new Error('Could not allocate a unique archive filename');
}

module.exports = { archivePlot };
