import { createApp } from './app'
import type { Env } from './auth'

const app = createApp()

export default {
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return Promise.resolve(app.fetch(request, env, ctx))
  },
}
