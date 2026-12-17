export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(maxConcurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++
        results[current] = await worker(items[current]!, current)
      }
    }),
  )
  return results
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
