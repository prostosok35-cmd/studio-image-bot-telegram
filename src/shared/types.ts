export type TelegramUser = {
  id: number
  firstName: string
  lastName?: string
  username?: string
  photoUrl?: string
}

export type Session = {
  user: TelegramUser | null
  mode: 'telegram' | 'browser' | 'setup'
  database: boolean
}
