import { parseInputData, toZodSchema } from "better-auth/db";
import type { DBFieldAttribute, DBFieldType, InferDBValueType } from "better-auth/db";

/** One of Better Auth's fields, whose list of values can come from an `as const`. */
type Field = Omit<DBFieldAttribute, "type"> & { type: DBFieldType | readonly string[] };

/** Columns of the app, written as Better Auth's own `additionalFields`. */
export type AdditionalFields = Record<string, Field>;

type Value<F extends Field> = F["type"] extends readonly (infer Option)[]
  ? Option
  : F["type"] extends DBFieldType
    ? InferDBValueType<F["type"]>
    : never;
type Optional<F> = F extends { required: false } | { defaultValue: {} } ? true : false;

/** What to send to create one: a field with a default, or that is not required, can be left out. */
export type FieldsInput<F extends AdditionalFields> = {
  [K in keyof F as Optional<F[K]> extends true ? never : K]: Value<F[K]>;
} & {
  [K in keyof F as Optional<F[K]> extends true ? K : never]?:
    | Value<F[K]>
    | (F[K] extends { required: false } ? null : never)
    | undefined;
};

/** The fields of a stored row. */
export type FieldsRow<F extends AdditionalFields> = {
  [K in keyof F]: Value<F[K]> | (F[K] extends { required: false } ? null : never);
};

/** The fields of an answer: without those of `returned: false`, and `null` when there is no row. */
export type FieldsOutput<F extends AdditionalFields> = {
  [K in keyof F as F[K] extends { returned: false } ? never : K]: Value<F[K]> | null;
};

/** The fields to validate input with. Without `transform`: the adapter runs it, so it must not run twice. */
export const inputFields = (
  fields: Record<string, DBFieldAttribute>,
  overrides: Partial<DBFieldAttribute> = {},
) =>
  Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      {
        ...field,
        ...overrides,
        transform: undefined,
        required: field.required !== false && field.defaultValue === undefined,
      },
    ]),
  ) as Record<string, DBFieldAttribute>;

/** The fields of a row that an answer has, `null` when there is no row. */
export const returnedFields = (
  fields: Record<string, DBFieldAttribute>,
  row: Record<string, unknown> | null,
) =>
  Object.fromEntries(
    Object.entries(fields)
      .filter(([, field]) => field.returned !== false)
      .map(([name]) => [name, row?.[name] ?? null]),
  );

export function defineFields(fields: Record<string, DBFieldAttribute>) {
  // Only the server writes, so `input: false` refuses nobody.
  const writable = inputFields(fields, { input: true });
  const zCreate = toZodSchema({ fields: writable, isClientSide: true });

  return {
    zCreate,
    zUpdate: zCreate.partial(),
    /** Runs the validators and, on `create`, fills in the defaults. */
    parse: (data: Record<string, unknown>, action: "create" | "update") =>
      ({ ...parseInputData(data, { fields: writable, action }) }) as Record<string, unknown>,
  };
}
