import { Global, Module } from '@nestjs/common';
import { GeoController } from './geo.controller.js';
import { TurnstileGuard } from './turnstile.guard.js';
import { TurnstileService } from './turnstile.service.js';

@Global()
@Module({
  controllers: [GeoController],
  providers: [TurnstileService, TurnstileGuard],
  exports: [TurnstileService, TurnstileGuard],
})
export class CloudflareModule {}
