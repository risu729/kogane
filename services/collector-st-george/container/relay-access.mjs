/** The relay's host name inside a container that has no Internet access. */
export const INTERNAL_RELAY_HOST = "relay.internal";

/**
 * How a request says to reach the relay: the public URL with its token, or the
 * internal host, which nothing outside the container's own Worker can reach.
 */
export function validRelayAccess(value) {
  if (typeof value?.relayUrl !== "string") return false;
  if (value.relayUrl.startsWith(`ws://${INTERNAL_RELAY_HOST}/`))
    return value.relayToken === undefined;
  return (
    value.relayUrl.startsWith("wss://") &&
    typeof value.relayToken === "string" &&
    value.relayToken.length >= 32
  );
}
