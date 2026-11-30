import Redis from 'ioredis';

let commandClient: Redis | null = null;
let subscriberClient: Redis | null = null;
let initialization: Promise<void> | null = null;

export function isVercelProductionOrPreview(): boolean {
  return process.env.VERCEL_ENV === 'production' || process.env.VERCEL_ENV === 'preview';
}

export function redisNamespaceKey(suffix: string): string {
  const environment = process.env.VERCEL_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development');
  return `zephyrix:${environment}:${suffix}`;
}

export async function initializeRedis(): Promise<void> {
  if (initialization) return initialization;

  initialization = (async () => {
    const url = process.env.REDIS_URL?.trim() || process.env.KV_URL?.trim() || '';
    if (!url) {
      if (isVercelProductionOrPreview()) {
        throw new Error('REDIS_URL is required for Vercel production and preview deployments.');
      }
      return;
    }

    const options = {
      lazyConnect: true,
      connectTimeout: 5_000,
      maxRetriesPerRequest: 1,
      retryStrategy: (times: number) => Math.min(times * 250, 2_000),
    };
    const command = new Redis(url, options);
    const subscriber = command.duplicate(options);
    command.on('error', (error) => console.error('[redis] Command connection error:', error.message));
    subscriber.on('error', (error) => console.error('[redis] Subscriber connection error:', error.message));

    try {
      await Promise.all([command.connect(), subscriber.connect()]);
      commandClient = command;
      subscriberClient = subscriber;
    } catch (error) {
      command.disconnect();
      subscriber.disconnect();
      if (isVercelProductionOrPreview()) throw error;
      console.error('[redis] Shared Redis unavailable in local development; using process-local events.');
    }
  })();

  return initialization;
}

export function getRedisClient(): Redis | null {
  return commandClient;
}

export function getRedisSubscriber(): Redis | null {
  return subscriberClient;
}
