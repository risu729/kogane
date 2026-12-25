// The usage checks of SBI VCトレード (ADR 0152): which services the owner started
// to use that this collector does not publish. Three answers are read from what
// the run already stores as evidence. Coin lending (貸コイン) and wrap
// (ラップ・デリゲート) are asked for with the request their own pages send.
// docs/sources/sbi-vc-trade.md, 2026-12-24.
import {
  usageCheckReport,
  type UsageCheckResult,
} from "../../../packages/collection/src/usage-check";
import type { TerminalReport } from "../../../packages/collection/src/index";
import { readGateway, type Fetcher } from "./collector";
import type { SessionMaterial } from "./types";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What an execution books, in any currency; the executions are published. */
const EXECUTION_FLOWS = new Set(["EXCHANGE", "COMMISSION"]);
/** Money in and out and its fee. In yen this is known; anything else is a crypto transfer. */
const REMITTANCE_FLOWS = new Set([
  "REMITTANCE_DEPOSIT",
  "REMITTANCE_WITHDRAW",
  "WITHDRAW_COMMISSION",
]);
const STAKING = "STAKING";
/** The run is not stored before the lending reads end, so none may wait for long. */
const LENDING_TIMEOUT_MS = 20_000;

/** A list's rows and the total it states, or undefined for any other shape. */
function listed(body: unknown): { rows: unknown[]; total: number } | undefined {
  if (!isObject(body) || !Array.isArray(body["list"])) return undefined;
  // The gateway states a total as a number or as its digits.
  const stated = body["totalSize"];
  const total = typeof stated === "string" && /^\d+$/u.test(stated) ? Number(stated) : stated;
  return typeof total === "number" ? { rows: body["list"], total } : undefined;
}

/** Whether a list the owner never filled has something in it. */
function filled(body: unknown): UsageCheckResult {
  const list = listed(body);
  if (list === undefined) return "unreadable";
  if (list.rows.length > 0 || list.total > 0) return "in_use";
  return list.total === 0 ? "unused" : "unreadable";
}

const allUnused = (views: readonly UsageCheckResult[]): UsageCheckResult =>
  views.includes("in_use")
    ? "in_use"
    : views.every((view) => view === "unused")
      ? "unused"
      : "unreadable";

export interface LendingUse {
  readonly lending: UsageCheckResult;
  readonly wrap: UsageCheckResult;
}

/** Whatever goes wrong here is an answer of `unreadable`, never a failure of the run. */
export async function readLendingUse(options: {
  session: SessionMaterial;
  onSession: (session: SessionMaterial) => Promise<void>;
  fetcher?: Fetcher;
  timeoutMs?: number;
}): Promise<LendingUse> {
  let session = options.session;
  const signal = AbortSignal.timeout(options.timeoutMs ?? LENDING_TIMEOUT_MS);
  const fetcher: Fetcher = (input, init) => (options.fetcher ?? fetch)(input, { ...init, signal });
  // Ended lending may move to the past view, as in the provider's other lists.
  const read = async (dalType: "LENDING" | "WRAP"): Promise<UsageCheckResult> => {
    const views: UsageCheckResult[] = [];
    for (const historical of ["false", "true"]) {
      const result = await readGateway(fetcher, session, "lendingStatusList", {
        secureKey: session.secureKey,
        pageSize: "15",
        pageNumber: "0",
        status: [],
        dalType: [dalType],
        historical,
        sortKey: "recruitingToDate",
        sortAsc: "false",
      });
      session = result.session;
      await options.onSession(session);
      const view = filled(result.body);
      if (view === "in_use") return view;
      views.push(view);
    }
    return allUnused(views);
  };
  let lending: UsageCheckResult = "unreadable";
  try {
    lending = await read("LENDING");
    return { lending, wrap: await read("WRAP") };
  } catch {
    // A refused session is not asked again.
    return { lending, wrap: "unreadable" };
  }
}

/** The body of a stored gateway envelope. */
function bodyOf(capture: { readonly body: string | Uint8Array }): unknown {
  if (typeof capture.body !== "string") return undefined;
  try {
    const envelope: unknown = JSON.parse(capture.body);
    return isObject(envelope) ? envelope["body"] : undefined;
  } catch {
    return undefined;
  }
}

/** What one row of the all-type cash-flow lists shows. */
type Flow = "known" | "staking" | "other" | "unreadable";
function flowOf(row: unknown): Flow {
  const type = isObject(row) ? row["cashflowType"] : undefined;
  if (!isObject(row) || typeof type !== "string" || type === "") return "unreadable";
  if (type === STAKING) return "staking";
  if (EXECUTION_FLOWS.has(type)) return "known";
  if (!REMITTANCE_FLOWS.has(type)) return "other";
  const currency = row["currency"];
  if (typeof currency !== "string" || currency === "") return "unreadable";
  return currency === "JPY" ? "known" : "other";
}

/** The position summary is an empty object while no leveraged position is open. */
function positions(body: unknown): UsageCheckResult {
  if (!isObject(body)) return "unreadable";
  return Object.keys(body).length === 0 ? "unused" : "in_use";
}

export function sbiVcUsageChecks(run: {
  readonly captures: readonly { readonly dataset: string; readonly body: string | Uint8Array }[];
  /** Both all-type cash-flow views were read to their stated totals. */
  readonly cashFlowsComplete: boolean;
  /** Absent when the run stopped before it asked. */
  readonly lendingUse?: LendingUse;
}): TerminalReport[] {
  const bodies = (prefix: string) =>
    run.captures.filter((capture) => capture.dataset.startsWith(prefix)).map(bodyOf);
  const flows = bodies("cashflows-all-").flatMap((body): Flow[] => {
    const list = listed(body);
    return list === undefined ? ["unreadable"] : list.rows.map(flowOf);
  });
  // One row shows a use; its absence needs every page and every row.
  const seen = (flow: Flow): UsageCheckResult => {
    if (flows.includes(flow)) return "in_use";
    return run.cashFlowsComplete && !flows.includes("unreadable") ? "unused" : "unreadable";
  };
  // Opening and closing orders, latest and past, and what is open now.
  const orders = bodies("executions-leverage-").map(filled);
  const leverage = allUnused([
    ...(orders.length === 4 ? orders : [...orders, "unreadable" as const]),
    positions(bodies("position-summary")[0]),
  ]);
  return [
    usageCheckReport("leverage-execution", leverage),
    usageCheckReport("lending", run.lendingUse?.lending ?? "unreadable"),
    usageCheckReport("wrap", run.lendingUse?.wrap ?? "unreadable"),
    usageCheckReport("staking-reward", seen("staking")),
    usageCheckReport("other-cash-flow", seen("other")),
  ];
}
