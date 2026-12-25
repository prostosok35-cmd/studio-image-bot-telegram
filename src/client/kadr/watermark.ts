/**
 * Offline heuristic scanner for overlay candidates (watermarks, logos, pop-up
 * links). Port of the kadr-crop detector (MIT) for still photos, plus a compact
 * video pass: persistent sharp edges that stay still while the scene moves are
 * grouped into boxes and checked by patch similarity, while shorter-lived boxes
 * of the same look become "appearing" marks with a time range.
 *
 * It is a hint, never a guarantee: every mark is a candidate for the user to
 * confirm or dismiss.
 */
export type MarkKind = 'static' | 'appearing'

export type Mark = {
  id: string
  /** Normalized 0..1, origin at the top-left of the frame. */
  left: number
  top: number
  right: number
  bottom: number
  startMs: number
  endMs: number
  kind: MarkKind
  confidence: number
  enabled: boolean
}

const EDGE_THRESHOLD = 70
const STRONG_EDGE_THRESHOLD = 95
const BRIGHT_STROKE = 190
const DARK_STROKE = 58
const STATIC_PERSIST_RATIO = 0.65
const MIN_MOTION = 3.0
export const MAX_MARKS = 8
const MAX_STATIC = 4
const MIN_PATCH_NCC = 0.6
const MIN_TRACK_NCC = 0.55
const MIN_STABILITY_CONTRAST = 0.08
const PHOTO_ISOLATION = 1.45

/** RGBA pixels to luma (0..255), the same weights as the Android app. */
export function lumaFromRgba(data: Uint8ClampedArray | Uint8Array, w: number, h: number): Uint8Array {
  const luma = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i += 1) {
    const p = i * 4
    luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8
  }
  return luma
}

export function edgeMap(luma: Uint8Array, w: number, h: number, threshold: number): Uint8Array {
  const map = new Uint8Array(w * h)
  for (let y = 1; y < h - 1; y += 1) {
    const row = y * w
    for (let x = 1; x < w - 1; x += 1) {
      const idx = row + x
      const gx = Math.abs(luma[idx + 1] - luma[idx - 1])
      const gy = Math.abs(luma[idx + w] - luma[idx - w])
      if (gx + gy >= threshold) map[idx] = 1
    }
  }
  return map
}

type Box = { x1: number; y1: number; x2: number; y2: number; density: number; brightFraction: number }

function mean(values: number[]): number {
  if (!values.length) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function stdDev(values: number[]): number {
  if (!values.length) return 0
  const avg = mean(values)
  return Math.sqrt(mean(values.map((value) => (value - avg) ** 2)))
}

/** Pearson correlation of two luma patches; 1 when the pictures match. */
export function patchNcc(
  a: Uint8Array,
  b: Uint8Array,
  w: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const va: number[] = []
  const vb: number[] = []
  for (let y = y1; y < y2; y += 1) {
    for (let x = x1; x < x2; x += 1) {
      va.push(a[y * w + x])
      vb.push(b[y * w + x])
    }
  }
  if (va.length < 4) return 0
  const sa = stdDev(va)
  const sb = stdDev(vb)
  if (sa < 1e-3 || sb < 1e-3) return 0
  const ma = mean(va)
  const mb = mean(vb)
  let sum = 0
  for (let i = 0; i < va.length; i += 1) sum += (va[i] - ma) * (vb[i] - mb)
  return sum / (va.length * sa * sb)
}

function nccAround(
  a: Uint8Array,
  b: Uint8Array,
  w: number,
  h: number,
  box: Box,
  ring: boolean,
): number {
  const bw = box.x2 - box.x1
  const bh = box.y2 - box.y1
  const marginX = ring ? Math.max(2, Math.floor(bw / 2)) : 0
  const marginY = ring ? Math.max(2, Math.floor(bh / 2)) : 0
  const rx1 = Math.max(0, box.x1 - marginX)
  const ry1 = Math.max(0, box.y1 - marginY)
  const rx2 = Math.min(w, box.x2 + marginX)
  const ry2 = Math.min(h, box.y2 + marginY)
  const va: number[] = []
  const vb: number[] = []
  for (let y = ry1; y < ry2; y += 1) {
    for (let x = rx1; x < rx2; x += 1) {
      if (x >= box.x1 && x < box.x2 && y >= box.y1 && y < box.y2) continue
      va.push(a[y * w + x])
      vb.push(b[y * w + x])
    }
  }
  if (va.length < 4) return 0
  const sa = stdDev(va)
  const sb = stdDev(vb)
  if (sa < 1e-3 || sb < 1e-3) return 0
  const ma = mean(va)
  const mb = mean(vb)
  let sum = 0
  for (let i = 0; i < va.length; i += 1) sum += (va[i] - ma) * (vb[i] - mb)
  return sum / (va.length * sa * sb)
}

/**
 * Cell clustering of strong edges: shared by the photo pass and each video
 * frame. Returns tight boxes of compact edge-dense clusters that look like a
 * logo or a caption (fraction, aspect and isolation filters from the app).
 */
function clusterEdges(luma: Uint8Array, strongEdge: Uint8Array, w: number, h: number, isolated: boolean): Box[] {
  if (w < 24 || h < 24) return []
  const cell = Math.max(3, Math.floor(Math.min(w, h) / 20))
  const gw = Math.ceil(w / cell)
  const gh = Math.ceil(h / cell)
  const minCellEdges = Math.max(2, Math.floor(cell / 2))
  const active = new Uint8Array(gw * gh)
  for (let cy = 0; cy < gh; cy += 1) {
    for (let cx = 0; cx < gw; cx += 1) {
      let count = 0
      let total = 0
      for (let y = cy * cell; y < Math.min(h, (cy + 1) * cell); y += 1) {
        for (let x = cx * cell; x < Math.min(w, (cx + 1) * cell); x += 1) {
          total += 1
          if (strongEdge[y * w + x]) count += 1
        }
      }
      if (count >= minCellEdges && count >= 0.11 * total) active[cy * gw + cx] = 1
    }
  }

  const visited = new Uint8Array(gw * gh)
  const queue: number[] = []
  const boxes: Box[] = []
  for (let start = 0; start < active.length; start += 1) {
    if (!active[start] || visited[start]) continue
    queue.length = 0
    queue.push(start)
    visited[start] = 1
    let minCx = gw
    let maxCx = -1
    let minCy = gh
    let maxCy = -1
    let cells = 0
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]
      cells += 1
      const cx = cur % gw
      const cy = Math.floor(cur / gw)
      minCx = Math.min(minCx, cx)
      maxCx = Math.max(maxCx, cx)
      minCy = Math.min(minCy, cy)
      maxCy = Math.max(maxCy, cy)
      const neighbours = [
        [cx + 1, cy],
        [cx - 1, cy],
        [cx, cy + 1],
        [cx, cy - 1],
      ]
      for (const [nx, ny] of neighbours) {
        if (nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue
        const idx = ny * gw + nx
        if (active[idx] && !visited[idx]) {
          visited[idx] = 1
          queue.push(idx)
        }
      }
    }
    if (cells < 2) continue
    const pad = Math.max(1, Math.floor(cell / 2))
    let x1 = Math.max(0, minCx * cell - pad)
    let y1 = Math.max(0, minCy * cell - pad)
    let x2 = Math.min(w, (maxCx + 1) * cell + pad)
    let y2 = Math.min(h, (maxCy + 1) * cell + pad)

    let tx1 = w
    let ty1 = h
    let tx2 = -1
    let ty2 = -1
    for (let y = y1; y < y2; y += 1) {
      for (let x = x1; x < x2; x += 1) {
        if (!strongEdge[y * w + x]) continue
        if (x < tx1) tx1 = x
        if (x > tx2) tx2 = x
        if (y < ty1) ty1 = y
        if (y > ty2) ty2 = y
      }
    }
    if (tx2 < tx1 || ty2 < ty1) continue
    x1 = Math.max(0, tx1 - 1)
    y1 = Math.max(0, ty1 - 1)
    x2 = Math.min(w, tx2 + 2)
    y2 = Math.min(h, ty2 + 2)

    const wFrac = (x2 - x1) / w
    const hFrac = (y2 - y1) / h
    const areaFrac = wFrac * hFrac
    const aspect = (x2 - x1) / Math.max(1, y2 - y1)
    if (
      wFrac < 0.03 ||
      wFrac > 0.65 ||
      hFrac < 0.02 ||
      hFrac > 0.3 ||
      areaFrac < 0.0006 ||
      areaFrac > 0.15 ||
      aspect < 0.3 ||
      aspect > 12
    )
      continue

    let strokePixels = 0
    let brightPixels = 0
    for (let y = y1; y < y2; y += 1) {
      for (let x = x1; x < x2; x += 1) {
        const p = y * w + x
        if (luma[p] >= BRIGHT_STROKE || luma[p] <= DARK_STROKE) brightPixels += 1
        if (strongEdge[p]) strokePixels += 1
      }
    }
    const area = (x2 - x1) * (y2 - y1)
    const density = strokePixels / area
    const brightFraction = brightPixels / area
    if (density < 0.1 || brightFraction < 0.12) continue

    if (isolated) {
      const marginX = Math.max(2, Math.floor((x2 - x1) / 2))
      const marginY = Math.max(2, Math.floor((y2 - y1) / 2))
      const rx1 = Math.max(0, x1 - marginX)
      const ry1 = Math.max(0, y1 - marginY)
      const rx2 = Math.min(w, x2 + marginX)
      const ry2 = Math.min(h, y2 + marginY)
      let ringEdges = 0
      let ringTotal = 0
      for (let y = ry1; y < ry2; y += 1) {
        for (let x = rx1; x < rx2; x += 1) {
          if (x >= x1 && x < x2 && y >= y1 && y < y2) continue
          ringTotal += 1
          if (strongEdge[y * w + x]) ringEdges += 1
        }
      }
      const ringDensity = ringTotal >= 12 ? ringEdges / ringTotal : 0
      if (density < ringDensity * PHOTO_ISOLATION + 0.02) continue
    }
    boxes.push({ x1, y1, x2, y2, density, brightFraction })
  }
  return boxes
}

function boxConfidence(box: Box, w: number, h: number, ringDensity = 0): number {
  const cx = (box.x1 + box.x2) / 2 / w
  const cy = (box.y1 + box.y2) / 2 / h
  const nearEdge = cx < 0.3 || cx > 0.7 || cy < 0.25 || cy > 0.75
  return Math.min(
    1,
    0.36 +
      0.22 * Math.min(1, box.density / 0.18) +
      0.22 * Math.min(1, box.brightFraction / 0.3) +
      0.08 * Math.min(1, Math.max(0, box.density - ringDensity) / 0.25) +
      (nearEdge ? 0.1 : 0),
  )
}

function iou(a: { left: number; top: number; right: number; bottom: number }, b: typeof a): number {
  const iw = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  const ih = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  if (iw <= 0 || ih <= 0) return 0
  const inter = iw * ih
  const areaA = (a.right - a.left) * (a.bottom - a.top)
  const areaB = (b.right - b.left) * (b.bottom - b.top)
  const union = areaA + areaB - inter
  return union <= 0 ? 0 : inter / union
}

function containsCentre(outer: Mark, inner: Mark): boolean {
  const cx = (inner.left + inner.right) / 2
  const cy = (inner.top + inner.bottom) / 2
  return cx >= outer.left && cx <= outer.right && cy >= outer.top && cy <= outer.bottom
}

function uniqueId(prefix: string): string {
  uniqueIdCount += 1
  return `${prefix}-${uniqueIdCount}`
}
let uniqueIdCount = 0

function makeMark(
  box: Box,
  w: number,
  h: number,
  startMs: number,
  endMs: number,
  kind: MarkKind,
  confidence: number,
): Mark {
  return {
    id: uniqueId(kind),
    left: box.x1 / w,
    top: box.y1 / h,
    right: box.x2 / w,
    bottom: box.y2 / h,
    startMs: Math.max(0, Math.min(startMs, endMs)),
    endMs: Math.max(startMs, endMs),
    kind,
    confidence: Math.min(1, Math.max(0, confidence)),
    enabled: true,
  }
}

function dedupe(marks: Mark[], max: number): Mark[] {
  const result: Mark[] = []
  const sorted = [...marks].sort((a, b) => b.confidence - a.confidence)
  for (const mark of sorted) {
    if (result.length >= max) break
    const duplicate = result.some(
      (other) =>
        iou(mark, other) > 0.2 || containsCentre(other, mark) || containsCentre(mark, other),
    )
    if (!duplicate) result.push(mark)
  }
  return result
}

/** Photo pass: compact sharp clusters isolated from a calm background. */
export function detectPhotoMarks(luma: Uint8Array, w: number, h: number): Mark[] {
  if (luma.length < w * h || w < 24 || h < 24) return []
  const strongEdge = edgeMap(luma, w, h, STRONG_EDGE_THRESHOLD)
  const marks = clusterEdges(luma, strongEdge, w, h, true).map((box) =>
    makeMark(box, w, h, 0, 0, 'static', boxConfidence(box, w, h)),
  )
  // Second pass for a mark over a busy background: skip the isolation test,
  // but ask for a denser and brighter cluster so the frame stays believable.
  for (const box of clusterEdges(luma, strongEdge, w, h, false)) {
    if (box.density < 0.14 || box.brightFraction < 0.18) continue
    marks.push(makeMark(box, w, h, 0, 0, 'static', boxConfidence(box, w, h) * 0.85))
  }
  return dedupe(marks, MAX_STATIC)
}

export type VideoFrame = { luma: Uint8Array; timeMs: number }

/** Video pass: static overlays first, then shorter-lived appearing marks. */
export function detectVideoMarks(
  frames: VideoFrame[],
  w: number,
  h: number,
  durationMs: number,
): Mark[] {
  if (frames.length < 3 || w < 24 || h < 24) return []
  const n = frames.length
  const pixels = w * h
  const marks: Mark[] = []

  // Average motion between consecutive sampled frames.
  let motionSum = 0
  for (let i = 1; i < n; i += 1) {
    let diff = 0
    const a = frames[i - 1].luma
    const b = frames[i].luma
    for (let p = 0; p < pixels; p += 1) diff += Math.abs(a[p] - b[p])
    motionSum += diff / pixels
  }
  const motion = motionSum / (n - 1)

  const edges = frames.map((frame) => edgeMap(frame.luma, w, h, STRONG_EDGE_THRESHOLD))

  if (motion < MIN_MOTION) {
    // Locked-off camera or a still clip: a static overlay looks like a mark
    // on one still, so reuse the photo pass on the middle frame.
    const middle = frames[Math.floor(n / 2)]
    const windowStart = Math.max(0, Math.floor(frames[0].timeMs))
    for (const mark of detectPhotoMarks(middle.luma, w, h)) {
      marks.push({ ...mark, startMs: windowStart, endMs: durationMs })
    }
  }

  // Static pass: edges that stay in the same place through most frames.
  if (motion >= MIN_MOTION) {
    const persistence = new Uint16Array(pixels)
    for (const map of edges) {
      for (let p = 0; p < pixels; p += 1) if (map[p]) persistence[p] += 1
    }
    const persistent = new Uint8Array(pixels)
    for (let p = 0; p < pixels; p += 1) {
      if (persistence[p] >= STATIC_PERSIST_RATIO * n) persistent[p] = 1
    }
    const boxes = clusterEdges(frames[0].luma, persistent, w, h, false)
    const candidates: Mark[] = []
    for (const box of boxes) {
      // The mark keeps its look while the scene around it changes.
      const first = frames[0].luma
      const last = frames[n - 1].luma
      const patch = patchNcc(first, last, w, box.x1, box.y1, box.x2, box.y2)
      if (patch < MIN_PATCH_NCC) continue
      const ring = nccAround(first, last, w, h, box, true)
      if (patch - ring < MIN_STABILITY_CONTRAST) continue
      // Exact visibility: frames where the patch still matches the first one.
      let firstVisible = -1
      let lastVisible = -1
      for (let i = 0; i < n; i += 1) {
        const similarity = patchNcc(first, frames[i].luma, w, box.x1, box.y1, box.x2, box.y2)
        if (similarity >= MIN_PATCH_NCC) {
          if (firstVisible < 0) firstVisible = i
          lastVisible = i
        }
      }
      if (firstVisible < 0) continue
      const startMs =
        firstVisible <= 0
          ? Math.max(0, Math.floor(frames[0].timeMs))
          : Math.max(0, Math.floor((frames[firstVisible - 1].timeMs + frames[firstVisible].timeMs) / 2))
      const endMs =
        lastVisible >= n - 1
          ? durationMs
          : Math.min(durationMs, Math.floor((frames[lastVisible].timeMs + frames[lastVisible + 1].timeMs) / 2))
      candidates.push(makeMark(box, w, h, startMs, endMs, 'static', boxConfidence(box, w, h, ring)))
    }
    marks.push(...dedupe(candidates, MAX_STATIC))
  }

  // Appearing pass: boxes of the same look tracked frame to frame.
  type Track = { boxes: Box[]; first: number; last: number }
  const tracks: Track[] = []
  for (let i = 0; i < n; i += 1) {
    const boxes = clusterEdges(frames[i].luma, edges[i], w, h, false)
    for (const box of boxes) {
      const rect = { left: box.x1 / w, top: box.y1 / h, right: box.x2 / w, bottom: box.y2 / h }
      let attached = false
      for (const track of tracks) {
        if (track.last !== i - 1) continue
        const prev = track.boxes[track.boxes.length - 1]
        const prevRect = {
          left: prev.x1 / w,
          top: prev.y1 / h,
          right: prev.x2 / w,
          bottom: prev.y2 / h,
        }
        if (iou(rect, prevRect) < 0.25) continue
        const similarity = patchNcc(
          frames[i - 1].luma,
          frames[i].luma,
          w,
          Math.round(prevRect.left * w),
          Math.round(prevRect.top * h),
          Math.round(prevRect.right * w),
          Math.round(prevRect.bottom * h),
        )
        if (similarity < MIN_TRACK_NCC) continue
        track.boxes.push(box)
        track.last = i
        attached = true
        break
      }
      if (!attached) tracks.push({ boxes: [box], first: i, last: i })
    }
  }

  for (const track of tracks) {
    if (track.last <= track.first) continue
    const coversAll = track.first === 0 && track.last === n - 1
    if (coversAll) continue
    const startMs =
      track.first <= 0
        ? Math.max(0, Math.floor(frames[0].timeMs))
        : Math.max(0, Math.floor((frames[track.first - 1].timeMs + frames[track.first].timeMs) / 2))
    const endMs =
      track.last >= n - 1
        ? durationMs
        : Math.min(durationMs, Math.floor((frames[track.last].timeMs + frames[track.last + 1].timeMs) / 2))
    const box = track.boxes[Math.floor(track.boxes.length / 2)]
    const candidate = makeMark(box, w, h, startMs, endMs, 'appearing', boxConfidence(box, w, h) * 0.9)
    const overlapsStatic = marks.some(
      (mark) =>
        candidate.startMs <= mark.endMs &&
        candidate.endMs >= mark.startMs &&
        iou(mark, candidate) > 0.25,
    )
    if (!overlapsStatic) marks.push(candidate)
  }

  marks.sort((a, b) => b.confidence - a.confidence)
  return marks.slice(0, MAX_MARKS)
}
