import { createServer } from 'node:http';
import { createApp } from './src/app.js';
import { connectDatabase } from './src/config/database.js';
import { env } from './src/config/env.js';
import { connectRedis, getRedisStatus } from './src/infrastructure/redis/redisClient.js';
import { configureTaxiSocketServer } from './src/modules/taxi/socket/index.js';
import { User } from './src/modules/taxi/user/models/User.js';
import { restoreScheduledDispatches, startDispatchRecoveryLoop } from './src/modules/taxi/services/dispatchService.js';
import { startCarpoolExpirySweep } from './src/modules/taxi/carpool/services/carpoolExpiryService.js';
import { startDriverHireSweep } from './src/modules/taxi/driverHire/services/sweepService.js';
import { startDriverPresenceSweep } from './src/modules/taxi/driver/services/driverPresenceService.js';

const bootstrap = async () => {
  await connectDatabase();
  if (!env.redis.enabled || !env.redis.url) {
    console.warn('[redis] disabled or not configured, falling back to in-memory rate limiting');
  } else {
    const redisClient = await connectRedis();
    if (!redisClient?.isReady) {
      console.warn('[redis] startup connect did not complete; app will continue and fall back to in-memory rate limiting until Redis is ready');
    }
  }

  const app = createApp();
  const httpServer = createServer(app);

  configureTaxiSocketServer(httpServer);
  await restoreScheduledDispatches();
  startDispatchRecoveryLoop();
  // Carpool-only; CARPOOL_EXPIRY_SWEEP_ENABLED=false turns it off.
  startCarpoolExpirySweep();
  // Search a Driver: offer timeouts, no-driver expiry, licence reminders.
  // DRIVER_HIRE_SWEEP_ENABLED=false turns it off.
  startDriverHireSweep();
  // Takes drivers whose app went silent offline. DRIVER_PRESENCE_SWEEP_ENABLED=false turns it off.
  startDriverPresenceSweep();

  httpServer.listen(env.port, () => {
    const redisStatus = getRedisStatus();
    console.log(`Taxi backend listening on port ${env.port}`);
    console.log('[redis] status', redisStatus);
  });
};

bootstrap().catch((error) => {
  console.error('Failed to start taxi backend', error);
  process.exit(1);
});
