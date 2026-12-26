import { sha256Hex } from "../../../packages/collection/src/index";
import type { RecludatLogin } from "../../../packages/collection/src/recludat-login";

/** One login ID, which is one card. The alias names it in keys and data. */
export interface Connection {
  card: string;
  userId: string;
  password: string;
  phoneLast4: string;
}

/** The card each job of config/alarm-jobs.json reads (ADR 0165): the job's
 * trigger, and the SHA-256 of the card's alias. */
export const CARDS: Readonly<Record<string, string>> = {
  "15 23 * * *": "5e949167821921638eddd2655517ce2af72badab913de98210cf40c2d57a3b37",
  "30 22 * * *": "e117ee3d9f86b578a6ed107df44848086f38c0b462b520b82ead75f28d4437a9",
  "45 21 * * *": "ed9201f04e3f903d9fdb89a97f8a78368ae15b9c2fbff25c2d2ff43bb6e4c5cc",
};

/** The login of the job with this trigger. A login that no job reads stops every
 * job: its card would otherwise stay uncollected without a sign of it. */
export async function connectionOf(
  connections: readonly Connection[],
  cards: Readonly<Record<string, string>>,
  cron: string,
): Promise<Connection | "login-unassigned" | "configuration-invalid"> {
  const assigned = await Promise.all(
    connections.map(async (connection) => {
      const alias = await sha256Hex(new TextEncoder().encode(connection.card));
      return { connection, crons: Object.keys(cards).filter((key) => cards[key] === alias) };
    }),
  );
  if (assigned.some(({ crons }) => crons.length === 0)) return "login-unassigned";
  return assigned.find(({ crons }) => crons.includes(cron))?.connection ?? "configuration-invalid";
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
