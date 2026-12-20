import { useEffect, useRef } from 'react'

// Layered, seeded elevation fields rendered locally at the panel's actual size.
function paint(canvas) {
  const w = canvas.clientWidth * 2,
    h = canvas.clientHeight * 2
  if (!w || !h) return
  canvas.width = w
  canvas.height = h
  const c = canvas.getContext('2d')
  let seed = 19
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const gradient = (a, b) => {
    const g = c.createLinearGradient(0, 0, 0, h)
    g.addColorStop(0, a)
    g.addColorStop(1, b)
    return g
  }
  c.fillStyle = gradient('#ede6d7', '#ffd6a3')
  c.fillRect(0, 0, w, h)
  c.fillStyle = '#ed7040'
  c.beginPath()
  c.arc(w * 0.723, h * 0.338, h * 0.162, 0, Math.PI * 2)
  c.fill()
  for (let i = 0; i < 45; i++) {
    c.fillStyle = 'rgba(255,244,211,.21)'
    c.fillRect(w * (0.48 + random() * 0.58), random() * h * 0.5, w * random() * 0.12, random() * 2)
  }
  function ridge(points, color, rough, trees = false) {
    const heights = []
    const noise = Array.from({ length: 11 }, (_, i) =>
      Array.from({ length: 2 ** i + 2 }, () => random() - 0.5),
    )
    for (let x = 0; x <= w; x++) {
      const t = x / w
      let j = points.findIndex((p) => p[0] >= t)
      j = Math.max(1, j)
      const a = points[j - 1],
        b = points[j]
      let y = a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0])
      for (let i = 3; i < noise.length; i++) {
        const u = t * 2 ** i,
          k = Math.floor(u)
        y += (noise[i][k] * (1 - u + k) + noise[i][k + 1] * (u - k)) * rough * 1.6 ** (3 - i)
      }
      heights.push(y * h)
    }
    c.fillStyle = color
    c.beginPath()
    c.moveTo(0, h)
    heights.forEach((y, x) => c.lineTo(x, y))
    c.lineTo(w, h)
    c.fill()
    if (trees)
      for (let x = 0; x < w; x += 2) {
        const y = heights[x] + 3
        const s = random() ** 3 * h * 0.12 + 4
        for (let j = 0; j < 4; j++) {
          const half = s * (j + 1) * 0.033
          c.beginPath()
          c.moveTo(x - half, y - s * 0.17 * (3 - j))
          c.lineTo(x, y - s * (1 - j * 0.16))
          c.lineTo(x + half, y - s * 0.17 * (3 - j))
          c.fill()
        }
      }
  }
  ridge(
    [
      [0, 1],
      [0.26, 0.75],
      [0.45, 0.41],
      [0.52, 0.52],
      [0.61, 0.32],
      [0.71, 0.6],
      [0.89, 0.19],
      [1, 0.5],
    ],
    '#e4ae81',
    0.105,
  )
  ridge(
    [
      [0, 1],
      [0.34, 0.75],
      [0.515, 0.51],
      [0.62, 0.63],
      [0.672, 0.56],
      [0.76, 0.7],
      [0.86, 0.38],
      [0.91, 0.4],
      [1, 0.18],
    ],
    '#c77e59',
    0.091,
  )
  ridge(
    [
      [0, 1],
      [0.31, 0.93],
      [0.48, 0.61],
      [0.54, 0.66],
      [0.57, 0.59],
      [0.69, 0.77],
      [0.85, 0.58],
      [1, 0.32],
    ],
    '#945443',
    0.075,
  )
  c.fillStyle = gradient('#ffc883', '#f7d397')
  c.fillRect(0, 0.756 * h, w, h)
  for (let i = 0; i < 1200; i++) {
    c.fillStyle = random() > 0.5 ? '#fff3c578' : '#ad735432'
    c.fillRect(w * random(), h * (0.76 + random() * 0.24), random() * 52, random() * 2)
  }
  ridge(
    [
      [0, 1],
      [0.4, 0.8],
      [0.55, 0.73],
      [0.69, 0.9],
      [0.78, 0.99],
      [0.92, 0.66],
      [1, 0.57],
    ],
    '#5b4037',
    0.037,
    true,
  )
  ridge(
    [
      [0, 1],
      [0.44, 0.99],
      [0.63, 1.04],
      [0.8, 0.94],
      [0.89, 0.86],
      [1, 0.67],
    ],
    '#302e2a',
    0.042,
    true,
  )
  c.strokeStyle = '#49352a'
  c.lineWidth = 2
  for (const [x, y, s] of [
    [0.59, 0.215, 10],
    [0.62, 0.16, 15],
    [0.643, 0.235, 8],
    [0.605, 0.285, 7],
  ]) {
    c.beginPath()
    c.moveTo(w * x - s, h * y - s * 0.43)
    c.quadraticCurveTo(w * x, h * y - s * 0.3, w * x + 2, h * y + 3)
    c.quadraticCurveTo(w * x + 4, h * y - s * 0.5, w * x + s, h * y - s * 0.57)
    c.stroke()
  }
  const fade = c.createLinearGradient(0, 0, w * 0.655, 0)
  fade.addColorStop(0, '#f4eee2')
  fade.addColorStop(0.42, '#f4eee2')
  fade.addColorStop(0.62, '#f4eee2eb')
  fade.addColorStop(1, '#f4eee200')
  c.fillStyle = fade
  c.fillRect(0, 0, w, h)
  const img = c.getImageData(0, 0, w, h)
  for (let i = 0; i < img.data.length; i += 4) {
    const grain = (random() - 0.5) * 19
    for (let j = 0; j < 3; j++) img.data[i + j] += grain
  }
  c.putImageData(img, 0, 0)
}
export default function Landscape() {
  const ref = useRef()
  useEffect(() => {
    const canvas = ref.current
    const observer = new ResizeObserver(() => paint(canvas))
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])
  return <canvas ref={ref} aria-hidden="true" />
}
