import { PrismaClient } from '@prisma/client';
import { config } from './env';

declare global {
  // Allow global `var` declarations
  // eslint-disable-next-line no-var
  var __prismaClient: PrismaClient | undefined;
}

function createPrismaClient(): PrismaClient {
  return new PrismaClient({
    log:
      config.isDev
        ? ['query', 'info', 'warn', 'error']
        : ['warn', 'error'],
    errorFormat: 'colorless',
  });
}

// Singleton: reuse across hot-reloads in development
export const prisma: PrismaClient =
  global.__prismaClient ?? createPrismaClient();

if (config.isDev) {
  global.__prismaClient = prisma;
}

export async function connectDatabase(): Promise<void> {
  try {
    await prisma.$connect();
    console.log('✅ Database connected');
  } catch (error) {
    console.error('❌ Database connection failed:', error);
    throw error;
  }
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  console.log('Database disconnected');
}
