import { vi } from "vitest";
import type { Database } from "../../src/db";

type MockDbChain = Database & {
  select: Database["select"] & ReturnType<typeof vi.fn>;
  from: ReturnType<typeof vi.fn>;
  innerJoin: ReturnType<typeof vi.fn>;
  crossJoin: ReturnType<typeof vi.fn>;
  leftJoin: ReturnType<typeof vi.fn>;
  as: ReturnType<typeof vi.fn>;
  orderBy: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  __chain?: MockDbChain;
};

export function createSelectMock(
  rows: unknown[],
  options: { terminalWhere?: boolean; thenableWhere?: boolean } = {},
): MockDbChain {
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
  return chain as unknown as MockDbChain;
}

export function createSequentialSelectMock(resultSets: unknown[][]): MockDbChain {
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
  return chain as unknown as MockDbChain;
}
