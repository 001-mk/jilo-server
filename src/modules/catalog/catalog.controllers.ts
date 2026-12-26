import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentVendor, Public, Roles, Can } from '../../common/decorators.js';
import { EdgeCache } from '../infra/cache-control.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CategoriesService } from './categories.service.js';
import {
  BulkCreateProductsDto,
  BulkPriceStockDto,
  CreateCategoryDto,
  CreateProductDto,
  ManageProductQueryDto,
  ProductFlagsDto,
  ProductQueryDto,
  RejectDto,
  UpdateCategoryDto,
  UpdateProductDto,
  UpdateStockDto,
} from './dto/catalog.dto.js';
import { ProductsService } from './products.service.js';

const uuid = new ParseUUIDPipe();

@ApiTags('catalog')
@Controller()
export class StorefrontController {
  constructor(
    private readonly categories: CategoriesService,
    private readonly products: ProductsService,
  ) {}

  @Public()
  @EdgeCache(300)
  @Get('categories')
  categoryTree() {
    return this.categories.tree();
  }

  @Public()
  @EdgeCache(60)
  @Get('products')
  listProducts(@Query() query: ProductQueryDto) {
    return this.products.publicList(query);
  }

  // Declared before 'products/:idOrSlug' so "brands" is not read as a slug.
  @Public()
  @EdgeCache(300)
  @Get('products/brands')
  brands() {
    return this.products.brands();
  }

  @Public()
  @EdgeCache(60)
  @Get('products/:idOrSlug')
  getProduct(@Param('idOrSlug') idOrSlug: string) {
    return this.products.publicGet(idOrSlug.slice(0, 120));
  }

  @Public()
  @EdgeCache(120)
  @Get('products/:idOrSlug/recommendations')
  recommendations(@Param('idOrSlug') idOrSlug: string) {
    return this.products.recommendations(idOrSlug.slice(0, 120));
  }
}

@ApiTags('vendor / products')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/products')
export class VendorProductsController {
  constructor(private readonly products: ProductsService) {}

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Can('store.products')
  @Post('bulk/price-stock')
  bulkPriceStock(@CurrentVendor() vendor: VendorContext, @Body() dto: BulkPriceStockDto, @Req() req: Request) {
    return this.products.bulkPriceStock(vendor, dto.rows, req);
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Can('store.products')
  @Post('bulk/create')
  bulkCreate(@CurrentVendor() vendor: VendorContext, @Body() dto: BulkCreateProductsDto, @Req() req: Request) {
    return this.products.bulkCreate(vendor, dto.products, req);
  }

  @Can('store.products')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() query: ManageProductQueryDto) {
    return this.products.vendorList(vendor, query);
  }

  // Declared before ':id' so "stats" is not parsed as an id.
  @Can('store.products')
  @Get('stats')
  stats(@CurrentVendor() vendor: VendorContext) {
    return this.products.stats(vendor.id);
  }

  @Can('store.products')
  @Get(':id')
  get(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string) {
    return this.products.vendorGet(vendor, id);
  }

  @Can('store.products')
  @Post()
  create(@CurrentVendor() vendor: VendorContext, @Body() dto: CreateProductDto, @Req() req: Request) {
    return this.products.create(vendor, dto, req);
  }

  @Can('store.products')
  @Patch(':id')
  update(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', uuid) id: string,
    @Body() dto: UpdateProductDto,
    @Req() req: Request,
  ) {
    return this.products.update(vendor, id, dto, req);
  }

  @Can('store.products')
  @Patch(':id/stock')
  updateStock(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Body() dto: UpdateStockDto) {
    return this.products.updateStock(vendor, id, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('store.products')
  @Delete(':id')
  archive(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Req() req: Request) {
    return this.products.archive(vendor, id, req);
  }
}

@ApiTags('admin / catalog')
@Controller('admin')
export class AdminCatalogController {
  constructor(
    private readonly categories: CategoriesService,
    private readonly products: ProductsService,
  ) {}

  @Roles(...STAFF_ROLES)
  @Can('products.view')
  @Get('categories')
  listCategories() {
    return this.categories.listAll();
  }

  @Roles(...STAFF_ROLES)
  @Can('categories.manage')
  @Post('categories')
  createCategory(@Body() dto: CreateCategoryDto) {
    return this.categories.create(dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('categories.manage')
  @Patch('categories/:id')
  updateCategory(@Param('id', uuid) id: string, @Body() dto: UpdateCategoryDto) {
    return this.categories.update(id, dto);
  }

  @Roles(...STAFF_ROLES)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('categories.manage')
  @Delete('categories/:id')
  removeCategory(@Param('id', uuid) id: string) {
    return this.categories.remove(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.view')
  @Get('products')
  listProducts(@Query() query: ManageProductQueryDto) {
    return this.products.adminList(query);
  }

  // Declared before 'products/:id' so "stats" is not parsed as an id.
  @Roles(...STAFF_ROLES)
  @Can('products.view')
  @Get('products/stats')
  productStats() {
    return this.products.stats();
  }

  @Roles(...STAFF_ROLES)
  @Can('products.view')
  @Get('products/:id')
  getProduct(@Param('id', uuid) id: string) {
    return this.products.adminGet(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.moderate')
  @Patch('products/:id/approve')
  approve(@Param('id', uuid) id: string, @Req() req: Request) {
    return this.products.approve(id, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.moderate')
  @Patch('products/:id/reject')
  reject(@Param('id', uuid) id: string, @Body() dto: RejectDto, @Req() req: Request) {
    return this.products.reject(id, dto.reason, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.moderate')
  @Patch('products/:id/flags')
  setFlags(@Param('id', uuid) id: string, @Body() dto: ProductFlagsDto) {
    return this.products.setFlags(id, dto);
  }
}
