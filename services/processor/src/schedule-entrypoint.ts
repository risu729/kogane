import { WorkerEntrypoint } from "cloudflare:workers";
import worker, { meteredInvocation, runScheduled } from "./worker";
import { LOGIN_NOTICE_MANIFEST_JSON, loginNoticeOffer, loginNoticeReceipt } from "./login-notice";
import {
  CARD_USE_NOTICE_MANIFEST_JSON,
  cardUseNoticeOffer,
  cardUseNoticeReceipt,
} from "./card-use-notice";
import { sha256Hex, type OwnerReceipt } from "./fumi-offer";
export { ScheduleAlarm } from "./schedule-alarm";
export class ScheduledPipeline extends WorkerEntrypoint<Env> {
  async runTick(): Promise<void> {
    await meteredInvocation("scheduled", this.env, (env, context) =>
      runScheduled(env, undefined, undefined, context),
    );
  }
}
/**
 * Fumi's exclusive owner for provider login notices (ADR 0140). Private
 * capability: only Fumi's service binding reaches it; no HTTP route delegates
 * to it.
 */
export class FumiLoginNotice extends WorkerEntrypoint<Env> {
  async manifest(): Promise<{ json: string; sha256: string }> {
    return {
      json: LOGIN_NOTICE_MANIFEST_JSON,
      sha256: await sha256Hex(LOGIN_NOTICE_MANIFEST_JSON),
    };
  }
  async offer(request: unknown): Promise<OwnerReceipt> {
    return loginNoticeOffer(this.env.DB, this.env.EVIDENCE, request);
  }
  async receipt(request: unknown): Promise<OwnerReceipt> {
    return loginNoticeReceipt(this.env.DB, request);
  }
}
/**
 * Fumi hands this entrypoint a copy of each card-use notice (ADR 0159). It
 * claims nothing: Fumi's own rules still decide what happens to the mail.
 * Private capability like `FumiLoginNotice`.
 */
export class FumiCardUseNotice extends WorkerEntrypoint<Env> {
  async manifest(): Promise<{ json: string; sha256: string }> {
    return {
      json: CARD_USE_NOTICE_MANIFEST_JSON,
      sha256: await sha256Hex(CARD_USE_NOTICE_MANIFEST_JSON),
    };
  }
  async offer(request: unknown): Promise<OwnerReceipt> {
    return cardUseNoticeOffer(this.env.DATA, request);
  }
  async receipt(request: unknown): Promise<OwnerReceipt> {
    return cardUseNoticeReceipt(this.env.DATA, request);
  }
}
export default worker;
