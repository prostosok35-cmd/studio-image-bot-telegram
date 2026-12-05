import { describe, expect, test } from 'bun:test'
import {
  createSessionToken,
  readSessionToken,
  verifyInitData,
} from '../src/worker/telegram'

const BOT_TOKEN = '123456:TEST-bot-token-for-unit-tests'
const NOW = 1_760_000_000_000

const encoder = new TextEncoder()

async function sign(key: string | Uint8Array, data: string) {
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

/** Builds launch data the way Telegram does, independently of the worker code. */
async function buildInitData(
  fields: Record<string, string>,
  botToken = BOT_TOKEN,
): Promise<string> {
  const check = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join('\n')
  const secret = await sign('WebAppData', botToken)
  const hash = Array.from(await sign(secret, check), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  return new URLSearchParams({ ...fields, hash }).toString()
}

const user = {
  id: 777,
  first_name: 'Юки',
  last_name: 'Нозоми',
  username: 'yuki',
  photo_url: 'https://example.test/avatar.jpg',
}

async function validInitData(overrides: Record<string, string> = {}) {
  return buildInitData({
    auth_date: String(Math.floor(NOW / 1000)),
    query_id: 'AAH-test',
    user: JSON.stringify(user),
    ...overrides,
  })
}

describe('Telegram initData verification', () => {
  test('accepts genuine launch data and maps the Telegram user', async () => {
    const data = await validInitData()
    expect(await verifyInitData(data, BOT_TOKEN, NOW)).toEqual({
      id: 777,
      firstName: 'Юки',
      lastName: 'Нозоми',
      username: 'yuki',
      photoUrl: 'https://example.test/avatar.jpg',
    })
  })

  test('refuses tampered payloads, another bot token and missing user', async () => {
    const data = await validInitData()
    const tampered = new URLSearchParams(data)
    tampered.set('user', JSON.stringify({ ...user, id: 1 }))
    expect(await verifyInitData(tampered.toString(), BOT_TOKEN, NOW)).toBeNull()

    expect(await verifyInitData(data, '999:OTHER', NOW)).toBeNull()

    const unsigned = new URLSearchParams(data)
    unsigned.delete('hash')
    expect(await verifyInitData(unsigned.toString(), BOT_TOKEN, NOW)).toBeNull()
  })

  test('refuses stale launch data and unsigned far-future dates', async () => {
    const old = await validInitData({
      auth_date: String(Math.floor(NOW / 1000) - 3 * 24 * 60 * 60),
    })
    expect(await verifyInitData(old, BOT_TOKEN, NOW)).toBeNull()

    const future = await validInitData({
      auth_date: String(Math.floor(NOW / 1000) + 3 * 24 * 60 * 60),
    })
    expect(await verifyInitData(future, BOT_TOKEN, NOW)).toBeNull()
  })

  test('rejects an empty token or launch data', async () => {
    expect(await verifyInitData('', BOT_TOKEN, NOW)).toBeNull()
    expect(await verifyInitData(await validInitData(), '', NOW)).toBeNull()
  })
})

describe('signed session cookie payload', () => {
  const sessionUser = { id: 5, firstName: 'Ren', username: 'ren' }

  test('round-trips the user', async () => {
    const token = await createSessionToken(sessionUser, BOT_TOKEN, NOW)
    expect(await readSessionToken(token, BOT_TOKEN, NOW + 1000)).toEqual(
      sessionUser,
    )
  })

  test('refuses tampered, foreign-key and expired tokens', async () => {
    const token = await createSessionToken(sessionUser, BOT_TOKEN, NOW)
    expect(
      await readSessionToken(token.replace(/.$/, '0'), BOT_TOKEN, NOW),
    ).toBeNull()
    expect(await readSessionToken(token, 'other-secret', NOW)).toBeNull()
    expect(
      await readSessionToken(
        token,
        BOT_TOKEN,
        NOW + 8 * 24 * 60 * 60 * 1000,
      ),
    ).toBeNull()
    expect(await readSessionToken('garbage', BOT_TOKEN, NOW)).toBeNull()
  })
})
