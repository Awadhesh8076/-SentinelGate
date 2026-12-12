import Redis from 'ioredis';

export interface RedisClientOptions {
  url: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  onError?: (err: Error) => void;
}

export function createRedisClient(options: RedisClientOptions): Redis {
  const client = new Redis(options.url, {
    connectTimeout: options.connectTimeoutMs ?? 2000,
    commandTimeout: options.commandTimeoutMs ?? 1000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy(times: number): number {
      return Math.min(times * 200, 2000);
    },
  });

  client.on('error', (err) => {
    if (options.onError) {
      options.onError(err);
    } else {
      console.error('[Redis] connection error:', err.message);
    }
  });

  return client;
}

export async function closeRedisClient(client: Redis): Promise<void> {
  try {
    if (client.status === 'ready' || client.status === 'connect') {
      await client.quit();
    } else {
      client.disconnect();
    }
  } catch {
    client.disconnect();
  }
}
