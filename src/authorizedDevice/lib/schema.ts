import { mergeSchema, parseInputData, toZodSchema, type DBFieldAttribute } from "better-auth/db";
import * as z from "zod";
import {
  inputFields,
  returnedFields,
  type AdditionalFields,
  type FieldsInput,
  type FieldsRow,
} from "../../_internal/additional-fields.js";

type CoreRow = {
  id: string;
  /** For people. Two devices can have the same. */
  label: string;
  /** Who granted it. `null` once that user is deleted. */
  grantedBy: string | null;
  /** `null` until it is paired. */
  secretHash: string | null;
  expiresAt: Date;
  createdAt: Date;
  pairedAt: Date | null;
  revokedAt: Date | null;
  /** Who revoked it. `null` when it disconnected, or once that user is deleted. */
  revokedBy: string | null;
};

type Reserved = keyof CoreRow | "expiresIn" | "code" | "status" | "limit" | "offset";
const RESERVED: Record<Reserved, true> = {
  id: true,
  label: true,
  grantedBy: true,
  secretHash: true,
  expiresAt: true,
  createdAt: true,
  pairedAt: true,
  revokedAt: true,
  revokedBy: true,
  expiresIn: true,
  code: true,
  status: true,
  limit: true,
  offset: true,
};

/** The table. Give the same to both plugins. */
export type DeviceSchema<F extends AdditionalFields = {}> = {
  device?: {
    /** The name of the table. */
    modelName?: string;
    /** Other names for our columns, such as `{ grantedBy: "owner_id" }`. */
    fields?: { [Column in Exclude<keyof CoreRow, "id">]?: string };
    /** Columns of yours, such as what the device may do. Not with the name of one of ours. */
    additionalFields?: F & { [Column in Reserved]?: never };
  };
};

type Without<F extends AdditionalFields, Flag> = {
  [K in keyof F as F[K] extends Flag ? never : K]: F[K];
};
type TextKeys<F extends AdditionalFields> = {
  [K in keyof F]: F[K]["type"] extends "string" | readonly string[] ? K : never;
}[keyof F];

/** What `grant` accepts. A column with `input: false` only gets its default. */
export type GrantFields<F extends AdditionalFields> = FieldsInput<Without<F, { input: false }>>;
/** What an answer has: not the columns with `returned: false`. */
export type ReturnedFields<F extends AdditionalFields> = FieldsRow<Without<F, { returned: false }>>;
/** The columns that `list` can filter by: texts, as a list is not searchable in every database. */
export type DeviceFilter<F extends AdditionalFields> = Partial<
  Pick<ReturnedFields<F>, TextKeys<F> & keyof ReturnedFields<F>>
>;

export type StoredDevice<F extends AdditionalFields = {}> = CoreRow & FieldsRow<F>;
export type DeviceStatus = "pending" | "active" | "expired" | "revoked";

/** What the device knows about itself. */
export type Device<F extends AdditionalFields = {}> = Pick<CoreRow, "id" | "label" | "expiresAt"> &
  ReturnedFields<F>;
/** What who manages the devices sees. */
export type GrantedDevice<F extends AdditionalFields = {}> = Omit<CoreRow, "secretHash"> & {
  status: DeviceStatus;
} & ReturnedFields<F>;

export const isLive = ({ expiresAt, revokedAt }: Pick<CoreRow, "expiresAt" | "revokedAt">) =>
  !revokedAt && expiresAt > new Date();

const statusOf = (row: CoreRow): DeviceStatus => {
  if (row.revokedAt) return "revoked";
  if (!isLive(row)) return "expired";
  return row.pairedAt ? "active" : "pending";
};

/** Better Auth takes any value for a list of texts, and no date that went through JSON. */
const overHttp = ({ type }: DBFieldAttribute): z.ZodType | undefined => {
  if (Array.isArray(type)) return z.enum(type as string[]);
  if (type !== "date") return undefined;
  return z.preprocess((value) => (typeof value === "string" ? new Date(value) : value), z.date());
};

export function defineDevice<F extends AdditionalFields>(schema: DeviceSchema<F> = {}) {
  const fields = (schema.device?.additionalFields ?? {}) as Record<string, DBFieldAttribute>;
  for (const name of Object.keys(fields))
    if (Object.hasOwn(RESERVED, name))
      throw new TypeError(`A column of yours cannot be called ${name}`);

  const parsed = inputFields(fields);
  const overrides: Record<string, z.ZodType> = {};
  const filters: Record<string, z.ZodType> = {};
  for (const [name, field] of Object.entries(parsed)) {
    const isText = field.type === "string" || Array.isArray(field.type);
    if (isText && field.returned !== false) filters[name] = z.string().optional();

    const override = overHttp(field);
    if (!override || field.input === false) continue;
    overrides[name] = field.required === false ? override.nullish() : override;
  }

  return {
    /** Drops the columns with `input: false`. */
    zGrant: toZodSchema({ fields: parsed, isClientSide: true }).extend(overrides),
    zFilter: z.object(filters),
    /** Runs the validators and fills in the defaults. */
    parse: (data: Record<string, unknown>) =>
      ({ ...parseInputData(data, { fields: parsed, action: "create" }) }) as FieldsRow<F>,
    toDevice: (row: StoredDevice<F>) =>
      ({
        ...returnedFields(fields, row),
        id: row.id,
        label: row.label,
        expiresAt: row.expiresAt,
      }) as Device<F>,
    toGranted: (row: StoredDevice<F>) =>
      ({
        ...returnedFields(fields, row),
        id: row.id,
        label: row.label,
        grantedBy: row.grantedBy,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        pairedAt: row.pairedAt,
        revokedAt: row.revokedAt,
        revokedBy: row.revokedBy,
        status: statusOf(row),
      }) as GrantedDevice<F>,
    tables: mergeSchema(
      {
        device: {
          fields: {
            ...fields,
            label: { type: "string", required: true },
            grantedBy: {
              type: "string",
              required: false,
              index: true,
              references: { model: "user", field: "id", onDelete: "set null" },
            },
            secretHash: { type: "string", required: false, returned: false, index: true },
            expiresAt: { type: "date", required: true },
            createdAt: { type: "date", required: true },
            pairedAt: { type: "date", required: false },
            revokedAt: { type: "date", required: false },
            revokedBy: {
              type: "string",
              required: false,
              references: { model: "user", field: "id", onDelete: "set null" },
            },
          },
        },
      },
      schema as Parameters<typeof mergeSchema>[1],
    ),
  };
}
