/**
 * Permission catalog. Routes check permissions (never role names); roles are named bundles.
 *
 * Platform permissions apply to staff accounts (support / admin / super_admin account types) and come
 * from their staff role, which a Super Admin can edit. Store permissions apply to seller accounts and
 * come from the seller's place in a store team (the owner has all of them).
 */

export const PLATFORM_PERMISSIONS = {
  'dashboard.view': 'See the marketplace dashboard',
  'analytics.view': 'Sales analytics and monthly reports',
  'vendors.view': 'See sellers and their applications',
  'vendors.manage': 'Approve, reject, suspend sellers and set commission',
  'vendors.payout_details': "Reveal a seller's bank and PAN details",
  'commission.manage': 'Set commission and markup rules (re-prices listings)',
  'products.view': 'See all listings',
  'products.moderate': 'Approve, reject and feature listings',
  'categories.manage': 'Create and edit categories and return windows',
  'orders.view': 'See orders and invoices',
  'orders.manage': 'Change order status',
  'refunds.manage': 'Retry or issue order refunds',
  'returns.view': 'See return requests',
  'returns.decide': 'Approve or reject returns, mark items received',
  'returns.refund': 'Record manual refunds for returns',
  'customers.view': 'See customer accounts',
  'customers.manage': 'Suspend or reactivate customers',
  'finance.view': 'Revenue, seller balances and the ledger',
  'payouts.manage': 'Create, settle and cancel payouts',
  'adjustments.manage': 'Post manual ledger adjustments',
  'tax.view': 'GST register and TCS/TDS reports',
  'tax.manage': 'Issue missing GST invoices',
  'coupons.view': 'See platform coupons',
  'coupons.manage': 'Create and edit platform coupons',
  'content.view': 'See banners and blog posts',
  'content.manage': 'Create and edit banners and blog posts',
  'content.moderate': 'Moderate reviews, comments, questions and AI flags',
  'enquiries.manage': 'Handle customer enquiries',
  'email.manage': 'Manage email suppressions',
  'staff.manage': 'Create staff accounts and assign roles',
  'roles.manage': 'Create and edit staff roles',
  'audit.view': 'Read the audit log',
  'platform.view': 'See platform configuration and system health',
  'vendors.kyc': 'Review and verify seller KYC documents',
  'inventory.view': 'Stock levels and the stock movement log',
  'inventory.manage': "Adjust any seller's stock",
  'payments.view': 'Payment transactions, COD collections and the webhook log',
  'payments.manage': 'Record COD remittances from the courier',
  'delivery.manage': 'Local delivery partners and assignments',
  'reports.export': 'Download CSV reports',
  'settings.manage': 'Site settings, maintenance mode, pages, newsletter and featured stores',
  'requests.manage': 'Decide seller requests (profile changes, tax rates, appeals, disputes, closures)',
  'support.manage': 'Answer and manage support tickets',
} as const;
export type PlatformPermission = keyof typeof PLATFORM_PERMISSIONS;

export const STORE_PERMISSIONS = {
  'store.products': 'Products, stock, bulk tools and AI writer',
  'store.orders': 'Orders, shipping and invoices',
  'store.returns': 'Approve returns and confirm items received',
  'store.questions': 'Answer customer questions',
  'store.messages': 'Chat with customers',
  'store.reviews': 'Reply to reviews',
  'store.coupons': 'Store coupons',
  'store.analytics': 'Sales analytics and AI briefings',
  'store.finance': 'Earnings, ledger and tax reports',
  'store.payouts': 'Request payouts and change the bank account',
  'store.settings': 'Store profile and holiday mode',
  'store.team': 'Invite and manage the store team',
  'store.support': 'Support tickets and requests to the marketplace',
} as const;
export type StorePermission = keyof typeof STORE_PERMISSIONS;
export type Permission = PlatformPermission | StorePermission;

export const ALL_PLATFORM = Object.keys(PLATFORM_PERMISSIONS) as PlatformPermission[];
export const ALL_STORE = Object.keys(STORE_PERMISSIONS) as StorePermission[];
export const isStorePermission = (p: string): p is StorePermission => p.startsWith('store.');

const VIEW_ONLY: PlatformPermission[] = [
  'dashboard.view',
  'vendors.view',
  'products.view',
  'orders.view',
  'returns.view',
  'customers.view',
  'coupons.view',
  'content.view',
];
const OWNER_ONLY: PlatformPermission[] = ['staff.manage', 'roles.manage', 'audit.view', 'platform.view'];

/** Built-in staff roles (fixed ids, created by the RoleBasedAccess migration). Super Admin can't be edited. */
export const SYSTEM_ROLES = {
  superAdmin: {
    id: '00000000-0000-4000-a000-000000000001',
    name: 'Super Admin',
    description: 'Everything, including the team, roles and audit log',
    permissions: ALL_PLATFORM,
  },
  admin: {
    id: '00000000-0000-4000-a000-000000000002',
    name: 'Admin',
    description: 'Runs the marketplace day to day',
    permissions: ALL_PLATFORM.filter((p) => !OWNER_ONLY.includes(p)),
  },
  support: {
    id: '00000000-0000-4000-a000-000000000003',
    name: 'Support',
    description: 'Customer care and moderation',
    permissions: [
      ...VIEW_ONLY,
      'returns.decide',
      'content.moderate',
      'enquiries.manage',
      'email.manage',
      'payments.view',
      'support.manage',
    ] as PlatformPermission[],
  },
  finance: {
    id: '00000000-0000-4000-a000-000000000004',
    name: 'Finance',
    description: 'Payouts, refunds, ledger and tax',
    permissions: [
      'dashboard.view',
      'analytics.view',
      'vendors.view',
      'vendors.payout_details',
      'orders.view',
      'refunds.manage',
      'returns.view',
      'returns.refund',
      'finance.view',
      'payouts.manage',
      'adjustments.manage',
      'tax.view',
      'tax.manage',
      'payments.view',
      'payments.manage',
      'reports.export',
    ] as PlatformPermission[],
  },
  catalog: {
    id: '00000000-0000-4000-a000-000000000005',
    name: 'Catalog manager',
    description: 'Sellers, listings and categories',
    permissions: [
      'dashboard.view',
      'analytics.view',
      'vendors.view',
      'vendors.manage',
      'products.view',
      'products.moderate',
      'categories.manage',
      'content.moderate',
      'inventory.view',
      'inventory.manage',
      'vendors.kyc',
      'reports.export',
    ] as PlatformPermission[],
  },
  marketing: {
    id: '00000000-0000-4000-a000-000000000006',
    name: 'Marketing',
    description: 'Coupons, banners, blog and featured products',
    permissions: [
      'dashboard.view',
      'analytics.view',
      'products.view',
      'products.moderate',
      'coupons.view',
      'coupons.manage',
      'content.view',
      'content.manage',
      'content.moderate',
      'settings.manage',
      'reports.export',
    ] as PlatformPermission[],
  },
  orderManager: {
    id: '00000000-0000-4000-a000-000000000007',
    name: 'Order manager',
    description: 'Orders, delivery, returns and stock',
    permissions: [
      'dashboard.view',
      'analytics.view',
      'orders.view',
      'orders.manage',
      'returns.view',
      'returns.decide',
      'customers.view',
      'inventory.view',
      'delivery.manage',
      'payments.view',
      'reports.export',
    ] as PlatformPermission[],
  },
  vendorManager: {
    id: '00000000-0000-4000-a000-000000000008',
    name: 'Vendor manager',
    description: 'Seller onboarding, KYC and seller performance',
    permissions: [
      'dashboard.view',
      'analytics.view',
      'vendors.view',
      'vendors.manage',
      'vendors.kyc',
      'products.view',
      'inventory.view',
      'reports.export',
    ] as PlatformPermission[],
  },
} as const;
export const SUPER_ADMIN_ROLE_ID = SYSTEM_ROLES.superAdmin.id;

/** Store team roles. The owner is not a member row: they always have every store permission. */
export const STORE_ROLES = {
  manager: { label: 'Manager', permissions: ALL_STORE.filter((p) => p !== 'store.payouts' && p !== 'store.team') },
  catalog: {
    label: 'Catalog',
    permissions: [
      'store.products',
      'store.questions',
      'store.messages',
      'store.reviews',
      'store.analytics',
    ] as StorePermission[],
  },
  fulfilment: {
    label: 'Fulfilment',
    permissions: [
      'store.orders',
      'store.returns',
      'store.questions',
      'store.messages',
      'store.support',
    ] as StorePermission[],
  },
} as const;
export type StoreRole = keyof typeof STORE_ROLES;
