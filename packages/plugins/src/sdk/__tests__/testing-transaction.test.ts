import { describe, expect, it } from 'vitest';
import { createPrismaStub } from '../testing';

type Tx = {
  guild: { update: (a: unknown) => Promise<unknown> };
  auditLog: { create: (a: unknown) => Promise<unknown> };
};
type Stub = { $transaction: <T>(arg: unknown) => Promise<T>; guild: Tx['guild'] };

describe('createPrismaStub $transaction', () => {
  it('callback form passes a tx whose calls record inTransaction: true, and returns the result', async () => {
    const { prisma, calls } = createPrismaStub({ guild: { update: async () => ({ id: 'g1' }) } });
    const stub = prisma as unknown as Stub;
    const result = await stub.$transaction(async (tx: Tx) => {
      const g = await tx.guild.update({ where: { id: 'g1' } });
      await tx.auditLog.create({ data: {} });
      return { g, done: true };
    });
    expect(result).toEqual({ g: { id: 'g1' }, done: true });
    expect(calls).toEqual([
      { model: 'guild', method: 'update', args: [{ where: { id: 'g1' } }], inTransaction: true },
      { model: 'auditLog', method: 'create', args: [{ data: {} }], inTransaction: true },
    ]);
  });

  it('propagates a rejection from the callback and keeps calls made before it', async () => {
    const { prisma, calls } = createPrismaStub({
      auditLog: {
        create: async () => {
          throw new Error('boom');
        },
      },
    });
    const stub = prisma as unknown as Stub;
    await expect(
      stub.$transaction(async (tx: Tx) => {
        await tx.guild.update({});
        await tx.auditLog.create({});
      }),
    ).rejects.toThrow('boom');
    expect(calls.map((c) => `${c.model}.${c.method}`)).toEqual(['guild.update', 'auditLog.create']);
  });

  it('array form resolves all promises', async () => {
    const { prisma } = createPrismaStub();
    const stub = prisma as unknown as Stub;
    await expect(stub.$transaction([Promise.resolve(1), Promise.resolve('a')])).resolves.toEqual([1, 'a']);
  });

  it('normal calls have no inTransaction key', async () => {
    const { prisma, calls } = createPrismaStub();
    const stub = prisma as unknown as Stub;
    await stub.guild.update({ x: 1 });
    expect(calls).toEqual([{ model: 'guild', method: 'update', args: [{ x: 1 }] }]);
    expect('inTransaction' in calls[0]!).toBe(false);
  });

  it('honours overrides.$transaction.$transaction', async () => {
    const { prisma } = createPrismaStub({ $transaction: { $transaction: async () => 'overridden' } });
    const stub = prisma as unknown as Stub;
    await expect(stub.$transaction(async () => 'real')).resolves.toBe('overridden');
  });
});
