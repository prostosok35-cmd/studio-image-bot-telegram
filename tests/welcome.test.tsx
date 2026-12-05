import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Welcome } from '../src/client/welcome-page'
import { PROJECT_URL, plans } from '../src/client/plans'

test('the plan catalogue has one free tier and paid tiers with prices and features', () => {
  const free = plans.filter((plan) => plan.price === 0)
  expect(free).toHaveLength(1)
  expect(free[0]!.cta).toBe('Начать бесплатно')
  for (const plan of plans) {
    expect(plan.features.length).toBeGreaterThan(2)
    expect(plan.name.length).toBeGreaterThan(0)
    if (plan.price > 0) expect(plan.period).toBe('мес')
  }
  expect(plans.filter((plan) => plan.highlighted)).toHaveLength(1)
})

test('the welcome page explains every plan, links to the project domain and marks payment as a demo', () => {
  const markup = renderToStaticMarkup(<Welcome />)
  for (const plan of plans) expect(markup).toContain(plan.name)
  expect(markup).toContain(`href="${PROJECT_URL}"`)
  expect(markup).toContain('Демо-режим')
  expect(markup).toContain('деньги не списываются')
  expect(markup).toContain('id="pricing"')
})
