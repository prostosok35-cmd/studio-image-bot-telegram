import type { PixelRect } from './math'

/** Studio adjustments shared by the preview and the export. */
export type Adjust = {
  rotation: 0 | 90 | 180 | 270
  flipH: boolean
  flipV: boolean
  /** 1 is neutral; 0.5 darker, 1.5 brighter. */
  brightness: number
  contrast: number
  saturation: number
}

export const neutralAdjust: Adjust = {
  rotation: 0,
  flipH: false,
  flipV: false,
  brightness: 1,
  contrast: 1,
  saturation: 1,
}

export function adjustedSize(width: number, height: number, rotation: Adjust['rotation']) {
  return rotation === 90 || rotation === 270
    ? { width: height, height: width }
    : { width, height }
}

export function filterCss(adjust: Adjust): string {
  const parts: string[] = []
  if (adjust.brightness !== 1) parts.push(`brightness(${adjust.brightness})`)
  if (adjust.contrast !== 1) parts.push(`contrast(${adjust.contrast})`)
  if (adjust.saturation !== 1) parts.push(`saturate(${adjust.saturation})`)
  return parts.length ? parts.join(' ') : 'none'
}

/**
 * Draws a whole frame scaled into a destination box, applying rotation, flip
 * and colour filters. The transform pivots on the destination centre, so the
 * oriented frame always fills the box exactly.
 */
export function drawOriented(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  adjust: Adjust,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
) {
  const swapped = adjust.rotation === 90 || adjust.rotation === 270
  const drawW = swapped ? dh : dw
  const drawH = swapped ? dw : dh
  ctx.save()
  ctx.filter = filterCss(adjust)
  ctx.translate(dx + dw / 2, dy + dh / 2)
  ctx.scale(adjust.flipH ? -1 : 1, adjust.flipV ? -1 : 1)
  ctx.rotate((adjust.rotation * Math.PI) / 180)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH)
  ctx.restore()
  // Keep the source dimensions referenced so callers do not forget which
  // frame the crop was computed on.
  void srcW
  void srcH
}

/** Draws the full oriented source into a canvas sized to the display box. */
export function drawFullFrame(
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  adjust: Adjust,
) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#0c0d12'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const oriented = adjustedSize(srcW, srcH, adjust.rotation)
  const scale = Math.min(canvas.width / oriented.width, canvas.height / oriented.height)
  const dw = oriented.width * scale
  const dh = oriented.height * scale
  drawOriented(ctx, source, srcW, srcH, adjust, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh)
}

/**
 * Draws the cropped region at the template size with rotation, flip and filters.
 * The crop is expressed in the oriented frame (the same frame the preview shows
 * and the marks use), so the full transform from drawFullFrame is mapped onto
 * the output canvas and the crop rectangle lands exactly in the output.
 */
export function drawCropped(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  crop: PixelRect,
  adjust: Adjust,
  outW: number,
  outH: number,
) {
  if (srcW <= 0 || srcH <= 0) return
  const oriented = adjustedSize(srcW, srcH, adjust.rotation)
  const scale = Math.max(outW / Math.max(1, crop.w), outH / Math.max(1, crop.h))
  ctx.save()
  ctx.filter = filterCss(adjust)
  ctx.translate(outW / 2, outH / 2)
  ctx.scale(scale, scale)
  ctx.translate(
    -(crop.x + crop.w / 2 - oriented.width / 2),
    -(crop.y + crop.h / 2 - oriented.height / 2),
  )
  ctx.scale(adjust.flipH ? -1 : 1, adjust.flipV ? -1 : 1)
  ctx.rotate((adjust.rotation * Math.PI) / 180)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, -srcW / 2, -srcH / 2, srcW, srcH)
  ctx.restore()
}

export type PhotoFormat = 'image/jpeg' | 'image/webp' | 'image/png'

export function photoExtension(format: PhotoFormat): string {
  return format === 'image/jpeg' ? 'jpg' : format === 'image/webp' ? 'webp' : 'png'
}

/** Encodes one cropped photo at the template size. */
export async function exportPhoto(options: {
  source: CanvasImageSource
  sourceWidth: number
  sourceHeight: number
  crop: PixelRect
  adjust: Adjust
  outW: number
  outH: number
  format: PhotoFormat
  quality: number
}): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = options.outW
  canvas.height = options.outH
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Браузер не поддерживает локальную обработку')
  if (options.format === 'image/jpeg') {
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, options.outW, options.outH)
  }
  drawCropped(
    ctx,
    options.source,
    options.sourceWidth,
    options.sourceHeight,
    options.crop,
    options.adjust,
    options.outW,
    options.outH,
  )
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) => (value ? resolve(value) : reject(new Error('Не удалось создать файл'))),
      options.format,
      options.format === 'image/png' ? undefined : options.quality,
    ),
  )
  canvas.width = 0
  canvas.height = 0
  return blob
}

const VIDEO_MIMES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm',
  'video/mp4',
]

export function pickVideoMime(): string | null {
  if (typeof MediaRecorder === 'undefined') return null
  for (const mime of VIDEO_MIMES) {
    if (MediaRecorder.isTypeSupported(mime)) return mime
  }
  return null
}

export function videoExtension(mime: string): string {
  return mime.startsWith('video/mp4') ? 'mp4' : 'webm'
}

function seekTo(video: HTMLVideoElement, time: number, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    // Already at the target with a decoded frame: no seek is needed and some
    // browsers will not fire "seeked" for a seek to the same position.
    if (Math.abs(video.currentTime - time) < 0.005 && video.readyState >= 2) {
      resolve()
      return
    }
    let settled = false
    const onSeeked = () => finish()
    const onError = () => finish(new Error('Не удалось перемотать видео'))
    const onLoaded = () => {
      if (Math.abs(video.currentTime - time) < 0.05) finish()
    }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      video.removeEventListener('loadeddata', onLoaded)
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(
      () =>
        finish(
          Math.abs(video.currentTime - time) < 0.25
            ? undefined
            : new Error('Видео не ответило на перемотку'),
        ),
      timeoutMs,
    )
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    video.addEventListener('loadeddata', onLoaded)
    video.currentTime = time
  })
}

export type VideoExportOptions = {
  blob: Blob
  trimStartMs: number
  trimEndMs: number
  crop: PixelRect
  adjust: Adjust
  outW: number
  outH: number
  onProgress?: (share: number) => void
  signal?: AbortSignal
}

export type VideoExportResult = {
  blob: Blob
  mime: string
  extension: string
  /** True when the browser gave no audio track to record. */
  silent: boolean
}

/**
 * Renders the trimmed, cropped clip in real time: the video plays from the
 * trim start to the trim end while every frame is painted to an output canvas
 * and recorded together with the clip's sound.
 */
export async function exportVideo(options: VideoExportOptions): Promise<VideoExportResult> {
  const mime = pickVideoMime()
  if (!mime) throw new Error('Этот браузер не умеет записывать видео. Попробуйте Chrome или Safari.')
  const url = URL.createObjectURL(options.blob)
  const video = document.createElement('video')
  video.src = url
  video.playsInline = true
  video.preload = 'auto'
  video.volume = 1
  const cleanup: (() => void)[] = [() => URL.revokeObjectURL(url)]

  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve()
      video.onerror = () => reject(new Error('Не удалось открыть видео для экспорта'))
    })

    const canvas = document.createElement('canvas')
    canvas.width = options.outW
    canvas.height = options.outH
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Браузер не поддерживает локальную обработку')
    const startSec = Math.max(0, options.trimStartMs / 1000)
    const endMs = Math.min(
      options.trimEndMs > 0 ? options.trimEndMs : video.duration * 1000,
      video.duration * 1000,
    )
    const endSec = Math.max(startSec + 0.05, endMs / 1000)

    await seekTo(video, startSec)

    const canvasStream = canvas.captureStream(30)
    let audioTracks: MediaStreamTrack[] = []
    let audioCtx: AudioContext | null = null
    try {
      // Capture sound through Web Audio without playing it out loud.
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Ctor) {
        audioCtx = new Ctor()
        await audioCtx.resume().catch(() => undefined)
        const elementSource = audioCtx.createMediaElementSource(video)
        const destination = audioCtx.createMediaStreamDestination()
        elementSource.connect(destination)
        audioTracks = destination.stream.getAudioTracks()
      }
    } catch {
      audioTracks = []
    }
    if (!audioTracks.length && typeof (video as unknown as { captureStream?: () => MediaStream }).captureStream === 'function') {
      try {
        const stream = (video as unknown as { captureStream: () => MediaStream }).captureStream()
        audioTracks = stream.getAudioTracks()
      } catch {
        audioTracks = []
      }
    }
    const silent = audioTracks.length === 0
    const stream = new MediaStream([...canvasStream.getVideoTracks(), ...audioTracks])

    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 })
    // Always release the recorder, tracks and audio context, also on errors.
    cleanup.push(() => {
      if (recorder.state !== 'inactive') recorder.stop()
      for (const track of stream.getTracks()) track.stop()
    })
    if (audioCtx) {
      const ctxToClose = audioCtx
      cleanup.push(() => {
        void ctxToClose.close().catch(() => undefined)
      })
    }
    const chunks: Blob[] = []
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data)
    }
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve()
    })

    const draw = () => {
      if (!video.videoWidth || !video.videoHeight) return
      drawCropped(
        ctx,
        video,
        video.videoWidth,
        video.videoHeight,
        options.crop,
        options.adjust,
        options.outW,
        options.outH,
      )
    }

    recorder.start(120)
    try {
      await video.play()
    } catch {
      // Mobile browsers block autoplay with sound; muted playback still records.
      video.muted = true
      await video.play()
    }
    let cancelled = false
    const durationMs = Math.max(1, (endSec - startSec) * 1000)

    await new Promise<void>((resolve) => {
      let raf = 0
      const tick = () => {
        if (options.signal?.aborted) {
          cancelled = true
          resolve()
          return
        }
        draw()
        options.onProgress?.(Math.min(1, Math.max(0, ((video.currentTime - startSec) * 1000) / durationMs)))
        if (video.ended || video.currentTime >= endSec) {
          resolve()
          return
        }
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
      cleanup.push(() => cancelAnimationFrame(raf))
    })

    video.pause()
    if (recorder.state !== 'inactive') recorder.stop()
    await stopped
    if (cancelled) throw new Error('Экспорт отменён')
    canvas.width = 0
    canvas.height = 0
    return { blob: new Blob(chunks, { type: mime }), mime, extension: videoExtension(mime), silent }
  } finally {
    for (const action of cleanup) action()
  }
}
