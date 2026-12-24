function resolveWorkerLimit(maxConcurrency: number, length: number): number {
  const limit = Number.isFinite(maxConcurrency)
    ? Math.max(1, Math.floor(maxConcurrency))
    : maxConcurrency === Number.POSITIVE_INFINITY
      ? length
      : 1
  return Math.min(limit, length)
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]>
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options: { shouldStop: (result: R, index: number) => boolean },
): Promise<Array<R | undefined>>
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options?: { shouldStop?: (result: R, index: number) => boolean },
): Promise<Array<R | undefined>> {
  if (items.length === 0) return []
  if (items.length === 1) return [await worker(items[0]!, 0)]
  const results = new Array<R | undefined>(items.length)
  let nextIndex = 0
  let stopAt = items.length
  let hasError = false
  let firstError: unknown
  const workerCount = resolveWorkerLimit(maxConcurrency, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex++
        if (current >= items.length || current >= stopAt) return
        try {
          const res = await worker(items[current]!, current)
          results[current] = res
          if (options?.shouldStop?.(res, current) && current < stopAt) {
            stopAt = current
          }
        } catch (err) {
          if (!hasError) {
            hasError = true
            firstError = err
          }
          stopAt = 0
          return
        }
      }
    }),
  )
  if (hasError) throw firstError
  return results
}

export async function pipelineBounded<T, P, R>(
  items: readonly T[],
  maxConcurrency: number,
  prepare: (item: T, index: number) => Promise<P>,
  consume: (prepared: P, index: number) => Promise<R | undefined>,
  options?: { shouldStop?: (prepared: P, index: number) => boolean },
): Promise<R | undefined> {
  if (items.length === 0) return undefined
  if (items.length === 1) return consume(await prepare(items[0]!, 0), 0)
  type Slot = { kind: "ok"; value: P } | { kind: "error"; error: unknown } | { kind: "skipped" }
  let stopAt = items.length
  let nextIndex = 0
  let consumedCount = 0
  const waiters: Array<() => void> = []
  const notifyWorkers = () => {
    while (waiters.length > 0) waiters.pop()!()
  }
  const shrinkStop = (idx: number) => {
    if (idx < stopAt) {
      stopAt = idx
      notifyWorkers()
    }
  }
  const resolvers: Array<(slot: Slot) => void> = []
  const preparedPromises = items.map(() => new Promise<Slot>((r) => { resolvers.push(r) }))
  const workerCount = resolveWorkerLimit(maxConcurrency, items.length)
  const workers = Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        while (nextIndex - consumedCount >= workerCount && nextIndex < stopAt) {
          await new Promise<void>((r) => { waiters.push(r) })
        }
        const idx = nextIndex++
        if (idx >= items.length) return
        if (idx >= stopAt) {
          resolvers[idx]!({ kind: "skipped" })
          continue
        }
        try {
          const value = await prepare(items[idx]!, idx)
          if (options?.shouldStop?.(value, idx)) shrinkStop(idx)
          resolvers[idx]!({ kind: "ok", value })
        } catch (err) {
          shrinkStop(idx)
          resolvers[idx]!({ kind: "error", error: err })
        }
      }
    }),
  )
  try {
    for (let i = 0; i < items.length; i += 1) {
      const slot = await preparedPromises[i]!
      if (slot.kind === "skipped") return undefined
      if (slot.kind === "error") throw slot.error
      const stopValue = await consume(slot.value, i)
      consumedCount = i + 1
      notifyWorkers()
      if (stopValue !== undefined) return stopValue
    }
    return undefined
  } finally {
    stopAt = 0
    notifyWorkers()
    await workers
  }
}

export async function runBoundedTasks(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  maxConcurrency = 6,
): Promise<void> {
  await mapWithConcurrency(tasks, maxConcurrency, (task) => task())
}

export async function runBoundedSettled(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  maxConcurrency: number,
): Promise<number> {
  let failures = 0
  await mapWithConcurrency(tasks, maxConcurrency, async (task) => {
    try {
      await task()
    } catch {
      failures += 1
    }
  })
  return failures
}
