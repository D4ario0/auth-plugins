import { organizationClient as official } from "better-auth/client/plugins";
import type { EndpointsWithExtras, GeneratedSlugMode, SlugMode } from "./index.js";

type OfficialOptions = NonNullable<Parameters<typeof official>[0]>;
type OfficialClient<O extends OfficialOptions> = ReturnType<typeof official<O>>;

export type OrganizationClientWithExtras<O extends OfficialOptions> = Omit<
  OfficialClient<O>,
  "$InferServerPlugin"
> & {
  $InferServerPlugin: Omit<OfficialClient<O>["$InferServerPlugin"], "endpoints"> & {
    endpoints: EndpointsWithExtras<OfficialClient<O>["$InferServerPlugin"]["endpoints"], O>;
  };
};

/**
 * Replaces Better Auth's `organizationClient()`: same options, plus `organization.join`. `slug` only
 * changes the types, and must match the server: {@link inferOrganization} takes care of that.
 */
export const organizationClient = <O extends OfficialOptions & { slug?: SlugMode }>(
  options?: O,
): OrganizationClientWithExtras<O> => {
  const client = official(options);
  const matcher = (path: string) => path === "/organization/join";
  return {
    ...client,
    atomListeners: [
      ...client.atomListeners,
      { matcher, signal: "$sessionSignal" },
      { matcher, signal: "$listOrg" },
    ],
  } as unknown as OrganizationClientWithExtras<O>;
};

type Enabled = { enabled: true };

type OrganizationOptionsOf<Auth> = Auth extends { options: { plugins: (infer Plugin)[] } }
  ? Extract<Plugin, { id: "organization" }> extends { options: infer Options }
    ? Options
    : never
  : never;

/** Only what is set: without options, the server has the type of every possible one. */
type ClientOptionsOf<Options> = (Options extends { slug: infer Slug extends GeneratedSlugMode }
  ? { slug: Slug }
  : {}) &
  (Options extends { teams: Enabled } ? { teams: Enabled } : {}) &
  (Options extends { dynamicAccessControl: Enabled } ? { dynamicAccessControl: Enabled } : {}) &
  (Options extends { schema: infer Schema extends object } ? { schema: Schema } : {});

/**
 * The options of the server that change the types of the client:
 * `organizationClient({ ...inferOrganization<typeof auth>(), ac, roles })`. Empty at runtime, where
 * the client does not read them. `ac` and `roles` it does, so pass those.
 */
export const inferOrganization = <Auth extends { options: object }>() =>
  ({}) as ClientOptionsOf<OrganizationOptionsOf<Auth>>;
