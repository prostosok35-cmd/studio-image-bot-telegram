import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Session } from '../shared/types'
import './style.css'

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

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [activeTab, setActiveTab] = useState<Tab>('home')
  const [image, setImage] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [scale, setScale] = useState<2 | 4>(2)
  const [kind, setKind] = useState('Anime')
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let live = true
    void request<Session>('/api/session')
      .then((value) => live && setSession(value))
      .catch((reason: unknown) => live && setError(reason instanceof Error ? reason.message : 'Ошибка загрузки'))
    return () => { live = false }
  }, [])

  useEffect(() => {
    if (!image) { setPreview(''); return }
    const url = URL.createObjectURL(image)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [image])

  function chooseFile(file?: File) {
    if (!file) return
    if (!file.type.startsWith('image/')) { setError('Выберите файл изображения'); return }
    setError('')
    setImage(file)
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
              {preview ? <><img className="image-preview" src={preview} alt="Предпросмотр выбранного изображения" /><span className="image-info"><b>{image?.name}</b><small>{image ? `${(image.size / 1024 / 1024).toFixed(2)} MB` : ''}</small></span><span className="change-image">Изменить</span></> : <><span className="upload-icon">↑</span><b>Выберите файл или перетащите сюда</b><span>Изображение останется на вашем устройстве</span></>}
            </button>
            <input ref={inputRef} className="visually-hidden" type="file" accept="image/*" onChange={(event) => chooseFile(event.target.files?.[0])} />
          </section>

          <section className="settings-card">
            <div className="setting-block"><div className="setting-label"><span>ТИП ИЗОБРАЖЕНИЯ</span><small>Выберите подходящий режим</small></div><div className="choice-row">{['Anime', 'AI Art', 'Photo', 'General'].map((item) => <button key={item} className={`choice ${kind === item ? 'selected' : ''}`} onClick={() => setKind(item)}>{item === 'Anime' ? '✧ ' : item === 'Photo' ? '▧ ' : item === 'AI Art' ? '✦ ' : '◌ '}{item}</button>)}</div></div>
            <div className="setting-divider" />
            <div className="setting-block scale-block"><div className="setting-label"><span>МАСШТАБ</span><small>Итоговое разрешение</small></div><div className="scale-options">{([2, 4] as const).map((value) => <button key={value} className={`scale-option ${scale === value ? 'selected' : ''}`} onClick={() => setScale(value)}><b>{value}×</b><span>{value === 2 ? 'Быстрее' : 'Максимум'}</span></button>)}</div></div>
            <button className="process-button" disabled={!image} onClick={() => setError('Локальный движок обработки будет доступен после загрузки AI-модели в приложении.')}><span>✧</span> Улучшить изображение <span className="button-arrow">→</span></button>
            {!image && <p className="button-hint">Сначала выберите изображение</p>}
          </section>

          <div className="bottom-info"><span><i /> Ваши изображения не покидают устройство</span><span>Поддержка AI-моделей <b>в разработке</b></span></div>
        </>}

        {activeTab === 'tools' && <section className="simple-panel"><span className="panel-icon">✳</span><span className="section-kicker">ИНСТРУМЕНТЫ</span><h2>Всё для ваших изображений</h2><p>Увеличение разрешения доступно в студии. Новые инструменты появятся здесь.</p><button className="outline-button" onClick={() => setActiveTab('home')}>Открыть студию <span>→</span></button></section>}
        {activeTab === 'models' && <section className="simple-panel"><span className="panel-icon">◈</span><span className="section-kicker">БИБЛИОТЕКА МОДЕЛЕЙ</span><h2>AI-модели</h2><div className="model-row"><span className="model-icon">✧</span><div><b>Real-CUGAN</b><small>Аниме и иллюстрации · будет доступна для загрузки</small></div><span className="coming-chip">СКОРО</span></div><div className="model-row"><span className="model-icon">◉</span><div><b>Real-ESRGAN</b><small>Фотографии · будет доступна для загрузки</small></div><span className="coming-chip">СКОРО</span></div></section>}
        {activeTab === 'history' && <section className="simple-panel"><span className="panel-icon">◷</span><span className="section-kicker">ВАШИ РАБОТЫ</span><h2>История обработок</h2><div className="empty-state"><span>▧</span><b>Пока здесь пусто</b><p>Обработанные изображения появятся здесь на вашем устройстве.</p><button className="outline-button" onClick={() => setActiveTab('home')}>К загрузке <span>→</span></button></div></section>}
        {activeTab === 'profile' && <section className="simple-panel profile-panel"><span className="panel-icon">◉</span><span className="section-kicker">АККАУНТ И ПОДПИСКА</span><h2>Ваш профиль</h2><div className="profile-row"><span>Аккаунт Telegram</span><b>{session?.user?.name || session?.user?.email || 'Гость'}</b></div><div className="profile-row"><span>Текущий тариф</span><b className="free-label">Free</b></div><div className="profile-row"><span>Обработка</span><b>На устройстве</b></div>{session?.mode === 'freebuff' && !session.user && <a className="outline-button signin-link" href="/auth/freebuff/signin?returnTo=%2F">Войти через Freebuff <span>→</span></a>}<p className="profile-note">NoYume Upscale · Level 1</p></section>}
      </main>

      <nav className="bottom-nav" aria-label="Основная навигация">{tabs.map((tab) => <button key={tab.id} className={`nav-item ${activeTab === tab.id ? 'active' : ''}`} onClick={() => setActiveTab(tab.id)}><span className="nav-icon">{tab.icon}</span><span>{tab.label}</span></button>)}</nav>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
