import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { TelegramUser } from '../shared/types'
import {
  appOrigin,
  authMode,
  clearedSessionCookie,
  currentUser,
  isSameOrigin,
  sessionCookie,
  type Env,
} from './auth'
import { verifyInitData } from './telegram'

type AppContext = { Bindings: Env; Variables: { user: TelegramUser } }
type Authenticate = (request: Request, env: Env) => Promise<TelegramUser | null>
type SessionCookie = (
  user: TelegramUser,
  request: Request,
  env: Env,
) => Promise<string>

export type AuthHooks = {
  authenticate?: Authenticate
  mintCookie?: SessionCookie
}

/** Tests inject identities; production uses the Telegram session cookie. */
export function createApp(hooks: AuthHooks = {}) {
  const authenticate = hooks.authenticate ?? currentUser
  const mintCookie = hooks.mintCookie ?? sessionCookie
  const app = new Hono<AppContext>()

  app.get('/api/health', (c) => c.json({ ok: true }))
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
  })
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 16 * 1024,
      onError: (c) => c.json({ error: 'Request is too large.' }, 413),
    }),
  )

  app.get('/api/session', async (c) =>
    c.json({
      user: await authenticate(c.req.raw, c.env),
      mode: authMode(c.req.raw, c.env),
      database: Boolean(c.env.DB),
    }),
  )

  app.post('/api/auth/telegram', async (c) => {
    if (!c.env.BOT_TOKEN)
      return c.json(
        { error: 'Telegram sign-in is not configured yet.' },
        503,
      )
    const origin = appOrigin(c.req.raw, c.env)
    if (!origin || !isSameOrigin(c.req.raw, origin))
      return c.json({ error: 'Cross-origin request refused.' }, 403)
    const body: unknown = await c.req.json().catch(() => null)
    const initData =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as { initData?: unknown }).initData
        : null
    if (typeof initData !== 'string' || initData.length > 12_000)
      return c.json({ error: 'Invalid Telegram launch data.' }, 400)
    const user = await verifyInitData(initData, c.env.BOT_TOKEN)
    if (!user)
      return c.json({ error: 'Telegram sign-in could not be verified.' }, 401)
    c.header('Set-Cookie', await mintCookie(user, c.req.raw, c.env))
    return c.json({ user })
  })

  app.post('/api/auth/logout', (c) => {
    const origin = appOrigin(c.req.raw, c.env)
    if (!origin || !isSameOrigin(c.req.raw, origin))
      return c.json({ error: 'Cross-origin request refused.' }, 403)
    c.header('Set-Cookie', clearedSessionCookie(c.req.raw))
    return c.json({ ok: true })
  })

  app.notFound((c) =>
    c.req.path === '/api' || c.req.path.startsWith('/api/')
      ? c.json({ error: 'Endpoint not found.' }, 404)
      : c.env.ASSETS.fetch(c.req.raw),
  )
  app.onError((_error, c) =>
    c.json({ error: 'Something went wrong. Please try again.' }, 500),
  )
  return app
}
