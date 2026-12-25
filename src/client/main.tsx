import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Session } from '../shared/types'
import { downloadWeight, findCached, readCached, removeCached } from './ai/cache'
import { openModel, type AnyModel } from './ai/model'
import { createWeightKeeper } from './ai/ensure'
import { detectGpu, loadOrt, ORT_VERSION, type GpuInfo } from './ai/runtime'
import {
  contentKinds,
  allWeights,
  formatBytes,
  presets,
  weightFor,
  type ContentKind,
  type PresetId,
  type WeightSpec,
} from './ai/spec'
import { engineLabels, renderCanvas, renderPixels, type EngineId } from './engine'
import {
  addHistory,
  clearHistory,
  HISTORY_LIMIT,
  loadHistory,
  readHistoryFile,
  type HistoryItem,
} from './history'
import {
  compressByQuality,
  compressFormats,
  compressToTarget,
  estimateCompressed,
  fitSize,
  getCompressName,
  savingShare,
  TARGET_MAX_KB,
  TARGET_MIN_KB,
  targetBytesFrom,
  type CompressFormat,
  type CompressMode,
} from './compress'
import KadrStudio from './kadr/KadrStudio'
import { getExportName, planUpscale, type OutputFormat } from './upscale'
import './style.css'

type TelegramWebApp = {
  initData?: string
  ready?: () => void
  expand?: () => void
  platform?: string
  // Telegram 7.7+ blocks vertical page swipes on gesture-heavy elements unless
  // this is called; without it the crop stage swallows every drag.
  disableVerticalSwipes?: () => void
}
declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp }
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init })
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || 'Не удалось загрузить профиль')
  return body
}

/**
 * Decodes an image from a Blob or URL string into a CanvasImageSource.
 * createImageBitmap supports more formats (HEIC, AVIF, TIFF) than
 * HTMLImageElement.decode(), which fails in some WebViews.
 */
async function decodeImage(source: Blob | string): Promise<{
  bitmap: CanvasImageSource & { width: number; height: number }
  close: () => void
}> {
  const blob = typeof source === 'string' ? await fetch(source).then((r) => r.blob()) : source
  try {
    const bm = await createImageBitmap(blob)
    return {
      bitmap: bm as unknown as CanvasImageSource & { width: number; height: number },
      close: () => bm.close(),
    }
  } catch {
    // Fallback for browsers where createImageBitmap fails
    const url = typeof source === 'string' ? source : URL.createObjectURL(blob)
    const img = new Image()
    img.src = url
    await img.decode()
    return {
      bitmap: img as unknown as CanvasImageSource & { width: number; height: number },
      close: () => {
        if (typeof source !== 'string') URL.revokeObjectURL(url)
      },
    }
  }
}

/**
 * Decodes any image file into a clean canvas-based source.
 * Drawing through an offscreen canvas strips EXIF orientation and colour
 * profiles that cause "The source image could not be decoded" in some WebViews,
 * even for standard JPEG files.
 */
async function safeSource(file: File): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  close: () => void
}> {
  const decoded = await decodeImage(file)
  const w = decoded.bitmap.width
  const h = decoded.bitmap.height
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(decoded.bitmap as unknown as CanvasImageSource, 0, 0)
  decoded.close()
  return {
    source: canvas as unknown as CanvasImageSource,
    width: w,
    height: h,
    close: () => {
      canvas.width = 0
      canvas.height = 0
    },
  }
}

type IconName =
  | 'spark'
  | 'layers'
  | 'clock'
  | 'arrow'
  | 'image'
  | 'upload'
  | 'download'
  | 'check'
  | 'close'

const iconPaths: Record<IconName, string> = {
  spark: 'M12 4v4M12 16v4M4 12h4M16 12h4M6.6 6.6l2.6 2.6M14.8 14.8l2.6 2.6M17.4 6.6l-2.6 2.6M9.2 14.8l-2.6 2.6',
  layers: 'M12 4.5 4 8.6l8 4.1 8-4.1-8-4.1ZM4 12.8l8 4.1 8-4.1M4 16.8l8 4.1 8-4.1',
  clock: 'M12 7.5V12l3 1.8M4.6 12a7.4 7.4 0 1 0 2.2-5.2M4.4 4.6v3.6h3.6',
  arrow: 'M5 12h13M13 7l5 5-5 5',
  image: 'M4 5.5h16v13H4zM4 15l4.6-4.4 3.2 3 2.7-2.6L20 15.5M15.6 9.2h.01',
  upload: 'M12 16.5V5M7.5 9.5 12 5l4.5 4.5M5 19.5h14',
  download: 'M12 4.5v11.5M7.5 11.5 12 16l4.5-4.5M5 19.5h14',
  check: 'M5 12.5l4.4 4.3L19 7.5',
  close: 'M6 6l12 12M18 6 6 18',
}

function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={iconPaths[name]} />
    </svg>
  )
}

type WeightState = {
  state: 'idle' | 'busy' | 'cached' | 'error'
  progress: number
  message: string
}

function formatLabel(format: OutputFormat) {
  return format === 'image/png' ? 'PNG' : format === 'image/jpeg' ? 'JPG' : 'WebP'
}

function formatFromMime(type: string): OutputFormat {
  return type === 'image/jpeg'
    ? 'image/jpeg'
    : type === 'image/webp'
      ? 'image/webp'
      : 'image/png'
}

function scaleOf(value: number): 2 | 4 {
  return value === 4 ? 4 : 2
}

/** Width limit from the input field: empty or broken means "keep as is". */
function widthLimit(value: string): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0
}

type ViewerState = {
  url: string
  title: string
  /** Download target; the untouched original has none. */
  file?: { name: string; scale: 2 | 4; format: OutputFormat }
  /** The viewer owns this object URL and must release it on close. */
  owned?: boolean
}

/** A tiny preview of a stored result; it releases its URL on unmount. */
function HistoryThumb({ id, hasFile }: { id: string; hasFile?: boolean }) {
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
  return url ? (
    <img className="history-thumb" src={url} alt="" />
  ) : (
    <span className="history-thumb is-empty">
      <Icon name="image" />
    </span>
  )
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [signInError, setSignInError] = useState('')
  const [image, setImage] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [result, setResult] = useState('')
  const [sourceSize, setSourceSize] = useState({ width: 0, height: 0 })
  const [resultSize, setResultSize] = useState({ width: 0, height: 0 })
  const [resultEngine, setResultEngine] = useState('')
  const [resultEngineId, setResultEngineId] = useState<EngineId>('canvas')
  const [scale, setScale] = useState<2 | 4>(2)
  const [kind, setKind] = useState<ContentKind>('anime')
  const [preset, setPreset] = useState<PresetId>('clean')
  const [alpha, setAlpha] = useState(1)
  const [format, setFormat] = useState<OutputFormat>('image/png')
  const [quality, setQuality] = useState(0.92)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [confirmClear, setConfirmClear] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState<{ label: string; run: () => void } | null>(null)
  const [runtimeError, setRuntimeError] = useState('')
  const [gpu, setGpu] = useState<GpuInfo | null>(null)
  const [weightState, setWeightState] = useState<Record<string, WeightState>>({})
  const [backend, setBackend] = useState<'wasm' | 'webgpu'>('wasm')
  const [aiProgress, setAiProgress] = useState(0)
  const [viewer, setViewer] = useState<ViewerState | null>(null)
  const [zoom, setZoom] = useState(false)
  const [mode, setMode] = useState<'upscale' | 'compress' | 'kadr'>('upscale')
  const [cFormat, setCFormat] = useState<CompressFormat>('image/jpeg')
  const [cMode, setCMode] = useState<CompressMode>('quality')
  const [cQuality, setCQuality] = useState(0.82)
  const [cTarget, setCTarget] = useState('300')
  const [cMaxWidth, setCMaxWidth] = useState('')
  const [cEstimate, setCEstimate] = useState<number | null>(null)
  const [cEstimating, setCEstimating] = useState(false)
  const [cResult, setCResult] = useState<null | {
    url: string
    name: string
    width: number
    height: number
    bytes: number
    quality: number
    fitted: boolean
  }>(null)
  const [batchFiles, setBatchFiles] = useState<File[]>([])
  const [batchResults, setBatchResults] = useState<{
    url: string
    name: string
    exportName: string
    width: number
    height: number
  }[]>([])
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null)
  const batchUrlsRef = useRef<string[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const uploadRef = useRef<HTMLElement>(null)
  const modelRef = useRef<{ key: string; model: AnyModel } | null>(null)
  const keeperRef = useRef(
    createWeightKeeper({
      findCached: (id) => findCached(id),
      download: (spec, onProgress) => downloadWeight(spec, { onProgress }),
    }),
  )

  // Telegram launches the app with signed initData; the server verifies it and
  // answers with an HttpOnly cookie. A plain browser simply stays signed out.
  useEffect(() => {
    let live = true
    const telegram = window.Telegram?.WebApp
    telegram?.ready?.()
    telegram?.expand?.()
    telegram?.disableVerticalSwipes?.()

    async function start() {
      if (telegram?.initData) {
        try {
          await request<{ user: unknown }>('/api/auth/telegram', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ initData: telegram.initData }),
          })
        } catch (reason: unknown) {
          if (live)
            setSignInError(
              reason instanceof Error ? reason.message : 'Не удалось проверить Telegram',
            )
        }
      }
      try {
        const value = await request<Session>('/api/session')
        if (live) setSession(value)
      } catch (reason: unknown) {
        if (live)
          setError(reason instanceof Error ? reason.message : 'Ошибка загрузки')
      }
    }

    void start()
    // Kadr keeps its own history list inside its tab, with video previews.
    void loadHistory().then(
      (items) => live && setHistory(items.filter((item) => item.tool !== 'kadr')),
    )
    return () => {
      live = false
    }
  }, [])

  // Probe the GPU once and remember which weights are already on this device.
  useEffect(() => {
    let live = true
    void detectGpu().then((info) => live && setGpu(info))
    void Promise.all(
      allWeights.map(async (spec) => ({ id: spec.id, hit: await findCached(spec.id) })),
    ).then((entries) => {
      if (!live) return
      setWeightState((current) => {
        const next = { ...current }
        for (const entry of entries)
          if (entry.hit)
            next[entry.id] = {
              state: 'cached',
              progress: 1,
              message: `В кэше устройства · ${formatBytes(entry.hit.bytes)}`,
            }
        return next
      })
    })
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    if (!image) {
      setPreview('')
      setSourceSize({ width: 0, height: 0 })
      return
    }
    const url = URL.createObjectURL(image)
    setPreview(url)
    let cancelled = false
    void safeSource(image).then((safe) => {
      if (!cancelled) {
        setSourceSize({ width: safe.width, height: safe.height })
        safe.close()
      }
    }).catch(() => {
      if (!cancelled) setSourceSize({ width: 0, height: 0 })
    })
    return () => {
      cancelled = true
      URL.revokeObjectURL(url)
    }
  }, [image])

  useEffect(() => () => {
    if (result) URL.revokeObjectURL(result)
  }, [result])

  // The compress result owns its object URL; release the previous one on change.
  useEffect(() => {
    return () => {
      if (cResult) URL.revokeObjectURL(cResult.url)
    }
  }, [cResult])

  // Release batch result URLs on unmount.
  useEffect(() => {
    return () => {
      for (const url of batchUrlsRef.current) URL.revokeObjectURL(url)
      batchUrlsRef.current = []
    }
  }, [])

  // Live size estimate: a trial encode after the settings stop moving.
  useEffect(() => {
    if (mode !== 'compress' || !image || !preview || cMode !== 'quality' || !sourceSize.width) {
      setCEstimate(null)
      setCEstimating(false)
      return
    }
    let live = true
    setCEstimating(true)
    const timer = setTimeout(() => {
      void (async () => {
        let safe: Awaited<ReturnType<typeof safeSource>> | null = null
        try {
          safe = await safeSource(image)
          const source = safe.source
          const dims = fitSize(sourceSize, widthLimit(cMaxWidth))
          const bytes = await estimateCompressed(
            source,
            dims.width,
            dims.height,
            cFormat,
            cQuality,
          )
          if (live) setCEstimate(bytes)
        } catch {
          if (live) setCEstimate(null)
        } finally {
          safe?.close()
          if (live) setCEstimating(false)
        }
      })()
    }, 350)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [mode, image, preview, sourceSize, cFormat, cQuality, cMaxWidth, cMode])

  // Escape closes the full-size viewer, like any other overlay.
  useEffect(() => {
    if (!viewer) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape')
        setViewer((current) => {
          if (current?.owned) URL.revokeObjectURL(current.url)
          return null
        })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewer])

  function chooseFile(file?: File) {
    if (!file || processing) return
    if (!file.type.startsWith('image/')) {
      setError('Выберите файл изображения')
      return
    }
    setError('')
    setRetry(null)
    setResult('')
    setCResult(null)
    clearBatchResults()
    setBatchFiles([])
    setImage(file)
  }

  function chooseFiles(files: FileList | null) {
    if (!files || files.length === 0 || processing) return
    const valid = Array.from(files).filter((f) => f.type.startsWith('image/'))
    if (valid.length === 0) {
      setError('Выберите файлы изображений')
      return
    }
    setError('')
    setRetry(null)
    setResult('')
    setCResult(null)
    clearBatchResults()
    setImage(null)
    setBatchFiles(valid)
  }

  function clearBatchResults() {
    for (const url of batchUrlsRef.current) URL.revokeObjectURL(url)
    batchUrlsRef.current = []
    setBatchResults([])
    setBatchProgress(null)
  }

  async function processCompress() {
    if (!image || !preview || processing || !sourceSize.width) return
    setProcessing(true)
    setError('')
    setRetry(null)
    let safe: Awaited<ReturnType<typeof safeSource>> | null = null
    try {
      safe = await safeSource(image)
      const source = safe.source
      const maxWidth = widthLimit(cMaxWidth)
      let rendered: { blob: Blob; width: number; height: number; quality: number; fitted: boolean }
      if (cMode === 'target') {
        const kb = Number(cTarget)
        if (!Number.isFinite(kb) || kb < TARGET_MIN_KB || kb > TARGET_MAX_KB)
          throw new Error(
            `Укажите размер от ${TARGET_MIN_KB} КБ до ${Math.round(TARGET_MAX_KB / 1024)} МБ.`,
          )
        rendered = await compressToTarget(
          source,
          sourceSize,
          cFormat,
          maxWidth,
          targetBytesFrom(kb),
        )
      } else {
        rendered = await compressByQuality(
          source,
          sourceSize,
          cFormat,
          cFormat === 'image/png' ? 1 : cQuality,
          maxWidth,
        )
      }
      setCResult({
        url: URL.createObjectURL(rendered.blob),
        name: getCompressName(image.name, cFormat),
        width: rendered.width,
        height: rendered.height,
        bytes: rendered.blob.size,
        quality: rendered.quality,
        fitted: rendered.fitted,
      })
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'Не удалось сжать изображение')
    } finally {
      safe?.close()
      setProcessing(false)
    }
  }

  function downloadCompressed() {
    if (!cResult) return
    const link = document.createElement('a')
    link.href = cResult.url
    link.download = cResult.name
    link.click()
  }

  async function upscaleOne(file: File): Promise<{
    blob: Blob
    width: number
    height: number
    engine: EngineId
    engineName: string
    sourceWidth: number
    sourceHeight: number
    spec: WeightSpec | null
  }> {
    const safe = await safeSource(file)
    try {
      const source = safe.source
      const sourcePixels = { width: safe.width, height: safe.height }
      const plan = planUpscale(sourcePixels, scale)
      if (!plan.allowed) throw new Error(plan.reason)

      const spec = weightFor(scale, preset, kind)
      let ort = null
      try {
        ort = await loadOrt()
      } catch (reason: unknown) {
        setRuntimeError(reason instanceof Error ? reason.message : 'ONNX Runtime недоступен')
      }

      if (ort && spec) {
        const weights = await loadModel(spec)
        const useWebGPU = backend === 'webgpu' && Boolean(gpu?.webgpu)
        const key = `${spec.id}:${useWebGPU ? 'webgpu' : 'wasm'}`
        if (modelRef.current?.key !== key) {
          setAiProgress(0)
          modelRef.current = {
            key,
            model: await openModel(ort, weights, spec, { useWebGPU }),
          }
        }
        const pixels = await modelRef.current.model.run(
          source,
          sourcePixels.width,
          sourcePixels.height,
          {
            tile: 192,
            overlap: 12,
            alpha,
            onProgress: (done, total) => setAiProgress(total ? done / total : 0),
          },
        )
        const engine: EngineId =
          modelRef.current.model.backend === 'webgpu' ? 'onnx-webgpu' : 'onnx-wasm'
        const engineName = `${engineLabels[engine]} · ${spec.name}${
          spec.kind === 'anime' ? ` · alpha ${alpha.toFixed(2)}` : ''
        }`
        const rendered = await renderPixels(pixels, format, quality, engine)
        return {
          blob: rendered.blob,
          width: rendered.width,
          height: rendered.height,
          engine,
          engineName,
          sourceWidth: sourcePixels.width,
          sourceHeight: sourcePixels.height,
          spec,
        }
      }

      const rendered = await renderCanvas({
        source,
        width: plan.size.width,
        height: plan.size.height,
        format,
        quality,
      })
      return {
        blob: rendered.blob,
        width: rendered.width,
        height: rendered.height,
        engine: 'canvas',
        engineName: engineLabels.canvas,
        sourceWidth: sourcePixels.width,
        sourceHeight: sourcePixels.height,
        spec: spec ?? null,
      }
    } finally {
      safe.close()
    }
  }

  async function processBatch() {
    if (batchFiles.length === 0 || processing) return
    setProcessing(true)
    setError('')
    setRetry(null)
    clearBatchResults()
    setBatchProgress({ done: 0, total: batchFiles.length })
    const failed: string[] = []
    try {
      for (let index = 0; index < batchFiles.length; index++) {
        const file = batchFiles[index]
        try {
          const rendered = await upscaleOne(file)
          const exportName = getExportName(file.name, scale, format)
          const url = URL.createObjectURL(rendered.blob)
          batchUrlsRef.current.push(url)
          setBatchResults((current) => [
            ...current,
            {
              url,
              name: file.name,
              exportName,
              width: rendered.width,
              height: rendered.height,
            },
          ])
          const item: HistoryItem = {
            id: crypto.randomUUID(),
            hasFile: true,
            name: file.name,
            date: new Date().toISOString(),
            sourceWidth: rendered.sourceWidth,
            sourceHeight: rendered.sourceHeight,
            resultWidth: rendered.width,
            resultHeight: rendered.height,
            scale,
            format: formatLabel(format),
            engine: rendered.engine,
            modelKind: rendered.spec ? rendered.spec.name : engineLabels.canvas,
            kind: rendered.spec?.kind,
          }
          setHistory((current) => [item, ...current].slice(0, HISTORY_LIMIT))
          await addHistory(item, rendered.blob).catch(() => undefined)
        } catch (reason: unknown) {
          failed.push(
            `${file.name}: ${reason instanceof Error ? reason.message : 'ошибка'}`,
          )
        }
        setBatchProgress({ done: index + 1, total: batchFiles.length })
        setAiProgress(0)
      }
    } finally {
      setProcessing(false)
      setAiProgress(0)
      setBatchProgress(null)
    }
    if (failed.length)
      setError(
        `Не удалось обработать ${failed.length} из ${batchFiles.length}: ${failed.join('; ')}`,
      )
  }

  function downloadBatchResult(item: { url: string; exportName: string }) {
    const link = document.createElement('a')
    link.href = item.url
    link.download = item.exportName
    link.click()
  }

  async function processImage() {
    if (!image || processing) return
    setProcessing(true)
    setError('')
    setRetry(null)
    setRuntimeError('')
    let safe: Awaited<ReturnType<typeof safeSource>> | null = null
    try {
      safe = await safeSource(image)
      const source = safe.source
      const sourcePixels = {
        width: safe.width,
        height: safe.height,
      }
      const plan = planUpscale(sourcePixels, scale)
      if (!plan.allowed) throw new Error(plan.reason)

      const spec = weightFor(scale, preset, kind)
      let rendered: { blob: Blob; width: number; height: number }
      let engine: EngineId = 'canvas'
      let engineName = engineLabels.canvas

      // The runtime comes first: without it the weights would be a pointless
      // 5 MB download, and a missing runtime is reported under the result.
      let ort = null
      try {
        ort = await loadOrt()
      } catch (reason: unknown) {
        setRuntimeError(reason instanceof Error ? reason.message : 'ONNX Runtime недоступен')
      }

      if (ort && spec) {
        let weights: ArrayBuffer | null = null
        try {
          weights = await loadModel(spec)
        } catch (reason: unknown) {
          setRetry({ label: 'Повторить загрузку модели', run: () => void downloadModel(spec) })
          throw reason
        }
        const useWebGPU = backend === 'webgpu' && Boolean(gpu?.webgpu)
        const key = `${spec.id}:${useWebGPU ? 'webgpu' : 'wasm'}`
        if (modelRef.current?.key !== key) {
          setAiProgress(0)
          modelRef.current = {
            key,
            model: await openModel(ort, weights, spec, { useWebGPU }),
          }
        }
        const pixels = await modelRef.current.model.run(
          source,
          sourcePixels.width,
          sourcePixels.height,
          {
            tile: 192,
            overlap: 12,
            alpha,
            onProgress: (done, total) => setAiProgress(total ? done / total : 0),
          },
        )
        engine = modelRef.current.model.backend === 'webgpu' ? 'onnx-webgpu' : 'onnx-wasm'
        engineName = `${engineLabels[engine]} · ${spec.name}${
          spec.kind === 'anime' ? ` · alpha ${alpha.toFixed(2)}` : ''
        }`
        rendered = await renderPixels(pixels, format, quality, engine)
      } else {
        rendered = await renderCanvas({
          source,
          width: plan.size.width,
          height: plan.size.height,
          format,
          quality,
        })
      }

      if (result) URL.revokeObjectURL(result)
      setResult(URL.createObjectURL(rendered.blob))
      setResultSize({ width: rendered.width, height: rendered.height })
      setResultEngine(engineName)
      setResultEngineId(engine)

      const item: HistoryItem = {
        id: crypto.randomUUID(),
        hasFile: true,
        name: image.name,
        date: new Date().toISOString(),
        sourceWidth: sourcePixels.width,
        sourceHeight: sourcePixels.height,
        resultWidth: rendered.width,
        resultHeight: rendered.height,
        scale,
        format: formatLabel(format),
        engine,
        modelKind: spec ? spec.name : engineLabels.canvas,
        kind: spec?.kind,
      }
      setHistory((current) => [item, ...current].slice(0, HISTORY_LIMIT))
      // The result image is kept too, so history can show and re-download it.
      await addHistory(item, rendered.blob).catch(() => undefined)
    } catch (reason: unknown) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Не удалось обработать изображение',
      )
    } finally {
      safe?.close()
      setProcessing(false)
      setAiProgress(0)
    }
  }

  /**
   * Returns the weights of a model, downloading them on first use. A file that
   * is already in Cache Storage is reused without touching the network.
   */
  async function loadModel(spec: WeightSpec): Promise<ArrayBuffer> {
    setWeightState((current) =>
      current[spec.id]?.state === 'cached'
        ? current
        : {
            ...current,
            [spec.id]: { state: 'busy', progress: 0, message: 'Скачиваем…' },
          },
    )
    try {
      await keeperRef.current.ensure(spec, (share) =>
        setWeightState((current) => ({
          ...current,
          [spec.id]: {
            state: 'busy',
            progress: share,
            message: `Скачиваем · ${Math.round(share * 100)}%`,
          },
        })),
      )
      const weights = await readCached(spec.id)
      if (!weights)
        throw new Error('Модель не сохранилась в кэше браузера. Попробуйте скачать ещё раз.')
      setWeightState((current) => ({
        ...current,
        [spec.id]: {
          state: 'cached',
          progress: 1,
          message: 'Размер и SHA-256 совпали, модель в кэше устройства',
        },
      }))
      return weights
    } catch (reason: unknown) {
      modelRef.current = null
      setWeightState((current) => ({
        ...current,
        [spec.id]: {
          state: 'error',
          progress: 0,
          message: reason instanceof Error ? reason.message : 'Не удалось скачать модель',
        },
      }))
      throw reason
    }
  }

  /** Loading happens on its own when processing starts; the library can retry. */
  async function downloadModel(spec: WeightSpec) {
    try {
      await loadModel(spec)
      setError('')
      setRetry(null)
    } catch (reason: unknown) {
      setError(
        reason instanceof Error ? reason.message : 'Не удалось скачать модель',
      )
      setRetry({ label: 'Повторить загрузку модели', run: () => void downloadModel(spec) })
    }
  }

  function selectScale(value: 2 | 4) {
    setScale(value)
  }

  async function forgetModel(spec: WeightSpec) {
    await removeCached(spec.id)
    if (modelRef.current?.key.startsWith(spec.id)) modelRef.current = null
    setWeightState((current) => ({
      ...current,
      [spec.id]: { state: 'idle', progress: 0, message: 'Не скачана' },
    }))
  }

  async function clearAllHistory() {
    await clearHistory()
    setHistory([])
    setConfirmClear(false)
  }

  function downloadResult() {
    if (!result || !image) return
    const link = document.createElement('a')
    link.href = result
    link.download = getExportName(image.name, scale, format)
    link.click()
  }

  function openViewer(url: string, title: string, file?: ViewerState['file'], owned = false) {
    // Release a previous viewer-owned URL before replacing the viewer state.
    if (viewer?.owned) URL.revokeObjectURL(viewer.url)
    setViewer({ url, title, file, owned })
    setZoom(false)
  }

  function closeViewer() {
    setViewer((current) => {
      if (current?.owned) URL.revokeObjectURL(current.url)
      return null
    })
    setZoom(false)
  }

  function downloadViewer() {
    if (!viewer?.file) return
    const link = document.createElement('a')
    link.href = viewer.url
    link.download = getExportName(viewer.file.name, viewer.file.scale, viewer.file.format)
    link.click()
  }

  async function openHistoryItem(item: HistoryItem) {
    const blob = await readHistoryFile(item.id)
    if (!blob) {
      setError('У этой записи изображение не сохранено на устройстве.')
      return
    }
    openViewer(
      URL.createObjectURL(blob),
      item.name,
      { name: item.name, scale: scaleOf(item.scale), format: formatFromMime(blob.type) },
      true,
    )
  }

  async function downloadHistoryItem(item: HistoryItem) {
    const blob = await readHistoryFile(item.id)
    if (!blob) {
      setError('У этой записи изображение не сохранено на устройстве.')
      return
    }
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = getExportName(item.name, scaleOf(item.scale), formatFromMime(blob.type))
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  const displayName = session?.user?.firstName || session?.user?.username || 'гость'
  const activeWeight = weightFor(scale, preset, kind)
  const activeKind = contentKinds.find((entry) => entry.id === kind) ?? contentKinds[0]
  const activeWeightState = activeWeight ? weightState[activeWeight.id] : undefined
  const activeCached = activeWeightState?.state === 'cached'
  const activePreset = presets.find((entry) => entry.id === preset) ?? presets[0]
  const activeCompressFormat = compressFormats.find((entry) => entry.id === cFormat) ?? compressFormats[0]
  const historyShare = Math.round((history.length / HISTORY_LIMIT) * 100)
  const targetKb = Number(cTarget)
  const targetOk = Number.isFinite(targetKb) && targetKb >= TARGET_MIN_KB && targetKb <= TARGET_MAX_KB

  return (
    <div className={`app-shell ${mode === 'kadr' ? 'is-kadr' : ''}`} id="top">
      <div className="app-stars" aria-hidden="true" />

      <header className="app-top">
        <span className="brand">
          <span className="brand-mark">N</span>
          <span className="brand-text">NoYume<span>Upscale</span></span>
        </span>
        <span className="who" title={signInError || undefined}>
          {displayName}
        </span>
      </header>

      <main className="main">
        <section className="intro">
          {mode === 'upscale' ? (
            <>
              <h1>Апскейл <em>2× и 4×</em></h1>
              <p>
                Real-CUGAN и Real-ESRGAN считают кадр прямо в браузере — изображение не
                уходит с устройства.
              </p>
            </>
          ) : mode === 'compress' ? (
            <>
              <h1>Сжатие фото <em>локально</em></h1>
              <p>
                Выберите формат и ширину — примерный размер файла покажем заранее.
              </p>
            </>
          ) : (
            <>
              <h1>Студия <em>«Кадр»</em></h1>
              <p>
                Обрезка видео и фото под один формат: кадрирование, время и пакетный
                экспорт на устройстве.
              </p>
            </>
          )}
        </section>

        <nav className="mode-tabs is-three" aria-label="Инструмент">
          <button
            className={`mode-tab ${mode === 'upscale' ? 'selected' : ''}`}
            type="button"
            onClick={() => setMode('upscale')}
          >
            Увеличить
          </button>
          <button
            className={`mode-tab ${mode === 'compress' ? 'selected' : ''}`}
            type="button"
            onClick={() => setMode('compress')}
          >
            Сжать
          </button>
          <button
            className={`mode-tab ${mode === 'kadr' ? 'selected' : ''}`}
            type="button"
            onClick={() => setMode('kadr')}
          >
            Кадр
          </button>
        </nav>

        {error && (
          <div role="alert" className="error-banner">
            <p>{error}</p>
            {retry && (
              <button
                className="button button-ghost small"
                type="button"
                onClick={() => retry.run()}
              >
                {retry.label}
              </button>
            )}
          </div>
        )}
        {signInError && (
          <p className="hint-banner">
            Telegram не вернул имя: {signInError}. Студия работает и так — файлы считаются
            на устройстве.
          </p>
        )}

        {mode === 'kadr' ? (
          <KadrStudio />
        ) : (
        <>
        <section className="card" ref={uploadRef} id="upload">
          <div className="card-head">
            <div>
              <span className="kicker">ИЗОБРАЖЕНИЕ</span>
              <h2 className="card-title">
                {mode === 'upscale' ? 'Что увеличиваем' : 'Что сжимаем'}
              </h2>
            </div>
            <span className="kicker">PNG · JPG · WEBP</span>
          </div>
          <button
            className={`upload-zone ${preview || batchFiles.length ? 'has-image' : ''}`}
            type="button"
            onClick={() => inputRef.current?.click()}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault()
              if (mode === 'upscale' && event.dataTransfer.files.length > 1) {
                chooseFiles(event.dataTransfer.files)
              } else {
                chooseFile(event.dataTransfer.files[0])
              }
            }}
          >
            {batchFiles.length > 0 ? (
              <>
                <span className="upload-icon"><Icon name="layers" /></span>
                <b>Выбрано файлов: {batchFiles.length}</b>
                <span>{batchFiles.map((file) => file.name).join(', ')}</span>
                <span className="change-image">Изменить</span>
              </>
            ) : preview ? (
              <>
                <img className="image-preview" src={preview} alt="Предпросмотр выбранного изображения" />
                <span className="image-info">
                  <b>{image?.name}</b>
                  <small>
                    {sourceSize.width && sourceSize.height
                      ? `${sourceSize.width} × ${sourceSize.height} px · ${((image?.size || 0) / 1024 / 1024).toFixed(2)} MB`
                      : ''}
                  </small>
                </span>
                <span className="change-image">Изменить</span>
              </>
            ) : (
              <>
                <span className="upload-icon"><Icon name="upload" /></span>
                <b>Выберите файл или перетащите сюда</b>
                <span>Изображение останется на вашем устройстве</span>
              </>
            )}
          </button>
          <input
            ref={inputRef}
            className="visually-hidden"
            type="file"
            accept="image/*"
            multiple={mode === 'upscale'}
            onChange={(event) => {
              if (mode === 'upscale') chooseFiles(event.target.files)
              else chooseFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
        </section>

        {mode === 'compress' && (
          <section className="card">
            <div className="setting-label">
              <span>ФОРМАТ</span>
              <small>{activeCompressFormat.note}</small>
            </div>
            <div className="preset-row is-three">
              {compressFormats.map((entry) => (
                <button
                  key={entry.id}
                  className={`choice ${cFormat === entry.id ? 'selected' : ''}`}
                  type="button"
                  onClick={() => setCFormat(entry.id)}
                >
                  {entry.label}
                </button>
              ))}
            </div>

            <div className="setting-divider" />

            <div className="setting-label">
              <span>ШИРИНА</span>
              <small>
                Если фото шире — уменьшим с сохранением пропорций. Пусто — оставить
                исходный размер.
              </small>
            </div>
            <div className="inline-field">
              <input
                type="number"
                min="64"
                inputMode="numeric"
                placeholder="как есть"
                value={cMaxWidth}
                onChange={(event) => setCMaxWidth(event.target.value)}
              />
              <span>px</span>
            </div>
            <div className="quick-chips">
              {['1080', '1280', '1920', '2048'].map((value) => (
                <button
                  key={value}
                  className={`chip ${cMaxWidth === value ? 'selected' : ''}`}
                  type="button"
                  onClick={() => setCMaxWidth(cMaxWidth === value ? '' : value)}
                >
                  {value} px
                </button>
              ))}
            </div>

            <div className="setting-divider" />

            <div className="setting-label">
              <span>РЕЖИМ</span>
              <small>
                {cMode === 'quality'
                  ? 'Качество задаёте вручную — примерный размер посчитаем сразу.'
                  : 'Нужный размер файла — подберём максимальное качество и при необходимости уменьшим ширину.'}
              </small>
            </div>
            <div className="preset-row">
              <button
                className={`choice ${cMode === 'quality' ? 'selected' : ''}`}
                type="button"
                onClick={() => setCMode('quality')}
              >
                Качество
              </button>
              <button
                className={`choice ${cMode === 'target' ? 'selected' : ''}`}
                type="button"
                onClick={() => setCMode('target')}
              >
                Нужный размер
              </button>
            </div>

            {cMode === 'quality' ? (
              cFormat === 'image/png' ? (
                <p className="compact-note">
                  PNG сохраняется без потерь: качество не меняется, размер уменьшает только
                  ширина выше.
                </p>
              ) : (
                <label className="alpha-row c-row">
                  <span>
                    Качество
                    <small>Больше — чище картинка и тяжелее файл.</small>
                  </span>
                  <input
                    type="range"
                    min="0.3"
                    max="0.95"
                    step="0.01"
                    value={cQuality}
                    onChange={(event) => setCQuality(Number(event.target.value))}
                  />
                  <b>{Math.round(cQuality * 100)}%</b>
                </label>
              )
            ) : (
              <div className="target-row">
                <input
                  type="number"
                  min={TARGET_MIN_KB}
                  max={TARGET_MAX_KB}
                  inputMode="numeric"
                  value={cTarget}
                  onChange={(event) => setCTarget(event.target.value)}
                />
                <span>КБ</span>
              </div>
            )}

            <div className="estimate-row" role="status">
              {cMode === 'target' ? (
                targetOk ? (
                  <>
                    Цель: <b>{Math.round(targetKb)} КБ</b> · качество и ширина подберутся под
                    цель автоматически
                  </>
                ) : (
                  `Укажите размер от ${TARGET_MIN_KB} КБ до ${Math.round(TARGET_MAX_KB / 1024)} МБ.`
                )
              ) : cEstimating ? (
                'Считаем предполагаемый размер…'
              ) : cEstimate !== null && image ? (
                <>
                  Примерно <b>{formatBytes(cEstimate)}</b> · было {formatBytes(image.size)} ·{' '}
                  экономия {savingShare(image.size, cEstimate)}%
                </>
              ) : image ? (
                'Предполагаемый размер появится здесь.'
              ) : (
                'Сначала выберите изображение.'
              )}
            </div>

            <button
              className="button button-primary block process-button"
              type="button"
              disabled={!image || processing || (cMode === 'target' && !targetOk)}
              onClick={() => void processCompress()}
            >
              <Icon name="layers" /> {processing ? 'Сжимаем…' : 'Сжать изображение'}
            </button>
            {!image && <p className="button-hint">Сначала выберите изображение</p>}
          </section>
        )}

        {mode === 'upscale' && (
        <section className="card">
          <div className="setting-label">
            <span>ТИП КОНТЕНТА</span>
            <small>{activeKind.note}</small>
          </div>
          <div className="preset-row">
            {contentKinds.map((entry) => (
              <button
                key={entry.id}
                className={`choice ${kind === entry.id ? 'selected' : ''}`}
                type="button"
                onClick={() => setKind(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>

          <div className="setting-divider" />

          <div className="setting-label">
            <span>ПРЕСЕТ</span>
            <small>{activePreset.note}</small>
          </div>
          <div className="preset-row">
            {presets.map((entry) => (
              <button
                key={entry.id}
                className={`choice ${preset === entry.id ? 'selected' : ''}`}
                type="button"
                onClick={() => setPreset(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>

          <div className="setting-divider" />

          <div className="setting-pair">
            <div className="scale-block">
              <div className="setting-label">
                <span>МАСШТАБ</span>
                <small>{scale === 2 ? 'Быстрее' : 'Максимум'}</small>
              </div>
              <div className="scale-options">
                {([2, 4] as const).map((value) => (
                  <button
                    key={value}
                    className={`scale-option ${scale === value ? 'selected' : ''}`}
                    type="button"
                    onClick={() => selectScale(value)}
                  >
                    <b>{value}×</b>
                  </button>
                ))}
              </div>
            </div>
            <div className="scale-block">
              <div className="setting-label">
                <span>СЧИТАТЬ НА</span>
                <small>{gpu ? (gpu.webgpu ? 'WebGPU доступен' : 'только WASM') : '…'}</small>
              </div>
              <div className="scale-options">
                {(['wasm', 'webgpu'] as const).map((value) => (
                  <button
                    key={value}
                    className={`scale-option is-text ${backend === value ? 'selected' : ''}`}
                    type="button"
                    disabled={value === 'webgpu' && !gpu?.webgpu}
                    onClick={() => setBackend(value)}
                  >
                    {value === 'wasm' ? 'WASM' : 'GPU'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="setting-divider" />

          <label className="alpha-row">
            <span>
              Сила модели (alpha)
              <small>1 — полная сила пресета, меньше — мягче результат</small>
            </span>
            <input
              type="range"
              min="0.2"
              max="1"
              step="0.05"
              value={alpha}
              onChange={(event) => setAlpha(Number(event.target.value))}
            />
            <b>{alpha.toFixed(2)}</b>
          </label>

          <div className="export-row">
            <label>
              Формат
              <select value={format} onChange={(event) => setFormat(event.target.value as OutputFormat)}>
                <option value="image/png">PNG</option>
                <option value="image/jpeg">JPG</option>
                <option value="image/webp">WebP</option>
              </select>
            </label>
            <label>
              Качество
              <input
                type="range"
                min="0.6"
                max="1"
                step="0.01"
                value={quality}
                onChange={(event) => setQuality(Number(event.target.value))}
              />
              <b>{Math.round(quality * 100)}%</b>
            </label>
          </div>

          <button
            className="button button-primary block process-button"
            type="button"
            disabled={(!image && batchFiles.length === 0) || processing}
            onClick={() => (batchFiles.length > 0 ? void processBatch() : void processImage())}
          >
            <Icon name="spark" />{' '}
            {processing
              ? batchProgress
                ? `Обрабатываем ${batchProgress.done} из ${batchProgress.total}…`
                : activeWeightState?.state === 'busy'
                  ? `Скачиваем модель… ${Math.round(activeWeightState.progress * 100)}%`
                  : aiProgress
                    ? `Обрабатываем локально… ${Math.round(aiProgress * 100)}%`
                    : 'Обрабатываем локально…'
              : batchFiles.length > 0
                ? `Увеличить ${batchFiles.length} фото`
                : 'Увеличить изображение'}
          </button>
          {!image && batchFiles.length === 0 && (
            <p className="button-hint">Сначала выберите изображение</p>
          )}
          {activeWeight && (
            <p className="model-hint">
              {activeWeight.name} · {formatBytes(activeWeight.bytes)} ·{' '}
              {activeCached ? 'уже в кэше' : 'скачается при обработке'}
            </p>
          )}
        </section>
        )}

        {mode === 'compress' && cResult && (
          <section className="card result-card">
            <div className="card-head">
              <div>
                <span className="kicker">РЕЗУЛЬТАТ</span>
                <h2 className="card-title">Было и стало</h2>
              </div>
              <button className="button button-ghost small" type="button" onClick={downloadCompressed}>
                <Icon name="download" /> Скачать
              </button>
            </div>
            <div className="comparison">
              <figure>
                <img src={preview} alt="Оригинал" />
                <figcaption>
                  Было · {sourceSize.width} × {sourceSize.height} · {formatBytes(image?.size || 0)}
                </figcaption>
              </figure>
              <figure>
                <button
                  className="figure-zoom"
                  type="button"
                  onClick={() =>
                    openViewer(cResult.url, `${cResult.name} · ${formatBytes(cResult.bytes)}`)
                  }
                >
                  <img src={cResult.url} alt="Сжатый результат" />
                </button>
                <figcaption>
                  Стало · {cResult.width} × {cResult.height} · {formatBytes(cResult.bytes)}
                </figcaption>
              </figure>
            </div>
            <p className="result-note">
              {cResult.bytes <= (image?.size || 0)
                ? `Файл меньше на ${savingShare(image?.size || 0, cResult.bytes)}% (${formatBytes(image?.size || 0)} → ${formatBytes(cResult.bytes)}).`
                : `Файл получился больше исходного (${formatBytes(image?.size || 0)} → ${formatBytes(cResult.bytes)}). Попробуйте WebP или меньшее качество.`}{' '}
              {cFormat === 'image/png'
                ? 'PNG сохранён без потерь.'
                : `Качество кодирования: ${Math.round(cResult.quality * 100)}%.`}{' '}
              {cResult.fitted
                ? ''
                : 'Уложиться в цель не удалось даже при сильном уменьшении — выберите размер побольше или формат WebP.'}
            </p>
          </section>
        )}

        {mode === 'upscale' && batchResults.length > 0 && (
          <section className="card result-card">
            <div className="card-head">
              <div>
                <span className="kicker">ПАКЕТНЫЙ РЕЗУЛЬТАТ</span>
                <h2 className="card-title">Готово: {batchResults.length} из {batchFiles.length}</h2>
              </div>
            </div>
            <div className="history-list">
              {batchResults.map((item) => (
                <div className="history-item" key={item.url}>
                  <button
                    className="history-thumb-button"
                    type="button"
                    onClick={() => openViewer(item.url, item.name)}
                    aria-label={`Открыть ${item.name}`}
                  >
                    <img className="history-thumb" src={item.url} alt="" />
                  </button>
                  <div className="history-body">
                    <b>{item.name}</b>
                    <small>
                      {item.width} × {item.height} · {scale}× · {formatLabel(format)}
                    </small>
                    <div className="history-actions">
                      <button
                        className="button button-ghost small"
                        type="button"
                        onClick={() => openViewer(item.url, item.name)}
                      >
                        <Icon name="image" /> Открыть
                      </button>
                      <button
                        className="button button-ghost small"
                        type="button"
                        onClick={() => downloadBatchResult(item)}
                      >
                        <Icon name="download" /> Скачать
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <p className="result-hint">
              Файлы обработаны по очереди. Нажмите «Скачать» у каждого файла.
            </p>
          </section>
        )}

        {mode === 'upscale' && result && (
          <section className="card result-card">
            <div className="card-head">
              <div>
                <span className="kicker">РЕЗУЛЬТАТ</span>
                <h2 className="card-title">До и после</h2>
              </div>
              <button className="button button-ghost small" type="button" onClick={downloadResult}>
                <Icon name="download" /> Скачать
              </button>
            </div>
            <div className="comparison">
              <figure>
                <button
                  className="figure-zoom"
                  type="button"
                  onClick={() => openViewer(preview, `Оригинал · ${image?.name ?? 'кадр'}`)}
                >
                  <img src={preview} alt="Оригинал" />
                </button>
                <figcaption>Оригинал · {sourceSize.width} × {sourceSize.height}</figcaption>
              </figure>
              <figure>
                <button
                  className="figure-zoom"
                  type="button"
                  onClick={() =>
                    openViewer(result, `${scale}× · ${resultSize.width} × ${resultSize.height}`, {
                      name: image?.name ?? 'image.png',
                      scale,
                      format,
                    })
                  }
                >
                  <img src={result} alt="Результат увеличения" />
                </button>
                <figcaption>{scale}× · {resultSize.width} × {resultSize.height}</figcaption>
              </figure>
            </div>
            <p className="result-hint">
              Нажмите на кадр, чтобы открыть его на весь экран и рассмотреть разницу в деталях.
            </p>
            <p className="result-note">
              Движок: {resultEngine || engineLabels.canvas}.{' '}
              {resultEngineId === 'canvas'
                ? runtimeError
                  ? `Нейросеть не запустилась (${runtimeError}), поэтому кадр увеличен интерполяцией браузера — без восстановления деталей.`
                  : 'Это интерполяция браузера без восстановления мелких деталей.'
                : 'Модель работала на вашем устройстве, изображение не покидало браузер.'}
            </p>
          </section>
        )}

        {mode === 'upscale' && (
        <section className="card compact">
          <div className="card-head">
            <span className="stat-label"><Icon name="clock" /> ИСТОРИЯ</span>
            {history.length > 0 && (
              <button
                className="text-link is-muted"
                type="button"
                onClick={() => (confirmClear ? void clearAllHistory() : setConfirmClear(true))}
              >
                {confirmClear ? 'Точно удалить?' : 'Очистить'}
              </button>
            )}
          </div>
          <p className="compact-note">
            {history.length
              ? `${history.length} из ${HISTORY_LIMIT} записей в IndexedDB этого браузера. На другом устройстве или в другом браузере список будет пустым.`
              : `Записи живут только здесь — в этом приложении на этом устройстве. Хранится не больше ${HISTORY_LIMIT}.`}
          </p>
          {history.length ? (
            <div className="history-list">
              {history.map((item) => (
                <div className="history-item" key={item.id}>
                  <button
                    className="history-thumb-button"
                    type="button"
                    onClick={() => void openHistoryItem(item)}
                    aria-label={`Открыть ${item.name}`}
                  >
                    <HistoryThumb id={item.id} hasFile={item.hasFile} />
                  </button>
                  <div className="history-body">
                    <b>{item.name}</b>
                    <small>
                      {item.sourceWidth} × {item.sourceHeight} → {item.resultWidth} × {item.resultHeight} · {item.scale}× · {item.format}
                    </small>
                    <small className="history-when">
                      {new Date(item.date).toLocaleString('ru-RU')}
                      {item.hasFile ? '' : ' · изображение не сохранено'}
                    </small>
                    <div className="history-actions">
                      <button
                        className="button button-ghost small"
                        type="button"
                        disabled={!item.hasFile}
                        onClick={() => void openHistoryItem(item)}
                      >
                        <Icon name="image" /> Открыть
                      </button>
                      <button
                        className="button button-ghost small"
                        type="button"
                        disabled={!item.hasFile}
                        onClick={() => void downloadHistoryItem(item)}
                      >
                        <Icon name="download" /> Скачать
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <span><Icon name="image" /></span>
              <b>Пока здесь пусто</b>
              <p>Результат первой обработки появится здесь и останется на устройстве.</p>
              <button
                className="button button-ghost"
                type="button"
                onClick={() => uploadRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                К загрузке <Icon name="arrow" />
              </button>
            </div>
          )}
          {history.length > 0 && (
            <div className="progress" role="img" aria-label={`${historyShare}% лимита истории занято`}>
              <span style={{ width: `${historyShare}%` }} />
            </div>
          )}
        </section>
        )}

        {mode === 'upscale' && (
        <section className="card compact">
          <div className="card-head">
            <span className="stat-label"><Icon name="layers" /> МОДЕЛИ</span>
            <span className="kicker">ONNX {ORT_VERSION}</span>
          </div>
          <p className="compact-note">
            Файлы с Hugging Face, проверяются по размеру и SHA-256 и остаются в кэше браузера.
            Модель нужного пресета скачивается при обработке.
          </p>
          {allWeights.map((spec) => {
            const state = weightState[spec.id]
            const busy = state?.state === 'busy'
            const ready = state?.state === 'cached'
            const percent = Math.round((state?.progress ?? 0) * 100)
            return (
              <div className="model-row" key={spec.id}>
                <span className="model-icon">{ready ? '✧' : '◇'}</span>
                <div>
                  <b>{spec.name}</b>
                  <small>{spec.note}</small>
                  <small className="model-meta">
                    {spec.scale}× · {formatBytes(spec.bytes)} · {spec.license}
                  </small>
                  <small className="model-meta">{state?.message ?? 'Не скачана'}</small>
                  {busy && (
                    <div className="progress model-progress" role="img" aria-label={`Скачано ${percent}%`}>
                      <span style={{ width: `${percent}%` }} />
                    </div>
                  )}
                  <div className="model-actions">
                    <button
                      className="button button-ghost small"
                      type="button"
                      disabled={busy}
                      onClick={() => void downloadModel(spec)}
                    >
                      <Icon name="download" /> {ready ? 'Проверить заново' : 'Скачать'}
                    </button>
                    {ready && (
                      <button
                        className="button button-ghost small"
                        type="button"
                        onClick={() => void forgetModel(spec)}
                      >
                        Удалить из кэша
                      </button>
                    )}
                  </div>
                </div>
                <span className={`coming-chip ${ready ? 'is-ready' : ''}`}>
                  {ready ? 'В КЭШЕ' : busy ? 'ЗАГРУЗКА' : 'НЕ СКАЧАНА'}
                </span>
              </div>
            )
          })}
          <p className="compact-note">
            {gpu?.message ?? 'Проверяем поддержку WebGPU…'} Для аниме — Real-CUGAN,
            для фото — Real-ESRGAN; выбор типа контента выше решает, какая модель
            работает.
          </p>
        </section>
        )}
        </>
        )}

        <footer className="foot">
          <span>NoYume Upscale · всё считается на устройстве</span>
        </footer>
      </main>

      {viewer && (
        <div className="lightbox" role="dialog" aria-modal="true" aria-label={viewer.title}>
          <div className="lightbox-bar">
            <b>{viewer.title}</b>
            <div className="lightbox-actions">
              {viewer.file && (
                <button className="button button-ghost small" type="button" onClick={downloadViewer}>
                  <Icon name="download" /> Скачать
                </button>
              )}
              <button className="button button-ghost small" type="button" onClick={closeViewer}>
                <Icon name="close" /> Закрыть
              </button>
            </div>
          </div>
          <div className={`lightbox-stage ${zoom ? 'is-actual' : ''}`}>
            <img
              src={viewer.url}
              alt={viewer.title}
              onClick={() => setZoom((value) => !value)}
            />
          </div>
          <p className="lightbox-hint">
            {zoom
              ? 'Масштаб 1:1 — прокручивайте кадр, чтобы рассмотреть детали'
              : 'Нажмите на изображение, чтобы увидеть пиксели 1:1'}
          </p>
        </div>
      )}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
