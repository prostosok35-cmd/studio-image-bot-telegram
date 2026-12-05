import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Session } from '../shared/types'
import { getExportName, getOutputSize, type OutputFormat } from './upscale'
import './style.css'

async function request<T>(url: string): Promise<T> {
  const response = await fetch(url)
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || 'Не удалось загрузить профиль')
  return body
}

const HISTORY_LIMIT = 20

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

type HistoryItem = {
  id: string
  name: string
  date: string
  sourceWidth: number
  sourceHeight: number
  resultWidth: number
  resultHeight: number
  scale: number
  format: string
}

const HISTORY_KEY = 'noyume-local-history'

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

function formatLabel(format: OutputFormat) {
  return format === 'image/png' ? 'PNG' : format === 'image/jpeg' ? 'JPG' : 'WebP'
}

function loadHistory(): HistoryItem[] {
  try {
    const value = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') as unknown
    return Array.isArray(value) ? (value.slice(0, HISTORY_LIMIT) as HistoryItem[]) : []
  } catch {
    return []
  }
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [activeTab, setActiveTab] = useState<Tab>('home')
  const [image, setImage] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [result, setResult] = useState('')
  const [sourceSize, setSourceSize] = useState({ width: 0, height: 0 })
  const [resultSize, setResultSize] = useState({ width: 0, height: 0 })
  const [scale, setScale] = useState<2 | 4>(2)
  const [kind, setKind] = useState('Anime')
  const [format, setFormat] = useState<OutputFormat>('image/png')
  const [quality, setQuality] = useState(0.92)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const uploadRef = useRef<HTMLElement>(null)

  useEffect(() => {
    let live = true
    void request<Session>('/api/session')
      .then((value) => live && setSession(value))
      .catch((reason: unknown) => live && setError(reason instanceof Error ? reason.message : 'Ошибка загрузки'))
    setHistory(loadHistory())
    return () => { live = false }
  }, [])

  useEffect(() => {
    if (!image) {
      setPreview('')
      setSourceSize({ width: 0, height: 0 })
      return
    }
    const url = URL.createObjectURL(image)
    setPreview(url)
    const imageElement = new Image()
    imageElement.onload = () => setSourceSize({ width: imageElement.naturalWidth, height: imageElement.naturalHeight })
    imageElement.src = url
    return () => {
      URL.revokeObjectURL(url)
      imageElement.onload = null
    }
  }, [image])

  useEffect(() => () => {
    if (result) URL.revokeObjectURL(result)
  }, [result])

  function chooseFile(file?: File) {
    if (!file) return
    if (!file.type.startsWith('image/')) { setError('Выберите файл изображения'); return }
    setError('')
    setResult('')
    setImage(file)
  }

  async function processImage() {
    if (!image || processing) return
    setProcessing(true)
    setError('')
    try {
      const sourceUrl = URL.createObjectURL(image)
      const source = new Image()
      source.src = sourceUrl
      await source.decode()
      const { width, height } = getOutputSize({ width: source.naturalWidth, height: source.naturalHeight }, scale)
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Браузер не поддерживает локальную обработку')
      context.imageSmoothingEnabled = true
      context.imageSmoothingQuality = 'high'
      context.drawImage(source, 0, 0, width, height)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, format, quality))
      URL.revokeObjectURL(sourceUrl)
      if (!blob) throw new Error('Не удалось создать результат')
      if (result) URL.revokeObjectURL(result)
      const resultUrl = URL.createObjectURL(blob)
      setResult(resultUrl)
      setResultSize({ width, height })
      const item: HistoryItem = {
        id: crypto.randomUUID(),
        name: image.name,
        date: new Date().toISOString(),
        sourceWidth: source.naturalWidth,
        sourceHeight: source.naturalHeight,
        resultWidth: width,
        resultHeight: height,
        scale,
        format: formatLabel(format),
      }
      const nextHistory = [item, ...history].slice(0, HISTORY_LIMIT)
      setHistory(nextHistory)
      localStorage.setItem(HISTORY_KEY, JSON.stringify(nextHistory))
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'Не удалось обработать изображение')
    } finally {
      setProcessing(false)
    }
  }

  function downloadResult() {
    if (!result || !image) return
    const link = document.createElement('a')
    link.href = result
    link.download = getExportName(image.name, scale, format)
    link.click()
  }

  const displayName = session?.user?.name || session?.user?.email?.split('@')[0] || 'гость'
  const historyShare = Math.round((history.length / HISTORY_LIMIT) * 100)
  const pageTitle = activeTab === 'home' ? 'Студия' : tabs.find((tab) => tab.id === activeTab)?.label

  return (
    <div className="app-shell" id="top">
      <div className="app-stars" aria-hidden="true" />

      <header className="app-top">
        <a className="brand" href="#top" onClick={() => setActiveTab('home')} aria-label="NoYume Studio — главная">
          <span className="brand-mark">N</span>
          <span className="brand-text">NoYume<span>Studio</span></span>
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

        {activeTab === 'home' && (
          <>
            <section className="greeting">
              <h1>
                Добро пожаловать
                <br />в <em>NoYume Studio</em>!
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
                  <span className="stat-label"><Icon name="spark" /> ОБРАБОТКИ</span>
                  <b>Без лимита</b>
                  <small>на этом устройстве</small>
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
                <span>ТИП ИЗОБРАЖЕНИЯ</span>
                <small>Выберите подходящий режим</small>
              </div>
              <div className="choice-row">
                {['Anime', 'AI Art', 'Photo', 'General'].map((item) => (
                  <button key={item} className={`choice ${kind === item ? 'selected' : ''}`} type="button" onClick={() => setKind(item)}>
                    {item}
                  </button>
                ))}
              </div>

              <div className="setting-divider" />

              <div className="scale-block">
                <div className="setting-label">
                  <span>МАСШТАБ</span>
                  <small>Итоговое разрешение</small>
                </div>
                <div className="scale-options">
                  {([2, 4] as const).map((value) => (
                    <button key={value} className={`scale-option ${scale === value ? 'selected' : ''}`} type="button" onClick={() => setScale(value)}>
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
                <Icon name="spark" /> {processing ? 'Обрабатываем локально…' : 'Улучшить изображение'}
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
                    <img src={preview} alt="Оригинал" />
                    <figcaption>Оригинал · {sourceSize.width} × {sourceSize.height}</figcaption>
                  </figure>
                  <figure>
                    <img src={result} alt="Результат увеличения" />
                    <figcaption>{scale}× · {resultSize.width} × {resultSize.height}</figcaption>
                  </figure>
                </div>
                <p className="result-note">Базовое локальное масштабирование Canvas. AI-модели ONNX будут подключены отдельным этапом.</p>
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
                <span>Локальное хранилище</span>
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
            <h2 className="panel-title">Локальная студия</h2>
            <p>Upscale, конвертация и сжатие выполняются прямо в браузере. Для начала выберите изображение на главной.</p>
            <button className="button button-ghost" type="button" onClick={() => setActiveTab('home')}>
              Открыть студию <Icon name="arrow" />
            </button>
          </section>
        )}

        {activeTab === 'models' && (
          <section className="card panel">
            <span className="card-icon"><Icon name="layers" /></span>
            <span className="kicker">БИБЛИОТЕКА МОДЕЛЕЙ</span>
            <h2 className="panel-title">AI-модели</h2>
            <p>Каталог подготовлен под загрузку моделей по запросу. Пока доступен безопасный Canvas fallback без отправки изображений.</p>
            <div className="model-row">
              <span className="model-icon">✧</span>
              <div><b>Real-CUGAN</b><small>Аниме и иллюстрации · ONNX / WebGPU</small></div>
              <span className="coming-chip">ПЛАН</span>
            </div>
            <div className="model-row">
              <span className="model-icon">◉</span>
              <div><b>Real-ESRGAN</b><small>Фотографии и AI-art · ONNX / WASM</small></div>
              <span className="coming-chip">ПЛАН</span>
            </div>
            <div className="model-row">
              <span className="model-icon">◎</span>
              <div><b>waifu2x</b><small>Аниме и шумоподавление · совместимость проверяется</small></div>
              <span className="coming-chip">ПЛАН</span>
            </div>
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
                    <div>
                      <b>{item.name}</b>
                      <small>{item.sourceWidth} × {item.sourceHeight} → {item.resultWidth} × {item.resultHeight} · {item.scale}× · {item.format}</small>
                    </div>
                    <time>{new Date(item.date).toLocaleDateString('ru-RU')}</time>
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
            <span className="kicker">АККАУНТ И ПОДПИСКА</span>
            <h2 className="panel-title">Ваш профиль</h2>
            <div className="profile-row"><span>Аккаунт Telegram</span><b>{session?.user?.name || session?.user?.email || 'Гость'}</b></div>
            <div className="profile-row"><span>Текущий тариф</span><b className="free-label">Free</b></div>
            <div className="profile-row"><span>Обработка</span><b>На устройстве</b></div>
            <div className="profile-row"><span>Local History</span><b>{history.length} записей</b></div>
            {session?.mode === 'freebuff' && !session.user && (
              <a className="button button-ghost signin-link" href="/auth/freebuff/signin?returnTo=%2F">
                Войти через Freebuff <Icon name="arrow" />
              </a>
            )}
            <p className="profile-note">NoYume Upscale · Level 1</p>
          </section>
        )}

        <footer className="foot">
          <span>NoYume Studio · {pageTitle}</span>
          <span>{displayName}</span>
        </footer>
      </main>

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
