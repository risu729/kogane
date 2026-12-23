// The `account_connection_review` lane (ADR 0133): the Processor reviews each
// MoneyForward connection against the direct captures of its provider, by
// account number, and appends a review revision when the claim changes.
//
// Per tick:
//
// 1. A gate reads the `accounts-index` artifact of the newest successful,
//    sealed MoneyForward run among the source's twenty newest runs (by
//    `idx_fetch_runs_source`, each run's artifacts by `idx_fetch_artifacts_run_role`)
//    and the input key the lane last evaluated (`account_connection_review_state`,
//    one row). The same key ends the tick: a review is evaluated once per
//    MoneyForward run, about once a day, and a run still being registered is
//    not seen until it is sealed. A newer direct capture is read at the next
//    MoneyForward run.
// 2. Otherwise it reads that run's `account-detail` pages (at most 64) and, per related provider, the
//    newest successful direct capture: SBI Shinsei's top and branch summary
//    (the 2026-09-08 verifier, unchanged), SMBC's normalized balance (the
//    login-selected account, ADR 0034) with its newest AUD balance (the
//    login's foreign ordinary account, read under the parse gate's
//    unit-scoped eligibility) and PRESTIA's balance page. Each raw object is
//    read from R2 and checked against its SHA-256 and size.
// 3. For each connection the verifier's claim (status, related source, direct
//    producer, pinned references, reason, label) is compared with the current
//    review of every chain of that connection key; a chain whose claim differs
//    gets the next revision in `account_connection_reviews_v2`. Evidence that
//    cannot be read or has an unknown shape never turns a confirmed review
//    unresolved, nor drops an account it pins; only a number that differs
//    does.
// 4. Rule `account-connection-auto-v1` (ADR 0133 amendment) then reads, by
//    key, the current reviews of the connections the run listed and the
//    `connection_contains` rows on their direct accounts, and writes one
//    guarded batch per decision: it accepts a pinned account nobody decided
//    about and withdraws its own acceptance the reviews no longer pin.
//
// Original identifiers stay in this invocation's memory: the review rows
// carry the label, closed reason codes, artifact ids and source account ids.
import {
  ACCOUNT_CONNECTION_AUTO_ACTOR,
  ACCOUNT_CONNECTION_AUTO_POLICY,
  planConnectionDecisions,
  type ConnectionDecision,
  type ContainmentRow,
} from "../../../packages/domain/src/account-connection-auto.ts";
import {
  connectionRef,
  type ConnectionReviewFact,
} from "../../../packages/domain/src/account-candidates.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import { parsePrestiaBankBalancePage } from "../../../packages/parsers/src/parsers/prestia-bank-html.ts";
import { unitParseable } from "../../../packages/read-model/src/concepts.ts";
import {
  readConnectionDetail,
  SMBC_FOREIGN_ORDINARY_AUD_REFERENCE,
  verifyPrestiaConnection,
  verifyShinseiConnection,
  verifySmbcConnection,
  type ConnectionDetail,
  type NumberMatch,
} from "./account-connection-proof.ts";

export const ACCOUNT_CONNECTION_REVIEW_LANE = "account_connection_review";

/** The verifier every v2 review records (CORE 0114's CHECK). */
const CONNECTION_REVIEW_VERIFIER = "mf-connection-proof-v2";

/**
 * Part of the gate's key: a new verifier or acceptance release evaluates
 * again (`.2`: rule `account-connection-auto-v1`, so its first deploy decides
 * the reviews already stored; `.3`: SMBC's AUD account, so its first deploy
 * pins it. Release `.4` recognizes the EPOS institution without adopting a card).
 */
const POLICY = `${CONNECTION_REVIEW_VERIFIER}.4+${ACCOUNT_CONNECTION_AUTO_POLICY}`;
/** Rule decisions one evaluation writes; more wait for the next MoneyForward run. */
const DECISIONS_PER_EVALUATION = 100;
/** Stored `connection_contains` rows one probe (one reference) reads; more are refused. */
const CONTAINMENT_BOUND = 100;

/** Detail pages one evaluation reads; more are refused, never cut (0023's bound). */
const DETAIL_BOUND = 64;
/** Review chains of one connection key; more are refused, never cut. */
const CHAIN_BOUND = 8;
/** Current review chains in all (`listAccountConnections`' inventory bound). */
const INVENTORY_BOUND = 64;
/** One raw object's bytes; the 0023 verifier's bound. */
const OBJECT_BYTES = 8 * 1024 * 1024;
/** Every raw object one evaluation reads together. */
const EVALUATION_BYTES = 32 * 1024 * 1024;

export type ReasonCode =
  | "branch-and-number-match"
  | "number-match"
  | "numbers-differ"
  | "direct-evidence-missing"
  | "no-direct-number"
  | "no-direct-source"
  | "mf-number-format-unknown"
  | "direct-evidence-unusable";

/** What the screens say for each outcome; Japanese UI text. */
const REASONS: Record<string, string> = {
  "sbi-shinsei-bank:branch-and-number-match":
    "保存原本の支店番号＋口座番号が直接取得の接続識別子と一致し、支店情報も一致しました。同じ接続先の確認であり、円普通預金・ハイパー預金・通貨別口座の個別対応は未確認です。",
  "smbc-bank:number-match":
    "連携の口座番号が、直接取得でログイン時に選択された口座番号と一致しました。連携は支店名のみを表示するため支店番号は照合していません。同じ接続先の確認であり、円預金・外貨の個別対応は未確認です。",
  "smbc-bank:number-match+foreign":
    "連携の口座番号が、直接取得でログイン時に選択された円普通預金と外貨普通預金（AUD）の口座番号と一致しました。連携は支店名のみを表示するため支店番号は照合していません。同じ接続先の確認であり、連携の各行と直接取得の口座の個別対応は未確認です。",
  "prestia:number-match":
    "連携の口座番号が直接取得の口座番号と一致しました。同じ接続先の確認であり、円預金・マルチマネー・定期預金の個別対応は未確認です。",
  "numbers-differ": "連携の口座番号が直接取得の口座番号と一致しません。同じ口座として扱いません。",
  "mf-number-format-unknown": "連携の口座番号が確認済みの形式ではないため照合していません。",
  "direct-evidence-unusable": "直接取得の原本が確認済みの形式ではないため照合していません。",
};

export const ACCOUNT_CONNECTION_REVIEW_SQL = {
  state: "SELECT input_key AS inputKey FROM account_connection_review_state WHERE id=1",
  saveState: `INSERT INTO account_connection_review_state(id,input_key,evaluated_at) VALUES(1,?1,?2)
 ON CONFLICT(id) DO UPDATE SET input_key=excluded.input_key,evaluated_at=excluded.evaluated_at`,
  /**
   * ?1 source, ?2 dataset: the newest artifact of the dataset in the newest
   * successful, sealed, financially visible run among the source's twenty
   * newest runs. The runs by `idx_fetch_runs_source`, each run's artifacts by
   * `idx_fetch_artifacts_run_role`: rows read follow the twenty runs, never
   * the dataset's history. The gate is this read of the MoneyForward index.
   */
  latest: `SELECT a.id,a.fetch_run_id AS runId,r.tool AS producer,a.sha256,o.blob_key AS blobKey,
 o.byte_size AS byteSize
FROM (SELECT id FROM fetch_runs WHERE source_id=?1 ORDER BY id DESC LIMIT 20) newest
JOIN observation_fetch_runs r ON r.id=newest.id
JOIN observation_fetch_artifacts a ON a.fetch_run_id=r.id AND a.dataset=?2
JOIN raw_objects o ON o.sha256=a.sha256
WHERE r.status='success' AND r.failure_count=0
ORDER BY a.fetch_run_id DESC,a.id DESC LIMIT 1`,
  /**
   * ?1 source, ?2 dataset: as `latest`, but under the parse gate's own
   * eligibility (`unitParseable`): an artifact of a `unit`-scoped dataset
   * whose own unit succeeded counts in a partial run. Reads SMBC's AUD
   * balance, whose run is partial whenever the AUD history unit fails.
   */
  latestUnit: `SELECT a.id,a.fetch_run_id AS runId,r.tool AS producer,a.sha256,o.blob_key AS blobKey,
 o.byte_size AS byteSize
FROM (SELECT id FROM fetch_runs WHERE source_id=?1 ORDER BY id DESC LIMIT 20) newest
JOIN observation_fetch_runs r ON r.id=newest.id
JOIN observation_fetch_artifacts a ON a.fetch_run_id=r.id AND a.dataset=?2
JOIN raw_objects o ON o.sha256=a.sha256
WHERE ${unitParseable.policyPredicate("r", "a")}
ORDER BY a.fetch_run_id DESC,a.id DESC LIMIT 1`,
  /** Current review chains, read only before one is started (0023's inventory bound). */
  chains: "SELECT count(*) AS n FROM current_account_connection_reviews",
  /** ?1 run, ?2 source, ?3 dataset: that run's artifacts of the dataset. */
  ofRun: `SELECT a.id,a.fetch_run_id AS runId,a.fetch_unit_key AS unitKey,a.sha256,
 o.blob_key AS blobKey,o.byte_size AS byteSize
FROM observation_fetch_artifacts a JOIN raw_objects o ON o.sha256=a.sha256
WHERE a.fetch_run_id=?1 AND a.source_id=?2 AND a.dataset=?3 ORDER BY a.id LIMIT ${String(DETAIL_BOUND + 1)}`,
  /** ?1 connection key: the current review of each chain of that key. */
  reviews: `SELECT producer_id AS producerId,revision,label,status,related_source_id AS relatedSourceId,
 direct_producer_id AS directProducerId,reason,direct_reference_ids_json AS referencesJson,
 evidence_eligible AS evidenceEligible,detail_artifact_id AS detailArtifactId,
 direct_artifact_id AS directArtifactId,branch_artifact_id AS branchArtifactId,
 foreign_artifact_id AS foreignArtifactId
FROM current_account_connection_reviews WHERE connection_key=?1 ORDER BY producer_id LIMIT ${String(CHAIN_BOUND + 1)}`,
  /** ?1 source, ?2 producer, ?3 JSON array of references: their source accounts (id, reference). */
  sourceAccounts: `SELECT id,json_extract(reference_json,'$[0]') AS reference FROM source_accounts WHERE source_id=?1 AND producer_id=?2
 AND json_extract(reference_json,'$[0]') IN (SELECT value FROM json_each(?3)) ORDER BY id LIMIT 101`,
  /**
   * ?1 connection reference: the direct references stored `connection_contains`
   * rows under it name (`entity_relations_from`), so an acceptance of an
   * account the review no longer pins is still read.
   */
  containedBy: `SELECT to_ref AS toRef FROM entity_relations
WHERE kind='connection_contains' AND from_ref=?1 AND status<>'proposed' LIMIT ${String(CONTAINMENT_BOUND + 1)}`,
  /**
   * ?1 direct reference: every stored `connection_contains` decision on it
   * (proposals left out, so no number of them reaches the bound), under any
   * connection, with its actor (`entity_relations_to`, each decision by
   * primary key).
   */
  containing: `SELECT r.id,r.from_ref AS fromRef,r.to_ref AS toRef,r.status,r.created_at AS createdAt,
 d.actor_id AS actorId
FROM entity_relations r JOIN decision_revisions d ON d.id=r.decision_revision_id
WHERE r.kind='connection_contains' AND r.to_ref=?1 AND r.status<>'proposed' LIMIT ${String(CONTAINMENT_BOUND + 1)}`,
  /**
   * ?1 connection reference, ?2 direct reference: the triple's stored rows,
   * proposals included (the relation's revision, `CURRENT_REVISIONS_SQL`).
   */
  tripleRows: `SELECT count(*) AS n FROM entity_relations
WHERE kind='connection_contains' AND from_ref=?1 AND to_ref=?2`,
  /**
   * The rule's acceptance, re-checked in its batch, bound in order: from,
   * to, the triple's rows when read, to, connection key, producer, the
   * direct source account id. No row was added to the triple and no
   * decision names the direct account under any connection, and the
   * connection's current review is confirmed with eligible evidence and
   * pins it. All by key: `entity_relations_to` and the review chain of
   * (key, producer).
   */
  acceptGuard: `(SELECT count(*) FROM entity_relations r WHERE r.kind='connection_contains' AND r.from_ref=? AND r.to_ref=?)=?
 AND NOT EXISTS(SELECT 1 FROM entity_relations r WHERE r.kind='connection_contains' AND r.to_ref=? AND r.status<>'proposed')
 AND EXISTS(SELECT 1 FROM current_account_connection_reviews c CROSS JOIN json_each(c.direct_reference_ids_json) j
  WHERE c.connection_key=? AND c.producer_id=? AND c.status='confirmed' AND c.evidence_eligible=1 AND j.value=?)`,
  /**
   * The rule's withdrawal, re-checked in its batch, bound in order: from, to,
   * the triple's rows when read, to, the newest decision's time on the
   * direct account, key, producer, key, direct id. No row was
   * added to the triple and no decision about the direct account since; the
   * connection's current review has eligible evidence, and no current
   * confirmed review of the identity value pins the account.
   */
  withdrawGuard: `(SELECT count(*) FROM entity_relations r WHERE r.kind='connection_contains' AND r.from_ref=? AND r.to_ref=?)=?
 AND NOT EXISTS(SELECT 1 FROM entity_relations r WHERE r.kind='connection_contains' AND r.to_ref=? AND r.created_at>? AND r.status<>'proposed')
 AND EXISTS(SELECT 1 FROM current_account_connection_reviews c WHERE c.connection_key=? AND c.producer_id=? AND c.evidence_eligible=1)
 AND NOT EXISTS(SELECT 1 FROM current_account_connection_reviews c CROSS JOIN json_each(c.direct_reference_ids_json) j
  WHERE c.connection_key=? AND c.status='confirmed' AND j.value=?)`,
  insert: `INSERT INTO account_connection_reviews_v2(producer_id,connection_key,revision,label,status,
 related_source_id,direct_producer_id,reason,reason_code,verifier_version,detail_artifact_id,
 direct_artifact_id,branch_artifact_id,direct_reference_ids_json,created_at,foreign_artifact_id)
 VALUES(?,?,?,?,?,?,?,?,?,'${CONNECTION_REVIEW_VERIFIER}',?,?,?,?,?,?)`,
} as const;

export interface AccountConnectionReviewResult {
  /** Whether this tick evaluated (the gate's key had moved). */
  evaluated: boolean;
  connections: number;
  confirmed: number;
  unresolved: number;
  /** Detail pages whose provider heading or table no verifier knows. */
  unrecognized: number;
  /** Review revisions appended. */
  written: number;
  /** Confirmed reviews kept because the new evidence could not be read. */
  kept: number;
  /** Candidates accepted by rule `account-connection-auto-v1`. */
  accepted: number;
  /** The rule's own acceptances withdrawn because the review no longer pins them. */
  withdrawn: number;
  /** Rule decisions the batch's guard refused (a decision or review since the read). */
  refused: number;
}

interface ArtifactRow {
  id: number;
  runId: number;
  producer?: string;
  unitKey?: string | null;
  sha256: string;
  blobKey: string;
  byteSize: number;
}

interface ReviewRow {
  producerId: string;
  revision: number;
  label: string;
  status: "confirmed" | "unresolved";
  relatedSourceId: string | null;
  directProducerId: string | null;
  reason: string;
  referencesJson: string;
  evidenceEligible: number;
  detailArtifactId: number;
  directArtifactId: number | null;
  branchArtifactId: number | null;
  foreignArtifactId: number | null;
}

interface Claim {
  label: string;
  status: "confirmed" | "unresolved";
  relatedSourceId: string | null;
  directProducerId: string | null;
  reason: string;
  reasonCode: ReasonCode;
  directArtifactId: number | null;
  branchArtifactId: number | null;
  foreignArtifactId: number | null;
  references: string[];
  /**
   * The evidence covered only part of what may be pinned: a matched reference
   * has no source account yet, or rows the yen number does not match were not
   * compared with an AUD capture. Such a claim never replaces a confirmed
   * review that pins an account it leaves out, so a missing capture never
   * withdraws an account.
   */
  partial: boolean;
}

class ConnectionEvidence {
  #bytes = 0;
  readonly #cache = new Map<number, string>();
  constructor(
    private readonly db: D1Database,
    private readonly evidence: R2Bucket,
  ) {}

  async latest(
    source: string,
    dataset: string,
    scope: "run" | "unit" = "run",
  ): Promise<ArtifactRow | null> {
    return this.db
      .prepare(
        scope === "run"
          ? ACCOUNT_CONNECTION_REVIEW_SQL.latest
          : ACCOUNT_CONNECTION_REVIEW_SQL.latestUnit,
      )
      .bind(source, dataset)
      .first<ArtifactRow>();
  }

  async ofRun(runId: number, source: string, dataset: string): Promise<ArtifactRow[]> {
    const rows = (
      await this.db
        .prepare(ACCOUNT_CONNECTION_REVIEW_SQL.ofRun)
        .bind(runId, source, dataset)
        .all<ArtifactRow>()
    ).results;
    if (rows.length > DETAIL_BOUND) throw new ConnectionReviewBoundExceeded();
    return rows;
  }

  /** The artifact's bytes as UTF-8, checked against its digest and size. */
  async text(artifact: ArtifactRow): Promise<string> {
    const cached = this.#cache.get(artifact.id);
    if (cached !== undefined) return cached;
    if (
      !Number.isSafeInteger(artifact.byteSize) ||
      artifact.byteSize < 1 ||
      artifact.byteSize > OBJECT_BYTES
    )
      throw new ConnectionEvidenceError("connection_evidence_size");
    this.#bytes += artifact.byteSize;
    if (this.#bytes > EVALUATION_BYTES) throw new ConnectionReviewBoundExceeded();
    const object = await this.evidence.get(artifact.blobKey);
    if (!object) throw new ConnectionEvidenceError("connection_evidence_missing");
    if (object.size !== artifact.byteSize)
      throw new ConnectionEvidenceError("connection_evidence_size");
    const bytes = await object.arrayBuffer();
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (bytes.byteLength !== artifact.byteSize || digest !== artifact.sha256)
      throw new ConnectionEvidenceError("connection_evidence_integrity");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ConnectionEvidenceError("connection_evidence_encoding");
    }
    this.#cache.set(artifact.id, text);
    return text;
  }

  async json(artifact: ArtifactRow): Promise<unknown> {
    try {
      return JSON.parse(await this.text(artifact)) as unknown;
    } catch (error) {
      if (
        error instanceof ConnectionEvidenceError ||
        error instanceof ConnectionReviewBoundExceeded
      )
        throw error;
      throw new ConnectionEvidenceError("connection_evidence_json");
    }
  }

  async sourceAccounts(
    source: string,
    producer: string,
    references: string[],
  ): Promise<{ id: string; reference: string }[]> {
    const rows = (
      await this.db
        .prepare(ACCOUNT_CONNECTION_REVIEW_SQL.sourceAccounts)
        .bind(source, producer, JSON.stringify(references))
        .all<{ id: string; reference: string }>()
    ).results;
    if (rows.length > 100) throw new ConnectionReviewBoundExceeded();
    return rows;
  }
}

/** Evidence that could not be read or checked; never a reason to unconfirm. */
class ConnectionEvidenceError extends Error {}

/**
 * More detail pages, raw bytes or pinned references than one evaluation may
 * read. The scheduler records this class as the lane's failure code
 * (`LANE_ERROR_CLASSES`, worker.ts).
 */
export class ConnectionReviewBoundExceeded extends Error {}

const unresolved = (detail: ConnectionDetail, reasonCode: ReasonCode, reason?: string): Claim => ({
  label: detail.label,
  status: "unresolved",
  relatedSourceId: detail.relatedSource,
  directProducerId: null,
  reason: reason ?? REASONS[reasonCode] ?? detail.reason,
  reasonCode,
  directArtifactId: null,
  branchArtifactId: null,
  foreignArtifactId: null,
  references: [],
  partial: false,
});

/**
 * The closed code a verifier or the evidence reader threw, or null for any
 * other failure (D1, R2, a bug), which fails the lane instead.
 */
function closedCode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const code = error.message;
  return error instanceof ConnectionEvidenceError || /^connection_[a-z_]+$/u.test(code)
    ? code
    : null;
}

/** A verifier's thrown code as a review outcome. */
function failure(detail: ConnectionDetail, code: string): Claim {
  if (code === "connection_number_mismatch") return unresolved(detail, "numbers-differ");
  if (code === "connection_number_format") return unresolved(detail, "mf-number-format-unknown");
  if (code === "connection_direct_witness_missing")
    return unresolved(detail, "direct-evidence-missing", detail.reason);
  return unresolved(detail, "direct-evidence-unusable");
}

async function confirmedByNumber(
  evidence: ConnectionEvidence,
  detail: ConnectionDetail,
  source: string,
  direct: ArtifactRow,
  match: NumberMatch,
  reasonCode: "branch-and-number-match" | "number-match",
  extra: { branch?: ArtifactRow; foreign?: ArtifactRow; foreignUncompared?: boolean } = {},
): Promise<Claim> {
  const accounts = await evidence.sourceAccounts(
    source,
    direct.producer!,
    match.directSourceAccounts,
  );
  const references = accounts.map((account) => account.id).sort();
  // A capture whose references were never identified pins nothing yet.
  if (references.length === 0) return unresolved(detail, "direct-evidence-missing", detail.reason);
  const identified = new Set(accounts.map((account) => account.reference));
  // The AUD capture is evidence only of the AUD account it pins, and only
  // once that account is identified.
  const foreign =
    extra.foreign && identified.has(SMBC_FOREIGN_ORDINARY_AUD_REFERENCE) ? extra.foreign : null;
  return {
    label: detail.label,
    status: "confirmed",
    relatedSourceId: source,
    directProducerId: direct.producer!,
    reason: REASONS[`${source}:${reasonCode}${foreign ? "+foreign" : ""}`]!,
    reasonCode,
    directArtifactId: direct.id,
    branchArtifactId: extra.branch?.id ?? null,
    foreignArtifactId: foreign?.id ?? null,
    references,
    partial:
      match.directSourceAccounts.some((reference) => !identified.has(reference)) ||
      extra.foreignUncompared === true,
  };
}

/** The claim the newest evidence supports for one connection detail. */
async function verify(evidence: ConnectionEvidence, detail: ConnectionDetail): Promise<Claim> {
  try {
    switch (detail.relatedSource) {
      case "sbi-shinsei-bank": {
        const top = await evidence.latest("sbi-shinsei-bank", "top-accounts-balance-and-activity");
        if (!top) return unresolved(detail, "direct-evidence-missing", detail.reason);
        const [branch] = (
          await evidence.ofRun(top.runId, "sbi-shinsei-bank", "balance-summary-and-stage")
        ).slice(-1);
        if (!branch) return unresolved(detail, "direct-evidence-missing", detail.reason);
        const proof = verifyShinseiConnection(
          detail,
          await evidence.json(top),
          await evidence.json(branch),
        );
        return await confirmedByNumber(
          evidence,
          detail,
          "sbi-shinsei-bank",
          { ...top, producer: top.producer! },
          { directSourceAccounts: proof.directSourceAccounts, unmatchedRows: 0 },
          "branch-and-number-match",
          { branch },
        );
      }
      case "smbc-bank": {
        const balance = await evidence.latest("smbc-bank", "balance-normalized");
        if (!balance) return unresolved(detail, "direct-evidence-missing", detail.reason);
        // The newest AUD capture, whichever run it came from, if the yen
        // capture's producer made it.
        const aud = await evidence.latest("smbc-bank", "foreign-ordinary-aud-balance", "unit");
        const foreign = aud?.producer === balance.producer ? aud : null;
        let foreignBalance: unknown = null;
        if (foreign) {
          try {
            foreignBalance = await evidence.json(foreign);
          } catch (error) {
            // An AUD capture that cannot be read is not compared; the yen
            // number still decides the connection.
            if (!(error instanceof ConnectionEvidenceError)) throw error;
          }
        }
        const match = verifySmbcConnection(detail, await evidence.json(balance), foreignBalance);
        return await confirmedByNumber(
          evidence,
          detail,
          "smbc-bank",
          balance,
          match,
          "number-match",
          {
            ...(foreign ? { foreign } : {}),
            foreignUncompared: !match.foreignCompared && match.unmatchedRows > 0,
          },
        );
      }
      case "prestia": {
        const page = await evidence.latest("prestia", "prestia-bank-balance-html");
        if (!page) return unresolved(detail, "direct-evidence-missing", detail.reason);
        const text = await evidence.text(page);
        let parsed;
        try {
          parsed = parsePrestiaBankBalancePage(text);
        } catch {
          // The parser's own refusal: a page of a shape it does not know.
          return unresolved(detail, "direct-evidence-unusable");
        }
        const match = verifyPrestiaConnection(detail, parsed);
        return await confirmedByNumber(evidence, detail, "prestia", page, match, "number-match");
      }
      case "epos":
      case "vpass":
        return unresolved(detail, "no-direct-number", detail.reason);
      default:
        return unresolved(detail, "no-direct-source", detail.reason);
    }
  } catch (error) {
    // Only a verifier's or the evidence reader's closed code is an outcome; a
    // D1 or R2 failure fails the lane, so no review is written from it.
    const code = closedCode(error);
    if (code === null) throw error;
    return failure(detail, code);
  }
}

/**
 * Artifact ids are left out, so a newer capture of the same claim appends
 * nothing; a review whose pinned evidence is no longer eligible (its run was
 * excluded) is restated on the new evidence.
 */
const sameClaim = (review: ReviewRow, claim: Claim): boolean =>
  review.evidenceEligible === 1 &&
  review.label === claim.label &&
  review.status === claim.status &&
  review.relatedSourceId === claim.relatedSourceId &&
  review.directProducerId === claim.directProducerId &&
  review.reason === claim.reason &&
  review.referencesJson === JSON.stringify(claim.references);

/** Whether the claim leaves out an account the current review pins. */
const dropsPinned = (review: ReviewRow, claim: Claim): boolean =>
  (JSON.parse(review.referencesJson) as string[]).some((id) => !claim.references.includes(id));

/** Outcomes that say the evidence could not be compared, not that it disagrees. */
const UNCOMPARED: ReadonlySet<ReasonCode> = new Set([
  "direct-evidence-missing",
  "direct-evidence-unusable",
  "mf-number-format-unknown",
]);

export async function accountConnectionReviewLane(
  db: D1Database,
  evidenceBucket: R2Bucket,
  options: { now?: () => Date } = {},
): Promise<AccountConnectionReviewResult> {
  const result: AccountConnectionReviewResult = {
    evaluated: false,
    connections: 0,
    confirmed: 0,
    unresolved: 0,
    unrecognized: 0,
    written: 0,
    kept: 0,
    accepted: 0,
    withdrawn: 0,
    refused: 0,
  };
  const evidence = new ConnectionEvidence(db, evidenceBucket);
  const index = await evidence.latest("moneyforward-me", "accounts-index");
  if (!index) return result;
  const inputKey = `${POLICY}:${String(index.id)}`;
  const state = await db.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.state).first<{ inputKey: string }>();
  if (state?.inputKey === inputKey) return result;

  const now = (options.now ?? (() => new Date()))();
  // The key is recorded before the evaluation, so one that fails is retried
  // at the next MoneyForward run, not on every tick.
  await db.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.saveState).bind(inputKey, now.toISOString()).run();
  result.evaluated = true;
  let chainCount: number | null = null;
  const listed = new Set<string>();
  const details = await evidence.ofRun(index.runId, "moneyforward-me", "account-detail");
  for (const artifact of details) {
    const key = artifact.unitKey;
    if (!key || !/^moneyforward-account-v[12]-[0-9a-f]{64}$/u.test(key)) {
      result.unrecognized += 1;
      continue;
    }
    let detail: ConnectionDetail;
    try {
      detail = readConnectionDetail(await evidence.text(artifact));
    } catch (error) {
      // A page of an unknown shape, or bytes that fail their digest, is
      // counted; a D1 or R2 failure fails the lane.
      if (closedCode(error) === null) throw error;
      result.unrecognized += 1;
      continue;
    }
    result.connections += 1;
    listed.add(key);
    const claim = await verify(evidence, detail);
    if (claim.status === "confirmed") result.confirmed += 1;
    else result.unresolved += 1;
    const chains = (
      await db.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.reviews).bind(key).all<ReviewRow>()
    ).results;
    if (chains.length > CHAIN_BOUND) throw new ConnectionReviewBoundExceeded();
    if (!chains.length) {
      chainCount ??=
        (await db.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.chains).first<{ n: number }>())?.n ?? 0;
      if (chainCount >= INVENTORY_BOUND) throw new ConnectionReviewBoundExceeded();
      chainCount += 1;
    }
    const targets: { producerId: string; revision: number }[] = chains.length
      ? chains
      : [{ producerId: index.producer!, revision: 0 }];
    for (const chain of targets) {
      const current = chains.find((row) => row.producerId === chain.producerId);
      if (current && sameClaim(current, claim)) continue;
      if (
        current?.status === "confirmed" &&
        (UNCOMPARED.has(claim.reasonCode) || (claim.partial && dropsPinned(current, claim)))
      ) {
        result.kept += 1;
        continue;
      }
      await db
        .prepare(ACCOUNT_CONNECTION_REVIEW_SQL.insert)
        .bind(
          chain.producerId,
          key,
          chain.revision + 1,
          claim.label,
          claim.status,
          claim.relatedSourceId,
          claim.directProducerId,
          claim.reason,
          claim.reasonCode,
          artifact.id,
          claim.directArtifactId,
          claim.branchArtifactId,
          JSON.stringify(claim.references),
          now.toISOString(),
          claim.foreignArtifactId,
        )
        .run();
      result.written += 1;
    }
  }
  await decideCandidates(db, now, [...listed].sort(), result);
  return result;
}

/**
 * Rule `account-connection-auto-v1` on the reviews as they now stand, read
 * by key: the current review of each chain of each connection the run
 * listed, the direct references stored under each review's reference, and
 * every stored decision on each direct reference. Rows read follow the run's
 * connections and the decisions about their accounts, never the relation
 * history. Then one guarded batch per decision.
 */
async function decideCandidates(
  db: D1Database,
  now: Date,
  keys: readonly string[],
  result: AccountConnectionReviewResult,
): Promise<void> {
  const reviews: ConnectionReviewFact[] = [];
  for (const key of keys) {
    const chains = (
      await db.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.reviews).bind(key).all<ReviewRow>()
    ).results;
    if (chains.length > CHAIN_BOUND) throw new ConnectionReviewBoundExceeded();
    for (const chain of chains)
      reviews.push({
        producerId: chain.producerId,
        connectionKey: key,
        revision: chain.revision,
        status: chain.status,
        evidenceEligible: chain.evidenceEligible === 1,
        label: chain.label,
        relatedSourceId: chain.relatedSourceId,
        directProducerId: chain.directProducerId,
        directSourceAccountIds: JSON.parse(chain.referencesJson) as string[],
        artifactIds: [
          chain.detailArtifactId,
          chain.directArtifactId,
          chain.branchArtifactId,
          chain.foreignArtifactId,
        ].filter((id): id is number => id !== null),
      });
  }
  const directs = new Set<string>();
  for (const review of reviews) {
    for (const id of review.directSourceAccountIds) directs.add(`source_account:${id}`);
    const stored = (
      await db
        .prepare(ACCOUNT_CONNECTION_REVIEW_SQL.containedBy)
        .bind(connectionRef(review.producerId, review.connectionKey))
        .all<{ toRef: string }>()
    ).results;
    if (stored.length > CONTAINMENT_BOUND) throw new ConnectionReviewBoundExceeded();
    for (const { toRef } of stored) directs.add(toRef);
  }
  const rows: ContainmentRow[] = [];
  for (const toRef of [...directs].sort()) {
    const stored = (
      await db.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.containing).bind(toRef).all<ContainmentRow>()
    ).results;
    if (stored.length > CONTAINMENT_BOUND) throw new ConnectionReviewBoundExceeded();
    rows.push(...stored);
  }
  const plan = planConnectionDecisions(reviews, rows);
  const decisions = [
    ...plan.accept.map((decision) => ({ decision, accept: true })),
    ...plan.withdraw.map((decision) => ({ decision, accept: false })),
  ].slice(0, DECISIONS_PER_EVALUATION);
  for (const { decision, accept } of decisions) {
    const rows =
      (
        await db
          .prepare(ACCOUNT_CONNECTION_REVIEW_SQL.tripleRows)
          .bind(decision.fromRef, decision.toRef)
          .first<{ n: number }>()
      )?.n ?? 0;
    const written = await writeDecision(db, decision, rows, accept, now.toISOString());
    if (!written) result.refused += 1;
    else if (accept) result.accepted += 1;
    else result.withdrawn += 1;
  }
}

async function writeDecision(
  db: D1Database,
  decision: ConnectionDecision,
  rows: number,
  accept: boolean,
  now: string,
): Promise<boolean> {
  const { producerId: producer, connectionKey: key, directSourceAccountId: direct } = decision;
  const digest = await canonicalDigest({
    policy: ACCOUNT_CONNECTION_AUTO_POLICY,
    accept,
    fromRef: decision.fromRef,
    toRef: decision.toRef,
    rows,
  });
  const decisionId = `dr_connection_auto_${digest}`;
  const relationId = `rel_connection_auto_${digest}`;
  const revision = rows + 1;
  const reason = accept
    ? `${ACCOUNT_CONNECTION_AUTO_POLICY}: the current confirmed review (revision ${String(decision.reviewRevision)}) of ${decision.fromRef} pins ${decision.toRef} by account number, and nobody has decided about that account`
    : `${ACCOUNT_CONNECTION_AUTO_POLICY}: the current review (revision ${String(decision.reviewRevision)}) of ${decision.fromRef} no longer pins ${decision.toRef}; this rule's acceptance is withdrawn`;
  const guard = accept
    ? {
        sql: ACCOUNT_CONNECTION_REVIEW_SQL.acceptGuard,
        binds: [decision.fromRef, decision.toRef, rows, decision.toRef, key, producer, direct],
      }
    : {
        sql: ACCOUNT_CONNECTION_REVIEW_SQL.withdrawGuard,
        binds: [
          decision.fromRef,
          decision.toRef,
          rows,
          decision.toRef,
          decision.newestOnDirect,
          key,
          producer,
          key,
          direct,
        ],
      };
  const evidence = JSON.stringify(decision.evidenceRefs);
  const [first] = await db.batch([
    db
      .prepare(
        `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,superseded_by,created_at)
 SELECT ?,'relation',?,?,?,'rule',?,NULL,?,json(?),?,NULL,? WHERE NOT EXISTS(SELECT 1 FROM decision_revisions WHERE id=?) AND ${guard.sql}`,
      )
      .bind(
        decisionId,
        relationId,
        revision,
        accept ? "accept" : "reject",
        ACCOUNT_CONNECTION_AUTO_ACTOR,
        reason,
        evidence,
        revision > 1 ? revision - 1 : null,
        now,
        decisionId,
        ...guard.binds,
      ),
    db
      .prepare(
        `INSERT INTO entity_relations(id,kind,from_ref,to_ref,valid_from,valid_to,status,decision_revision_id,evidence_refs_json,created_at)
 SELECT ?,'connection_contains',?,?,NULL,NULL,?,?,json(?),? WHERE EXISTS(SELECT 1 FROM decision_revisions WHERE id=?)
 AND NOT EXISTS(SELECT 1 FROM entity_relations WHERE id=?)`,
      )
      .bind(
        relationId,
        decision.fromRef,
        decision.toRef,
        accept ? "accepted" : "rejected",
        decisionId,
        evidence,
        now,
        decisionId,
        relationId,
      ),
  ]);
  return (first?.meta.changes ?? 0) > 0;
}
