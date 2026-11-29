import {
  bigint,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const wallets = pgTable('wallets', {
  userId: text('user_id').primaryKey(),
  balanceCredits: integer('balance_credits').notNull().default(0),
  totalSpentCredits: integer('total_spent_credits').notNull().default(0),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull(),
});

export const walletTransactions = pgTable('wallet_transactions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  type: text('type').notNull(),
  creditsDelta: integer('credits_delta').notNull(),
  description: text('description').notNull(),
  createdAt: text('created_at').notNull(),
});

export const payments = pgTable('payments', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  userEmail: text('user_email'),
  purpose: text('purpose').notNull(),
  targetId: text('target_id').notNull(),
  targetTitle: text('target_title').notNull(),
  method: text('method').notNull(),
  amount: doublePrecision('amount').notNull(),
  currency: text('currency').notNull(),
  creditsDelta: integer('credits_delta').notNull().default(0),
  status: text('status').notNull(),
  gatewayOrderId: text('gateway_order_id').notNull(),
  gatewayMode: text('gateway_mode').notNull(),
  approvalUrl: text('approval_url'),
  qrString: text('qr_string'),
  expiresAt: text('expires_at'),
  refundedAt: text('refunded_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const purchases = pgTable('purchases', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  videoId: text('video_id').notNull(),
  videoTitle: text('video_title').notNull(),
  method: text('method').notNull(),
  amount: doublePrecision('amount').notNull(),
  currency: text('currency').notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at').notNull(),
});

export const entitlements = pgTable('entitlements', {
  compositeKey: text('composite_key').primaryKey(),
  id: text('id').notNull(),
  userId: text('user_id').notNull(),
  videoId: text('video_id').notNull(),
  videoTitle: text('video_title').notNull(),
  thumbnailUrl: text('thumbnail_url').notNull().default(''),
  grantedAtMs: bigint('granted_at_ms', { mode: 'number' }).notNull(),
  expiresAtMs: bigint('expires_at_ms', { mode: 'number' }).notNull(),
  resumeSeconds: integer('resume_seconds').notNull().default(0),
  status: text('status').notNull().default('active'),
  source: text('source').notNull(),
});

export const creatorEarnings = pgTable('creator_earnings', {
  id: text('id').primaryKey(),
  creatorId: text('creator_id').notNull(),
  videoId: text('video_id').notNull(),
  videoTitle: text('video_title').notNull(),
  purchaseId: text('purchase_id').notNull(),
  buyerUserId: text('buyer_user_id').notNull(),
  method: text('method').notNull(),
  grossUsd: doublePrecision('gross_usd').notNull(),
  grossIdr: integer('gross_idr').notNull(),
  commissionPercent: integer('commission_percent').notNull(),
  netUsd: doublePrecision('net_usd').notNull(),
  netIdr: integer('net_idr').notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at').notNull(),
});

export const payouts = pgTable('payouts', {
  id: text('id').primaryKey(),
  creatorId: text('creator_id').notNull(),
  creatorName: text('creator_name').notNull(),
  amountUsd: doublePrecision('amount_usd').notNull(),
  amountIdr: integer('amount_idr').notNull(),
  currency: text('currency').notNull(),
  method: text('method').notNull(),
  destination: text('destination').notNull(),
  status: text('status').notNull(),
  adminNote: text('admin_note').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const idempotencyRecords = pgTable('idempotency_records', {
  fullKey: text('full_key').primaryKey(),
  status: integer('status').notNull(),
  bodyJson: jsonb('body_json').notNull(),
  createdAtMs: bigint('created_at_ms', { mode: 'number' }).notNull(),
});

export const processedWebhooks = pgTable('processed_webhooks', {
  eventKey: text('event_key').primaryKey(),
  processedAtMs: bigint('processed_at_ms', { mode: 'number' }).notNull(),
});

export const creatorMedia = pgTable(
  'creator_media',
  {
    videoId: text('video_id').primaryKey(),
    creatorId: text('creator_id').notNull(),
    provider: text('provider').notNull(),
    assetRef: text('asset_ref').notNull(),
    mimeType: text('mime_type'),
    sourceKey: text('source_key'),
    contentSha256: text('content_sha256'),
    updatedAtIso: text('updated_at_iso').notNull(),
  },
  (table) => [
    index('idx_creator_media_source_key').on(table.sourceKey),
    index('idx_creator_media_content_sha256').on(table.contentSha256),
  ]
);

export const platformSettings = pgTable('platform_settings', {
  id: text('id').primaryKey(),
  commissionPercent: integer('commission_percent').notNull().default(20),
  minPriceUsd: doublePrecision('min_price_usd').notNull().default(1.99),
  minPriceIdr: integer('min_price_idr').notNull().default(29000),
});

export const videoDeletionJobs = pgTable('video_deletion_jobs', {
  operationId: text('operation_id').primaryKey(),
  videoId: text('video_id').notNull(),
  videoTitleSnapshot: text('video_title_snapshot').notNull(),
  provider: text('provider').notNull(),
  assetRefFingerprint: text('asset_ref_fingerprint').notNull(),
  requestedBy: text('requested_by').notNull(),
  requestedAt: text('requested_at').notNull(),
  status: text('status').notNull(),
  providerResult: text('provider_result').notNull().default('pending'),
  firestoreResult: text('firestore_result').notNull().default('pending'),
  sqlResult: text('sql_result').notNull().default('pending'),
  thumbnailResult: text('thumbnail_result').notNull().default('skipped'),
  externalMediaWarning: text('external_media_warning'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  completedAt: text('completed_at'),
});

export const videoViews = pgTable('video_views', {
  videoId: text('video_id').primaryKey(),
  viewCount: integer('view_count').notNull().default(0),
  updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull(),
});

export const videoViewThrottle = pgTable('video_view_throttle', {
  throttleKey: text('throttle_key').primaryKey(),
  lastViewedMs: bigint('last_viewed_ms', { mode: 'number' }).notNull(),
});

export const creatorFollowers = pgTable('creator_followers', {
  compositeKey: text('composite_key').primaryKey(),
  creatorId: text('creator_id').notNull(),
  followerUid: text('follower_uid').notNull(),
  createdAtMs: bigint('created_at_ms', { mode: 'number' }).notNull(),
});

