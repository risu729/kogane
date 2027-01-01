/** The relay's host name inside the container, which has no Internet access. */
export const INTERNAL_RELAY_HOST = "relay.internal";

/** Whether a request names the relay that only the container's own Worker answers. */
export function validRelayUrl(value) {
  return typeof value === "string" && value.startsWith(`ws://${INTERNAL_RELAY_HOST}/`);
}
