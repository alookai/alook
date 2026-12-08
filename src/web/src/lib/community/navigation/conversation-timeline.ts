export function mergeTimelinePages<T extends { id: string; seq?: number; createdAt?: string }>(
  pages: readonly { messages: readonly T[] }[],
): T[] {
  const merged: T[] = []
  for (const page of pages) {
    for (const message of page.messages) merged.push(message)
  }
  merged.sort((left, right) => {
    if (left.seq !== undefined && right.seq !== undefined && left.seq !== right.seq) {
      return left.seq - right.seq
    }
    const leftTime = left.createdAt ? new Date(left.createdAt).getTime() : 0
    const rightTime = right.createdAt ? new Date(right.createdAt).getTime() : 0
    if (leftTime !== rightTime) return leftTime - rightTime
    if (left.id < right.id) return -1
    if (left.id > right.id) return 1
    return 0
  })
  const seen = new Set<string>()
  const unique: T[] = []
  for (const message of merged) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    unique.push(message)
  }
  return unique
}
