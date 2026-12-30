// The tables of Better Auth, and ours as in the "Subscription" page of the docs.
import { boolean, index, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";

export const user = mysqlTable("user", {
  id: varchar("id", { length: 36 }).primaryKey(),
  name: text("name").notNull(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  emailVerified: boolean("email_verified").notNull(),
  image: text("image"),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull(),
});

export const session = mysqlTable("session", {
  id: varchar("id", { length: 36 }).primaryKey(),
  token: varchar("token", { length: 255 }).notNull().unique(),
  expiresAt: timestamp("expires_at", { fsp: 3 }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: varchar("user_id", { length: 36 })
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull(),
});

export const account = mysqlTable("account", {
  id: varchar("id", { length: 36 }).primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { fsp: 3 }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { fsp: 3 }),
  scope: text("scope"),
  password: text("password"),
  userId: varchar("user_id", { length: 36 })
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull(),
});

export const verification = mysqlTable("verification", {
  id: varchar("id", { length: 36 }).primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { fsp: 3 }).notNull(),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull(),
});

export const subscription = mysqlTable(
  "subscription",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    referenceId: varchar("reference_id", { length: 36 })
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: "cascade" }),
    externalId: varchar("external_id", { length: 255 }),
    paymentProvider: text("payment_provider"),
    tier: text("tier").notNull(),
    startsAt: timestamp("starts_at", { fsp: 3 }).notNull(),
    endsAt: timestamp("ends_at", { fsp: 3 }),
    nextBillingDate: timestamp("next_billing_date", { fsp: 3 }),
    modality: text("modality").notNull(),
    status: text("status").notNull(),
    autorenew: boolean("autorenew").notNull(),
  },
  (table) => [index("subscription_externalId_idx").on(table.externalId)],
);
