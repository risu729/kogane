// An observed acquisition lot and a displayed part of a total (ADR 0068)
// share snapshot persistence only. The programme reports a month, never
// a day or a deadline computed under a policy.
import { hasExactKeys, isRecord, isText } from "./guards.ts";
import { validQuantity, type Quantity } from "./values.ts";

export interface RewardObservedLot {
  basis: "provider_observed_lot";
  programId: "program:j-point";
  holdingRef: string;
  bucketRef: string;
  quantity: Quantity;
  expiresMonth: string | null;
  reasonCode: "lot_expiry_not_displayed" | "lot_expiry_unreadable" | null;
  sourceFactRef: string;
}

export function validRewardObservedLot(value: unknown): value is RewardObservedLot {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "basis",
      "programId",
      "holdingRef",
      "bucketRef",
      "quantity",
      "expiresMonth",
      "reasonCode",
      "sourceFactRef",
    ]) &&
    value.basis === "provider_observed_lot" &&
    value.programId === "program:j-point" &&
    isText(value.holdingRef) &&
    isText(value.bucketRef) &&
    validQuantity(value.quantity) &&
    value.quantity.unitRef === "points:j-point" &&
    isText(value.sourceFactRef) &&
    /^balance:[1-9][0-9]*$/u.test(value.sourceFactRef) &&
    (value.expiresMonth === null
      ? value.reasonCode === "lot_expiry_not_displayed" ||
        value.reasonCode === "lot_expiry_unreadable"
      : value.reasonCode === null &&
        typeof value.expiresMonth === "string" &&
        /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value.expiresMonth))
  );
}
