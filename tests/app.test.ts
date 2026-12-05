import { describe, expect, test } from 'bun:test'
import { createApp } from '../src/worker/app'
import { clearedSessionCookie, sessionCookie, type Env } from '../src/worker/auth'

const origin = 'https://app.example.test'

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    APP_ORIGIN: origin,
    BOT_TOKEN: '123456:TEST-bot-token',
    ASSETS: {
      fetch: async () => new Response('public page'),
    } as unknown as Fetcher,
    ...overrides,
  }
}

function call(
  path: string,
  options: { env?: Env; method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const app = createApp()
  return app.request(
    `${origin}${path}`,
    {
      method: options.method ?? 'GET',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    },
    options.env ?? makeEnv(),
  )
}

describe('session endpoint', () => {
  test('reports browser mode for a signed-out visitor', async () => {
    const response = await call('/api/session')
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await response.json()).toEqual({
      user: null,
      mode: 'telegram',
      database: false,
    })
  })

  test('reports setup when the bot token is missing', async () => {
    const body = (await (
      await call('/api/session', { env: makeEnv({ BOT_TOKEN: undefined }) })
    ).json()) as { mode: string }
    expect(body.mode).toBe('setup')
  })

  test('restores the user from a session cookie', async () => {
    const app = createApp({
      authenticate: async (request) =>
        request.headers.get('cookie')?.includes('noyume_session=test')
          ? { id: 42, firstName: 'Yuki' }
          : null,
    })
    const response = await app.request(
      `${origin}/api/session`,
      { headers: { Cookie: 'noyume_session=test' } },
      makeEnv(),
    )
    expect(await response.json()).toMatchObject({
      user: { id: 42, firstName: 'Yuki' },
    })
  })
})

describe('Telegram sign-in endpoint', () => {
  test('refuses broken launch data without setting a cookie', async () => {
    const response = await call('/api/auth/telegram', {
      method: 'POST',
      body: { initData: 'auth_date=1&hash=deadbeef' },
    })
    expect(response.status).toBe(401)
    expect(response.headers.get('Set-Cookie')).toBeNull()

    expect(
      (
        await call('/api/auth/telegram', {
          method: 'POST',
          body: { initData: 5 },
        })
      ).status,
    ).toBe(400)
  })

  test('refuses foreign origins and oversized bodies', async () => {
    expect(
      (
        await call('/api/auth/telegram', {
          method: 'POST',
          body: { initData: 'x' },
          headers: { Origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await call('/api/auth/telegram', {
          method: 'POST',
          body: { initData: 'x'.repeat(20_000) },
        })
      ).status,
    ).toBe(413)
  })

  test('is unavailable until the bot token is configured', async () => {
    expect(
      (
        await call('/api/auth/telegram', {
          method: 'POST',
          body: { initData: 'x' },
          env: makeEnv({ BOT_TOKEN: undefined }),
        })
      ).status,
    ).toBe(503)
  })

  test('mints a hardened session cookie and clears it on logout', async () => {
    const cookie = await sessionCookie(
      { id: 7, firstName: 'Aoi' },
      new Request(`${origin}/`),
      makeEnv(),
    )
    expect(cookie).toContain('noyume_session=')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Secure')
    expect(cookie).not.toContain('Aoi')

    const cleared = clearedSessionCookie(new Request(`${origin}/`))
    expect(cleared).toContain('Max-Age=0')
  })
})

describe('public surface', () => {
  test('serves assets, keeps API 404s JSON and rejects unknown endpoints', async () => {
    expect(await (await call('/')).text()).toBe('public page')
    expect((await call('/api/health')).status).toBe(200)
    expect((await call('/api/notes')).status).toBe(404)
    expect(await (await call('/api/notes')).json()).toEqual({
      error: 'Endpoint not found.',
    })
  })

  test('logs the visitor out with an expired cookie', async () => {
    const response = await call('/api/auth/logout', { method: 'POST', body: {} })
    expect(response.status).toBe(200)
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })
})

describe('deployed origin without APP_ORIGIN', () => {
  test('same-origin sign-in reaches Telegram verification', async () => {
    const response = await call('/api/auth/telegram', {
      method: 'POST',
      body: { initData: 'auth_date=1&hash=deadbeef' },
      env: makeEnv({ APP_ORIGIN: undefined }),
    })
    expect(response.status).toBe(401)
  })

  test('a foreign origin is still refused', async () => {
    expect(
      (
        await call('/api/auth/telegram', {
          method: 'POST',
          body: { initData: 'x' },
          headers: { Origin: 'https://evil.example' },
          env: makeEnv({ APP_ORIGIN: undefined }),
        })
      ).status,
    ).toBe(403)
  })
})
