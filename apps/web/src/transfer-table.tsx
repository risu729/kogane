// How a recorded transfer between the owner's accounts reads (ADR 0154), on the
// list that offers to take one back and on the confirmation that does. A trade
// uses the same account names and record links.
import type { ReactNode } from "react";
import type {
  ActivityEvent,
  ActivityLeg,
} from "../../../packages/observation-shared/src/activity-contract.ts";
import { DateValue, SettlementQuantity } from "./reconciliation-display.tsx";
import { Link } from "./router.tsx";

export type Names = ReadonlyMap<string, string>;

const TRANSACTION = /^transaction:(\d{1,15})$/u;
const ACCOUNT = "account:";

export function Named({ id, names }: { id: string; names: Names }): ReactNode {
  const name = names.get(id);
  return name === undefined ? (
    <code className="wrap-any">{id}</code>
  ) : (
    <>
      {name}
      <div>
        <code className="dim wrap-any">{id}</code>
      </div>
    </>
  );
}

export const accountOf = (leg: ActivityLeg): string =>
  leg.subjectRef.startsWith(ACCOUNT) ? leg.subjectRef.slice(ACCOUNT.length) : leg.subjectRef;

/** The rows of the provider's own records the event was made from. */
export function Evidence({ event }: { event: ActivityEvent }): ReactNode {
  return (
    <ul className="plain-list" aria-label="元の記録">
      {event.evidence.map((ref, index) => {
        const id = TRANSACTION.exec(ref.id)?.[1];
        return (
          <li key={ref.id}>
            {id === undefined ? (
              <code>{ref.id}</code>
            ) : (
              <Link to={`/observations/transaction/${id}`}>
                元の記録{event.evidence.length > 1 ? ` ${index + 1}` : ""}
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A transfer's two sides, or null for a shape the table cannot state as one. */
function sides(event: ActivityEvent): { from: ActivityLeg; to: ActivityLeg } | null {
  const [from, ...otherFrom] = event.legs.filter((leg) => leg.role === "decrease");
  const [to, ...otherTo] = event.legs.filter((leg) => leg.role === "increase");
  return event.legs.length === 2 &&
    from !== undefined &&
    to !== undefined &&
    otherFrom.length + otherTo.length === 0
    ? { from, to }
    : null;
}

export function TransferTable({
  events,
  accounts,
  action,
}: {
  events: readonly ActivityEvent[];
  accounts: Names;
  /** The last column, for a list whose rows can be taken back. */
  action?: (event: ActivityEvent) => ReactNode;
}): ReactNode {
  return (
    <table>
      <caption className="visually-hidden">
        口座間の振替。計上日、出金した口座、入金した口座、金額、元の記録。
      </caption>
      <thead>
        <tr>
          <th scope="col">計上日</th>
          <th scope="col">出金した口座</th>
          <th scope="col">入金した口座</th>
          <th scope="col" className="num">
            金額
          </th>
          <th scope="col">元の記録</th>
          {action ? <th scope="col">取り消し</th> : null}
        </tr>
      </thead>
      <tbody>
        {events.map((event) => {
          const pair = sides(event);
          return (
            <tr key={event.eventId}>
              <th scope="row">
                <DateValue value={event.effectiveTime} />
              </th>
              {pair === null ? (
                <td colSpan={3}>
                  <ul className="plain-list">
                    {event.legs.map((leg) => (
                      <li key={leg.legIndex}>
                        <code>{leg.role}</code> <Named id={accountOf(leg)} names={accounts} />{" "}
                        <SettlementQuantity value={leg.quantity} />
                      </li>
                    ))}
                  </ul>
                </td>
              ) : (
                <>
                  <td>
                    <Named id={accountOf(pair.from)} names={accounts} />
                  </td>
                  <td>
                    <Named id={accountOf(pair.to)} names={accounts} />
                  </td>
                  <td className="num">
                    <SettlementQuantity value={pair.from.quantity} />
                  </td>
                </>
              )}
              <td>
                <Evidence event={event} />
              </td>
              {action ? <td>{action(event)}</td> : null}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
