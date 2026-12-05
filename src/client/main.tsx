import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Session } from '../shared/types'
import { imageKinds, models, modelFor, renderCanvas, type ImageKind } from './engine'
import { addHistory, HISTORY_LIMIT, loadHistory, type HistoryItem } from './history'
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

function formatLabel(format: OutputFormat) {
  return format === 'image/png' ? 'PNG' : format === 'image/jpeg' ? 'JPG' : 'WebP'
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
  const inputRef = useRef<HTMLInputElement>(null)
  const uploadRef = useRef<HTMLElement>(null)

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

      const model = modelFor(kind)
      const rendered = await renderCanvas({
        source,
        width: plan.size.width,
        height: plan.size.height,
        format,
        quality,
      })
      if (result) URL.revokeObjectURL(result)
      setResult(URL.createObjectURL(rendered.blob))
      setResultSize({ width: rendered.width, height: rendered.height })
      setResultEngine(model.name)

      const item: HistoryItem = {
        id: crypto.randomUUID(),
        name: image.name,
        date: new Date().toISOString(),
        sourceWidth: sourcePixels.width,
        sourceHeight: sourcePixels.height,
        resultWidth: rendered.width,
        resultHeight: rendered.height,
        scale,
        format: formatLabel(format),
        engine: rendered.engine,
        modelKind: model.name,
      }
      setHistory((current) => [item, ...current].slice(0, HISTORY_LIMIT))
      await addHistory(item).catch(() => undefined)
    } catch (reason: unknown) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Не удалось обработать изображение',
      )
    } finally {
      URL.revokeObjectURL(sourceUrl)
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

  const displayName =
    session?.user?.firstName || session?.user?.username || 'гость'
  const historyShare = Math.round((history.length / HISTORY_LIMIT) * 100)
  const pageTitle =
    activeTab === 'home' ? 'Студия' : tabs.find((tab) => tab.id === activeTab)?.label
  const model = modelFor(kind)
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
                  <b>Canvas</b>
                  <small>AI-модель не подключена</small>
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
                <small>Пока используется Canvas, пресет выбирает будущую AI-модель</small>
              </div>
              <div className="choice-row">
                {imageKinds.map((item) => (
                  <button key={item} className={`choice ${kind === item ? 'selected' : ''}`} type="button" onClick={() => setKind(item)}>
                    {item}
                  </button>
                ))}
              </div>
              <p className="engine-note">
                Движок сейчас: Canvas. Пресету «{kind}» соответствует {model.name}
                {model.status === 'planned' ? ' — модель ещё не подключена.' : '.'}
              </p>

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
                <Icon name="spark" /> {processing ? 'Обрабатываем локально…' : 'Увеличить изображение'}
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
                <p className="result-note">
                  Движок: {resultEngine || 'Canvas'}. Это интерполяция браузера, а не нейросетевое восстановление деталей — AI-движок подключается следующим этапом.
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
            <p>Работает только Canvas. AI-модели показаны без весов: загрузка, проверка целостности и удаление появятся вместе с ONNX Runtime.</p>
            {models.map((item) => (
              <div className="model-row" key={item.id}>
                <span className="model-icon">{item.status === 'ready' ? '✧' : '◇'}</span>
                <div>
                  <b>{item.name}</b>
                  <small>{item.description}</small>
                  <small className="model-meta">
                    Движок: {item.engine} · Вес: {item.sizeLabel} · Пресеты:{' '}
                    {item.kinds.join(', ')}
                  </small>
                </div>
                <span className={`coming-chip ${item.status === 'ready' ? 'is-ready' : ''}`}>
                  {item.status === 'ready' ? 'РАБОТАЕТ' : 'НЕ ПОДКЛЮЧЕНА'}
                </span>
              </div>
            ))}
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
                      <small>
                        {item.sourceWidth} × {item.sourceHeight} → {item.resultWidth} × {item.resultHeight} · {item.scale}× · {item.format}
                        {item.modelKind || item.engine ? ` · ${item.modelKind || item.engine}` : ''}
                      </small>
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
            <div className="profile-row"><span>Движок</span><b>Canvas</b></div>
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
