import { Module } from '@nestjs/common';
import { createObserveModule } from '@nestjs/observe';
import { CacheModule } from '@nestjs/cache-manager';
import { createKeyv } from '@keyv/redis';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { FacilityMapModule } from './facility-map/facility-map.module.js';
import { readMilliseconds } from './configuration/runtime-settings.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

@Module({
  imports: [
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com,
    // then run `npx @nestjs/observe link` to write your key pair into .env.
    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY ?? 'YOUR_APP_KEY',
      appSecret: process.env.OBSERVE_APP_SECRET ?? 'YOUR_APP_SECRET',
      serviceId: 'api',
    }),
    CacheModule.registerAsync({
      isGlobal: true,
      useFactory: async () => {
        const cacheTtl = readMilliseconds('FACILITY_CACHE_TTL_MS', 60_000, true);
        const redisUrl = process.env.REDIS_URL;
        if (!redisUrl) return { ttl: cacheTtl };
        const store = createKeyv(redisUrl);
        store.on('error', () => console.warn('Redis cache connection unavailable.'));
        return { stores: [store], ttl: cacheTtl };
      },
    }),
    FacilityMapModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
