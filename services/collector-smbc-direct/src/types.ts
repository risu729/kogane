/** The yen ordinary account that the login names and every read asks for. */
export interface Account {
  branchNo: string;
  accountNo: string;
}
export interface Credentials extends Account {
  password: string;
}

export interface CookieRecord {
  domain: string;
  path: string;
  name: string;
  value: string;
  secure: boolean;
}

export interface ChallengeState {
  createdAt: string;
  expiresAt: string;
  appUrl: string;
  cookies: CookieRecord[];
  confirmationForm: Record<string, string>;
  confirmationUrl: string;
  /** Kept with the approval, so that its reads need no second look at the login. */
  account: Account;
}

export interface AuthenticatedSession {
  cookies: CookieRecord[];
  topPage: { html: string; url: string };
  account: Account;
}

export interface EncryptedPayload {
  version: 1;
  iv: string;
  ciphertext: string;
}

export interface DateRange {
  start: string;
  end: string;
}

type BackfillPhase = "idle" | "waiting_for_approval" | "running" | "success" | "partial" | "failed";

export interface BackfillProgress {
  foreignOrdinary?: ForeignOrdinaryProgress;
  phase: BackfillPhase;
  createdAt: string | null;
  challengeExpiresAt: string | null;
  runId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  from: string | null;
  to: string | null;
  nextRange: DateRange | null;
  completedChunks: number;
  totalChunks: number;
  transactionCount: number;
  artifactCount: number;
  retryCount: number;
  lastErrorCode: string | null;
  logoutSucceeded: boolean | null;
  manifestKey: string | null;
  publicationStatus?: "pending" | "persisted" | "failed";
  publicationErrorCode?: string | null;
  coverageStatus?: "complete" | "partial" | "unknown";
  coverageErrorCode?: "coverage_day_not_finished" | null;
}

export interface ForeignOrdinaryProgress {
  range: DateRange;
  balance?: ForeignOrdinaryUnitProgress;
  history?: ForeignOrdinaryUnitProgress;
}

interface ForeignOrdinaryUnitProgress {
  status: "success" | "partial";
  failureCode?: string;
}

export interface StoredArtifact {
  dataset:
    | "balance-raw"
    | "balance-normalized"
    | "transactions-raw"
    | "transactions-normalized"
    | "foreign-ordinary-aud-balance"
    | "foreign-ordinary-aud-history";
  key: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  range?: DateRange;
  /** Request start, so crossing midnight during a response cannot close its day. */
  collectedAt?: string;
  transactionCount?: number;
}

export interface BackfillManifest {
  foreignOrdinary?: ForeignOrdinaryProgress;
  schemaVersion: string;
  source: "smbc-direct";
  runId: string;
  startedAt: string;
  completedAt: string | null;
  status: "running" | "success" | "partial" | "failed";
  requestedRange: DateRange;
  completedChunks: number;
  totalChunks: number;
  transactionCount: number;
  artifacts: StoredArtifact[];
  failureCodes: string[];
  logoutSucceeded: boolean | null;
}

export interface StartChallengeResult {
  phase: "waiting_for_approval";
  qrSvgDataUrl: string;
  appUrl: string;
  expiresAt: string;
}

export interface FinishChallengeResult {
  phase: BackfillPhase;
  progress: BackfillProgress;
}
