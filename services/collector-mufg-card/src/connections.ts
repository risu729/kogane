/** One login ID, which is one card. The alias names it in keys and data. */
export interface Connection {
  card: string;
  userId: string;
  password: string;
  phoneLast4: string;
}

const KEYS = ["card", "password", "phoneLast4", "userId"];
const MAX_CONNECTIONS = 8;

/** The secret's connections, or null when any entry is not usable. Which one
 * and why is not said, because the reason could quote a credential. */
export function parseConnections(secret: string): Connection[] | null {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CONNECTIONS) return null;
  const connections: Connection[] = [];
  for (const item of value) {
    if (
      typeof item !== "object" ||
      item === null ||
      Object.keys(item).sort().join() !== KEYS.join()
    )
      return null;
    const { card, userId, password, phoneLast4 } = item as Record<string, unknown>;
    if (
      typeof card !== "string" ||
      !/^card-[a-z]{16}$/u.test(card) ||
      typeof userId !== "string" ||
      !/^\S{4,30}$/u.test(userId) ||
      typeof password !== "string" ||
      !/^\S{4,30}$/u.test(password) ||
      typeof phoneLast4 !== "string" ||
      !/^\d{4}$/u.test(phoneLast4) ||
      connections.some((other) => other.card === card || other.userId === userId)
    )
      return null;
    connections.push({ card, userId, password, phoneLast4 });
  }
  return connections;
}
