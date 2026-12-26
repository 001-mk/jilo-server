import { CommissionService } from './commission.service.js';
import { AdminCommissionController, VendorCommissionController } from './commission.controller.js';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { AdminCatalogController, StorefrontController, VendorProductsController } from './catalog.controllers.js';
import { DuplicateDetectionService, DuplicatesController } from './duplicates.js';
import { ProductGroupsController, ProductGroupsService } from './product-groups.js';
import { FlashSalesController, FlashSalesService } from './flash-sales.js';
import { SponsoredController, SponsoredService } from './sponsored.js';
import { FinanceModule } from '../finance/finance.module.js';
import { CategoriesService } from './categories.service.js';
import { Category } from './entities/category.entity.js';
import { ProductVariant } from './entities/product-variant.entity.js';
import { Product } from './entities/product.entity.js';
import { ProductsService } from './products.service.js';
import {
  AdminMasterCatalogController,
  CatalogRequestsService,
  CatalogRulesService,
  MasterDataService,
  PublicBrandsController,
  VendorCatalogController,
} from './master-catalog.js';

@Module({
  imports: [TypeOrmModule.forFeature([Category, Product, ProductVariant]), FinanceModule],
  controllers: [
    StorefrontController,
    VendorProductsController,
    AdminCatalogController,
    AdminCommissionController,
    VendorCommissionController,
    PublicBrandsController,
    VendorCatalogController,
    AdminMasterCatalogController,
    DuplicatesController,
    ProductGroupsController,
    FlashSalesController,
    SponsoredController,
  ],
  providers: [
    CategoriesService,
    ProductsService,
    CommissionService,
    ApprovedVendorGuard,
    CatalogRulesService,
    CatalogRequestsService,
    MasterDataService,
    DuplicateDetectionService,
    ProductGroupsService,
    FlashSalesService,
    SponsoredService,
  ],
  exports: [ProductsService, CategoriesService, CommissionService, CatalogRulesService],
})
export class CatalogModule {}
