import type { BetterAuthClientPlugin } from "better-auth/client";
import type { device, deviceGrant } from "./server.js";

type WithPlugins = { options: { plugins?: readonly unknown[] } };
/** The plugin with this id, as it is in the options of `Auth`. */
type PluginOf<Auth, Id extends string, Default> = Auth extends {
  options: { plugins: readonly (infer Plugin)[] };
}
  ? Extract<Plugin, { id: Id }>
  : Default;

/** For the types of your columns: `deviceGrantClient<typeof auth>()`. */
export const deviceGrantClient = <Auth extends WithPlugins | undefined = undefined>() =>
  ({
    id: "device-grant",
    $InferServerPlugin: {} as PluginOf<Auth, "device-grant", ReturnType<typeof deviceGrant<{}>>>,
    pathMethods: { "/device/list": "GET" },
  }) satisfies BetterAuthClientPlugin;

/** For the types of your columns: `deviceClient<typeof auth>()`. */
export const deviceClient = <Auth extends WithPlugins | undefined = undefined>() =>
  ({
    id: "device",
    $InferServerPlugin: {} as PluginOf<Auth, "device", ReturnType<typeof device<{}>>>,
    pathMethods: { "/device/get": "GET", "/device/disconnect": "POST" },
  }) satisfies BetterAuthClientPlugin;
