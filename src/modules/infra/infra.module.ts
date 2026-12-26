import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CacheService } from './cache.service.js';
import { RedisService } from './redis.service.js';
import { WebhookDedupService } from './webhook-dedup.service.js';
import { WebhookEvent } from './webhook-event.entity.js';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([WebhookEvent])],
  providers: [RedisService, CacheService, WebhookDedupService],
  exports: [RedisService, CacheService, WebhookDedupService],
})
export class InfraModule {}
