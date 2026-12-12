import { buildGatewayApp } from './app';
import { config } from './config';

async function start(): Promise<void> {
  const app = await buildGatewayApp({ config });

  const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}, shutting down gracefully...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    app.log.error(err);
    await app.close();
    process.exit(1);
  }
}

start();
