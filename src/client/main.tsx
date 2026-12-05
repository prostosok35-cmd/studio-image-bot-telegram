import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Session } from '../shared/types'
import { getExportName, getOutputSize, type OutputFormat } from './upscale'
import { Welcome } from './welcome-page'
import './style.css'
import './welcome.css'

async function request<T>(url: string): Promise<T> {
  const response = await fetch(url)
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || 'Не удалось загрузить профиль')
  return body
}

const tabs = [
  { id: 'home', label: 'Главная', icon: '⌂' },
  { id: 'tools', label: 'Инструменты', icon: '✳' },
  { id: 'models', label: 'Модели', icon: '◈' },
  { id: 'history', label: 'История', icon: '◷' },
  { id: 'profile', label: 'Профиль', icon: '◉' },
] as const

type Tab = (typeof tabs)[number]['id']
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

function formatLabel(format: OutputFormat) {
  return format === 'image/png' ? 'PNG' : format === 'image/jpeg' ? 'JPG' : 'WebP'
}

function loadHistory(): HistoryItem[] {
  try {
    const value = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') as unknown
    return Array.isArray(value) ? value.slice(0, 20) as HistoryItem[] : []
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
      const nextHistory = [item, ...history].slice(0, 20)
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

  const pageTitle = activeTab === 'home' ? 'Студия' : tabs.find((tab) => tab.id === activeTab)?.label

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#home" onClick={() => setActiveTab('home')} aria-label="NoYume — главная">
          <span className="brand-mark">N</span>
          <span className="brand-name">NOYUME<span>STUDIO</span></span>
        </a>
        <div className="top-actions">
          <span className="plan-chip"><i /> FREE PLAN</span>
          <button className="avatar" aria-label="Открыть профиль" onClick={() => setActiveTab('profile')}>
            {session?.user?.name?.slice(0, 1).toUpperCase() || 'N'}
          </button>
        </div>
      </header>

      <main className="main-content">
        <div className="page-heading">
          <div><span className="eyebrow">NOYUME UPSCALE · LEVEL 1</span><h1>{pageTitle}</h1></div>
          <div className="engine-pill"><span className="pulse" /> LOCAL ENGINE <b>ACTIVE</b></div>
        </div>

        {error && <p role="alert" className="error-banner">{error}</p>}

        {activeTab === 'home' && <>
          <section className="hero-card">
            <div className="hero-copy">
              <span className="section-kicker">ВАША ЛОКАЛЬНАЯ AI-СТУДИЯ</span>
              <h2>Больше деталей.<br /><em>Больше жизни.</em></h2>
              <p>Увеличивайте изображения прямо на устройстве.<br className="desktop-break" /> Файлы остаются только у вас.</p>
              <div className="hero-tags"><span>✦ Без загрузки на сервер</span><span>◉ Обработка на устройстве</span></div>
            </div>
            <div className="hero-art" aria-hidden="true"><div className="art-orbit orbit-one"/><div className="art-orbit orbit-two"/><div className="art-core"><span>✳</span></div><span className="art-star star-a">✦</span><span className="art-star star-b">✧</span><span className="art-caption">IMAGE<br/>ENHANCEMENT</span></div>
          </section>

          <section className="upload-section">
            <div className="section-title"><div><span className="section-kicker">НАЧАТЬ ОБРАБОТКУ</span><h2>Загрузите изображение</h2></div><span className="formats">PNG · JPG · WEBP</span></div>
            <button className={`upload-zone ${preview ? 'has-image' : ''}`} onClick={() => inputRef.current?.click()} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); chooseFile(event.dataTransfer.files[0]) }}>
              {preview ? <><img className="image-preview" src={preview} alt="Предпросмотр выбранного изображения" /><span className="image-info"><b>{image?.name}</b><small>{sourceSize.width && sourceSize.height ? `${sourceSize.width} × ${sourceSize.height} px · ${((image?.size || 0) / 1024 / 1024).toFixed(2)} MB` : ''}</small></span><span className="change-image">Изменить</span></> : <><span className="upload-icon">↑</span><b>Выберите файл или перетащите сюда</b><span>Изображение останется на вашем устройстве</span></>}
            </button>
            <input ref={inputRef} className="visually-hidden" type="file" accept="image/*" onChange={(event) => chooseFile(event.target.files?.[0])} />
          </section>

          <section className="settings-card">
            <div className="setting-block"><div className="setting-label"><span>ТИП ИЗОБРАЖЕНИЯ</span><small>Выберите подходящий режим</small></div><div className="choice-row">{['Anime', 'AI Art', 'Photo', 'General'].map((item) => <button key={item} className={`choice ${kind === item ? 'selected' : ''}`} onClick={() => setKind(item)}>{item === 'Anime' ? '✧ ' : item === 'Photo' ? '▧ ' : item === 'AI Art' ? '✦ ' : '◌ '}{item}</button>)}</div></div>
            <div className="setting-divider" />
            <div className="setting-block scale-block"><div className="setting-label"><span>МАСШТАБ</span><small>Итоговое разрешение</small></div><div className="scale-options">{([2, 4] as const).map((value) => <button key={value} className={`scale-option ${scale === value ? 'selected' : ''}`} onClick={() => setScale(value)}><b>{value}×</b><span>{value === 2 ? 'Быстрее' : 'Максимум'}</span></button>)}</div></div>
            <div className="export-row"><label>Формат <select value={format} onChange={(event) => setFormat(event.target.value as OutputFormat)}><option value="image/png">PNG</option><option value="image/jpeg">JPG</option><option value="image/webp">WebP</option></select></label><label>Качество <input type="range" min="0.6" max="1" step="0.01" value={quality} onChange={(event) => setQuality(Number(event.target.value))} /><b>{Math.round(quality * 100)}%</b></label></div>
            <button className="process-button" disabled={!image || processing} onClick={() => void processImage()}><span>✧</span> {processing ? 'Обрабатываем локально…' : 'Улучшить изображение'} <span className="button-arrow">→</span></button>
            {!image && <p className="button-hint">Сначала выберите изображение</p>}
          </section>

          {result && <section className="result-card"><div className="result-heading"><div><span className="section-kicker">РЕЗУЛЬТАТ ГОТОВ</span><h2>Сравнение до и после</h2></div><button className="outline-button" onClick={downloadResult}>Скачать <span>↓</span></button></div><div className="comparison"><figure><img src={preview} alt="Оригинал" /><figcaption>Оригинал · {sourceSize.width} × {sourceSize.height}</figcaption></figure><figure><img src={result} alt="Результат увеличения" /><figcaption>{scale}× · {resultSize.width} × {resultSize.height}</figcaption></figure></div><p className="result-note">Базовое локальное масштабирование Canvas. AI-модели ONNX будут подключены отдельным этапом после проверки совместимых моделей.</p></section>}

          <div className="bottom-info"><span><i /> Ваши изображения не покидают устройство</span><span>Локальный экспорт <b>активен</b></span></div>
        </>}

        {activeTab === 'tools' && <section className="simple-panel"><span className="panel-icon">✳</span><span className="section-kicker">ИНСТРУМЕНТЫ</span><h2>Локальная студия</h2><p>Upscale, конвертация и сжатие выполняются прямо в браузере. Для начала выберите изображение на главной.</p><button className="outline-button" onClick={() => setActiveTab('home')}>Открыть студию <span>→</span></button></section>}
        {activeTab === 'models' && <section className="simple-panel"><span className="panel-icon">◈</span><span className="section-kicker">БИБЛИОТЕКА МОДЕЛЕЙ</span><h2>AI-модели</h2><p className="model-status">Каталог подготовлен под загрузку моделей по запросу. Пока доступен безопасный Canvas fallback без отправки изображений.</p><div className="model-row"><span className="model-icon">✧</span><div><b>Real-CUGAN</b><small>Аниме и иллюстрации · ONNX / WebGPU</small></div><span className="coming-chip">ПЛАН</span></div><div className="model-row"><span className="model-icon">◉</span><div><b>Real-ESRGAN</b><small>Фотографии и AI-art · ONNX / WASM</small></div><span className="coming-chip">ПЛАН</span></div><div className="model-row"><span className="model-icon">◎</span><div><b>waifu2x</b><small>Аниме и шумоподавление · совместимость проверяется</small></div><span className="coming-chip">ПЛАН</span></div></section>}
        {activeTab === 'history' && <section className="simple-panel"><span className="panel-icon">◷</span><span className="section-kicker">LOCAL HISTORY</span><h2>История обработок</h2>{history.length ? <div className="history-list">{history.map((item) => <div className="history-item" key={item.id}><div><b>{item.name}</b><small>{item.sourceWidth} × {item.sourceHeight} → {item.resultWidth} × {item.resultHeight} · {item.scale}× · {item.format}</small></div><time>{new Date(item.date).toLocaleDateString('ru-RU')}</time></div>)}</div> : <div className="empty-state"><span>▧</span><b>Пока здесь пусто</b><p>Результаты сохраняются на этом устройстве после первой обработки.</p><button className="outline-button" onClick={() => setActiveTab('home')}>К загрузке <span>→</span></button></div>}</section>}
        {activeTab === 'profile' && <section className="simple-panel profile-panel"><span className="panel-icon">◉</span><span className="section-kicker">АККАУНТ И ПОДПИСКА</span><h2>Ваш профиль</h2><div className="profile-row"><span>Аккаунт Telegram</span><b>{session?.user?.name || session?.user?.email || 'Гость'}</b></div><div className="profile-row"><span>Текущий тариф</span><b className="free-label">Free</b></div><div className="profile-row"><span>Обработка</span><b>На устройстве</b></div><div className="profile-row"><span>Local History</span><b>{history.length} записей</b></div><a className="outline-button signin-link" href="/welcome">О тарифах и студии <span>→</span></a>
            {session?.mode === 'freebuff' && !session.user && <a className="outline-button signin-link" href="/auth/freebuff/signin?returnTo=%2F">Войти через Freebuff <span>→</span></a>}<p className="profile-note">NoYume Upscale · Level 1</p></section>}
      </main>

      <nav className="bottom-nav" aria-label="Основная навигация">{tabs.map((tab) => <button key={tab.id} className={`nav-item ${activeTab === tab.id ? 'active' : ''}`} onClick={() => setActiveTab(tab.id)}><span className="nav-icon">{tab.icon}</span><span>{tab.label}</span></button>)}</nav>
    </div>
  )
}

const isWelcome = /^\/welcome(\.html)?\/?$/.test(window.location.pathname)
createRoot(document.getElementById('root')!).render(isWelcome ? <Welcome /> : <App />)
