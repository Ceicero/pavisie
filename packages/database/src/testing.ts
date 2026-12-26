import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PrismaClient } from '@prisma/client';

/**
 * The Postgres server that database-backed tests may create databases on, or undefined to skip them. A local
 * DATABASE_URL is ignored on purpose, because it can point at a database that matters: set TEST_DATABASE_URL.
 */
export const testDatabaseUrl: string | undefined =
  process.env.TEST_DATABASE_URL || (process.env.CI ? process.env.DATABASE_URL : undefined) || undefined;

export interface TestDatabase {
  prisma: PrismaClient;
  drop(): Promise<void>;
}

/** Creates an empty, fully migrated database with a random name on the {@link testDatabaseUrl} server. */
export async function createTestDatabase(): Promise<TestDatabase> {
  if (!testDatabaseUrl) throw new Error('createTestDatabase needs TEST_DATABASE_URL.');

  const name = `pavisie_test_${randomBytes(6).toString('hex')}`;
  const url = new URL(testDatabaseUrl);
  url.pathname = `/${name}`;

  const server = new PrismaClient({ datasourceUrl: testDatabaseUrl });
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });
  const drop = async () => {
    await prisma.$disconnect();
    await server.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await server.$disconnect();
  };

  try {
    await server.$executeRawUnsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
    const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
    await promisify(execFile)(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, DATABASE_URL: url.toString() },
      timeout: 45_000, // under the tests' 60s hook limit, so a hung migration is still cleaned up
    });
  } catch (err) {
    await drop();
    throw err;
  }
  return { prisma, drop };
}
