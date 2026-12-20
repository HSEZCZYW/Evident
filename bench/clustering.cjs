'use strict'

/*
 * clustering.cjs - dependency-free local research bench clusterers.
 * Fixed seeded synthetic 2D Gaussian data, 4 overlapping groups, 400 points.
 * Exports: { run, methods, datasets }
 */

const METHODS = ['K-Means++', 'Random', 'Farthest', 'Bisecting']
const DATASETS = ['Blobs', 'Anisotropic', 'Imbalanced']
const POINTS = 400
const GROUPS = 4

/* ---------- deterministic PRNG (mulberry32) ---------- */
function hashSeed(a, b) {
  let h = 2166136261 >>> 0
  const mix = (x) => {
    x = x >>> 0
    h ^= x
    h = Math.imul(h, 16777619) >>> 0
    h ^= h >>> 13
    h = Math.imul(h, 0x5bd1e995) >>> 0
    h ^= h >>> 15
  }
  mix(a)
  mix(b)
  return h >>> 0
}

function prng(seed) {
  let t = seed >>> 0 || 1
  return function next() {
    t = (t + 0x6d2b79f5) >>> 0
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

function gauss(rnd) {
  let u = 0
  let v = 0
  while (u === 0) u = rnd()
  while (v === 0) v = rnd()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/* ---------- synthetic datasets ---------- */
function makeDataset(name, seed) {
  const rnd = prng(hashSeed(seed, name.length))
  const X = []
  const y = []
  let centers
  let counts
  let angle = 0
  let stretchX = 1
  let stretchY = 1
  let noise = 0.55

  if (name === 'Blobs') {
    centers = [
      [-1.6, 0],
      [1.6, 0],
      [0, 1.6],
      [0, -1.6],
    ]
    counts = [100, 100, 100, 100]
    noise = 0.5
  } else if (name === 'Anisotropic') {
    angle = Math.PI / 4
    stretchX = 1.9 // anisotropic stretch along rotated axis
    stretchY = 0.35
    centers = [
      [-1.5, -1.5],
      [1.5, 1.5],
      [-1.5, 1.5],
      [1.5, -1.5],
    ]
    counts = [100, 100, 100, 100]
    noise = 0.5
  } else {
    // Imbalanced: group sizes 160/120/80/40, varying scale
    centers = [
      [-1.5, -0.8],
      [1.5, -0.8],
      [0, 1.5],
      [0.4, 0.1],
    ]
    counts = [160, 120, 80, 40]
    noise = 0.45
  }

  const ca = Math.cos(angle)
  const sa = Math.sin(angle)

  for (let g = 0; g < GROUPS; g++) {
    const scale = name === 'Imbalanced' ? [1, 1, 1, 1][g] : 1
    for (let i = 0; i < counts[g]; i++) {
      const z0 = gauss(rnd) * noise * scale
      const z1 = gauss(rnd) * noise * scale
      let dx = z0 * stretchX
      let dy = z1 * stretchY
      if (angle !== 0) {
        const rx = dx * ca - dy * sa
        const ry = dx * sa + dy * ca
        dx = rx
        dy = ry
      }
      X.push([centers[g][0] + dx, centers[g][1] + dy])
      y.push(g)
    }
  }

  // Shuffle point order deterministically so clusters are not contiguous.
  for (let i = POINTS - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    const tx = X[i]
    X[i] = X[j]
    X[j] = tx
    const ty = y[i]
    y[i] = y[j]
    y[j] = ty
  }
  return { X, y }
}

/* ---------- distance ---------- */
function sqDist(a, b) {
  const dx = a[0] - b[0]
  const dy = a[1] - b[1]
  return dx * dx + dy * dy
}

/* ---------- initialization on distinct points ---------- */
function pickFirstIndex(rnd, n) {
  return Math.floor(rnd() * n)
}

function kmeansppInit(X, k, rnd) {
  const n = X.length
  const chosen = []
  const used = new Set()
  const first = pickFirstIndex(rnd, n)
  chosen.push(first)
  used.add(first)
  const d2 = new Float64Array(n).fill(Infinity)
  let last = first
  while (chosen.length < k) {
    for (let i = 0; i < n; i++) {
      const d = sqDist(X[i], X[last])
      if (d < d2[i]) d2[i] = d
    }
    let total = 0
    for (let i = 0; i < n; i++) {
      if (!used.has(i)) total += d2[i]
    }
    let pick = -1
    if (total <= 0) {
      for (let i = 0; i < n; i++) {
        if (!used.has(i)) {
          pick = i
          break
        }
      }
    } else {
      let r = rnd() * total
      for (let i = 0; i < n; i++) {
        if (used.has(i)) continue
        r -= d2[i]
        if (r <= 0) {
          pick = i
          break
        }
      }
      if (pick < 0) {
        for (let i = n - 1; i >= 0; i--) {
          if (!used.has(i)) {
            pick = i
            break
          }
        }
      }
    }
    chosen.push(pick)
    used.add(pick)
    last = pick
  }
  return chosen.map((i) => [X[i][0], X[i][1]])
}

function randomInit(X, k, rnd) {
  const n = X.length
  const chosen = []
  const used = new Set()
  while (chosen.length < k) {
    let idx = Math.floor(rnd() * n)
    let guard = 0
    while (used.has(idx) && guard < n) {
      idx = (idx + 1) % n
      guard++
    }
    used.add(idx)
    chosen.push(idx)
  }
  return chosen.map((i) => [X[i][0], X[i][1]])
}

function farthestInit(X, k, rnd) {
  const n = X.length
  const chosen = []
  const used = new Set()
  const first = pickFirstIndex(rnd, n)
  chosen.push(first)
  used.add(first)
  const d2 = new Float64Array(n).fill(Infinity)
  let last = first
  while (chosen.length < k) {
    for (let i = 0; i < n; i++) {
      const d = sqDist(X[i], X[last])
      if (d < d2[i]) d2[i] = d
    }
    let best = -1
    let bestD = -1
    for (let i = 0; i < n; i++) {
      if (used.has(i)) continue
      if (d2[i] > bestD) {
        bestD = d2[i]
        best = i
      }
    }
    if (best < 0) {
      for (let i = 0; i < n; i++) {
        if (!used.has(i)) {
          best = i
          break
        }
      }
    }
    chosen.push(best)
    used.add(best)
    last = best
  }
  return chosen.map((i) => [X[i][0], X[i][1]])
}

/* ---------- Lloyd iterations ---------- */
function nearestCentroid(X, centers) {
  const labels = new Array(X.length)
  for (let i = 0; i < X.length; i++) {
    let best = 0
    let bestD = Infinity
    for (let c = 0; c < centers.length; c++) {
      const d = sqDist(X[i], centers[c])
      if (d < bestD) {
        bestD = d
        best = c
      }
    }
    labels[i] = best
  }
  return labels
}

function updateCenters(X, labels, k, oldCenters) {
  const sx = new Float64Array(k)
  const sy = new Float64Array(k)
  const cnt = new Int32Array(k)
  for (let i = 0; i < X.length; i++) {
    const c = labels[i]
    sx[c] += X[i][0]
    sy[c] += X[i][1]
    cnt[c]++
  }
  const centers = []
  for (let c = 0; c < k; c++) {
    if (cnt[c] > 0) {
      centers.push([sx[c] / cnt[c], sy[c] / cnt[c]])
    } else {
      // empty cluster: keep prior center to stay deterministic
      centers.push([oldCenters[c][0], oldCenters[c][1]])
    }
  }
  return centers
}

function lloyd(X, initCenters, maxIter) {
  let centers = initCenters.map((c) => [c[0], c[1]])
  let labels = nearestCentroid(X, centers)
  for (let it = 0; it < maxIter; it++) {
    const nextCenters = updateCenters(X, labels, centers.length, centers)
    const nextLabels = nearestCentroid(X, nextCenters)
    let changed = false
    for (let i = 0; i < labels.length; i++) {
      if (labels[i] !== nextLabels[i]) {
        changed = true
        break
      }
    }
    centers = nextCenters
    labels = nextLabels
    if (!changed) break
  }
  return labels
}

/* ---------- bisecting K-Means (k=2 splits of the cluster with largest SSE) ---------- */
function sseOf(points) {
  if (points.length === 0) return 0
  let mx = 0
  let my = 0
  for (const p of points) {
    mx += p[0]
    my += p[1]
  }
  mx /= points.length
  my /= points.length
  let s = 0
  for (const p of points) {
    const dx = p[0] - mx
    const dy = p[1] - my
    s += dx * dx + dy * dy
  }
  return s
}

function bisectCluster(points, rnd) {
  // 2-means split with farthest-pair style init seeded by rnd
  let a = points[Math.floor(rnd() * points.length)]
  let bIdx = 0
  let bestD = -1
  for (let i = 0; i < points.length; i++) {
    const d = sqDist(points[i], a)
    if (d > bestD) {
      bestD = d
      bIdx = i
    }
  }
  let c1 = a
  let c2 = points[bIdx]
  // a few Lloyd steps on the 2-split
  let labels = new Array(points.length)
  for (let it = 0; it < 10; it++) {
    let changed = false
    for (let i = 0; i < points.length; i++) {
      const d1 = sqDist(points[i], c1)
      const d2 = sqDist(points[i], c2)
      const lab = d1 <= d2 ? 0 : 1
      if (labels[i] !== lab) {
        labels[i] = lab
        changed = true
      }
    }
    let sx1 = 0
    let sy1 = 0
    let n1 = 0
    let sx2 = 0
    let sy2 = 0
    let n2 = 0
    for (let i = 0; i < points.length; i++) {
      if (labels[i] === 0) {
        sx1 += points[i][0]
        sy1 += points[i][1]
        n1++
      } else {
        sx2 += points[i][0]
        sy2 += points[i][1]
        n2++
      }
    }
    if (n1 > 0) c1 = [sx1 / n1, sy1 / n1]
    if (n2 > 0) c2 = [sx2 / n2, sy2 / n2]
    if (!changed) break
  }
  const g0 = []
  const g1 = []
  for (let i = 0; i < points.length; i++) {
    if (labels[i] === 0) g0.push(points[i])
    else g1.push(points[i])
  }
  return [g0, g1]
}

function bisectingKMeans(X, k, rnd) {
  let clusters = [X.slice()]
  while (clusters.length < k) {
    // choose cluster with largest SSE (tie: earliest index)
    let target = 0
    let worst = -1
    for (let i = 0; i < clusters.length; i++) {
      if (clusters[i].length <= 1) continue
      const s = sseOf(clusters[i])
      if (s > worst) {
        worst = s
        target = i
      }
    }
    if (worst < 0) break
    const [a, b] = bisectCluster(clusters[target], rnd)
    clusters.splice(target, 1, a, b)
  }
  // assign each point to its cluster's centroid
  const centroids = clusters.map((cl) => {
    let sx = 0
    let sy = 0
    for (const p of cl) {
      sx += p[0]
      sy += p[1]
    }
    const n = cl.length || 1
    return [sx / n, sy / n]
  })
  const labels = new Array(X.length)
  for (let i = 0; i < X.length; i++) {
    let best = 0
    let bestD = Infinity
    for (let c = 0; c < centroids.length; c++) {
      const d = sqDist(X[i], centroids[c])
      if (d < bestD) {
        bestD = d
        best = c
      }
    }
    labels[i] = best
  }
  return labels
}

/* ---------- metrics ---------- */
function buildConfusion(trueLabels, predLabels) {
  const k = GROUPS
  const m = new Array(k * k).fill(0)
  for (let i = 0; i < trueLabels.length; i++) {
    m[trueLabels[i] * k + predLabels[i]]++
  }
  return m
}

function accuracyBestMapping(conf) {
  // Brute force over all 4! permutations; k = 4.
  const perm = [0, 1, 2, 3]
  let best = 0
  const used = new Array(4).fill(false)
  const cur = new Array(4).fill(0)
  function dfs(depth, total) {
    if (depth === 4) {
      if (total > best) best = total
      return
    }
    for (let c = 0; c < 4; c++) {
      if (used[c]) continue
      used[c] = true
      cur[depth] = c
      dfs(depth + 1, total + conf[depth * 4 + c])
      used[c] = false
    }
  }
  dfs(0, 0)
  const n = conf.reduce((s, v) => s + v, 0)
  return n > 0 ? best / n : 0
}

function macroF1BestMapping(conf) {
  const k = 4
  const n = conf.reduce((s, v) => s + v, 0)
  // class totals for true and predicted
  const rowSum = new Array(k).fill(0)
  const colSum = new Array(k).fill(0)
  for (let r = 0; r < k; r++) {
    for (let c = 0; c < k; c++) {
      const v = conf[r * k + c]
      rowSum[r] += v
      colSum[c] += v
    }
  }
  const used = new Array(k).fill(false)
  let best = -1
  function dfs(depth, totalF1) {
    if (depth === k) {
      if (totalF1 > best) best = totalF1
      return
    }
    for (let c = 0; c < k; c++) {
      if (used[c]) continue
      used[c] = true
      const tp = conf[depth * k + c]
      const denom = rowSum[depth] + colSum[c]
      const f1 = denom > 0 ? (2 * tp) / denom : 0
      dfs(depth + 1, totalF1 + f1)
      used[c] = false
    }
  }
  dfs(0, 0)
  return best / k
}

function ariScore(trueLabels, predLabels) {
  const k = GROUPS
  const n = trueLabels.length
  // pair counts
  const tab = new Array(k * k).fill(0)
  const rowSum = new Array(k).fill(0)
  const colSum = new Array(k).fill(0)
  for (let i = 0; i < n; i++) {
    const r = trueLabels[i]
    const c = predLabels[i]
    tab[r * k + c]++
    rowSum[r]++
    colSum[c]++
  }
  const comb2 = (x) => (x * (x - 1)) / 2
  let sumComb = 0
  for (let i = 0; i < tab.length; i++) sumComb += comb2(tab[i])
  let sumRow = 0
  for (let i = 0; i < k; i++) sumRow += comb2(rowSum[i])
  let sumCol = 0
  for (let i = 0; i < k; i++) sumCol += comb2(colSum[i])
  const totalComb = comb2(n)
  if (totalComb === 0) return 1
  const expected = (sumRow * sumCol) / totalComb
  const maxIndex = 0.5 * (sumRow + sumCol)
  const denom = maxIndex - expected
  if (denom === 0) return sumComb === expected ? 1 : 0
  return (sumComb - expected) / denom
}

function nmiScore(trueLabels, predLabels) {
  const k = GROUPS
  const n = trueLabels.length
  const tab = new Array(k * k).fill(0)
  const rowSum = new Array(k).fill(0)
  const colSum = new Array(k).fill(0)
  for (let i = 0; i < n; i++) {
    const r = trueLabels[i]
    const c = predLabels[i]
    tab[r * k + c]++
    rowSum[r]++
    colSum[c]++
  }
  let mi = 0
  for (let r = 0; r < k; r++) {
    if (rowSum[r] === 0) continue
    for (let c = 0; c < k; c++) {
      if (colSum[c] === 0) continue
      const nij = tab[r * k + c]
      if (nij === 0) continue
      const pij = nij / n
      const pi = rowSum[r] / n
      const pj = colSum[c] / n
      mi += pij * Math.log(pij / (pi * pj))
    }
  }
  let hx = 0
  for (let r = 0; r < k; r++) {
    if (rowSum[r] === 0) continue
    const p = rowSum[r] / n
    hx -= p * Math.log(p)
  }
  let hy = 0
  for (let c = 0; c < k; c++) {
    if (colSum[c] === 0) continue
    const p = colSum[c] / n
    hy -= p * Math.log(p)
  }
  const denom = (hx + hy) / 2
  if (denom === 0) return 1
  return mi / denom
}

/* ---------- public run ---------- */
function run(method, dataset, seed) {
  if (!METHODS.includes(method)) throw new Error('Unknown method: ' + method)
  if (!DATASETS.includes(dataset)) throw new Error('Unknown dataset: ' + dataset)
  const s = Number.isFinite(seed) ? Math.floor(seed) : 0
  const { X, y } = makeDataset(dataset, s)
  const rnd = prng(hashSeed(s, method.length + 17))
  let pred
  if (method === 'K-Means++') {
    pred = lloyd(X, kmeansppInit(X, GROUPS, rnd), 50)
  } else if (method === 'Random') {
    pred = lloyd(X, randomInit(X, GROUPS, rnd), 50)
  } else if (method === 'Farthest') {
    pred = lloyd(X, farthestInit(X, GROUPS, rnd), 50)
  } else {
    pred = bisectingKMeans(X, GROUPS, rnd)
  }
  // relabel pred to 0..3 contiguous
  const remap = new Map()
  let next = 0
  for (let i = 0; i < pred.length; i++) {
    if (!remap.has(pred[i])) remap.set(pred[i], next++)
    pred[i] = remap.get(pred[i])
  }
  const conf = buildConfusion(y, pred)
  return {
    ACC: accuracyBestMapping(conf),
    NMI: nmiScore(y, pred),
    ARI: ariScore(y, pred),
    F1: macroF1BestMapping(conf),
  }
}

module.exports = { run, methods: METHODS, datasets: DATASETS, nmiScore }
if (require.main === module) {
  const [method, dataset, seed] = process.argv.slice(2)
  console.log(JSON.stringify(run(method, dataset, Number(seed))))
}
