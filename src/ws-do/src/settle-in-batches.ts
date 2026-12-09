export function settleInBatches<Input, Output>(
  inputs: readonly Input[],
  mapper: (input: Input, index: number) => Output | PromiseLike<Output>,
  batchSize: number,
): Promise<PromiseSettledResult<Awaited<Output>>[]> {
  if (!Number.isFinite(batchSize) || !Number.isInteger(batchSize) || batchSize <= 0) {
    throw new RangeError("batchSize must be a finite integer greater than zero")
  }

  return settleValidBatches(inputs, mapper, batchSize)
}

async function settleValidBatches<Input, Output>(
  inputs: readonly Input[],
  mapper: (input: Input, index: number) => Output | PromiseLike<Output>,
  batchSize: number,
): Promise<PromiseSettledResult<Awaited<Output>>[]> {
  const results: PromiseSettledResult<Awaited<Output>>[] = []

  for (let start = 0; start < inputs.length; start += batchSize) {
    const batch = inputs.slice(start, start + batchSize)
    const batchResults = await Promise.allSettled(
      batch.map((input, offset) => Promise.resolve().then(() => mapper(input, start + offset))),
    )
    results.push(...batchResults)
  }

  return results
}

export function settleWithConcurrency<Input, Output>(
  inputs: readonly Input[],
  mapper: (input: Input, index: number) => Output | PromiseLike<Output>,
  concurrency: number,
): Promise<PromiseSettledResult<Awaited<Output>>[]> {
  if (!Number.isFinite(concurrency) || !Number.isInteger(concurrency) || concurrency <= 0) {
    throw new RangeError("concurrency must be a finite integer greater than zero")
  }

  return settleValidConcurrency(inputs, mapper, concurrency)
}

async function settleValidConcurrency<Input, Output>(
  inputs: readonly Input[],
  mapper: (input: Input, index: number) => Output | PromiseLike<Output>,
  concurrency: number,
): Promise<PromiseSettledResult<Awaited<Output>>[]> {
  const results = new Array<PromiseSettledResult<Awaited<Output>>>(inputs.length)
  if (inputs.length === 0) return results

  const workerCount = Math.min(concurrency, inputs.length)
  let nextIndex = 0

  async function worker(): Promise<void> {
    while (nextIndex < inputs.length) {
      const index = nextIndex
      nextIndex += 1
      try {
        const value = await Promise.resolve().then(() => mapper(inputs[index]!, index))
        results[index] = { status: "fulfilled", value }
      } catch (reason) {
        results[index] = { status: "rejected", reason }
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}
