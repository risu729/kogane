import { sha256Hex } from "../../../packages/collection/src/index";
import type { RecludatLogin } from "../../../packages/collection/src/recludat-login";

/** One login ID, which is one card. The alias names it in keys and data. */
export interface Connection {
  card: string;
  userId: string;
  password: string;
  phoneLast4: string;
  /** No run signs in to a card on hold; it only names the card. */
  held?: true;
}

/** Marks the card whose alias has this SHA-256. A hold that fits no login is null,
 * because the card it was meant for would be signed in to. */
export async function withHold(
  connections: readonly Connection[],
  heldCard: string,
): Promise<Connection[] | null> {
  if (heldCard === "") return [...connections];
  const marked = await Promise.all(
    connections.map(async (connection): Promise<Connection> =>
      (await sha256Hex(new TextEncoder().encode(connection.card))) === heldCard
        ? { ...connection, held: true }
        : connection,
    ),
  );
  return marked.some((connection) => connection.held) ? marked : null;
}

const MAX_CONNECTIONS = 8;

/** The vault's logins with the two further values their `kogane` field holds,
 * `card` and `phoneLast4`, or null when any of them is not usable. Which one
 * and why is not said, because the reason could quote a credential. */
export function toConnections(logins: readonly RecludatLogin[]): Connection[] | null {
  if (logins.length === 0 || logins.length > MAX_CONNECTIONS) return null;
  const connections: Connection[] = [];
  for (const { username, password, fields } of logins) {
    const { card, phoneLast4 } = fields;
    if (
      !card ||
      !/^card-[a-z]{16}$/u.test(card) ||
      !username ||
      !/^\S{4,30}$/u.test(username) ||
      !password ||
      !/^\S{4,30}$/u.test(password) ||
      !phoneLast4 ||
      !/^\d{4}$/u.test(phoneLast4) ||
      connections.some((other) => other.card === card || other.userId === username)
    )
      return null;
    connections.push({ card, userId: username, password, phoneLast4 });
  }
  return connections;
}
