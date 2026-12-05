import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Session } from '../shared/types'
import { downloadWeight, findCached, readCached, removeCached } from './ai/cache'
import { openCugan, upscaleWithCugan, type CuganModel } from './ai/cugan'
import { createWeightKeeper } from './ai/ensure'
import { detectGpu, loadOrt, ORT_VERSION, type GpuInfo } from './ai/runtime'
import { formatBytes, realCuganWeights, weightFor, type WeightSpec } from './ai/spec'
import {
  engineLabels,
  imageKinds,
  renderCanvas,
  renderPixels,
  type EngineId,
  type ImageKind,
} from './engine'
import {
  addHistory,
  HISTORY_LIMIT,
  loadHistory,
  readHistoryFile,
  type HistoryItem,
} from './history'
import { getExportName, planUpscale, type OutputFormat } from './upscale'
import './style.css'

type TelegramWebApp = {
  initData?: string
  ready?: () => void
  expand?: () => void
  platform?: string
  BackButton?: { show: () => void; hide: () => void; onClick: (fn: () => void) => void }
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

const tabs = [
  { id: 'home', label: 'Главная', icon: 'home' },
  { id: 'tools', label: 'Инструменты', icon: 'spark' },
  { id: 'models', label: 'Модели', icon: 'layers' },
  { id: 'history', label: 'История', icon: 'clock' },
  { id: 'profile', label: 'Профиль', icon: 'user' },
] as const

type Tab = (typeof tabs)[number]['id']
type IconName =
  | 'home'
  | 'spark'
  | 'layers'
  | 'clock'
  | 'user'
  | 'bell'
  | 'menu'
  | 'arrow'
  | 'shield'
  | 'image'
  | 'device'
  | 'check'
  | 'upload'
  | 'download'

const iconPaths: Record<IconName, string> = {
  home: 'M4 10.5 12 4l8 6.5V20H4z',
  spark: 'M12 4v4M12 16v4M4 12h4M16 12h4M6.6 6.6l2.6 2.6M14.8 14.8l2.6 2.6M17.4 6.6l-2.6 2.6M9.2 14.8l-2.6 2.6',
  layers: 'M12 4.5 4 8.6l8 4.1 8-4.1-8-4.1ZM4 12.8l8 4.1 8-4.1M4 16.8l8 4.1 8-4.1',
  clock: 'M12 7.5V12l3 1.8M4.6 12a7.4 7.4 0 1 0 2.2-5.2M4.4 4.6v3.6h3.6',
  user: 'M12 4.5a3.6 3.6 0 1 1 0 7.2 3.6 3.6 0 0 1 0-7.2ZM4.8 20c.6-3.3 3.5-5.4 7.2-5.4s6.6 2.1 7.2 5.4',
  bell: 'M12 4.5a5 5 0 0 1 5 5v3.4l1.4 2.6H5.6L7 12.9V9.5a5 5 0 0 1 5-5ZM10.2 18.4a1.9 1.9 0 0 0 3.6 0',
  menu: 'M4.5 7h15M4.5 12h15M4.5 17h15',
  arrow: 'M5 12h13M13 7l5 5-5 5',
  shield: 'M12 3.6 5.4 6v5.2c0 4.1 2.8 7.8 6.6 9.2 3.8-1.4 6.6-5.1 6.6-9.2V6L12 3.6Z',
  image: 'M4 5.5h16v13H4zM4 15l4.6-4.4 3.2 3 2.7-2.6L20 15.5M15.6 9.2h.01',
  device: 'M8 3.5h8v17H8zM10.8 18h2.4',
  check: 'M5 12.5l4.4 4.3L19 7.5',
  upload: 'M12 16.5V5M7.5 9.5 12 5l4.5 4.5M5 19.5h14',
  download: 'M12 4.5v11.5M7.5 11.5 12 16l4.5-4.5M5 19.5h14',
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
  const [activeTab, setActiveTab] = useState<Tab>('home')
  const [image, setImage] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [result, setResult] = useState('')
  const [sourceSize, setSourceSize] = useState({ width: 0, height: 0 })
  const [resultSize, setResultSize] = useState({ width: 0, height: 0 })
  const [resultEngine, setResultEngine] = useState('')
  const [scale, setScale] = useState<2 | 4>(2)
  const [kind, setKind] = useState<ImageKind>('Anime')
  const [format, setFormat] = useState<OutputFormat>('image/png')
  const [quality, setQuality] = useState(0.92)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState('')
  const [resultEngineId, setResultEngineId] = useState<EngineId>('canvas')
  const [gpu, setGpu] = useState<GpuInfo | null>(null)
  const [weightState, setWeightState] = useState<Record<string, WeightState>>({})
  const [aiEnabled, setAiEnabled] = useState(true)
  const [backend, setBackend] = useState<'wasm' | 'webgpu'>('wasm')
  const [aiProgress, setAiProgress] = useState(0)
  const [viewer, setViewer] = useState<ViewerState | null>(null)
  const [zoom, setZoom] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const uploadRef = useRef<HTMLElement>(null)
  const modelRef = useRef<{ key: string; model: CuganModel } | null>(null)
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
          setError(
            reason instanceof Error ? reason.message : 'Ошибка загрузки',
          )
      }
    }

    void start()
    void loadHistory().then((items) => live && setHistory(items))
    return () => {
      live = false
    }
  }, [])

  // Probe the GPU once and remember which weights are already on this device.
  useEffect(() => {
    let live = true
    void detectGpu().then((info) => live && setGpu(info))
    void Promise.all(
      realCuganWeights.map(async (spec) => ({ id: spec.id, hit: await findCached(spec.id) })),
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
    const element = new Image()
    element.onload = () =>
      setSourceSize({ width: element.naturalWidth, height: element.naturalHeight })
    element.src = url
    return () => {
      URL.revokeObjectURL(url)
      element.onload = null
    }
  }, [image])

  useEffect(() => () => {
    if (result) URL.revokeObjectURL(result)
  }, [result])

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

  // The Telegram back button mirrors the in-app tabs.
  useEffect(() => {
    const back = window.Telegram?.WebApp?.BackButton
    if (!back) return
    if (activeTab === 'home') back.hide()
    else back.show()
    back.onClick(() => setActiveTab('home'))
  }, [activeTab])

  function chooseFile(file?: File) {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setError('Выберите файл изображения')
      return
    }
    setError('')
    setResult('')
    setImage(file)
  }

  async function processImage() {
    if (!image || processing) return
    setProcessing(true)
    setError('')
    const sourceUrl = URL.createObjectURL(image)
    try {
      const source = new Image()
      source.src = sourceUrl
      await source.decode()
      const sourcePixels = {
        width: source.naturalWidth,
        height: source.naturalHeight,
      }
      const plan = planUpscale(sourcePixels, scale)
      if (!plan.allowed) throw new Error(plan.reason)

      // The chosen tool decides which model runs, so the weights follow the
      // choice: a missing file is downloaded here, a saved one is reused.
      const spec = aiEnabled ? weightFor(scale) : undefined
      const weights = spec ? await loadModel(spec) : null
      let rendered: { blob: Blob; width: number; height: number }
      let engineName = engineLabels.canvas
      let engine: EngineId = 'canvas'

      if (spec && weights) {
        const useWebGPU = backend === 'webgpu' && Boolean(gpu?.webgpu)
        const key = `${spec.id}:${useWebGPU ? 'webgpu' : 'wasm'}`
        if (modelRef.current?.key !== key) {
          setAiProgress(0)
          const ort = await loadOrt()
          modelRef.current = {
            key,
            model: await openCugan(ort, weights, spec, { useWebGPU }),
          }
        }
        const pixels = await upscaleWithCugan(
          source,
          sourcePixels.width,
          sourcePixels.height,
          modelRef.current.model,
          {
            tile: 192,
            overlap: 12,
            onProgress: (done, total) => setAiProgress(total ? done / total : 0),
          },
        )
        rendered = await renderPixels(pixels, format, quality)
        engine = modelRef.current.model.backend === 'webgpu' ? 'onnx-webgpu' : 'onnx-wasm'
        engineName = `${spec.name} · ${modelRef.current.model.backend === 'webgpu' ? 'WebGPU' : 'WASM'}`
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
        modelKind: engineName,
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
      URL.revokeObjectURL(sourceUrl)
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

  /** Loading happens on its own when a tool is chosen; the library can also retry. */
  async function downloadModel(spec: WeightSpec) {
    try {
      await loadModel(spec)
      setError('')
    } catch (reason: unknown) {
      setError(
        reason instanceof Error ? reason.message : 'Не удалось скачать модель',
      )
    }
  }

  function selectScale(value: 2 | 4) {
    setScale(value)
    const spec = weightFor(value)
    if (aiEnabled && spec && weightState[spec.id]?.state !== 'cached')
      void downloadModel(spec)
  }

  async function forgetModel(spec: WeightSpec) {
    await removeCached(spec.id)
    if (modelRef.current?.key.startsWith(spec.id)) modelRef.current = null
    setWeightState((current) => ({
      ...current,
      [spec.id]: { state: 'idle', progress: 0, message: 'Не скачана' },
    }))
  }

  function downloadResult() {
    if (!result || !image) return
    const link = document.createElement('a')
    link.href = result
    link.download = getExportName(image.name, scale, format)
    link.click()
  }

  function openViewer(url: string, title: string, file?: ViewerState['file'], owned = false) {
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

  const displayName =
    session?.user?.firstName || session?.user?.username || 'гость'
  const historyShare = Math.round((history.length / HISTORY_LIMIT) * 100)
  const pageTitle =
    activeTab === 'home' ? 'Студия' : tabs.find((tab) => tab.id === activeTab)?.label
  const activeWeight = weightFor(scale)
  const activeCached = activeWeight
    ? weightState[activeWeight.id]?.state === 'cached'
    : false
  const activeWeightState = activeWeight ? weightState[activeWeight.id] : undefined
  const aiActive = aiEnabled && Boolean(activeWeight) && activeCached
  const signedIn = Boolean(session?.user)

  return (
    <div className="app-shell" id="top">
      <div className="app-stars" aria-hidden="true" />

      <header className="app-top">
        <a className="brand" href="#top" onClick={() => setActiveTab('home')} aria-label="NoYume Upscale — главная">
          <span className="brand-mark">N</span>
          <span className="brand-text">NoYume<span>Upscale</span></span>
        </a>
        <div className="top-actions">
          <button className="icon-button" type="button" aria-label="Уведомления" disabled>
            <Icon name="bell" />
            <i className="dot" />
          </button>
          <span className="lang-chip">RU</span>
          <button className="icon-button" type="button" aria-label="Открыть профиль" onClick={() => setActiveTab('profile')}>
            <Icon name="menu" />
          </button>
        </div>
      </header>

      <main className="main">
        {error && <p role="alert" className="error-banner">{error}</p>}
        {signInError && activeTab === 'profile' && (
          <p role="alert" className="error-banner">{signInError}</p>
        )}

        {activeTab === 'home' && (
          <>
            <section className="greeting">
              <h1>
                Добро пожаловать
                <br />в <em>NoYume Upscale</em>!
              </h1>
              <span className="tier"><Icon name="spark" /> Free</span>
            </section>

            <section className="card card-notice">
              <span className="card-icon is-amber"><Icon name="shield" /></span>
              <div>
                <h2>Файлы остаются у вас</h2>
                <p>Обработка идёт прямо на устройстве. Изображения не загружаются на сервер и не покидают браузер.</p>
                <button className="text-link" type="button" onClick={() => uploadRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>
                  Загрузить изображение <Icon name="arrow" />
                </button>
              </div>
            </section>

            <section className="card card-sub" aria-labelledby="sub-title">
              <div className="card-head">
                <span className="status"><i /> Активна</span>
                <button className="text-link is-muted" type="button" onClick={() => setActiveTab('profile')}>
                  Управление <Icon name="arrow" />
                </button>
              </div>
              <h2 id="sub-title" className="sub-title"><span className="sub-icon">✦</span> Бесплатный</h2>
              <div className="stats">
                <div className="stat">
                  <span className="stat-label"><Icon name="spark" /> ДВИЖОК</span>
                  <b>{aiActive ? 'Real-CUGAN' : 'Canvas'}</b>
                  <small>{aiActive ? `ONNX Runtime · ${backend === 'webgpu' && gpu?.webgpu ? 'WebGPU' : 'WASM'}` : 'Модель не подключена'}</small>
                </div>
                <div className="stat">
                  <span className="stat-label"><Icon name="image" /> ФОРМАТЫ</span>
                  <b>3</b>
                  <small>PNG · JPG · WebP</small>
                </div>
              </div>
              <button className="button button-primary block" type="button" onClick={() => uploadRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>
                Выбрать изображение <Icon name="arrow" />
              </button>
            </section>

            <section className="card upload-card" ref={uploadRef} id="upload">
              <div className="card-head">
                <div>
                  <span className="kicker">НАЧАТЬ ОБРАБОТКУ</span>
                  <h2 className="card-title">Изображение</h2>
                </div>
                <span className="kicker">PNG · JPG · WEBP</span>
              </div>
              <button
                className={`upload-zone ${preview ? 'has-image' : ''}`}
                type="button"
                onClick={() => inputRef.current?.click()}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => { event.preventDefault(); chooseFile(event.dataTransfer.files[0]) }}
              >
                {preview ? (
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
              <input ref={inputRef} className="visually-hidden" type="file" accept="image/*" onChange={(event) => chooseFile(event.target.files?.[0])} />
            </section>

            <section className="card settings-card">
              <div className="setting-label">
                <span>ПРЕСЕТ МОДЕЛИ</span>
                <small>Пресет и масштаб выбирают, какая модель обработает кадр</small>
              </div>
              <div className="choice-row">
                {imageKinds.map((item) => (
                  <button key={item} className={`choice ${kind === item ? 'selected' : ''}`} type="button" onClick={() => setKind(item)}>
                    {item}
                  </button>
                ))}
              </div>
              <div className="engine-box">
                <div className="engine-head">
                  <b>AI-движок</b>
                  <span className={`coming-chip ${aiActive ? 'is-ready' : ''}`}>
                    {aiActive ? 'РАБОТАЕТ' : 'CANVAS'}
                  </span>
                </div>
                <p className="engine-note">
                  {gpu?.message ?? 'Проверяем поддержку WebGPU…'}
                  {activeWeight
                    ? ` Пресету «${kind}» соответствует ${activeWeight.name} (${formatBytes(activeWeight.bytes)}).`
                    : ''}
                  {activeWeightState && activeWeightState.state !== 'cached'
                    ? ` ${activeWeightState.message}.`
                    : ''}
                  {activeWeight && !activeCached && !activeWeightState
                    ? ' Модель скачается автоматически при выборе масштаба.'
                    : ''}
                </p>
                <div className="engine-actions">
                  <button
                    className={`choice ${aiActive ? 'selected' : ''}`}
                    type="button"
                    disabled={!activeWeight}
                    onClick={() => setAiEnabled((value) => !value)}
                  >
                    {aiActive ? 'AI включён' : 'AI выключен'}
                  </button>
                  <button className="text-link" type="button" onClick={() => setActiveTab('models')}>
                    Модели <Icon name="arrow" />
                  </button>
                </div>
                <div className="engine-backend">
                  <span>Считать на</span>
                  {(['wasm', 'webgpu'] as const).map((value) => (
                    <button
                      key={value}
                      className={`choice ${backend === value ? 'selected' : ''}`}
                      type="button"
                      disabled={value === 'webgpu' && !gpu?.webgpu}
                      onClick={() => setBackend(value)}
                    >
                      {value === 'wasm' ? 'WASM' : 'WebGPU'}
                    </button>
                  ))}
                </div>
                <p className="engine-note">
                  WASM — рабочий вариант: на замере Real-CUGAN на нём в разы быстрее.
                  WebGPU включён, но на части GPU медленнее — проверяйте на своих кадрах.
                </p>
              </div>

              <div className="setting-divider" />

              <div className="scale-block">
                <div className="setting-label">
                  <span>МАСШТАБ</span>
                  <small>Итоговое разрешение</small>
                </div>
                <div className="scale-options">
                  {([2, 4] as const).map((value) => (
                    <button key={value} className={`scale-option ${scale === value ? 'selected' : ''}`} type="button" onClick={() => selectScale(value)}>
                      <b>{value}×</b>
                      <span>{value === 2 ? 'Быстрее' : 'Максимум'}</span>
                    </button>
                  ))}
                </div>
              </div>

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
                  <input type="range" min="0.6" max="1" step="0.01" value={quality} onChange={(event) => setQuality(Number(event.target.value))} />
                  <b>{Math.round(quality * 100)}%</b>
                </label>
              </div>

              <button className="button button-primary block process-button" type="button" disabled={!image || processing} onClick={() => void processImage()}>
                <Icon name="spark" />{' '}
                {processing
                  ? activeWeightState?.state === 'busy'
                    ? `Скачиваем модель… ${Math.round(activeWeightState.progress * 100)}%`
                    : aiProgress
                      ? `Обрабатываем локально… ${Math.round(aiProgress * 100)}%`
                      : 'Обрабатываем локально…'
                  : 'Увеличить изображение'}
              </button>
              {!image && <p className="button-hint">Сначала выберите изображение</p>}
            </section>

            {result && (
              <section className="card result-card">
                <div className="card-head">
                  <div>
                    <span className="kicker">РЕЗУЛЬТАТ ГОТОВ</span>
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
                    ? 'Это интерполяция браузера без восстановления мелких деталей — для нейросетевого апскейла скачайте модель Real-CUGAN в разделе «Модели».'
                    : 'Модель работала на вашем устройстве, изображение не покидало браузер.'}
                </p>
              </section>
            )}

            <section className="card">
              <div className="card-head">
                <span className="stat-label"><Icon name="clock" /> ИСТОРИЯ</span>
                <span className="pill-live">{history.length} / {HISTORY_LIMIT}</span>
              </div>
              <div className="big-row">
                <b>{history.length}</b>
                <small>записей на устройстве</small>
              </div>
              <div className="progress" role="img" aria-label={`${history.length} из ${HISTORY_LIMIT} записей истории`}>
                <span style={{ width: `${historyShare}%` }} />
              </div>
              <div className="meta-row">
                <span>IndexedDB на устройстве</span>
                <span>{HISTORY_LIMIT} записей максимум</span>
              </div>
              <button className="button button-ghost block" type="button" onClick={() => setActiveTab('history')}>
                <Icon name="clock" /> Открыть историю
              </button>
            </section>

            <section className="card card-device">
              <span className="card-icon"><Icon name="device" /></span>
              <div>
                <h2>Добавьте на главный экран</h2>
                <p>В Telegram: «Ещё» → «Добавить на главный экран». Студия откроется в одно касание.</p>
              </div>
            </section>
          </>
        )}

        {activeTab === 'tools' && (
          <section className="card panel">
            <span className="card-icon"><Icon name="spark" /></span>
            <span className="kicker">ИНСТРУМЕНТЫ</span>
            <h2 className="panel-title">Upscale Studio</h2>
            <p>Сейчас в студии один инструмент — локальное увеличение 2× и 4×. Сжатие, удаление фона и шумоподавление появятся после того, как заработает AI-движок.</p>
            <button className="button button-ghost" type="button" onClick={() => setActiveTab('home')}>
              Открыть студию <Icon name="arrow" />
            </button>
          </section>
        )}

        {activeTab === 'models' && (
          <section className="card panel">
            <span className="card-icon"><Icon name="layers" /></span>
            <span className="kicker">БИБЛИОТЕКА МОДЕЛЕЙ</span>
            <h2 className="panel-title">Движки и модели</h2>
            <p>
              AI-движок работает через ONNX Runtime {ORT_VERSION}. Нужная модель скачивается сама
              при выборе инструмента, проверяется по размеру и SHA-256 и остаётся в кэше браузера:
              дальше она используется без загрузки, а обработка идёт на вашем устройстве.
            </p>

            <div className="engine-box">
              <div className="engine-head">
                <b>ONNX Runtime {ORT_VERSION}</b>
                <span className={`coming-chip ${gpu?.webgpu ? 'is-ready' : ''}`}>
                  {gpu ? (gpu.webgpu ? 'WEBGPU' : 'WASM') : 'ПРОВЕРКА'}
                </span>
              </div>
              <p className="engine-note">{gpu?.message ?? 'Проверяем поддержку WebGPU…'}</p>
            </div>

            {realCuganWeights.map((spec) => {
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

            <div className="model-row">
              <span className="model-icon">✧</span>
              <div>
                <b>Canvas (интерполяция браузера)</b>
                <small>Без загрузок и без модели: быстро, но без восстановления деталей.</small>
                <small className="model-meta">Все пресеты · 0 МБ</small>
              </div>
              <span className="coming-chip is-ready">РАБОТАЕТ</span>
            </div>

            <p className="engine-note">
              Real-ESRGAN для фото добавится тем же конвейером, когда будет подходящий
              ONNX-файл с известной контрольной суммой.
            </p>
          </section>
        )}

        {activeTab === 'history' && (
          <section className="card panel">
            <span className="card-icon"><Icon name="clock" /></span>
            <span className="kicker">LOCAL HISTORY</span>
            <h2 className="panel-title">История обработок</h2>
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
                        {item.modelKind || item.engine ? ` · ${item.modelKind || item.engine}` : ''}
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
                <p>Результаты сохраняются на этом устройстве после первой обработки.</p>
                <button className="button button-ghost" type="button" onClick={() => setActiveTab('home')}>
                  К загрузке <Icon name="arrow" />
                </button>
              </div>
            )}
          </section>
        )}

        {activeTab === 'profile' && (
          <section className="card panel">
            <span className="card-icon"><Icon name="user" /></span>
            <span className="kicker">АККАУНТ</span>
            <h2 className="panel-title">Ваш профиль</h2>
            <div className="profile-row">
              <span>Аккаунт Telegram</span>
              <b>
                {signedIn
                  ? session?.user?.username
                    ? `@${session.user.username}`
                    : session?.user?.firstName
                  : 'Не привязан'}
              </b>
            </div>
            {signedIn && (
              <div className="profile-row">
                <span>Telegram ID</span>
                <b>{session?.user?.id}</b>
              </div>
            )}
            <div className="profile-row"><span>Движок</span><b>{aiActive ? 'Real-CUGAN' : 'Canvas'}</b></div>
            <div className="profile-row"><span>WebGPU</span><b>{gpu ? (gpu.webgpu ? 'Доступен' : 'Нет, WASM') : '…'}</b></div>
            <div className="profile-row"><span>Обработка</span><b>На устройстве</b></div>
            <div className="profile-row"><span>Local History</span><b>{history.length} записей</b></div>
            {!signedIn && (
              <p className="profile-hint">
                {session?.mode === 'setup'
                  ? 'Telegram-вход ещё не настроен на сервере: добавьте BOT_TOKEN в секреты Sites.'
                  : 'Откройте студию внутри Telegram — вход выполнится автоматически, без паролей и Freebuff-аккаунта.'}
              </p>
            )}
            <p className="profile-note">NoYume Upscale · Local</p>
          </section>
        )}

        <footer className="foot">
          <span>NoYume Upscale · {pageTitle}</span>
          <span>{displayName}</span>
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
                Закрыть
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

      <nav className="app-nav" aria-label="Основная навигация">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={`nav-item ${activeTab === tab.id ? 'active' : ''}`}
            type="button"
            onClick={() => setActiveTab(tab.id)}
          >
            <Icon name={tab.icon} />
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
