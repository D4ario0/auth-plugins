import type { AuthContext } from "better-auth";
import { generateRandomString } from "better-auth/crypto";
import type { AdditionalFields } from "../../_internal/additional-fields.js";
import { sha256Hex } from "../../_internal/hash.js";
import { isLive, type StoredDevice } from "./schema.js";

const pairingIdentifier = (code: string) => `device-pairing:${code}`;

/** To type by hand, so it is short, and only good for a few minutes. */
export async function createPairingCode(
  { internalAdapter }: Pick<AuthContext, "internalAdapter">,
  deviceId: string,
  expiresAt: Date,
) {
  const code = generateRandomString(8, "A-Z", "0-9");
  await internalAdapter.createVerificationValue({
    identifier: pairingIdentifier(code),
    value: deviceId,
    expiresAt,
  });
  return code;
}

/** Trades a code, once, for the secret of the device. */
export async function redeemCode<F extends AdditionalFields>(code: string, context: AuthContext) {
  const pairing = await context.internalAdapter.consumeVerificationValue(pairingIdentifier(code));
  if (!pairing) return null;

  const secret = generateRandomString(32, "a-z", "A-Z", "0-9");
  // Not every storage consumes a code atomically. Of two at once, only one finds it unpaired.
  await context.adapter.updateMany({
    model: "device",
    where: [
      { field: "id", value: pairing.value },
      { field: "pairedAt", value: null },
      { field: "revokedAt", value: null },
    ],
    update: { secretHash: await sha256Hex(secret), pairedAt: new Date() },
  });
  const device = await findLiveDevice<F>(secret, context);
  return device && { device, secret };
}

/** The device of a secret, unless it was revoked or has expired. */
export async function findLiveDevice<F extends AdditionalFields>(
  secret: string,
  { adapter }: AuthContext,
) {
  const device = await adapter.findOne<StoredDevice<F>>({
    model: "device",
    where: [{ field: "secretHash", value: await sha256Hex(secret) }],
  });
  return device && isLive(device) ? device : null;
}
