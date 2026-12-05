import { useState } from 'react'
import { PROJECT_URL, formatPrice, plans, type Plan } from './plans'

const benefits = [
  { icon: '⌂', title: 'Обработка на устройстве', text: 'Файлы не загружаются на сервер — всё считается в браузере.' },
  { icon: '✳', title: '2× и 4× без потери удобства', text: 'Выберите масштаб, формат и качество, результат видно сразу.' },
  { icon: '◷', title: 'История и сравнение', text: 'Каждая обработка сохраняется локально, до и после — рядом.' },
]

function DemoCheckout({ plan, onClose }: { plan: Plan; onClose: () => void }) {
  const [confirmed, setConfirmed] = useState(false)
  return (
    <div className="w-modal" role="dialog" aria-modal="true" aria-labelledby="checkout-title">
      <div className="w-modal-card">
        <span className="w-kicker">ДЕМО-РЕЖИМ ОПЛАТЫ</span>
        <h2 id="checkout-title">Тариф {plan.name}</h2>
        <p className="w-modal-price">
          {formatPrice(plan)}
          {plan.period && <small> / {plan.period}</small>}
        </p>
        {confirmed ? (
          <div className="w-demo-done" role="status">
            <b>Это была демонстрация</b>
            <p>Платёж не проводился, деньги не списываются, данные карты не запрашивались.</p>
          </div>
        ) : (
          <p className="w-demo-note">
            Реальная оплата пока не подключена. Кнопка ниже показывает, как будет выглядеть оформление —
            деньги не списываются.
          </p>
        )}
        <div className="w-modal-actions">
          {!confirmed && (
            <button className="w-button w-button-primary" onClick={() => setConfirmed(true)}>
              Подтвердить (демо)
            </button>
          )}
          <button className="w-button w-button-ghost" onClick={onClose}>
            Закрыть
          </button>
        </div>
      </div>
    </div>
  )
}

export function Welcome() {
  const [selected, setSelected] = useState<Plan | null>(null)

  return (
    <div className="welcome">
      <header className="w-top">
        <a className="w-brand" href={PROJECT_URL} aria-label="NoYume Studio">
          <span className="w-brand-mark">N</span>
          <span className="w-brand-name">
            NOYUME<span>STUDIO</span>
          </span>
        </a>
        <nav className="w-nav" aria-label="Разделы страницы">
          <a href="#benefits">Возможности</a>
          <a href="#pricing">Тарифы</a>
        </nav>
        <a className="w-button w-button-primary w-top-cta" href={PROJECT_URL}>
          Открыть студию <span aria-hidden="true">→</span>
        </a>
      </header>

      <main>
        <section className="w-hero">
          <span className="w-kicker">NOYUME UPSCALE · LEVEL 1</span>
          <h1>
            Добро пожаловать
            <br />
            в <em>NoYume Studio</em>
          </h1>
          <p className="w-lead">
            Локальная студия улучшения изображений: увеличение, аккуратный экспорт и история обработок.
            Без загрузки файлов на сервер. Начните бесплатно, расширяйте возможности по мере необходимости.
          </p>
          <div className="w-hero-actions">
            <a className="w-button w-button-primary" href={PROJECT_URL}>
              Перейти на noyume-studio <span aria-hidden="true">→</span>
            </a>
            <a className="w-button w-button-ghost" href="#pricing">
              Сравнить тарифы
            </a>
          </div>
          <p className="w-hero-note">Сейчас обработка идёт в браузере на вашем устройстве — аккаунт не обязателен.</p>
        </section>

        <section className="w-benefits" id="benefits">
          {benefits.map((item) => (
            <article key={item.title} className="w-benefit">
              <span className="w-benefit-icon" aria-hidden="true">{item.icon}</span>
              <h2>{item.title}</h2>
              <p>{item.text}</p>
            </article>
          ))}
        </section>

        <section className="w-pricing" id="pricing" aria-labelledby="pricing-title">
          <div className="w-section-head">
            <div>
              <span className="w-kicker">ПОДПИСКИ</span>
              <h2 id="pricing-title">Понятные тарифы</h2>
              <p>Free остаётся бесплатным навсегда. Платные тарифы добавляют модели и командные функции.</p>
            </div>
            <span className="w-demo-badge">Демо-режим: деньги не списываются</span>
          </div>

          <div className="w-plans">
            {plans.map((plan) => (
              <article key={plan.id} className={`w-plan ${plan.highlighted ? 'is-highlighted' : ''}`}>
                <div className="w-plan-head">
                  <h3>{plan.name}</h3>
                  {plan.highlighted && <span className="w-plan-chip">Популярный</span>}
                </div>
                <p className="w-plan-price">
                  {formatPrice(plan)}
                  {plan.period && <small> / {plan.period}</small>}
                </p>
                <p className="w-plan-tagline">{plan.tagline}</p>
                <ul className="w-plan-features">
                  {plan.features.map((feature) => (
                    <li key={feature.text} className={feature.soon ? 'is-soon' : ''}>
                      <span aria-hidden="true">{feature.soon ? '◌' : '✓'}</span>
                      {feature.text}
                      {feature.soon && <em>скоро</em>}
                    </li>
                  ))}
                </ul>
                {plan.price === 0 ? (
                  <a className="w-button w-button-ghost w-plan-cta" href={PROJECT_URL}>
                    {plan.cta}
                  </a>
                ) : (
                  <button
                    className="w-button w-button-primary w-plan-cta"
                    onClick={() => setSelected(plan)}
                  >
                    {plan.cta}
                  </button>
                )}
              </article>
            ))}
          </div>

          <p className="w-pricing-note">
            Оплата на этой странице работает как визуальная демонстрация: платёжный провайдер не подключён,
            деньги не списываются, данные карты не запрашиваются. Возможности с пометкой «скоро» появятся в
            следующих обновлениях.
          </p>
        </section>

        <section className="w-faq" aria-labelledby="faq-title">
          <h2 id="faq-title">Коротко о главном</h2>
          <details>
            <summary>Куда попадут мои изображения?</summary>
            <p>Никуда. Файлы обрабатываются в браузере и остаются на устройстве; на сервер они не отправляются.</p>
          </details>
          <details>
            <summary>Можно пользоваться без подписки?</summary>
            <p>Да. Тариф Free бессрочный и включает увеличение 2× и 4×, экспорт и локальную историю.</p>
          </details>
          <details>
            <summary>Оплата уже работает?</summary>
            <p>Нет. Кнопки оформления открывают демонстрационное окно, чтобы показать будущий сценарий. Реальные платежи подключим отдельно.</p>
          </details>
        </section>
      </main>

      <footer className="w-footer">
        <span>NoYume Studio · NoYume Upscale Level 1</span>
        <a href={PROJECT_URL}>noyume-studio-j6u8h7.freebuff.site</a>
      </footer>

      {selected && <DemoCheckout plan={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}
