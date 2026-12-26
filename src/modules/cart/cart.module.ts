import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CatalogModule } from '../catalog/catalog.module.js';
import { CartController, WishlistController } from './cart.controller.js';
import { CartService } from './cart.service.js';
import { CartItem } from './entities/cart-item.entity.js';
import { WishlistItem } from './entities/wishlist-item.entity.js';

@Module({
  imports: [TypeOrmModule.forFeature([CartItem, WishlistItem]), CatalogModule],
  controllers: [CartController, WishlistController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
