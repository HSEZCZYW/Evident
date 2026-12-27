const { fileURLToPath } = require('node:url')
const { record } = require('./store.cjs')
async function api(route) {
  const res = await fetch('http://127.0.0.1:23119/api/users/0/items' + route, {
    signal: AbortSignal.timeout(18000),
  }).catch(() => {
    throw Error('请打开 Zotero 并启用本地 API（端口 23119）')
  })
  if (!res.ok) throw Error('Zotero 返回 ' + res.status + '，请检查本地附件')
  return res
}
async function loadLibrary() {
  const docs = [],
    pdfs = new Map()
  for (let start = 0; ; start += 100) {
    const res = await api('?limit=100&start=' + start + '&sort=dateAdded&direction=asc')
    const rows = await res.json()
    for (const { data: d } of rows) {
      if (d.itemType === 'attachment' && d.contentType === 'application/pdf' && d.parentItem) {
        if (!pdfs.has(d.parentItem)) pdfs.set(d.parentItem, d.key)
      } else if (d.title && !['attachment', 'note', 'annotation'].includes(d.itemType)) {
        docs.push({
          zotero: d.key,
          title: d.title,
          authors: (d.creators || [])
            .map((a) => a.name || [a.firstName, a.lastName].filter(Boolean).join(' '))
            .join(', '),
          year: d.date?.match(/\b\d{4}\b/)?.[0] || '',
          doi: d.DOI || '',
          cite: d.citationKey || '',
          journal: d.publicationTitle || '',
        })
      }
    }
    if (rows.length < 100 || start + rows.length >= Number(res.headers.get('Total-Results') || Infinity))
      break
  }
  return { docs, pdfs }
}
function mergeLibrary(papers, { docs, pdfs }) {
  const keys = new Map(papers.map((x, i) => [x.zotero, i]))
  const matches = new Map(
    papers.flatMap((x, i) =>
      x.zotero
        ? []
        : [
            [
              String(x.doi || x.title)
                .trim()
                .toLowerCase(),
              i,
            ],
          ],
    ),
  )
  const merged = papers.slice()
  for (const doc of docs) {
    const identity = (doc.doi || doc.title).trim().toLowerCase()
    const index = keys.get(doc.zotero) ?? matches.get(identity)
    matches.delete(identity)
    const prev = index === undefined ? record({ notes: '' }) : merged[index]
    merged[index ?? merged.length] = {
      ...prev,
      ...doc,
      cite: prev.cite || doc.cite || 'z' + doc.zotero,
      attachment: pdfs.get(doc.zotero),
    }
  }
  return { papers: merged, total: docs.length }
}
async function attachment(key) {
  if (!/^[A-Z0-9]+$/.test(key)) throw Error('无效的附件标识')
  const res = await api('/' + key + '/file/view/url')
  return fileURLToPath((await res.text()).trim())
}
async function sync(papers) {
  return mergeLibrary(papers, await loadLibrary())
}
module.exports = { sync, attachment, loadLibrary, mergeLibrary }
