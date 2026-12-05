import type { TelegramUser } from '../shared/types'

const encoder = new TextEncoder()

/** Telegram signs initData with this constant prefix, then the bot token. */
const INIT_DATA_KEY = 'WebAppData'

/** initData older than a day is refused; Telegram refreshes it per launch. */
export const INIT_DATA_TTL_SECONDS = 24 * 60 * 60

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SESSION_COOKIE = 'noyume_session'

async function hmac(key: string | Uint8Array, data: string): Promise<Uint8Array> {
  const raw = typeof key === 'string' ? encoder.encode(key) : key
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    raw as unknown as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(
    await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data)),
  )
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Constant-time comparison so a wrong hash leaks no timing information. */
function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1)
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
  return diff === 0
}

function base64UrlEncode(value: string): string {
  const bytes = encoder.encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecode(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='))
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

/**
 * Telegram's data-check-string: every field except hash/signature, sorted by
 * key, joined with newlines. The signing key is HMAC("WebAppData", botToken).
 */
function dataCheckString(initData: string): string | null {
  const params = new URLSearchParams(initData)
  if (!params.has('hash')) return null
  const pairs: [string, string][] = []
  for (const [key, value] of params)
    if (key !== 'hash' && key !== 'signature') pairs.push([key, value])
  pairs.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return pairs.map(([key, value]) => `${key}=${value}`).join('\n')
}

export async function verifyInitData(
  initData: string,
  botToken: string,
  now: number = Date.now(),
): Promise<TelegramUser | null> {
  if (!initData || !botToken) return null
  const checkString = dataCheckString(initData)
  if (!checkString) return null
  const params = new URLSearchParams(initData)
  const received = (params.get('hash') || '').toLowerCase()

  const secret = await hmac(INIT_DATA_KEY, botToken)
  const expected = toHex(await hmac(secret, checkString))
  if (!safeEqual(expected, received)) return null

  const authDate = Number(params.get('auth_date') || 0)
  if (!Number.isFinite(authDate) || authDate <= 0) return null
  if (Math.abs(now / 1000 - authDate) > INIT_DATA_TTL_SECONDS) return null

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(params.get('user') || '') as Record<string, unknown>
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'number')
    return null

  return {
    id: parsed.id,
    firstName: String(parsed.first_name ?? ''),
    lastName: typeof parsed.last_name === 'string' ? parsed.last_name : undefined,
    username: typeof parsed.username === 'string' ? parsed.username : undefined,
    photoUrl: typeof parsed.photo_url === 'string' ? parsed.photo_url : undefined,
  }
}

/** Session cookies are stateless: a signed JSON payload with an expiry. */
export async function createSessionToken(
  user: TelegramUser,
  secret: string,
  now: number = Date.now(),
): Promise<string> {
  const payload = base64UrlEncode(
    JSON.stringify({ user, exp: now + SESSION_TTL_MS }),
  )
  const signature = toHex(await hmac(secret, payload))
  return `${payload}.${signature}`
}

export async function readSessionToken(
  token: string,
  secret: string,
  now: number = Date.now(),
): Promise<TelegramUser | null> {
  if (!token || !secret) return null
  const [payload, signature, ...rest] = token.split('.')
  if (!payload || !signature || rest.length) return null
  const expected = toHex(await hmac(secret, payload))
  if (!safeEqual(expected, signature.toLowerCase())) return null
  let parsed: { user?: unknown; exp?: unknown }
  try {
    parsed = JSON.parse(base64UrlDecode(payload)) as typeof parsed
  } catch {
    return null
  }
  if (typeof parsed.exp !== 'number' || parsed.exp < now) return null
  const user = parsed.user as TelegramUser | undefined
  if (!user || typeof user.id !== 'number') return null
  return user
}

export { base64UrlEncode, safeEqual, toHex }
