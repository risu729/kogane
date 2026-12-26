import type { RecludatLogin } from "../../../packages/collection/src/recludat-login";

/** One login ID, which is one card. The alias names it in keys and data. */
export interface Connection {
  card: string;
  userId: string;
  password: string;
  phoneLast4: string;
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
