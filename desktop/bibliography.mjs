import bibtex from 'bibtex-parse-js'

export const paperIdentity = (paper) => (paper.doi || paper.title).trim().toLowerCase()

export function newPapers(existing, incoming) {
  const seen = new Set(existing.map(paperIdentity))
  return incoming.filter((paper) => {
    const key = paperIdentity(paper)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function parseBib(text) {
  const entries = bibtex.toJSON(text).filter((entry) => entry.entryTags?.title)
  if (!entries.length) throw Error('找不到含标题的文献记录')
  return entries.map(({ citationKey, entryType, entryTags }) => ({
    title: entryTags.title,
    authors: entryTags.author || '',
    year: entryTags.year || '',
    doi: entryTags.doi || '',
    cite: citationKey,
    notes: '',
    raw: entryTags,
    entryType,
  }))
}

export function bibEntry(paper) {
  const fields = { ...paper.raw, title: paper.title, author: paper.authors, year: paper.year, doi: paper.doi }
  const values = Object.entries(fields).filter(([, value]) => value)
    .map(([key, value]) => '  ' + key + ' = {' + value + '}')
  return '@' + (paper.entryType || 'article') + '{' + (paper.cite || 'ref' + paper.id.slice(0, 8)) +
    ',\n' + values.join(',\n') + '\n}'
}
