import { Global, Module } from '@nestjs/common';
import { ServiceabilityService } from './serviceability.service.js';
import { ShiprocketClient } from './shiprocket.client.js';

/** Courier API access, shared by checkout (serviceability) and shipping (bookings). No order dependencies. */
@Global()
@Module({
  providers: [ShiprocketClient, ServiceabilityService],
  exports: [ShiprocketClient, ServiceabilityService],
})
export class CourierModule {}
