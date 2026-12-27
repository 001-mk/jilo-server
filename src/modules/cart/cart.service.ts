import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { cleanCustomization, type Customization, type CustomizationDto } from '../../common/customization.js';
import { ProductsService } from '../catalog/products.service.js';
import { StorageService } from '../uploads/storage.service.js';
import { MAX_LINE_QUANTITY, type AddCartItemDto } from './cart.dto.js';
import { CartItem } from './entities/cart-item.entity.js';
import { WishlistItem } from './entities/wishlist-item.entity.js';

const MAX_CART_LINES = 50;
const MAX_WISHLIST = 200;

@Injectable()
export class CartService {
  constructor(
    @InjectRepository(CartItem) private readonly cart: Repository<CartItem>,
    @InjectRepository(WishlistItem) private readonly wishlist: Repository<WishlistItem>,
    private readonly products: ProductsService,
    private readonly storage: StorageService,
  ) {}

  /** Cart with live catalog prices. Lines that can no longer be bought are flagged, not silently dropped. */
  async view(userId: string) {
    const items = await this.cart.find({ where: { userId }, order: { createdAt: 'ASC' } });
    const sellable = await this.products.findSellableVariants(items.map((i) => i.variantId));

    let subtotal = 0;
    const lines = items.map((item) => {
      const entry = sellable.get(item.variantId);
      const available = Boolean(entry && entry.variant.stock >= item.quantity);
      const lineTotal = entry ? entry.variant.price * item.quantity : 0;
      if (available) subtotal += lineTotal;
      return {
        id: item.id,
        variantId: item.variantId,
        quantity: item.quantity,
        customization: item.customization,
        // A required customization still missing blocks checkout; the cart says so on the line.
        needsCustomization: Boolean(
          entry?.product.isCustomizable && entry.product.customizationRequired && !item.customization,
        ),
        available,
        stock: entry?.variant.stock ?? 0,
        lineTotal,
        product: entry
          ? {
              id: entry.product.id,
              name: entry.product.name,
              slug: entry.product.slug,
              imageUrl: entry.variant.imageUrl ?? entry.product.images[0]?.url ?? null,
              vendor: entry.vendor,
              isCustomizable: entry.product.isCustomizable,
              customizationRequired: entry.product.customizationRequired,
              customizationHint: entry.product.customizationHint,
            }
          : null,
        variant: entry
          ? {
              sku: entry.variant.sku,
              title: entry.variant.title,
              price: entry.variant.price,
              compareAtPrice: entry.variant.compareAtPrice,
            }
          : null,
      };
    });
    return { items: lines, subtotal, count: lines.length };
  }

  async add(userId: string, dto: AddCartItemDto) {
    const stock = await this.sellableStock(dto.variantId);
    const existing = await this.cart.findOneBy({ userId, variantId: dto.variantId });
    const quantity = Math.min((existing?.quantity ?? 0) + dto.quantity, MAX_LINE_QUANTITY);
    if (quantity > stock) throw new BadRequestException(`Only ${stock} left in stock`);
    // New details replace the line's earlier ones; adding again without details keeps them.
    const customization =
      dto.customization !== undefined
        ? await this.checkedCustomization(dto.variantId, dto.customization)
        : (existing?.customization ?? (await this.checkedCustomization(dto.variantId, null)));

    if (existing) {
      await this.cart.update(existing.id, { quantity, customization });
    } else {
      if ((await this.cart.countBy({ userId })) >= MAX_CART_LINES) {
        throw new BadRequestException(`Your cart can hold up to ${MAX_CART_LINES} different items`);
      }
      await this.cart.insert({ userId, variantId: dto.variantId, quantity, customization });
    }
    return this.view(userId);
  }

  async updateCustomization(userId: string, id: string, input: CustomizationDto) {
    const item = await this.cart.findOneBy({ id, userId });
    if (!item) throw new NotFoundException('Cart item not found');
    const customization = await this.checkedCustomization(item.variantId, input);
    await this.cart.update(item.id, { customization });
    return this.view(userId);
  }

  /**
   * Customization for a variant's product: rejected on products that are not customizable,
   * required where the seller asks for it, and files must be our own uploads.
   */
  private async checkedCustomization(variantId: string, input: CustomizationDto | null): Promise<Customization | null> {
    const entry = (await this.products.findSellableVariants([variantId])).get(variantId);
    const product = entry?.product;
    const customization = cleanCustomization(input);
    if (!product?.isCustomizable) {
      if (customization) throw new BadRequestException('This product cannot be customized');
      return null;
    }
    if (product.customizationRequired && !customization?.details) {
      throw new BadRequestException(`Add your customization details for "${product.name}"`);
    }
    if (customization) this.storage.assertOwnUrls(customization.files.map((f) => f.url));
    return customization;
  }

  async updateQuantity(userId: string, id: string, quantity: number) {
    const item = await this.cart.findOneBy({ id, userId });
    if (!item) throw new NotFoundException('Cart item not found');
    const stock = await this.sellableStock(item.variantId);
    if (quantity > stock) throw new BadRequestException(`Only ${stock} left in stock`);
    await this.cart.update(item.id, { quantity });
    return this.view(userId);
  }

  async remove(userId: string, id: string) {
    await this.cart.delete({ id, userId });
    return this.view(userId);
  }

  async clear(userId: string): Promise<void> {
    await this.cart.delete({ userId });
  }

  count(userId: string): Promise<number> {
    return this.cart.countBy({ userId });
  }

  // ---------- wishlist ----------

  async wishlistView(userId: string) {
    const items = await this.wishlist.find({ where: { userId }, order: { createdAt: 'DESC' } });
    const products = await this.products.findSellableProducts(items.map((i) => i.productId));
    return items.map((item) => {
      const product = products.get(item.productId);
      return {
        productId: item.productId,
        addedAt: item.createdAt,
        available: Boolean(product),
        product: product
          ? {
              name: product.name,
              slug: product.slug,
              imageUrl: product.images[0]?.url ?? null,
              minPrice: product.minPrice,
              ...(product.specs?.market_department ? { specs: product.specs } : {}),
              vendor: { id: product.vendor.id, storeName: product.vendor.storeName, slug: product.vendor.slug },
            }
          : null,
      };
    });
  }

  async wishlistAdd(userId: string, productId: string) {
    const products = await this.products.findSellableProducts([productId]);
    if (!products.has(productId)) throw new NotFoundException('Product not found');
    if ((await this.wishlist.countBy({ userId })) >= MAX_WISHLIST) {
      throw new BadRequestException(`Your wishlist can hold up to ${MAX_WISHLIST} items`);
    }
    await this.wishlist.upsert(
      { userId, productId },
      { conflictPaths: ['userId', 'productId'], skipUpdateIfNoValuesChanged: true },
    );
    return { productId, inWishlist: true };
  }

  async wishlistRemove(userId: string, productId: string) {
    await this.wishlist.delete({ userId, productId });
    return { productId, inWishlist: false };
  }

  private async sellableStock(variantId: string): Promise<number> {
    const entry = (await this.products.findSellableVariants([variantId])).get(variantId);
    if (!entry) {
      // Say why when the store is only away, so shoppers come back instead of giving up.
      const [away] = (await this.cart.manager.query(
        `SELECT v."storeName", v."holidayUntil" FROM product_variants pv JOIN products p ON p.id = pv."productId" JOIN vendors v ON v.id = p."vendorId"
          WHERE pv.id = $1 AND v."holidayUntil" > now()`,
        [variantId],
      )) as { storeName: string; holidayUntil: Date }[];
      if (away) {
        const until = new Date(away.holidayUntil).toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'short',
          timeZone: 'Asia/Kolkata',
        });
        throw new BadRequestException(
          `${away.storeName} is on holiday until ${until}. Save it to favourites and order when they're back.`,
        );
      }
      throw new NotFoundException('This product is no longer available');
    }
    return entry.variant.stock;
  }
}
