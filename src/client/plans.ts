export const PROJECT_URL = 'https://noyume-studio-j6u8h7.freebuff.site'

export type Plan = {
  id: string
  name: string
  price: number
  period?: 'мес'
  tagline: string
  features: { text: string; soon?: boolean }[]
  cta: string
  highlighted?: boolean
}

export const plans: Plan[] = [
  {
    id: 'free',
    name: 'Free',
    price: 0,
    tagline: 'Всё для первых задач — без оплаты и регистрации.',
    features: [
      { text: 'Увеличение 2× и 4×' },
      { text: 'Экспорт PNG, JPG и WebP' },
      { text: 'История из 20 обработок на устройстве' },
      { text: 'Изображения не покидают устройство' },
    ],
    cta: 'Начать бесплатно',
  },
  {
    id: 'pro',
    name: 'Pro',
    price: 399,
    period: 'мес',
    tagline: 'Для иллюстраторов и тех, кто обрабатывает много изображений.',
    features: [
      { text: 'Всё из Free' },
      { text: 'ONNX-модели Real-CUGAN и Real-ESRGAN', soon: true },
      { text: 'Пакетная обработка серии файлов', soon: true },
      { text: 'Ранний доступ к новым моделям', soon: true },
    ],
    cta: 'Выбрать Pro',
    highlighted: true,
  },
  {
    id: 'studio',
    name: 'Studio',
    price: 899,
    period: 'мес',
    tagline: 'Для команд и небольших студий с общими задачами.',
    features: [
      { text: 'Всё из Pro' },
      { text: 'Общие пресеты команды', soon: true },
      { text: 'Telegram-бот и API', soon: true },
      { text: 'Приоритетная поддержка', soon: true },
    ],
    cta: 'Выбрать Studio',
  },
]

export function formatPrice(plan: Plan) {
  return plan.price === 0 ? '0 ₽' : `${plan.price} ₽`
}
