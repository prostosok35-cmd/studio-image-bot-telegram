import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react'
import { formatBytes } from '../ai/spec'
import {
  addHistory,
  HISTORY_LIMIT,
  loadHistory,
  readHistoryFile,
  type HistoryItem,
} from '../history'
import {
  cropOnDisplay,
  cropPixels,
  cropRect,
  excludesMark,
  findCropExcluding,
  formatTime,
  MAX_ZOOM,
  MIN_ZOOM,
  outputSizeExact,
  panDeltaFromDrag,
  parseCustomSize,
  RATIOS,
  ratioFor,
  trimWindow,
  clamp,
  type Size,
} from './math'
import {
  adjustedSize,
  drawFullFrame,
  drawOriented,
  exportPhoto,
  exportVideo,
  neutralAdjust,
  pickVideoMime,
  type Adjust,
  type PhotoFormat,
} from './render'
import { detectPhotoMarks, detectVideoMarks, type Mark, type VideoFrame } from './watermark'
import TrimTimeline from './TrimTimeline'
import { makeZip, uniqueNames } from './zip'
import './kadr.css'

type QueueItem = {
  id: string
  kind: 'video' | 'photo'
  file: File
  name: string
  url: string
  width: number
  height: number
  durationMs: number
  zoom: number
  panX: number
  panY: number
  trimStartMs: number
  trimEndMs: number
  adjust: Adjust
  /** Own output size set by the user; null means "follow the shared template". */
  customSize: Size | null
  marks: Mark[]
  scanned: boolean
  scanBusy: boolean
  thumbs: string[]
  status: 'idle' | 'rendering' | 'done' | 'error'
  progress: number
  outputUrl?: string
  outputName?: string
  outputSize?: number
  outputBlob?: Blob
  exportError?: string
  silent?: boolean
}

const TEMPLATE_KEY = 'noyume-kadr-template'

function loadTemplate(): { sizeText: string } {
  try {
    const saved = JSON.parse(localStorage.getItem(TEMPLATE_KEY) || '{}') as { sizeText?: string }
    if (saved.sizeText && parseCustomSize(saved.sizeText)) return { sizeText: saved.sizeText }
  } catch {
    // ignore broken storage
  }
  return { sizeText: '1080x1080' }
}

function makeId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `kadr-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Releases a throwaway video element without loading an empty URL. */
function releaseVideo(video: HTMLVideoElement) {
  video.pause()
  video.removeAttribute('src')
  video.load()
}

function waitEvent(target: EventTarget, event: string, errorText: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      target.removeEventListener(event, done)
      target.removeEventListener('error', fail)
      resolve()
    }
    const fail = () => {
      target.removeEventListener(event, done)
      target.removeEventListener('error', fail)
      reject(new Error(errorText))
    }
    target.addEventListener(event, done)
    target.addEventListener('error', fail)
  })
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener('seeked', done)
      clearTimeout(timer)
      resolve()
    }
    // A broken seek must not leave the filmstrip or scanner hanging forever.
    const timer = setTimeout(done, 3000)
    video.addEventListener('seeked', done)
    video.currentTime = timeSec
  })
}

/**
 * Real duration in seconds. Screen recordings and WebM files from MediaRecorder
 * often report Infinity until the browser seeks past the end once.
 */
function probedDuration(video: HTMLVideoElement, timeoutMs = 3000): Promise<number> {
  if (Number.isFinite(video.duration) && video.duration > 0) return Promise.resolve(video.duration)
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      video.removeEventListener('durationchange', onUpdate)
      video.removeEventListener('seeked', onSeeked)
      clearTimeout(timer)
      resolve(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0)
    }
    const hasDuration = () => Number.isFinite(video.duration) && video.duration > 0
    const onUpdate = () => {
      if (hasDuration()) finish()
    }
    const onSeeked = () => {
      if (hasDuration()) finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    video.addEventListener('durationchange', onUpdate)
    video.addEventListener('seeked', onSeeked)
    try {
      video.currentTime = 1e101
    } catch {
      finish()
    }
  })
}

async function makeThumbs(url: string, durationMs: number, count = 8): Promise<string[]> {
  const video = document.createElement('video')
  video.src = url
  video.muted = true
  video.preload = 'auto'
  const thumbs: string[] = []
  try {
    await waitEvent(video, 'loadedmetadata', 'thumb fail')
    const duration = Math.max(0.1, durationMs / 1000)
    const canvas = document.createElement('canvas')
    canvas.width = 96
    canvas.height = 54
    const ctx = canvas.getContext('2d')
    if (!ctx) return []
    for (let index = 0; index < count; index += 1) {
      const time = (duration * index) / Math.max(1, count - 1)
      await seekVideo(video, Math.min(time, Math.max(0, duration - 0.02)))
      const scale = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight)
      const dw = video.videoWidth * scale
      const dh = video.videoHeight * scale
      ctx.drawImage(video, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh)
      thumbs.push(canvas.toDataURL('image/jpeg', 0.6))
    }
  } catch {
    // Filmstrip is optional; the trim sliders still work without it.
  }
  releaseVideo(video)
  return thumbs
}

/** Oriented analysis canvas: fit the frame inside maxSide and return luma. */
function analysisLuma(
  source: CanvasImageSource,
  width: number,
  height: number,
  adjust: Adjust,
  maxSide: number,
): { luma: Uint8Array; w: number; h: number } | null {
  const oriented = adjustedSize(width, height, adjust.rotation)
  const scale = Math.min(1, maxSide / Math.max(oriented.width, oriented.height))
  const aw = Math.max(24, Math.round(oriented.width * scale))
  const ah = Math.max(24, Math.round(oriented.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = aw
  canvas.height = ah
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, aw, ah)
  drawOriented(ctx, source, width, height, { ...adjust, brightness: 1, contrast: 1, saturation: 1 }, 0, 0, aw, ah)
  const data = ctx.getImageData(0, 0, aw, ah).data
  const luma = new Uint8Array(aw * ah)
  for (let i = 0; i < aw * ah; i += 1) {
    const p = i * 4
    luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8
  }
  return { luma, w: aw, h: ah }
}

function fileBase(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

function markVisible(mark: Mark, kind: 'video' | 'photo', currentMs: number): boolean {
  if (!mark.enabled) return false
  if (kind === 'photo') return true
  return currentMs >= mark.startMs && currentMs <= mark.endMs
}

type TelegramWebApp = {
  initData?: string
  platform?: string
  downloadFile?: (params: { url: string; file_name: string }, callback: (success: boolean) => void) => void
}
type TelegramWindow = Window & { Telegram?: { WebApp?: TelegramWebApp } }
type ShareNavigator = Navigator & {
  canShare?: (data?: { files?: File[]; title?: string }) => boolean
  share?: (data?: { files?: File[]; title?: string }) => Promise<void>
}

function getTelegramWebApp(): TelegramWebApp | null {
  const w = window as unknown as TelegramWindow
  return w.Telegram?.WebApp ?? null
}

/** Telegram Web (iframe) blocks file sharing; native clients allow it. */
function inTelegramClient(): boolean {
  const webApp = getTelegramWebApp()
  if (!webApp || !webApp.initData) return false
  return webApp.platform !== 'unknown' && webApp.platform !== 'weba'
}

type SaveOutcome = 'shared' | 'downloaded' | 'cancelled' | 'unsupported'

function makeFile(blob: Blob, name: string): File {
  const fallback = name.endsWith('.mp4')
    ? 'video/mp4'
    : name.endsWith('.webm')
      ? 'video/webm'
      : name.endsWith('.zip')
        ? 'application/zip'
        : 'application/octet-stream'
  return new File([blob], name, { type: blob.type || fallback })
}

/** Plain anchor download: works in desktop and mobile browsers. */
function clickDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
  // The browser needs the URL until the download starts.
  setTimeout(() => URL.revokeObjectURL(url), 120_000)
}

/**
 * Starts the native share sheet right inside the tap handler. The browser
 * needs a fresh tap gesture, so nothing may be awaited before this call.
 * Returns null when sharing files is not available at all.
 */
function startShareOnTap(
  files: File[],
): Promise<'shared' | 'cancelled' | 'unsupported'> | null {
  if (!inTelegramClient()) return null
  const nav = navigator as ShareNavigator
  if (typeof nav.share !== 'function' || typeof nav.canShare !== 'function') return null
  try {
    if (!nav.canShare({ files })) return null
  } catch {
    return null
  }
  // The call itself must happen synchronously, before any await.
  return nav.share({ files, title: files[0]?.name }).then(
    () => 'shared' as const,
    (reason: unknown) => {
      if (reason instanceof DOMException && reason.name === 'AbortError') return 'cancelled' as const
      return 'unsupported' as const
    },
  )
}

/**
 * Saves one ready file. Inside native Telegram clients the share sheet is the
 * way to put a blob into the phone's gallery or files; an old client or a
 * regular browser falls back to a normal download link.
 */
function saveSingle(blob: Blob, name: string): Promise<SaveOutcome> {
  const file = makeFile(blob, name)
  const pending = startShareOnTap([file])
  if (pending) {
    return pending.then((result) => {
      if (result === 'unsupported') {
        return tryTelegramDownload(blob, name)
      }
      return result
    })
  }
  return tryTelegramDownload(blob, name)
}

/** Uses Telegram.WebApp.downloadFile when available, otherwise anchor click. */
function tryTelegramDownload(blob: Blob, name: string): Promise<SaveOutcome> {
  const tg = getTelegramWebApp()
  if (tg && typeof tg.downloadFile === 'function') {
    const url = URL.createObjectURL(blob)
    return new Promise<SaveOutcome>((resolve) => {
      tg.downloadFile!({ url, file_name: name }, (success) => {
        URL.revokeObjectURL(url)
        if (success) {
          resolve('downloaded')
        } else {
          clickDownload(blob, name)
          resolve('downloaded')
        }
      })
    })
  }
  clickDownload(blob, name)
  return Promise.resolve('downloaded' as const)
}

/** Thumbnail for a file kept in Kadr history: a video poster or a photo. */
function KadrHistoryThumb({ id, hasFile, video }: { id: string; hasFile?: boolean; video?: boolean }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!hasFile) {
      setUrl('')
      return
    }
    let live = true
    let created = ''
    void readHistoryFile(id)
      .then((blob) => {
        if (!blob || !live) return
        created = URL.createObjectURL(blob)
        setUrl(created)
      })
      .catch(() => undefined)
    return () => {
      live = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [id, hasFile])
  if (!url) return <span className="kadr-tile-blank">{video ? '▶' : '!'}</span>
  return video ? <video src={url} muted playsInline preload="metadata" /> : <img src={url} alt="" />
}

export default function KadrStudio() {
  const initial = useMemo(loadTemplate, [])
  const [sizeText, setSizeText] = useState(initial.sizeText)
  const [items, setItems] = useState<QueueItem[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [currentMs, setCurrentMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [photoFormat] = useState<PhotoFormat>('image/jpeg')
  const [message, setMessage] = useState('')
  // "all" edits the shared format; "one" saves a separate size for the active file.
  const [sizeScope, setSizeScope] = useState<'all' | 'one'>('all')
  const [oneSizeText, setOneSizeText] = useState('')
  const [batchScan, setBatchScan] = useState<{ done: number; total: number } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportDone, setExportDone] = useState(0)
  const [exportTotal, setExportTotal] = useState(0)
  const [zipping, setZipping] = useState(false)
  const [sequence, setSequence] = useState(false)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [kadrHistory, setKadrHistory] = useState<HistoryItem[]>([])
  // Gesture hint on the stage; it disappears after the first drag.
  const [showHint, setShowHint] = useState(true)
  const resultsRef = useRef<HTMLElement>(null)

  const inputRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const photoRef = useRef<HTMLImageElement | null>(null)
  const itemsRef = useRef(items)
  const activeRef = useRef<QueueItem | null>(null)
  const abortRef = useRef(false)
  const pointersRef = useRef(new Map<number, { x: number; y: number }>())
  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null)
  const dragRef = useRef<{ x: number; y: number } | null>(null)
  // Tap on the stage toggles playback, like kadr-crop: only when the finger
  // did not move more than a tap threshold and it was a single finger.
  const tapRef = useRef<{ x: number; y: number } | null>(null)
  const movedRef = useRef(false)
  const lastTimeSync = useRef(0)
  const currentMsRef = useRef(0)
  const exportAbortRef = useRef<AbortController | null>(null)

  // Keep the last valid template while the user is still typing a new size.
  const parsedTemplate = parseCustomSize(sizeText)
  const lastValidTemplate = useRef(parsedTemplate ?? { width: 1080, height: 1080 })
  if (parsedTemplate) lastValidTemplate.current = parsedTemplate
  const template = parsedTemplate ?? lastValidTemplate.current
  const templateRatio = template.width / template.height
  const out = outputSizeExact(template.width, template.height)
  const active = items.find((item) => item.id === activeId) ?? null
  const activeSize = active
    ? outputSizeExact((active.customSize ?? template).width, (active.customSize ?? template).height)
    : out
  itemsRef.current = items
  activeRef.current = active
  currentMsRef.current = currentMs

  async function refreshKadrHistory() {
    try {
      const all = await loadHistory()
      setKadrHistory(all.filter((entry) => entry.tool === 'kadr'))
    } catch {
      // History is optional: exports still work without IndexedDB.
    }
  }

  useEffect(() => {
    void refreshKadrHistory()
  }, [])

  useEffect(() => {
    setShowHint(true)
    // A new file starts with the shared format; its own size is opt-in.
    const item = itemsRef.current.find((entry) => entry.id === activeId)
    const size = item?.customSize ?? lastValidTemplate.current
    setOneSizeText(`${size.width}x${size.height}`)
    setSizeScope('all')
  }, [activeId])

  useEffect(() => {
    try {
      localStorage.setItem(TEMPLATE_KEY, JSON.stringify({ sizeText }))
    } catch {
      // storage may be unavailable; the template still works for this session
    }
  }, [sizeText])

  function updateItem(id: string, patch: Partial<QueueItem>) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }

  function updateActive(patch: Partial<QueueItem>) {
    const id = activeRef.current?.id
    if (!id) return
    // A new crop or color change makes the previous export stale.
    const touched = ['zoom', 'panX', 'panY', 'adjust', 'trimStartMs', 'trimEndMs', 'customSize'].some(
      (key) => key in patch,
    )
    updateItem(id, touched ? { ...patch, status: 'idle', progress: 0 } : patch)
  }

  /** Loads a photo source for the active photo item. */
  const activeUrl = active?.kind === 'photo' ? active.url : null
  const activePhotoKey = active?.id ?? ''
  useEffect(() => {
    if (!activeUrl) {
      photoRef.current = null
      return
    }
    let live = true
    const image = new Image()
    image.onload = () => {
      if (live) photoRef.current = image
    }
    image.src = activeUrl
    return () => {
      live = false
    }
  }, [activeUrl, activePhotoKey])

  // Video metadata: start at the trim start when a new clip is selected.
  const activeVideoUrl = active?.kind === 'video' ? active.url : null
  const activeVideoKey = active?.id ?? ''
  useEffect(() => {
    const video = videoRef.current
    if (!video || !activeVideoUrl) return
    setPlaying(false)
    const onMeta = () => {
      const item = activeRef.current
      if (!item) return
      const startMs = item.trimStartMs > 0 ? item.trimStartMs : 0
      video.currentTime = Math.min(startMs / 1000, Math.max(0, video.duration - 0.05))
      setCurrentMs(startMs)
    }
    video.addEventListener('loadedmetadata', onMeta)
    if (video.readyState >= 1) onMeta()
    return () => video.removeEventListener('loadedmetadata', onMeta)
  }, [activeVideoUrl, activeVideoKey])

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) URL.revokeObjectURL(item.url)
    }
  }, [])

  // Preview loop: one animation frame loop paints the stage from refs, so
  // dragging, zooming and playback stay smooth without React re-renders.
  useEffect(() => {
    let raf = 0
    const loop = () => {
      raf = requestAnimationFrame(loop)
      const item = activeRef.current
      const canvas = canvasRef.current
      const stage = stageRef.current
      if (!item || !canvas || !stage) return
      const oriented = adjustedSize(item.width, item.height, item.adjust.rotation)
      const cssWidth = Math.max(200, Math.min(520, Math.floor(stage.clientWidth || 320)))
      const cssHeight = Math.max(80, Math.round((cssWidth * oriented.height) / oriented.width))
      if (stage.clientWidth && (canvas.width !== cssWidth || canvas.height !== cssHeight)) {
        canvas.width = cssWidth
        canvas.height = cssHeight
      }

      const source = item.kind === 'video' ? videoRef.current : photoRef.current
      if (!source) return

      if (item.kind === 'video') {
        const video = videoRef.current
        if (video && video.readyState >= 2) {
          const endSec = Math.max((item.trimStartMs + 50) / 1000, item.trimEndMs / 1000)
          if (!video.paused && video.currentTime >= endSec) {
            video.currentTime = item.trimStartMs / 1000
          }
          const now = performance.now()
          if (now - lastTimeSync.current > 120) {
            lastTimeSync.current = now
            setCurrentMs(Math.round(video.currentTime * 1000))
            if (video.paused !== !playing) setPlaying(!video.paused)
          }
        } else {
          return
        }
      }

      drawFullFrame(canvas, source, item.width, item.height, item.adjust)
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const rect = cropRect(oriented.width, oriented.height, templateRatio, item.zoom, item.panX, item.panY)
      const frame = cropOnDisplay(rect, canvas.width, canvas.height)

      // Dim everything outside the crop frame.
      ctx.fillStyle = 'rgba(6,7,12,.62)'
      ctx.fillRect(0, 0, canvas.width, frame.y)
      ctx.fillRect(0, frame.y + frame.h, canvas.width, canvas.height - frame.y - frame.h)
      ctx.fillRect(0, frame.y, frame.x, frame.h)
      ctx.fillRect(frame.x + frame.w, frame.y, canvas.width - frame.x - frame.w, frame.h)
      ctx.strokeStyle = '#b3a6ff'
      ctx.lineWidth = 2
      ctx.strokeRect(frame.x + 1, frame.y + 1, frame.w - 2, frame.h - 2)
      ctx.strokeStyle = 'rgba(255,255,255,.85)'
      ctx.lineWidth = 3
      ctx.beginPath()
      const tick = Math.min(16, frame.w / 4, frame.h / 4)
      for (const [cx, cy, sx, sy] of [
        [frame.x, frame.y, 1, 1],
        [frame.x + frame.w, frame.y, -1, 1],
        [frame.x, frame.y + frame.h, 1, -1],
        [frame.x + frame.w, frame.y + frame.h, -1, -1],
      ] as const) {
        ctx.moveTo(cx + sx * tick, cy)
        ctx.lineTo(cx, cy)
        ctx.lineTo(cx, cy + sy * tick)
      }
      ctx.stroke()

      // Marks: numbered frames in source coordinates.
      const time = item.kind === 'video' ? (currentMsRef.current || 0) : 0
      item.marks.forEach((mark, index) => {
        if (!markVisible(mark, item.kind, time)) return
        const mx = mark.left * canvas.width
        const my = mark.top * canvas.height
        const mw = (mark.right - mark.left) * canvas.width
        const mh = (mark.bottom - mark.top) * canvas.height
        ctx.strokeStyle = '#ffad5c'
        ctx.lineWidth = 2
        ctx.strokeRect(mx, my, mw, mh)
        ctx.fillStyle = '#ffad5c'
        const badge = 16
        ctx.fillRect(mx, Math.max(0, my - badge), badge, badge)
        ctx.fillStyle = '#1a1206'
        ctx.font = '700 11px sans-serif'
        ctx.fillText(String(index + 1), mx + (index + 1 > 9 ? 2 : 5), Math.max(11, my - 4))
      })
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
    // templateRatio is read from the closure; the loop restarts when it changes.
  }, [templateRatio, playing])

  async function addFiles(fileList: FileList | null) {
    if (!fileList?.length) return
    setMessage('')
    const files = Array.from(fileList).filter(
      (file) => file.type.startsWith('video/') || file.type.startsWith('image/'),
    )
    if (!files.length) {
      setMessage('Выберите видео или фото.')
      return
    }
    for (const file of files) {
      const url = URL.createObjectURL(file)
      try {
        if (file.type.startsWith('video/')) {
          const probe = document.createElement('video')
          probe.src = url
          probe.muted = true
          probe.preload = 'metadata'
          await waitEvent(probe, 'loadedmetadata', 'Не удалось открыть видео')
          const width = probe.videoWidth
          const height = probe.videoHeight
          const durationMs = Math.round((await probedDuration(probe)) * 1000)
          releaseVideo(probe)
          if (!width || !height || !Number.isFinite(durationMs) || durationMs <= 0) {
            URL.revokeObjectURL(url)
            setMessage(`Файл ${file.name} не открылся как видео.`)
            continue
          }
          const item: QueueItem = {
            id: makeId(),
            kind: 'video',
            file,
            name: file.name,
            url,
            width,
            height,
            durationMs,
            zoom: 1,
            panX: 0,
            panY: 0,
            trimStartMs: 0,
            trimEndMs: durationMs,
            adjust: { ...neutralAdjust },
            customSize: null,
            marks: [],
            scanned: false,
            scanBusy: false,
            thumbs: [],
            status: 'idle',
            progress: 0,
          }
          setItems((current) => [...current, item])
          setActiveId((current) => current ?? item.id)
          void makeThumbs(url, durationMs).then((thumbs) => {
            if (thumbs.length) updateItem(item.id, { thumbs })
          })
        } else {
          const image = new Image()
          image.src = url
          await waitEvent(image, 'load', 'Не удалось открыть изображение').catch(() => undefined)
          if (!image.naturalWidth) {
            URL.revokeObjectURL(url)
            setMessage(`Файл ${file.name} не открылся как изображение.`)
            continue
          }
          const item: QueueItem = {
            id: makeId(),
            kind: 'photo',
            file,
            name: file.name,
            url,
            width: image.naturalWidth,
            height: image.naturalHeight,
            durationMs: 0,
            zoom: 1,
            panX: 0,
            panY: 0,
            trimStartMs: 0,
            trimEndMs: 0,
            adjust: { ...neutralAdjust },
            customSize: null,
            marks: [],
            scanned: false,
            scanBusy: false,
            thumbs: [],
            status: 'idle',
            progress: 0,
          }
          setItems((current) => [...current, item])
          setActiveId((current) => current ?? item.id)
        }
      } catch (reason) {
        URL.revokeObjectURL(url)
        setMessage(reason instanceof Error ? reason.message : 'Не удалось открыть файл')
      }
    }
  }

  function removeItem(id: string) {
    const item = itemsRef.current.find((entry) => entry.id === id)
    if (item) {
      URL.revokeObjectURL(item.url)
      if (item.outputUrl) URL.revokeObjectURL(item.outputUrl)
    }
    setItems((current) => {
      const next = current.filter((entry) => entry.id !== id)
      setActiveId((currentId) => (currentId === id ? (next[0]?.id ?? null) : currentId))
      return next
    })
  }

  function applyRatio(label: string) {
    const ratio = ratioFor(label).value
    if (sizeScope === 'one' && items.length > 1 && activeRef.current) {
      const base = activeRef.current.customSize ?? template
      const width = clamp(Math.round(base.width / 2) * 2, 144, 3840)
      const height = clamp(Math.round(width / ratio / 2) * 2, 144, 3840)
      updateActive({ customSize: { width, height } })
      setOneSizeText(`${width}x${height}`)
      return
    }
    const width = clamp(Math.round(template.width / 2) * 2, 144, 3840)
    const height = clamp(Math.round(width / ratio / 2) * 2, 144, 3840)
    setSizeText(`${width}x${height}`)
  }

  /** Typing a size for one file keeps the last valid value while text is broken. */
  function setOneSize(text: string) {
    setOneSizeText(text)
    const parsed = parseCustomSize(text)
    if (parsed) updateActive({ customSize: parsed })
  }

  /** Output size for one queue item: its own size or the shared template. */
  function sizeFor(item: QueueItem): Size {
    const base = item.customSize ?? template
    return outputSizeExact(base.width, base.height)
  }

  function resetCrop() {
    updateActive({ zoom: 1, panX: 0, panY: 0 })
  }

  function cropToAll() {
    const item = activeRef.current
    if (!item) return
    const { zoom, panX, panY } = item
    setItems((current) =>
      current.map((entry) => ({
        ...entry,
        zoom,
        panX,
        panY,
        status: entry.status === 'done' ? 'idle' : entry.status,
      })),
    )
  }

  function setZoom(next: number) {
    updateActive({ zoom: clamp(next, MIN_ZOOM, MAX_ZOOM) })
  }

  function patchAdjust(patch: Partial<Adjust>) {
    const item = activeRef.current
    if (!item) return
    const next = { ...item.adjust, ...patch }
    const rotationChanged = patch.rotation !== undefined && patch.rotation !== item.adjust.rotation
    const flipChanged =
      (patch.flipH !== undefined && patch.flipH !== item.adjust.flipH) ||
      (patch.flipV !== undefined && patch.flipV !== item.adjust.flipV)
    if (rotationChanged || flipChanged) {
      // Marks are stored in the oriented frame, so a turn or a mirror invalidates them.
      updateActive({ adjust: next, marks: [], scanned: false })
    } else {
      updateActive({ adjust: next })
    }
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // A synthetic or already-ended pointer cannot be captured; gestures still work.
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointersRef.current.size === 1) {
      setShowHint(false)
      tapRef.current = { x: event.clientX, y: event.clientY }
      movedRef.current = false
    }
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()]
      pinchRef.current = { distance: Math.hypot(a.x - b.x, a.y - b.y), zoom: activeRef.current?.zoom ?? 1 }
      dragRef.current = null
    } else if (pointersRef.current.size === 1) {
      dragRef.current = { x: event.clientX, y: event.clientY }
    }
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    const item = activeRef.current
    const canvas = canvasRef.current
    if (!item || !canvas || !pointersRef.current.has(event.pointerId)) return
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })

    if (tapRef.current && Math.hypot(event.clientX - tapRef.current.x, event.clientY - tapRef.current.y) > 7) {
      movedRef.current = true
    }

    if (pointersRef.current.size === 2 && pinchRef.current) {
      const [a, b] = [...pointersRef.current.values()]
      const distance = Math.hypot(a.x - b.x, a.y - b.y)
      if (pinchRef.current.distance > 0) {
        const next = (pinchRef.current.zoom * distance) / pinchRef.current.distance
        updateActive({ zoom: clamp(next, MIN_ZOOM, MAX_ZOOM) })
      }
      return
    }

    if (dragRef.current) {
      const dx = event.clientX - dragRef.current.x
      const dy = event.clientY - dragRef.current.y
      dragRef.current = { x: event.clientX, y: event.clientY }
      const oriented = adjustedSize(item.width, item.height, item.adjust.rotation)
      const rect = cropRect(oriented.width, oriented.height, templateRatio, item.zoom, item.panX, item.panY)
      const px = cropPixels(rect, oriented.width, oriented.height)
      const delta = panDeltaFromDrag(
        dx,
        dy,
        canvas.clientWidth,
        canvas.clientHeight,
        oriented.width,
        oriented.height,
        px.w,
        px.h,
      )
      updateActive({
        panX: clamp(item.panX + delta.panX, -1, 1),
        panY: clamp(item.panY + delta.panY, -1, 1),
      })
    }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    pointersRef.current.delete(event.pointerId)
    if (pointersRef.current.size < 2) pinchRef.current = null
    if (pointersRef.current.size === 0) {
      dragRef.current = null
      // A clean single-finger tap plays or pauses, like kadr-crop.
      if (tapRef.current && !movedRef.current && activeRef.current?.kind === 'video') togglePlay()
      tapRef.current = null
    }
  }

  function onWheel(event: ReactWheelEvent<HTMLCanvasElement>) {
    const item = activeRef.current
    if (!item) return
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08
    updateActive({ zoom: clamp(item.zoom * factor, MIN_ZOOM, MAX_ZOOM) })
  }

  function togglePlay() {
    const video = videoRef.current
    const item = activeRef.current
    if (!video || !item || item.kind !== 'video') return
    if (video.paused) {
      const startSec = item.trimStartMs / 1000
      const endSec = item.trimEndMs / 1000
      if (video.currentTime < startSec || video.currentTime >= endSec - 0.03) {
        video.currentTime = startSec
      }
      void video.play()
      setPlaying(true)
    } else {
      video.pause()
      setPlaying(false)
    }
  }

  function seekTo(ms: number, play = false) {
    const video = videoRef.current
    const item = activeRef.current
    if (!video || !item || item.kind !== 'video') return
    const clamped = clamp(ms, 0, item.durationMs)
    video.currentTime = clamped / 1000
    setCurrentMs(clamped)
    if (play) {
      void video.play()
      setPlaying(true)
    } else {
      video.pause()
      setPlaying(false)
    }
  }

  /** Scans one queue item and returns how many candidate marks it found. */
  async function scanItem(id: string): Promise<number> {
    const item = itemsRef.current.find((entry) => entry.id === id)
    if (!item || item.scanBusy) return 0
    updateItem(id, { scanBusy: true })
    try {
      let marks: Mark[] = []
      if (item.kind === 'photo') {
        const image = new Image()
        image.src = item.url
        await waitEvent(image, 'load', 'Фото не открылось для сканирования')
        const analysis = analysisLuma(image, item.width, item.height, item.adjust, 320)
        if (analysis) marks = detectPhotoMarks(analysis.luma, analysis.w, analysis.h)
      } else {
        const video = document.createElement('video')
        video.src = item.url
        video.muted = true
        video.preload = 'auto'
        await waitEvent(video, 'loadedmetadata', 'Видео не открылось для сканирования')
        const fullMs = Math.min(item.durationMs, Math.round(video.duration * 1000))
        // Scan the chosen segment, not the whole clip: the user only exports it.
        let [scanStart, scanEnd] = trimWindow(item.trimStartMs, item.trimEndMs, fullMs)
        if (scanEnd - scanStart < 1000) {
          scanStart = 0
          scanEnd = fullMs
        }
        const scanLen = Math.max(1, scanEnd - scanStart)
        // More samples on long clips, capped so the scan stays quick on a phone.
        const count = clamp(Math.round(scanLen / 1500), 8, 12)
        const frames: VideoFrame[] = []
        let analysisDims: { w: number; h: number } | null = null
        for (let index = 0; index < count; index += 1) {
          const timeMs = Math.round(scanStart + (scanLen * (index + 0.5)) / count)
          await seekVideo(video, Math.min(timeMs, Math.max(0, fullMs - 20)) / 1000)
          const analysis = analysisLuma(video, item.width, item.height, item.adjust, 180)
          if (!analysis) continue
          analysisDims = { w: analysis.w, h: analysis.h }
          frames.push({ luma: analysis.luma, timeMs })
        }
        releaseVideo(video)
        if (analysisDims)
          marks = detectVideoMarks(frames, analysisDims.w, analysisDims.h, scanEnd)
      }
      updateItem(id, { marks, scanned: true, scanBusy: false })
      return marks.length
    } catch (reason) {
      updateItem(id, { scanBusy: false })
      throw reason
    }
  }

  async function scanActive() {
    const item = activeRef.current
    if (!item || item.scanBusy) return
    setMessage('')
    try {
      const count = await scanItem(item.id)
      setMessage(
        count
          ? `Найдено знаков: ${count}. Это подсказка — проверьте рамки глазами.`
          : 'Знаки не найдены. Если знак есть, попробуйте другой отрезок или кадр крупнее.',
      )
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Сканер не смог обработать файл')
    }
  }

  /** Batch scan: every file in the queue, one after another. */
  async function scanAll() {
    if (batchScan) return
    const queue = itemsRef.current
    if (!queue.length) return
    setMessage('')
    setBatchScan({ done: 0, total: queue.length })
    let withMarks = 0
    for (let index = 0; index < queue.length; index += 1) {
      try {
        if ((await scanItem(queue[index].id)) > 0) withMarks += 1
      } catch {
        // One broken file must not stop the batch scan.
      }
      setBatchScan({ done: index + 1, total: queue.length })
    }
    setBatchScan(null)
    setMessage(
      withMarks
        ? `Проверено файлов: ${queue.length}. Со знаками: ${withMarks}. Откройте файл, чтобы увидеть рамки на ленте и в кадре.`
        : `Проверено файлов: ${queue.length}. Знаки не найдены.`,
    )
  }

  function dismissMark(markId: string) {
    const item = activeRef.current
    if (!item) return
    updateItem(item.id, { marks: item.marks.filter((mark) => mark.id !== markId) })
  }

  function cropAwayFromMarks() {
    const item = activeRef.current
    if (!item) return
    if (!item.marks.some((mark) => mark.enabled)) {
      setMessage('Сначала найдите знаки.')
      return
    }
    const oriented = adjustedSize(item.width, item.height, item.adjust.rotation)
    const result = findCropExcluding(oriented.width, oriented.height, templateRatio, item.marks)
    if (!result) {
      setMessage('Не получилось уйти от всех знаков: попробуйте другую пропорцию или шаблон.')
      return
    }
    updateItem(item.id, { zoom: result.zoom, panX: result.panX, panY: result.panY })
    setMessage('Кадр подобран в обход знаков.')
  }

  /** Keeps every finished export in IndexedDB so it can be saved later. */
  async function saveToHistory(
    source: QueueItem,
    blob: Blob,
    name: string,
    size: Size,
    format: string,
    durationMs?: number,
  ) {
    try {
      const record: HistoryItem = {
        id: makeId(),
        name,
        date: new Date().toISOString(),
        sourceWidth: source.width,
        sourceHeight: source.height,
        resultWidth: size.width,
        resultHeight: size.height,
        scale: 1,
        format,
        engine: 'kadr',
        tool: 'kadr',
        mediaKind: durationMs === undefined ? 'photo' : 'video',
        durationMs,
      }
      await addHistory(record, blob)
    } catch {
      // Full device storage must not break the export itself.
    }
  }

  async function exportAll() {
    const queue = itemsRef.current
    if (!queue.length || exporting) return
    const mime = pickVideoMime()
    abortRef.current = false
    exportAbortRef.current = new AbortController()
    // Stop the preview so it does not play sound over the hidden export pass.
    videoRef.current?.pause()
    setPlaying(false)
    setExporting(true)
    setExportDone(0)
    setExportTotal(queue.length)
    setMessage('')
    let done = 0
    for (const item of queue) {
      if (abortRef.current) break
      updateItem(item.id, { status: 'rendering', progress: 0, exportError: undefined })
      try {
        const oriented = adjustedSize(item.width, item.height, item.adjust.rotation)
        const rect = cropRect(oriented.width, oriented.height, templateRatio, item.zoom, item.panX, item.panY)
        const crop = cropPixels(rect, oriented.width, oriented.height)
        // Each file can have its own output size; the shared template is the default.
        const size = sizeFor(item)
        if (item.kind === 'photo') {
          const image = new Image()
          image.src = item.url
          await waitEvent(image, 'load', 'Фото не открылось для экспорта')
          const blob = await exportPhoto({
            source: image,
            sourceWidth: item.width,
            sourceHeight: item.height,
            crop,
            adjust: item.adjust,
            outW: size.width,
            outH: size.height,
            format: photoFormat,
            quality: 0.92,
          })
          const old = itemsRef.current.find((entry) => entry.id === item.id)?.outputUrl
          if (old) URL.revokeObjectURL(old)
          const outputName = `${fileBase(item.name)}-${size.width}x${size.height}.jpg`
          updateItem(item.id, {
            status: 'done',
            progress: 1,
            outputUrl: URL.createObjectURL(blob),
            outputName,
            outputSize: blob.size,
            outputBlob: blob,
          })
          await saveToHistory(item, blob, outputName, size, 'jpg')
        } else {
          if (!mime) throw new Error('Браузер не умеет записывать видео (MediaRecorder недоступен).')
          const [startMs, endMs] = trimWindow(item.trimStartMs, item.trimEndMs, item.durationMs)
          if (endMs <= startMs) throw new Error('Отрезок пустой: сдвиньте начало или конец.')
          const result = await exportVideo({
            blob: item.file,
            trimStartMs: startMs,
            trimEndMs: endMs,
            crop,
            adjust: item.adjust,
            outW: size.width,
            outH: size.height,
            onProgress: (() => {
              let lastAt = 0
              return (share: number) => {
                const now = performance.now()
                if (share < 1 && now - lastAt < 200) return
                lastAt = now
                updateItem(item.id, { progress: share })
              }
            })(),
            signal: exportAbortRef.current.signal,
          })
          const old = itemsRef.current.find((entry) => entry.id === item.id)?.outputUrl
          if (old) URL.revokeObjectURL(old)
          const outputName = `${fileBase(item.name)}-${size.width}x${size.height}.${result.extension}`
          updateItem(item.id, {
            status: 'done',
            progress: 1,
            outputUrl: URL.createObjectURL(result.blob),
            outputName,
            outputSize: result.blob.size,
            outputBlob: result.blob,
            silent: result.silent,
          })
          await saveToHistory(item, result.blob, outputName, size, result.extension, endMs - startMs)
        }
        done += 1
        setExportDone(done)
      } catch (reason) {
        if (abortRef.current) {
          updateItem(item.id, { status: 'idle', progress: 0 })
          break
        }
        updateItem(item.id, {
          status: 'error',
          progress: 0,
          exportError: reason instanceof Error ? reason.message : 'Ошибка экспорта',
        })
      }
    }
    setExporting(false)
    void refreshKadrHistory()
    if (abortRef.current) setMessage('Экспорт остановлен. Готовые файлы остались ниже.')
    else if (done > 0)
      setMessage(
        `Готово файлов: ${done}. Они сохранены в истории ниже — скачать можно по одному, по очереди или архивом.`,
      )
    else setMessage('')
    if (!abortRef.current)
      setTimeout(
        () => resultsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
        150,
      )
  }

  /** Saves every finished file: one archive for many files, a direct file for one. */
  async function downloadFinished() {
    const ready = itemsRef.current.filter((item) => item.status === 'done' && item.outputBlob)
    if (!ready.length || zipping) return
    setZipping(true)
    setMessage('')
    try {
      if (ready.length === 1) {
        const only = ready[0]
        const name = only.outputName ?? only.name
        const result = await saveSingle(only.outputBlob!, name)
        setMessage(
          result === 'cancelled'
            ? 'Сохранение отменено.'
            : result === 'shared'
              ? 'Файл передан в меню сохранения.'
              : `Скачивание началось: ${name}`,
        )
        return
      }
      const names = uniqueNames(ready.map((item) => item.outputName ?? item.name))
      const files: { name: string; data: Uint8Array }[] = []
      for (let index = 0; index < ready.length; index += 1) {
        const blob = ready[index].outputBlob!
        files.push({ name: names[index], data: new Uint8Array(await blob.arrayBuffer()) })
      }
      const zipBlob = makeZip(files)
      const result = await saveSingle(
        zipBlob,
        `kadr-${ready.length}-${pluralFiles(ready.length)}.zip`,
      )
      setMessage(
        result === 'cancelled'
          ? 'Сохранение отменено.'
          : result === 'shared'
            ? `Архив с файлами: ${ready.length}. Передан в меню сохранения.`
            : `Архив с файлами: ${ready.length}. Скачивание началось.`,
      )
    } catch (reason) {
      setMessage(
        reason instanceof Error ? `Не удалось собрать архив: ${reason.message}` : 'Не удалось собрать архив',
      )
    } finally {
      setZipping(false)
    }
  }

  /** One button, many files: saves them one after another with a short pause. */
  async function downloadSequential() {
    const ready = itemsRef.current.filter((item) => item.status === 'done' && item.outputBlob)
    if (!ready.length || sequence) return
    setSequence(true)
    setMessage('')
    let saved = 0
    try {
      for (const item of ready) {
        const name = item.outputName ?? item.name
        setMessage(`Сохраняем ${saved + 1} из ${ready.length}: ${name}`)
        const result = await saveSingle(item.outputBlob!, name)
        if (result !== 'cancelled') saved += 1
        if (ready.length > 1) await new Promise((resolve) => setTimeout(resolve, 650))
      }
      setMessage(
        saved
          ? `Сохранено по очереди: ${saved} из ${ready.length}. Если браузер спросил разрешение на загрузки — нажмите «Разрешить».`
          : 'Сохранение отменено.',
      )
    } catch (reason) {
      setMessage(
        reason instanceof Error
          ? `Не удалось сохранить файлы: ${reason.message}`
          : 'Не удалось сохранить файлы',
      )
    } finally {
      setSequence(false)
    }
  }

  async function downloadOne(item: QueueItem) {
    if (!item.outputBlob || savingId) return
    const name = item.outputName ?? item.name
    setSavingId(item.id)
    setMessage('')
    try {
      const result = await saveSingle(item.outputBlob, name)
      setMessage(
        result === 'cancelled'
          ? 'Сохранение отменено.'
          : result === 'shared'
            ? 'Файл передан в меню сохранения.'
            : `Скачивание началось: ${name}`,
      )
    } catch (reason) {
      setMessage(
        reason instanceof Error ? `Не удалось скачать файл: ${reason.message}` : 'Не удалось скачать файл',
      )
    } finally {
      setSavingId(null)
    }
  }

  async function downloadHistoryItem(entry: HistoryItem) {
    if (savingId) return
    setSavingId(entry.id)
    setMessage('')
    try {
      const blob = await readHistoryFile(entry.id)
      if (!blob) {
        setMessage('Файл не сохранился в памяти устройства. Экспортируйте его заново.')
        return
      }
      const result = await saveSingle(blob, entry.name)
      setMessage(
        result === 'cancelled'
          ? 'Сохранение отменено.'
          : result === 'shared'
            ? 'Файл передан в меню сохранения.'
            : `Скачивание началось: ${entry.name}`,
      )
    } catch (reason) {
      setMessage(
        reason instanceof Error ? `Не удалось скачать файл: ${reason.message}` : 'Не удалось скачать файл',
      )
    } finally {
      setSavingId(null)
    }
  }

  function cancelExport() {
    abortRef.current = true
    exportAbortRef.current?.abort()
    videoRef.current?.pause()
    setPlaying(false)
  }

  const orientedActive = active ? adjustedSize(active.width, active.height, active.adjust.rotation) : null
  const ratioActive = active
    ? cropRect(orientedActive!.width, orientedActive!.height, templateRatio, active.zoom, active.panX, active.panY)
    : null
  const marksInFrame = active && ratioActive
    ? active.marks.filter((mark) => mark.enabled && !excludesMark(ratioActive, mark))
    : []
  function pluralFiles(count: number): string {
    const last = count % 10
    const tens = count % 100
    if (last === 1 && tens !== 11) return 'файл'
    if (last >= 2 && last <= 4 && (tens < 10 || tens >= 20)) return 'файла'
    return 'файлов'
  }

  const finished = items.filter((item) => item.status === 'done' || item.status === 'error')
  const readyCount = finished.filter((item) => item.status === 'done' && item.outputUrl).length
  const scopeOne = items.length > 1 && sizeScope === 'one'
  const shownSize = scopeOne && active ? activeSize : out

  return (
    <div className="kadr">
      <input
        ref={inputRef}
        className="visually-hidden"
        type="file"
        accept="video/*,image/*"
        multiple
        onChange={(event) => {
          void addFiles(event.target.files)
          event.target.value = ''
        }}
      />

      <section className="card kadr-top">
        {items.length === 0 ? (
          <button className="kadr-add" type="button" onClick={() => inputRef.current?.click()}>
            <span className="kadr-add-ico">＋</span>
            <b>Добавить видео или фото</b>
            <small>Можно сразу несколько · файлы не уходят с устройства</small>
          </button>
        ) : (
          <div className="kadr-strip" role="list">
            {items.map((item, index) => (
              <div
                key={item.id}
                className={`kadr-tile ${item.id === activeId ? 'is-active' : ''}`}
                role="listitem"
              >
                <button
                  className="kadr-tile-pick"
                  type="button"
                  onClick={() => setActiveId(item.id)}
                >
                  <span className="kadr-tile-thumb">
                    {item.kind === 'photo' ? (
                      <img src={item.url} alt="" />
                    ) : item.thumbs[0] ? (
                      <img src={item.thumbs[0]} alt="" />
                    ) : (
                      <span className="kadr-tile-blank">▶</span>
                    )}
                    <span className="kadr-tile-num">{index + 1}</span>
                    {item.scanBusy && <span className="kadr-tile-warn is-scan">…</span>}
                    {!item.scanBusy && item.scanned && item.marks.some((mark) => mark.enabled) && (
                      <span className="kadr-tile-warn" title="Найдены водяные знаки">
                        {item.marks.filter((mark) => mark.enabled).length}
                      </span>
                    )}
                    {item.status === 'rendering' && (
                      <span
                        className="kadr-tile-progress"
                        style={{ width: `${Math.round(item.progress * 100)}%` }}
                      />
                    )}
                    {item.status === 'done' && <span className="kadr-tile-badge is-ok">✓</span>}
                    {item.status === 'error' && <span className="kadr-tile-badge is-err">!</span>}
                  </span>
                  <span className="kadr-tile-name">{item.name}</span>
                  <span className="kadr-tile-meta">
                    {item.kind === 'video'
                      ? `Видео · ${formatTime(item.durationMs)}`
                      : `Фото · ${item.width}×${item.height}`}
                    {item.customSize ? ' · свой размер' : ''}
                  </span>
                </button>
                <button
                  className="kadr-tile-x"
                  type="button"
                  aria-label={`Убрать ${item.name}`}
                  onClick={() => removeItem(item.id)}
                >
                  ✕
                </button>
              </div>
            ))}
            <button
              className="kadr-tile kadr-tile-add"
              type="button"
              onClick={() => inputRef.current?.click()}
            >
              <span className="kadr-add-ico">＋</span>
              <small>Добавить</small>
            </button>
          </div>
        )}

        {active && orientedActive && ratioActive && (
          <div className="kadr-format">
            {items.length > 1 && (
              <div className="kadr-scope" role="group" aria-label="К каким файлам применить размер">
                <button
                  type="button"
                  className={sizeScope === 'all' ? 'is-on' : ''}
                  onClick={() => setSizeScope('all')}
                >
                  Все файлы
                </button>
                <button
                  type="button"
                  className={sizeScope === 'one' ? 'is-on' : ''}
                  onClick={() => {
                    const base = active.customSize ?? template
                    setOneSizeText(`${base.width}x${base.height}`)
                    setSizeScope('one')
                  }}
                >
                  Только этот
                </button>
              </div>
            )}
            <div className="kadr-format-head">
              <span className="kadr-label">
                {scopeOne
                  ? 'Размер этого файла'
                  : items.length > 1
                    ? 'Формат для всех файлов'
                    : 'Размер файла'}
              </span>
              <b>
                {shownSize.width} × {shownSize.height} px
              </b>
            </div>
            <div className="kadr-ratios">
              {RATIOS.map((ratio) => (
                <button
                  key={ratio.label}
                  type="button"
                  className={`kadr-ratio ${Math.abs(shownSize.width / shownSize.height - ratio.value) < 0.01 ? 'is-on' : ''}`}
                  onClick={() => applyRatio(ratio.label)}
                >
                  {ratio.label}
                </button>
              ))}
            </div>
            <details className="kadr-fold kadr-fold-plain">
              <summary>
                <span>Свой размер</span>
                <small>
                  {shownSize.width} × {shownSize.height}
                </small>
              </summary>
              <div className="kadr-fold-body">
                <div className="inline-field">
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="1080x1080"
                    value={scopeOne ? oneSizeText : sizeText}
                    onChange={(event) => {
                      if (scopeOne) setOneSize(event.target.value)
                      else setSizeText(event.target.value)
                    }}
                  />
                  <span>px · от 144 до 3840</span>
                </div>
                {!(scopeOne ? parseCustomSize(oneSizeText) : parseCustomSize(sizeText)) && (
                  <p className="button-hint kadr-left">
                    Формат «1080x1080» — показываем последний верный размер.
                  </p>
                )}
                {scopeOne && active.customSize && (
                  <button
                    className="kadr-link"
                    type="button"
                    onClick={() => {
                      updateActive({ customSize: null })
                      setSizeScope('all')
                    }}
                  >
                    Вернуть общий размер
                  </button>
                )}
              </div>
            </details>
            {scopeOne && (
              <p className="kadr-note kadr-note-tight">
                Этот файл выйдет в своём размере, остальные — в общем.
              </p>
            )}
            {!scopeOne && active.customSize && items.length > 1 && (
              <p className="kadr-note kadr-note-tight">
                У файла «{active.name}» свой размер — общий его не меняет.{' '}
                <button
                  className="kadr-link"
                  type="button"
                  onClick={() => updateActive({ customSize: null })}
                >
                  Вернуть общий
                </button>
              </p>
            )}
          </div>
        )}

        {message && <p className="hint-banner kadr-message">{message}</p>}
      </section>

      {active && orientedActive && ratioActive && (
        <section className="card kadr-preview">
          <div className="card-head">
            <div className="kadr-preview-title">
              <span className="kadr-label">Превью</span>
              <h2 className="card-title">{active.name}</h2>
            </div>
            {items.length > 1 && (
              <button className="kadr-mini-btn" type="button" onClick={cropToAll}>
                Ко всем
              </button>
            )}
          </div>
          <div className="kadr-stage" ref={stageRef}>
            <canvas
              ref={canvasRef}
              className="kadr-canvas"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onWheel={onWheel}
            />
            {showHint && <span className="kadr-stage-hint">Двигайте · щипок — масштаб</span>}
          </div>
          <video
            ref={videoRef}
            src={activeVideoUrl ?? undefined}
            className="visually-hidden"
            playsInline
            preload="auto"
          />

          <div className="kadr-transport">
            {active.kind === 'video' && (
              <button
                className="kadr-play"
                type="button"
                onClick={togglePlay}
                aria-label={playing ? 'Пауза' : 'Играть'}
              >
                {playing ? '❚❚' : '▶'}
              </button>
            )}
            <div className="kadr-zoom">
              <button
                className="kadr-round"
                type="button"
                onClick={() => setZoom(active.zoom / 1.2)}
                aria-label="Уменьшить кадр"
              >
                −
              </button>
              <span>{active.zoom.toFixed(2)}×</span>
              <button
                className="kadr-round"
                type="button"
                onClick={() => setZoom(active.zoom * 1.2)}
                aria-label="Увеличить кадр"
              >
                ＋
              </button>
            </div>
            <button className="kadr-reset" type="button" onClick={resetCrop}>
              Сбросить
            </button>
          </div>

          {active.kind === 'video' && (
            <TrimTimeline
              durationMs={active.durationMs}
              startMs={active.trimStartMs}
              endMs={active.trimEndMs || active.durationMs}
              thumbs={active.thumbs}
              currentMs={currentMs}
              marks={active.marks}
              playing={playing}
              onScrubStart={() => {
                videoRef.current?.pause()
                setPlaying(false)
              }}
              onChange={(start, end) =>
                updateActive({ trimStartMs: start, trimEndMs: end })
              }
              onCommit={(start) => seekTo(start)}
              onSeek={(ms) => {
                const video = videoRef.current
                if (video) video.currentTime = ms / 1000
                setCurrentMs(ms)
              }}
              onSeekEnd={(ms) => {
                const item = activeRef.current
                const [wStart, wEnd] = item
                  ? trimWindow(item.trimStartMs, item.trimEndMs, item.durationMs)
                  : [0, Infinity]
                // Like kadr-crop: outside the window the playhead returns to its start.
                const target = ms >= wEnd || ms < wStart ? wStart : ms
                seekTo(target, playing)
              }}
            />
          )}

          <details className="kadr-fold">
            <summary>
              <span>Поворот и цвет</span>
              <small>90° · отражение · яркость</small>
            </summary>
            <div className="kadr-fold-body">
              <div className="kadr-tools">
                <button
                  className="kadr-tool"
                  type="button"
                  onClick={() =>
                    patchAdjust({
                      rotation: (((active.adjust.rotation + 90) % 360) as Adjust['rotation']),
                    })
                  }
                >
                  ↻ 90°
                </button>
                <button
                  className={`kadr-tool ${active.adjust.flipH ? 'is-on' : ''}`}
                  type="button"
                  onClick={() => patchAdjust({ flipH: !active.adjust.flipH })}
                >
                  ⇄ Отразить
                </button>
                <button
                  className={`kadr-tool ${active.adjust.flipV ? 'is-on' : ''}`}
                  type="button"
                  onClick={() => patchAdjust({ flipV: !active.adjust.flipV })}
                >
                  ⇅ Отразить
                </button>
                <button
                  className="kadr-tool"
                  type="button"
                  onClick={() =>
                    updateActive({
                      adjust: { ...active.adjust, brightness: 1, contrast: 1, saturation: 1 },
                    })
                  }
                >
                  Цвет по умолчанию
                </button>
              </div>
              {(
                [
                  ['Яркость', 'brightness', 0.5, 1.6],
                  ['Контраст', 'contrast', 0.5, 1.6],
                  ['Насыщенность', 'saturation', 0, 2],
                ] as const
              ).map(([label, key, min, max]) => (
                <label className="kadr-slider" key={key}>
                  <span>
                    {label}
                    <small>{active.adjust[key].toFixed(2)}</small>
                  </span>
                  <input
                    type="range"
                    min={min}
                    max={max}
                    step={0.01}
                    value={active.adjust[key]}
                    onChange={(event) =>
                      patchAdjust({ [key]: Number(event.target.value) } as Partial<Adjust>)
                    }
                  />
                </label>
              ))}
            </div>
          </details>

          <details className="kadr-fold">
            <summary>
              <span>Водяные знаки</span>
              <small className={marksInFrame.length ? 'kadr-warn' : ''}>
                {active.scanBusy
                  ? 'Сканируем…'
                  : batchScan
                    ? `Проверяем ${batchScan.done}/${batchScan.total}`
                    : active.scanned
                      ? marksInFrame.length
                        ? `В кадре: ${marksInFrame.length}`
                        : 'Чисто'
                      : 'Проверить'}
              </small>
            </summary>
            <div className="kadr-fold-body">
              <p className="kadr-note">
                Сканер ищет логотипы и плашки в любой точке кадра. Оранжевые рамки видны на превью и на ленте кадров.
              </p>
              <div className="kadr-tools">
                <button
                  className="button button-ghost small"
                  type="button"
                  disabled={active.scanBusy || !!batchScan}
                  onClick={() => void scanActive()}
                >
                  {active.scanBusy ? 'Сканируем…' : active.scanned ? 'Найти заново' : 'Найти знаки'}
                </button>
                {items.length > 1 && (
                  <button
                    className="button button-ghost small"
                    type="button"
                    disabled={!!batchScan || active.scanBusy}
                    onClick={() => void scanAll()}
                  >
                    {batchScan
                      ? `Проверяем ${batchScan.done} из ${batchScan.total}…`
                      : `Проверить все (${items.length})`}
                  </button>
                )}
                <button
                  className="button button-ghost small"
                  type="button"
                  disabled={!active.marks.length}
                  onClick={cropAwayFromMarks}
                >
                  Кадр без знаков
                </button>
              </div>
              {active.marks.length > 0 && (
                <div className="kadr-marks">
                  {active.marks.map((mark, index) => {
                    const inside = !excludesMark(ratioActive, mark)
                    const visible = markVisible(mark, active.kind, currentMs)
                    return (
                      <div className="kadr-mark" key={mark.id}>
                        <button
                          className="kadr-mark-main"
                          type="button"
                          onClick={() => {
                            if (active.kind === 'video') seekTo(mark.startMs)
                          }}
                        >
                          <b>{index + 1}</b>
                          <span>
                            {active.kind === 'video'
                              ? `${mark.kind === 'static' ? 'Знак' : 'Плашка'} · ${formatTime(mark.startMs)} — ${formatTime(mark.endMs)}`
                              : 'Знак на фото'}
                            <small className={inside ? 'kadr-mark-in' : 'kadr-mark-out'}>
                              {inside ? 'в кадре' : 'вне кадра'}
                              {active.kind === 'video' && !visible ? ' · не виден сейчас' : ''}
                            </small>
                          </span>
                        </button>
                        <button
                          className="button button-ghost small"
                          type="button"
                          onClick={() => dismissMark(mark.id)}
                        >
                          Не знак
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </details>
        </section>
      )}

      {(exporting || finished.length > 0) && (
        <section className="card" ref={resultsRef}>
          <div className="card-head">
            <div>
              <span className="kadr-label">Результат</span>
              <h2 className="card-title">Готовые файлы</h2>
            </div>
            <span className="kadr-label">
              {finished.length} из {items.length}
            </span>
          </div>
          {exporting && (
            <div className="kadr-export-row">
              <div
                className="progress"
                role="img"
                aria-label={`Экспорт ${exportDone} из ${exportTotal}`}
              >
                <span
                  style={{ width: `${exportTotal ? (exportDone / exportTotal) * 100 : 0}%` }}
                />
              </div>
              <small>
                Экспорт {exportDone} из {exportTotal} · не закрывайте приложение
              </small>
            </div>
          )}
          {readyCount > 0 && (
            <div className="kadr-dl-row">
              <button
                className="button button-primary kadr-dl-all"
                type="button"
                disabled={zipping || sequence}
                onClick={() => void downloadFinished()}
              >
                {zipping
                  ? 'Собираем архив…'
                  : readyCount === 1
                    ? 'Скачать готовый файл'
                    : `Скачать архивом (${readyCount})`}
              </button>
              {readyCount > 1 && (
                <button
                  className="button button-ghost kadr-dl-all"
                  type="button"
                  disabled={sequence || zipping}
                  onClick={() => void downloadSequential()}
                >
                  {sequence ? 'Сохраняем по очереди…' : `Скачать по очереди (${readyCount})`}
                </button>
              )}
            </div>
          )}
          {finished.length > 0 && (
            <div className="kadr-results">
              {finished.map((item) => (
                <div className="kadr-result" key={item.id}>
                  <span className="kadr-result-thumb">
                    {item.status === 'done' && item.outputUrl ? (
                      item.kind === 'video' ? (
                        <video src={item.outputUrl} muted playsInline preload="metadata" />
                      ) : (
                        <img src={item.outputUrl} alt="" />
                      )
                    ) : (
                      '!'
                    )}
                  </span>
                  <div className="kadr-result-body">
                    <b>{item.outputName ?? item.name}</b>
                    <small className={item.status === 'error' ? 'kadr-err' : ''}>
                      {item.status === 'error'
                        ? item.exportError
                        : `${formatBytes(item.outputSize || 0)}${item.silent ? ' · без звука' : ''}`}
                    </small>
                  </div>
                  {item.status === 'done' && item.outputUrl && (
                    <button
                      className="button button-primary small kadr-dl"
                      type="button"
                      disabled={savingId === item.id}
                      onClick={() => void downloadOne(item)}
                    >
                      {savingId === item.id ? '…' : 'Скачать'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {kadrHistory.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <span className="kadr-label">История</span>
              <h2 className="card-title">Сохранённые файлы</h2>
            </div>
            <span className="kadr-label">
              {kadrHistory.length} из {HISTORY_LIMIT}
            </span>
          </div>
          <p className="kadr-hist-note">
            Готовые файлы «Кадра» остаются в памяти этого устройства. Здесь их можно скачать
            ещё раз, даже после закрытия приложения.
          </p>
          <div className="kadr-results">
            {kadrHistory.map((entry) => (
              <div className="kadr-result" key={entry.id}>
                <span className="kadr-result-thumb">
                  <KadrHistoryThumb
                    id={entry.id}
                    hasFile={entry.hasFile}
                    video={entry.mediaKind === 'video'}
                  />
                </span>
                <div className="kadr-result-body">
                  <b>{entry.name}</b>
                  <small>
                    {entry.resultWidth}×{entry.resultHeight} ·{' '}
                    {entry.mediaKind === 'video'
                      ? `видео ${formatTime(entry.durationMs || 0)}`
                      : 'фото'}{' '}
                    · {new Date(entry.date).toLocaleString('ru-RU')}
                  </small>
                  {!entry.hasFile && (
                    <small className="kadr-err">
                      Файл не поместился в память устройства — скачайте его сразу после экспорта.
                    </small>
                  )}
                </div>
                {entry.hasFile && (
                  <button
                    className="button button-ghost small kadr-dl"
                    type="button"
                    disabled={savingId === entry.id}
                    onClick={() => void downloadHistoryItem(entry)}
                  >
                    {savingId === entry.id ? '…' : 'Скачать'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {items.length > 0 && (
        <div className="kadr-bar">
          <div className="kadr-bar-inner">
            {exporting ? (
              <>
                <div className="kadr-bar-progress">
                  <span
                    style={{ width: `${exportTotal ? (exportDone / exportTotal) * 100 : 0}%` }}
                  />
                </div>
                <button className="kadr-bar-btn is-stop" type="button" onClick={cancelExport}>
                  Остановить · {exportDone} из {exportTotal}
                </button>
              </>
            ) : (
              <>
                <button className="kadr-bar-btn" type="button" onClick={() => void exportAll()}>
                  {finished.length
                    ? 'Экспортировать заново'
                    : `Экспортировать ${items.length} ${pluralFiles(items.length)}`}
                </button>
                {finished.length > 0 && (
                  <button
                    className="kadr-bar-more"
                    type="button"
                    onClick={() =>
                      resultsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }
                  >
                    ↓ Готово · {finished.length}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
