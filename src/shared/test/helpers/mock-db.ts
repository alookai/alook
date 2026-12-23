import { vi } from "vitest";

export function createSelectMock(
  rows: unknown[],
  options: { terminalWhere?: boolean; thenableWhere?: boolean } = {},
) {
  const chain: Record<string, any> = {};
  chain.select = vi.fn(() => chain);
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.crossJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.as = vi.fn(() => ({ value: "mock" }));
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  chain.where = vi.fn(() => {
    if (options.thenableWhere) return Object.assign(Promise.resolve(rows), chain);
    if (options.terminalWhere) return Promise.resolve(rows);
    return chain;
  });
  return chain;
}

export function createSequentialSelectMock(resultSets: unknown[][]) {
  let call = 0;
  const chain: Record<string, any> = {};
  chain.select = vi.fn(() => chain);
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.crossJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.as = vi.fn(() => ({ value: "mock" }));
  chain.where = vi.fn(() => Promise.resolve(resultSets[call++] ?? []));
  chain.__chain = chain;
  return chain;
}
