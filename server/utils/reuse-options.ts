const MAX_KEPT = 8

/**
 * ViteHub asks for the Auth options on every request, and builds Better Auth again when it gets new ones. This gives
 * the same options while `inputs` (every value the options read from the request or the environment) stay the same, so
 * ViteHub keeps the instance. A forged Host header is a new origin, so only the last few stay.
 *
 * Options are reused once their instance has answered a call. Before that it may still wait on the request that started
 * it, and a Worker drops that wait when the request is cancelled.
 */
export function reuseOptions<Context, Options extends { hooks: { before: (call: never) => Promise<unknown> } }>(
  resolve: (context: Context) => Options,
  inputs: (context: Context) => Array<string | undefined>,
) {
  const kept = new Map<string, Options>()
  const keep = (key: string, options: Options) => {
    kept.delete(key)
    kept.set(key, options)
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!)
  }
  return (context: Context): Options => {
    const key = JSON.stringify(inputs(context))
    const ready = kept.get(key)
    if (ready) {
      keep(key, ready)
      return ready
    }
    const options = resolve(context)
    const { before } = options.hooks
    const starting: Options = {
      ...options,
      hooks: {
        ...options.hooks,
        before: (call: never) => {
          if (!kept.has(key)) keep(key, starting)
          return before(call)
        },
      },
    }
    return starting
  }
}
