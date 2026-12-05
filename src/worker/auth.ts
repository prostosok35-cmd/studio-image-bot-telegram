import type { TelegramUser } from '../shared/types'
import {
  createSessionToken,
  readSessionToken,
  SESSION_COOKIE,
} from './telegram'

export type Env = {
  ASSETS: Fetcher
  DB?: D1Database
  /** BotFather token. Only present as a Sites secret, never in the repo. */
  BOT_TOKEN?: string
  /** Optional separate cookie signing key; falls back to the bot token. */
  SESSION_SECRET?: string
  APP_ORIGIN?: string
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const SESSION_MAX_AGE = 7 * 24 * 60 * 60

export function isLoopback(request: Request): boolean {
  return LOOPBACK.has(new URL(request.url).hostname)
}

export function sessionSecret(env: Env): string | null {
  return env.SESSION_SECRET || env.BOT_TOKEN || null
}

export function authMode(
  request: Request,
  env: Env,
): 'telegram' | 'browser' | 'setup' {
  if (!env.BOT_TOKEN) return 'setup'
  return env.APP_ORIGIN || !isLoopback(request) ? 'telegram' : 'browser'
}

/**
 * Where our own page lives. APP_ORIGIN pins it explicitly (custom domain,
 * local tests); otherwise the Worker trusts the origin the request reached it
 * on, so a deployed site needs no extra variable to accept its own form posts.
 */
export function appOrigin(request: Request, env: Env): string | null {
  return env.APP_ORIGIN || new URL(request.url).origin
}

/** Mutations must come from our own page, never a foreign Origin. */
export function isSameOrigin(request: Request, origin: string): boolean {
  return request.headers.get('origin') === origin
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...value] = part.trim().split('=')
    if (key === name) return decodeURIComponent(value.join('='))
  }
  return null
}

export async function currentUser(
  request: Request,
  env: Env,
): Promise<TelegramUser | null> {
  const secret = sessionSecret(env)
  if (!secret) return null
  const token = readCookie(request, SESSION_COOKIE)
  return token ? readSessionToken(token, secret) : null
}

export async function sessionCookie(
  user: TelegramUser,
  request: Request,
  env: Env,
): Promise<string> {
  const secret = sessionSecret(env)
  if (!secret) throw new Error('Session secret is not configured')
  const token = await createSessionToken(user, secret)
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secure}`
}

export function clearedSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
}
