import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react'
import { formatBytes } from '../ai/spec'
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
  marks: Mark[]
  scanned: boolean
  scanBusy: boolean
  thumbs: string[]
  status: 'idle' | 'rendering' | 'done' | 'error'
  progress: number
  outputUrl?: string
  outputName?: string
  outputSize?: number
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

export default function KadrStudio() {
  const initial = useMemo(loadTemplate, [])
  const [sizeText, setSizeText] = useState(initial.sizeText)
  const [items, setItems] = useState<QueueItem[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [currentMs, setCurrentMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [photoFormat] = useState<PhotoFormat>('image/jpeg')
  const [message, setMessage] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportDone, setExportDone] = useState(0)
  const [exportTotal, setExportTotal] = useState(0)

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
  itemsRef.current = items
  activeRef.current = active
  currentMsRef.current = currentMs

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
    if (id) updateItem(id, patch)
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
    const width = clamp(Math.round(template.width / 2) * 2, 144, 3840)
    const height = clamp(Math.round(width / ratio / 2) * 2, 144, 3840)
    setSizeText(`${width}x${height}`)
  }

  function resetCrop() {
    updateActive({ zoom: 1, panX: 0, panY: 0 })
  }

  function cropToAll() {
    const item = activeRef.current
    if (!item) return
    const { zoom, panX, panY } = item
    setItems((current) => current.map((entry) => ({ ...entry, zoom, panX, panY })))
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
    event.currentTarget.setPointerCapture(event.pointerId)
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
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
    if (pointersRef.current.size === 0) dragRef.current = null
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

  async function scanActive() {
    const item = activeRef.current
    if (!item || item.scanBusy) return
    setMessage('')
    updateItem(item.id, { scanBusy: true })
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
        const durationMs = Math.min(item.durationMs, Math.round(video.duration * 1000))
        const count = 8
        const frames: VideoFrame[] = []
        let analysisDims: { w: number; h: number } | null = null
        for (let index = 0; index < count; index += 1) {
          const timeMs = Math.round((durationMs * (index + 0.5)) / count)
          await seekVideo(video, timeMs / 1000)
          const analysis = analysisLuma(video, item.width, item.height, item.adjust, 180)
          if (!analysis) continue
          analysisDims = { w: analysis.w, h: analysis.h }
          frames.push({ luma: analysis.luma, timeMs })
        }
        releaseVideo(video)
        if (analysisDims)
          marks = detectVideoMarks(frames, analysisDims.w, analysisDims.h, durationMs)
      }
      updateItem(item.id, { marks, scanned: true, scanBusy: false })
      setMessage(
        marks.length
          ? `Найдено знаков: ${marks.length}. Это подсказка — проверьте рамки глазами.`
          : 'Знаки не найдены. Если знак есть, попробуйте кадр с ним крупнее.',
      )
    } catch (reason) {
      updateItem(item.id, { scanBusy: false })
      setMessage(reason instanceof Error ? reason.message : 'Сканер не смог обработать файл')
    }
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
            outW: out.width,
            outH: out.height,
            format: photoFormat,
            quality: 0.92,
          })
          const old = itemsRef.current.find((entry) => entry.id === item.id)?.outputUrl
          if (old) URL.revokeObjectURL(old)
          updateItem(item.id, {
            status: 'done',
            progress: 1,
            outputUrl: URL.createObjectURL(blob),
            outputName: `${fileBase(item.name)}-${out.width}x${out.height}.jpg`,
            outputSize: blob.size,
          })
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
            outW: out.width,
            outH: out.height,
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
          updateItem(item.id, {
            status: 'done',
            progress: 1,
            outputUrl: URL.createObjectURL(result.blob),
            outputName: `${fileBase(item.name)}-${out.width}x${out.height}.${result.extension}`,
            outputSize: result.blob.size,
            silent: result.silent,
          })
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
    setMessage(abortRef.current ? 'Экспорт остановлен. Готовые файлы остались ниже.' : '')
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
  const finished = items.filter((item) => item.status === 'done' || item.status === 'error')

  return (
    <div className="kadr">
      <section className="card">
        <div className="card-head">
          <div>
            <span className="kicker">КАДР</span>
            <h2 className="card-title">Видео и фото</h2>
          </div>
          <span className="kicker">ЛОКАЛЬНО</span>
        </div>
        <p className="compact-note">
          Один шаблон на всю очередь: обрежьте видео или фото под формат, поправьте кадр
          жестами, найдите знаки и скачайте готовые файлы. Файлы не покидают устройство.
        </p>
        <button className="button button-primary block" type="button" onClick={() => inputRef.current?.click()}>
          ＋ Добавить видео или фото
        </button>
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
        {items.length > 0 && (
          <div className="kadr-queue">
            {items.map((item, index) => (
              <div
                key={item.id}
                className={`kadr-queue-item ${item.id === activeId ? 'is-active' : ''}`}
              >
                <button
                  className="kadr-queue-pick"
                  type="button"
                  onClick={() => setActiveId(item.id)}
                >
                  <span className="kadr-queue-num">{index + 1}</span>
                  <span className="kadr-queue-body">
                    <b>{item.name}</b>
                    <small>
                      {item.kind === 'video' ? 'Видео' : 'Фото'} · {item.width} × {item.height}
                      {item.kind === 'video' ? ` · ${formatTime(item.durationMs)}` : ''} ·{' '}
                      {formatBytes(item.file.size)}
                    </small>
                    {item.status === 'rendering' && (
                      <div className="progress kadr-queue-progress">
                        <span style={{ width: `${Math.round(item.progress * 100)}%` }} />
                      </div>
                    )}
                    {item.status === 'done' && <small className="kadr-ok">Готово · {item.outputName}</small>}
                    {item.status === 'error' && <small className="kadr-err">{item.exportError}</small>}
                  </span>
                </button>
                <button
                  className="kadr-remove"
                  type="button"
                  aria-label={`Убрать ${item.name}`}
                  onClick={() => removeItem(item.id)}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
        {message && <p className="hint-banner kadr-message">{message}</p>}
      </section>

      {active && orientedActive && ratioActive && (
        <>
          <section className="card">
            <div className="setting-label">
              <span>ШАБЛОН</span>
              <small>Размер и пропорция для всех файлов очереди. Выход: {out.width} × {out.height} px.</small>
            </div>
            <div className="kadr-ratios">
              {RATIOS.map((ratio) => (
                <button
                  key={ratio.label}
                  type="button"
                  className={`chip ${Math.abs(templateRatio - ratio.value) < 0.01 ? 'selected' : ''}`}
                  onClick={() => applyRatio(ratio.label)}
                >
                  {ratio.label}
                </button>
              ))}
            </div>
            <div className="inline-field">
              <input
                type="text"
                inputMode="numeric"
                placeholder="1080x1080"
                value={sizeText}
                onChange={(event) => setSizeText(event.target.value)}
              />
              <span>px · от 144 до 3840</span>
            </div>
            {!parseCustomSize(sizeText) && (
              <p className="button-hint kadr-left">Формат «1080x1080» — показываем последний верный размер.</p>
            )}
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <span className="kicker">ПРЕВЬЮ</span>
                <h2 className="card-title">{active.name}</h2>
              </div>
              <button className="button button-ghost small" type="button" onClick={cropToAll}>
                Кадр ко всем
              </button>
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
            </div>
            <p className="result-hint">
              Тяните кадр пальцем или мышью, масштаб — щипком, колесом или кнопками. Кадр не
              выходит за границы исходника, поэтому чёрных полей не будет.
            </p>
            <video
              ref={videoRef}
              src={activeVideoUrl ?? undefined}
              className="visually-hidden"
              playsInline
              preload="auto"
            />

            <div className="kadr-transport">
              {active.kind === 'video' && (
                <button className="button button-ghost small" type="button" onClick={togglePlay}>
                  {playing ? '❚❚ Пауза' : '▶ Играть'}
                </button>
              )}
              <button className="button button-ghost small" type="button" onClick={() => setZoom(active.zoom / 1.2)}>
                −
              </button>
              <span className="kadr-zoom-value">{active.zoom.toFixed(2)}×</span>
              <button className="button button-ghost small" type="button" onClick={() => setZoom(active.zoom * 1.2)}>
                ＋
              </button>
              <button className="button button-ghost small" type="button" onClick={resetCrop}>
                Сбросить кадр
              </button>
            </div>

            {active.kind === 'video' && (
              <>
                <div className="setting-divider" />
                <div className="setting-label">
                  <span>ОТРЕЗОК ПО ВРЕМЕНИ</span>
                  <small>
                    {formatTime(active.trimStartMs)} — {formatTime(active.trimEndMs)} из{' '}
                    {formatTime(active.durationMs)} · сейчас {formatTime(currentMs)}
                  </small>
                </div>
                {active.thumbs.length > 0 && (
                  <div className="kadr-film">
                    {active.thumbs.map((thumb, index) => (
                      <img key={index} src={thumb} alt="" />
                    ))}
                    <span
                      className="kadr-film-window"
                      style={{
                        left: `${(active.trimStartMs / Math.max(1, active.durationMs)) * 100}%`,
                        width: `${((active.trimEndMs - active.trimStartMs) / Math.max(1, active.durationMs)) * 100}%`,
                      }}
                    />
                    <span
                      className="kadr-film-head"
                      style={{ left: `${(currentMs / Math.max(1, active.durationMs)) * 100}%` }}
                    />
                  </div>
                )}
                <label className="alpha-row kadr-slider-row">
                  <span>
                    Начало
                    <small>{formatTime(active.trimStartMs)}</small>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(100, active.durationMs)}
                    step={50}
                    value={active.trimStartMs}
                    onChange={(event) =>
                      updateActive({
                        trimStartMs: Math.min(Number(event.target.value), active.trimEndMs - 50),
                      })
                    }
                  />
                </label>
                <label className="alpha-row kadr-slider-row">
                  <span>
                    Конец
                    <small>{formatTime(active.trimEndMs)}</small>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(100, active.durationMs)}
                    step={50}
                    value={active.trimEndMs}
                    onChange={(event) =>
                      updateActive({
                        trimEndMs: Math.max(Number(event.target.value), active.trimStartMs + 50),
                      })
                    }
                  />
                </label>
                <label className="alpha-row kadr-slider-row">
                  <span>
                    Перемотка
                    <small>превью идёт под ползунком</small>
                  </span>
                  <input
                    type="range"
                    min={active.trimStartMs}
                    max={active.trimEndMs}
                    step={20}
                    value={clamp(currentMs, active.trimStartMs, active.trimEndMs)}
                    onChange={(event) => seekTo(Number(event.target.value))}
                  />
                </label>
              </>
            )}

            <div className="setting-divider" />

            <div className="setting-label">
              <span>НАСТРОЙКИ КАДРА</span>
              <small>Поворот, отражение и цвет применяются к превью и к экспорту.</small>
            </div>
            <div className="kadr-tool-row">
              <button
                className="chip"
                type="button"
                onClick={() =>
                  patchAdjust({ rotation: (((active.adjust.rotation + 90) % 360) as Adjust['rotation']) })
                }
              >
                ↻ 90°
              </button>
              <button
                className={`chip ${active.adjust.flipH ? 'selected' : ''}`}
                type="button"
                onClick={() => patchAdjust({ flipH: !active.adjust.flipH })}
              >
                ⇄ Отразить
              </button>
              <button
                className={`chip ${active.adjust.flipV ? 'selected' : ''}`}
                type="button"
                onClick={() => patchAdjust({ flipV: !active.adjust.flipV })}
              >
                ⇅ Отразить
              </button>
              <button
                className="chip"
                type="button"
                onClick={() => {
                  updateActive({ adjust: { ...active.adjust, brightness: 1, contrast: 1, saturation: 1 } })
                }}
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
              <label className="alpha-row kadr-slider-row" key={key}>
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
                  onChange={(event) => patchAdjust({ [key]: Number(event.target.value) } as Partial<Adjust>)}
                />
              </label>
            ))}
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <span className="kicker">ЗНАКИ</span>
                <h2 className="card-title">Поиск водяных знаков и ссылок</h2>
              </div>
              <span className={`coming-chip ${marksInFrame.length ? '' : 'is-ready'}`}>
                {marksInFrame.length ? `В КАДРЕ: ${marksInFrame.length}` : 'ЧИСТО'}
              </span>
            </div>
            <p className="compact-note">
              Офлайн-сканер ищет логотипы, надписи и всплывающие плашки по всему кадру, включая
              центр. Оранжевые рамки с номерами — кандидаты; это подсказка, а не гарантия.
            </p>
            <div className="kadr-tool-row">
              <button
                className="button button-ghost small"
                type="button"
                disabled={active.scanBusy}
                onClick={() => void scanActive()}
              >
                {active.scanBusy ? 'Сканируем…' : active.scanned ? 'Найти заново' : 'Найти знаки'}
              </button>
              <button
                className="button button-ghost small"
                type="button"
                disabled={!active.marks.length}
                onClick={cropAwayFromMarks}
              >
                Подобрать кадр без знаков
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
          </section>
        </>
      )}

      {items.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <span className="kicker">ЭКСПОРТ</span>
              <h2 className="card-title">Готовые файлы</h2>
            </div>
            <span className="kicker">{out.width} × {out.height}</span>
          </div>
          <p className="compact-note">
            Фото — JPG. Видео — {pickVideoMime()?.startsWith('video/mp4') ? 'MP4' : 'WebM'} со звуком,
            рендер идёт в реальном времени по выбранному отрезку.
          </p>
          {exporting && (
            <div className="progress" role="img" aria-label={`Экспорт ${exportDone} из ${exportTotal}`}>
              <span style={{ width: `${exportTotal ? (exportDone / exportTotal) * 100 : 0}%` }} />
            </div>
          )}
          <button
            className={`button button-primary block ${exporting ? 'kadr-cancel' : ''}`}
            type="button"
            onClick={exporting ? cancelExport : () => void exportAll()}
          >
            {exporting
              ? `Остановить экспорт · ${exportDone} из ${exportTotal}`
              : `Экспортировать ${items.length} ${items.length === 1 ? 'файл' : items.length < 5 ? 'файла' : 'файлов'}`}
          </button>
          {finished.length > 0 && (
            <div className="kadr-results">
              {finished.map((item) => (
                <div className="kadr-result" key={item.id}>
                  <div className="kadr-result-body">
                    <b>{item.outputName ?? item.name}</b>
                    <small>
                      {item.status === 'error'
                        ? item.exportError
                        : `${formatBytes(item.outputSize || 0)}${item.silent ? ' · без звука: браузер не отдал аудиодорожку' : ''}`}
                    </small>
                  </div>
                  {item.status === 'done' && item.outputUrl && (
                    <a className="button button-ghost small" href={item.outputUrl} download={item.outputName}>
                      Скачать
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  )
}

