import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CatalogModule } from '../catalog/catalog.module.js';
import { OrderItem } from '../orders/entities/order-item.entity.js';
import { User } from '../users/entities/user.entity.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { Review } from './review.entity.js';
import { ReviewsController } from './reviews.controller.js';
import { ReviewsService } from './reviews.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Review, OrderItem, User]), CatalogModule],
  controllers: [ReviewsController],
  providers: [ReviewsService, ApprovedVendorGuard],
})
export class ReviewsModule {}
