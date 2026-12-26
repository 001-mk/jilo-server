import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { AddCartItemDto, UpdateCartCustomizationDto, UpdateCartItemDto, WishlistDto } from './cart.dto.js';
import { CartService } from './cart.service.js';

@ApiTags('cart')
@Controller('cart')
export class CartController {
  constructor(private readonly cart: CartService) {}

  @Get()
  view(@CurrentUser() user: AuthUser) {
    return this.cart.view(user.id);
  }

  @Get('count')
  async count(@CurrentUser() user: AuthUser) {
    return { count: await this.cart.count(user.id) };
  }

  @Post('items')
  add(@CurrentUser() user: AuthUser, @Body() dto: AddCartItemDto) {
    return this.cart.add(user.id, dto);
  }

  @Patch('items/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCartItemDto) {
    return this.cart.updateQuantity(user.id, id, dto.quantity);
  }

  @Patch('items/:id/customization')
  customize(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCartCustomizationDto,
  ) {
    return this.cart.updateCustomization(user.id, id, dto.customization);
  }

  @Delete('items/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.cart.remove(user.id, id);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete()
  clear(@CurrentUser() user: AuthUser) {
    return this.cart.clear(user.id);
  }
}

@ApiTags('wishlist')
@Controller('wishlist')
export class WishlistController {
  constructor(private readonly cart: CartService) {}

  @Get()
  view(@CurrentUser() user: AuthUser) {
    return this.cart.wishlistView(user.id);
  }

  @Post()
  add(@CurrentUser() user: AuthUser, @Body() dto: WishlistDto) {
    return this.cart.wishlistAdd(user.id, dto.productId);
  }

  @Delete(':productId')
  remove(@CurrentUser() user: AuthUser, @Param('productId', ParseUUIDPipe) productId: string) {
    return this.cart.wishlistRemove(user.id, productId);
  }
}
