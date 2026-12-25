// A client-side router in about forty lines, so the client carries no routing
// dependency. It holds one piece of state — the current pathname — and reads
// it from `window.location` rather than mirroring it, so `history.pushState`,
// the back button, and a full page load are all the same code path.
//
// The URLs mirror the API's: /transactions is backed by /api/transactions,
// /observations/:kind/:id by /api/observations/:kind/:id. The server falls
// back to index.html for unknown paths, so every route deep-links.

import {
  useCallback,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  window.addEventListener("popstate", onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    window.removeEventListener("popstate", onStoreChange);
  };
}

function readPath(): string {
  return window.location.pathname + window.location.search;
}

export function navigate(to: string): void {
  if (to === readPath()) return;
  window.history.pushState(null, "", to);
  window.scrollTo(0, 0);
  emit();
}

export function usePath(): string {
  return useLocation().split("?", 1)[0]!;
}

/** Query-only navigation and browser history must notify list consumers too. */
export function useLocation(): string {
  return useSyncExternalStore(subscribe, readPath, readPath);
}

/** A left click with no modifier is ours; everything else is the browser's. */
function isPlainLeftClick(event: ReactMouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function Link({
  to,
  children,
  className,
  title,
  current = false,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  title?: string;
  /** Marks this link as the view currently on screen, for assistive tech. */
  current?: boolean;
}): ReactNode {
  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      navigate(to);
    },
    [to],
  );
  // A real href, so middle-click, "open in new tab", and copy-link all work,
  // and so the link is keyboard-focusable without any extra attributes.
  return (
    <a
      href={to}
      onClick={onClick}
      className={className}
      title={title}
      aria-current={current ? "page" : undefined}
    >
      {children}
    </a>
  );
}

// ── route table ──────────────────────────────────────────────────────

const OBSERVATION_KINDS = ["transaction", "balance", "position", "valuation"] as const;

export type ObservationKind = (typeof OBSERVATION_KINDS)[number];

function isObservationKind(value: string): value is ObservationKind {
  return (OBSERVATION_KINDS as readonly string[]).includes(value);
}

export type Route =
  | { name: "overview" }
  | { name: "schedules" }
  | { name: "collectionQuality" }
  /** The operator's read-only audit log (ADR 0064). Filters are query parameters. */
  | { name: "audit" }
  /** Every accepted operations request, newest first (ADR 0086). Filters are query parameters. */
  | { name: "operations" }
  /** One accepted operations request and its trail, by its `op_` id (docs/ops-api.md). */
  | { name: "operation"; operationId: string }
  | { name: "transactions" }
  | { name: "balances" }
  | { name: "summaries" }
  | { name: "positions" }
  /** The yen value of the assets on a chosen date. */
  | { name: "assetValue" }
  /** Gains over time: SBI証券's weekly points, its sales and its dividends. */
  | { name: "profitLoss" }
  /** Every account as its providers last reported it on a chosen date. */
  | { name: "reportedState" }
  /** One account's balances reconstructed from adopted events beside the reported ones. */
  | { name: "reconstructedState" }
  /** The transfers and securities trades recorded by rule (ADR 0154, ADR 0157). */
  | { name: "activity" }
  | { name: "identities" }
  /** The instrument candidate review (ADR 0055). */
  | { name: "instrumentCandidates" }
  /** The account correspondence candidate review (ADR 0077). */
  | { name: "accountCandidates" }
  | { name: "rewards" }
  | { name: "reconciliation" }
  /** One statement/bank-debit candidate and the candidates it competes with. */
  | { name: "reconciliationReview"; proposalId: string }
  | { name: "cardOwnership"; proposalId: string }
  | { name: "purchases" }
  /** One recognised card purchase or refund, by its event id. */
  | { name: "purchase"; eventId: string }
  | { name: "artifacts" }
  | { name: "artifact"; id: number }
  /** The stored fixed report artifacts, newest first. */
  | { name: "reports" }
  /** One stored report, re-displayed by its id; never recomputed. */
  | { name: "report"; reportId: string }
  | { name: "observation"; kind: ObservationKind; id: number }
  /** A09 change confirmation. The plan id is a 64-hex digest, nothing else. */
  | { name: "confirm"; planId: string }
  | { name: "notFound"; path: string };

/** The report API's own identifier rule (`REPORT_ID` in the report contract). */
const REPORT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

/** A path segment decoded once, or undefined when it is not valid percent-encoding. */
function decodeSegment(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** Only plain non-negative integers, matching the API's own id rule. */
function parseId(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/u.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

/** One trailing slash names the same page. Only one is removed, so `/evidence//` stays distinct. */
export function trimTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

export function matchRoute(path: string): Route {
  // As the segment routes below already allow, so do the pattern routes.
  const trimmed = trimTrailingSlash(path);
  const ownership = /^\/reconciliation\/([A-Za-z0-9_-]{1,128})\/ownership$/u.exec(trimmed);
  if (ownership) return { name: "cardOwnership", proposalId: ownership[1]! };
  const review = /^\/reconciliation\/([A-Za-z0-9_-]{1,128})$/u.exec(trimmed);
  if (review) return { name: "reconciliationReview", proposalId: review[1]! };
  const purchase = /^\/purchases\/((?:purchase|refund)_[0-9a-f]{64})$/u.exec(trimmed);
  if (purchase) return { name: "purchase", eventId: purchase[1]! };
  const operation = /^\/operations\/(op_[0-9a-f]{64})$/u.exec(trimmed);
  if (operation) return { name: "operation", operationId: operation[1]! };
  const segments = path.split("/").filter((segment) => segment !== "");
  const [first, second, third] = segments;

  if (first === undefined) return { name: "overview" };

  if (segments.length === 1) {
    if (first === "schedules") return { name: "schedules" };
    if (first === "collection-quality") return { name: "collectionQuality" };
    if (first === "audit") return { name: "audit" };
    if (first === "operations") return { name: "operations" };
    if (first === "transactions") return { name: "transactions" };
    if (first === "balances") return { name: "balances" };
    if (first === "summaries") return { name: "summaries" };
    if (first === "positions") return { name: "positions" };
    if (first === "asset-value") return { name: "assetValue" };
    if (first === "profit-loss") return { name: "profitLoss" };
    if (first === "state") return { name: "reportedState" };
    if (first === "reconstruction") return { name: "reconstructedState" };
    if (first === "activity") return { name: "activity" };
    if (first === "identities") return { name: "identities" };
    if (first === "rewards") return { name: "rewards" };
    if (first === "reconciliation") return { name: "reconciliation" };
    if (first === "purchases") return { name: "purchases" };
    if (first === "artifacts") return { name: "artifacts" };
    if (first === "reports") return { name: "reports" };
  }

  if (first === "reports" && segments.length === 2 && second !== undefined) {
    const reportId = decodeSegment(second);
    if (reportId !== undefined && REPORT_ID.test(reportId)) return { name: "report", reportId };
  }

  if (first === "identities" && second === "instrument-candidates" && segments.length === 2)
    return { name: "instrumentCandidates" };
  if (first === "identities" && second === "account-candidates" && segments.length === 2)
    return { name: "accountCandidates" };

  if (first === "confirm" && segments.length === 2 && second !== undefined) {
    if (/^[0-9a-f]{64}$/u.test(second)) return { name: "confirm", planId: second };
  }

  if (first === "artifacts" && segments.length === 2) {
    const id = parseId(second);
    if (id !== undefined) return { name: "artifact", id };
  }

  if (first === "observations" && segments.length === 3) {
    const id = parseId(third);
    if (second !== undefined && isObservationKind(second) && id !== undefined) {
      return { name: "observation", kind: second, id };
    }
  }

  return { name: "notFound", path };
}

export function useRoute(): Route {
  return matchRoute(usePath());
}
