/** Only these read-only member inquiries are requested. The prepaid link
 * goes to a separate display URL. No charge action is used. */
export const INQUIRIES = {
  "monthly-usage": "usehistoryreference/use_history_preload.do",
  payments: "paymentamountreference/payment_reference_preload.do",
  "payment-history": "paymenthistoryreference/paymenthistoryreference_preload.do",
  points: "cardpointreference/cardpointreference_preload.do",
  "prepaid-balance": "prepaid/prepaid_card_reference.do",
} as const;
export type Dataset = keyof typeof INQUIRIES;
export type Target =
  | { dataset: "monthly-usage"; month: string }
  | { dataset: Exclude<Dataset, "monthly-usage"> };

/** Freeze the three months at the start of the run. Late posting and
 * corrections can affect an earlier month. This is a bounded recent window. */
export function requestedTargets(startedAt: string): Target[] {
  const jst = new Date(Date.parse(startedAt) + 9 * 60 * 60 * 1000);
  if (!Number.isFinite(jst.getTime())) throw new Error("invalid-start");
  const months = [0, 1, 2].map((offset) => {
    const at = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth() - offset, 1);
    return { dataset: "monthly-usage" as const, month: new Date(at).toISOString().slice(0, 7) };
  });
  return [
    ...months,
    { dataset: "payments" },
    { dataset: "payment-history" },
    { dataset: "points" },
    { dataset: "prepaid-balance" },
  ];
}
