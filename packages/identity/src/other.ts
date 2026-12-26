import { RECRUIT_LIMITED_SITES } from "../../domain/src/recruit-point.ts";
import { currencyIdentity } from "./instruments.ts";
import {
  record,
  string,
  type IdentityInput,
  type IdentityPlan,
  type InstrumentIdentity,
} from "./types.ts";

// A Map, not an object literal, so that only its own entries match (an object
// literal would also answer for inherited names such as `constructor`).
const LABELS: ReadonlyMap<string, string> = new Map([
  ["vpass", "Vpassカード明細"],
  ["global-pass", "GLOBAL PASSデビット明細"],
  ["prestia", "SMBC信託銀行 PRESTIA"],
  ["d-point", "dポイントクラブ"],
  ["mufg-card", "三菱UFJニコス 明細"],
  ["epos", "エポスカード"],
  ["mercari-family", "メルカリ 販売履歴"],
  ["myjcb", "MyJCB請求口座"],
  ["smbc-bank", "三井住友銀行 円普通預金"],
  ["mizuho-bank", "みずほ銀行 普通預金"],
  ["st-george", "St.George"],
  ["sony-bank", "ソニー銀行"],
  ["sbi-shinsei-bank", "SBI新生銀行 預金口座"],
  ["sumishin-sbi-bank", "ドコモSMTBネット銀行 円普通預金"],
  ["sbi-vc-trade", "SBI VCトレード口座"],
  ["recruit-point", "リクルートポイント"],
  ["jal", "JAL"],
  ["moppy", "モッピー"],
  ["ponta", "PontaWeb"],
  ["wester", "WESTERポイント"],
  ["smart-ex", "スマートEX"],
  ["yodobashi", "ヨドバシ・ドット・コム"],
  ["v-point", "Vポイント"],
  ["v-point-pay", "VポイントPay"],
  ["mobile-suica", "モバイルSuica SF"],
  ["moneyforward-me", "MoneyForward連携口座"],
  ["paypay", "PayPay利用履歴"],
]);

/**
 * One MyJCB login can hold two J-POINT accounts: the root card's, and the one
 * of the Kyoto JCB debit card its display switches to (ADR 0137). The second
 * says so in its label; the root's label is unchanged.
 */
function myJcbJPointLabel(sourceAccount: string): string {
  return /^myjcb:[a-z0-9-]+--kyoto-jcb-debit:j-point:/u.test(sourceAccount)
    ? "MyJCB J-POINT（京銀JCBデビット）"
    : "MyJCB J-POINT";
}

/**
 * The SBI Shinsei identity policy version that classifies the parser's two
 * references that name no account (ADR 0076). Under policy 1 every
 * `sbi-shinsei:` reference was mapped as a provider-local deposit; a run
 * recorded under policy 1 keeps that mapping as evidence, and a policy-2 run
 * appends the correction as a new mapping revision of the same source account.
 */
export const SBI_SHINSEI_POLICY_VERSION = 2;

/**
 * The SMBC identity policy version that classifies the AUD foreign ordinary
 * deposit reference (ADR 0118). Under policy 1 no rule matched
 * `smbc-bank:ordinary-foreign-aud`, so it was `unresolved` under the source's
 * yen-deposit label; a run recorded under policy 1 keeps that mapping as
 * evidence, and a policy-2 run appends the classification as a new mapping
 * revision of the same source account.
 */
export const SMBC_BANK_POLICY_VERSION = 2;
/** `smbc-foreign-ordinary-balance`'s one reference (`SOURCE_ACCOUNT`). */
const SMBC_FOREIGN_ORDINARY_AUD = "smbc-bank:ordinary-foreign-aud";

/**
 * The parser's fixed non-account references (`SBI_SHINSEI_FX_BOARD_ACCOUNT`,
 * `SBI_SHINSEI_CUSTOMER_ACCOUNT`). Each takes the role and `aggregate` status
 * the rules already give the same kind of provider statement elsewhere: the
 * board's rates are valuation-kind provider statements that are not a holding
 * (as PRESTIA groups and Sony gross categories), and the stage is a
 * relationship-level qualification (as `prestia-bank:relationship`).
 */
const SBI_SHINSEI_NON_ACCOUNTS: ReadonlyMap<
  string,
  { role: string; reason: string; label: string }
> = new Map([
  [
    "sbi-shinsei:fx-board",
    {
      role: "valuation-aggregate",
      reason: "provider-fx-board-quotes-not-an-account",
      label: "SBI新生銀行 外貨為替レート",
    },
  ],
  [
    "sbi-shinsei:customer",
    {
      role: "qualification-aggregate",
      reason: "provider-customer-stage-not-an-account",
      label: "SBI新生銀行 お客さまステージ",
    },
  ],
]);

export function otherIdentity(input: IdentityInput): IdentityPlan {
  const a = input.sourceAccount;
  const plan: IdentityPlan = {
    account: {
      key: [a],
      label: LABELS.get(input.sourceId) ?? "未識別の取得元口座",
      role: "source-account",
      status: "unresolved",
      reason: "unrecognized-source-account",
    },
    instruments: [],
    issues: [],
  };
  function account(
    role: string,
    reason: string,
    status: IdentityPlan["account"]["status"] = "provider-local",
  ) {
    Object.assign(plan.account, { role, reason, status });
  }
  function snapshot(role: string, reason: string) {
    account(role, reason, "unresolved");
    plan.account.key.push("fetch-run", String(input.fetchRunId));
    plan.issues.push(reason);
  }
  switch (input.sourceId) {
    case "vpass":
      if (/^vpass:card-\d{3}$/u.test(a)) {
        const binding = input.trustedVpassBinding;
        if (
          binding &&
          /^vpass-card-v[12]-[0-9a-f]{64}$/u.test(binding.cardToken) &&
          Number.isSafeInteger(binding.bindingArtifactId) &&
          binding.bindingArtifactId > 0 &&
          Number.isSafeInteger(binding.financialUnitId) &&
          binding.financialUnitId > 0
        ) {
          // The same token under the collector's producer (ADR 0023): the
          // binding it wrote in its own run, checked by the same view.
          account(
            "card-statement",
            input.producerId === "collector-vpass"
              ? "verified-collector-durable-card-binding"
              : "verified-importer-durable-card-binding",
          );
          plan.account.key = ["vpass:card", binding.cardToken];
        } else snapshot("card-statement", "card-ordinal-needs-durable-provider-binding");
      }
      break;
    case "global-pass":
      if (a === "global-pass:card")
        account("debit-card-activity", "provider-card-surface-not-prestia-deposit");
      break;
    case "prestia":
      if (/^prestia-bank:account:[^:]+:[A-Z]{3}(?::deposit:[^:]+)?$/u.test(a))
        account("deposit", "provider-account-reference-with-native-unit");
      else if (
        /^prestia-bank:group:(yen-deposits|foreign-deposits|premium-deposit|mutual-funds|money-trust|borrowing|yen-current)$/u.test(
          a,
        )
      )
        account("valuation-aggregate", "provider-group-not-individual-holding", "aggregate");
      else if (a === "prestia-bank:relationship")
        account("qualification-aggregate", "provider-monthly-average-qualification", "aggregate");
      break;
    case "d-point":
      if (
        (input.instrument ?? input.currency) === "D_POINT" &&
        /^d-point:member(?::(?:total|regular|limited))?$/u.test(a)
      ) {
        account("reward-account", "provider-member-d-point");
        plan.account.key = ["d-point:member"];
      }
      break;
    case "smart-ex":
      if (
        (input.instrument ?? input.currency) === "EX_POINT" &&
        /^smart-ex:member:points(?::(?:total|basic|limited))?$/u.test(a)
      ) {
        account("reward-account", "provider-member-ex-point");
        plan.account.key = ["smart-ex:member:points"];
        plan.account.label = "EXポイント";
      } else if (
        a === "smart-ex:member:usage" &&
        input.kind === "transaction" &&
        input.currency === "JPY"
      ) {
        account("merchant-purchases", "provider-member-purchases-without-card-link");
        plan.account.label = "スマートEX 利用履歴";
      }
      break;
    case "mufg-card":
      if (
        /^mufg-card:card-[a-z]{16}$/u.test(a) &&
        ((input.kind === "balance" && input.instrument === "JPY") ||
          (input.kind === "transaction" && input.currency === "JPY"))
      ) {
        account("card-statement-aggregate", "provider-bound-card-inquiry", "aggregate");
      } else if (
        /^mufg-card:card-[a-z]{16}:exchangeable$/u.test(a) &&
        input.kind === "balance" &&
        input.instrument === "MDC_EXCHANGEABLE_POINT"
      ) {
        account("reward-display-aggregate", "exchangeable-points-may-overlap-wallet", "aggregate");
        plan.account.label = "My Digital Connect 交換可能ポイント";
      }
      break;
    case "epos":
      if (a === "epos:member:card") {
        account(
          "card-statement-aggregate",
          "provider-member-card-without-subcard-identity",
          "aggregate",
        );
      } else if (a === "epos:member:points:total") {
        account("reward-account", "provider-member-epos-point-total");
        plan.account.label = "エポスポイント";
      } else if (a === "epos:member:prepaid") {
        account("prepaid-wallet", "provider-member-epos-prepaid-yen");
        plan.account.label = "エポス プリペイド";
      }
      break;
    case "mercari-family":
      if (
        a === "merpay:member:points" &&
        input.kind === "balance" &&
        input.instrument === "MERPAY_POINT"
      ) {
        account("reward-account", "provider-member-merpay-points");
        plan.account.label = "メルカリポイント";
        break;
      }
      if (a === "mercari:member:sales" && input.kind === "transaction" && input.currency === "JPY")
        account("marketplace-sales", "provider-member-sales-without-wallet-link");
      break;
    case "myjcb":
      if (/^myjcb:[a-z0-9][a-z0-9-]{0,63}:root$/u.test(a))
        account(
          "card-statement-aggregate",
          "connection-root-without-subcard-identity",
          "aggregate",
        );
      // The J-POINT parser's one reference: the displayed programme total of
      // the connection's login (`myjcb-jpoint-balance`), one holding in
      // `points:j-point` (docs/rewards.md). Not a card and not the statement
      // account, so it takes neither the root's role nor its label.
      else if (/^myjcb:[a-z0-9][a-z0-9-]{0,63}:j-point:total$/u.test(a)) {
        account("reward-account", "provider-connection-jpoint-total");
        plan.account.label = myJcbJPointLabel(a);
      } else if (/^myjcb:[a-z0-9][a-z0-9-]{0,63}:j-point:acquired:\d{4}-\d{2}-\d{2}$/u.test(a)) {
        account("reward-account", "provider-jpoint-acquisition-bucket");
        plan.account.key = [a.replace(/:acquired:\d{4}-\d{2}-\d{2}$/u, ":total")];
        plan.account.label = myJcbJPointLabel(a);
      }
      break;
    case "smbc-bank":
      if (a === "smbc-bank:ordinary-yen") account("deposit", "audited-ordinary-yen-scope");
      // The AUD balance of the login's one foreign ordinary account: the
      // collector refuses a top page without exactly one foreign ordinary
      // detail link, and a detail page without exactly one `通貨：A$`
      // section (docs/sources/smbc-bank.md). The history page heads that
      // account with `外貨` and its own account number, which the observation
      // found differs from the top form's `moudaiAcNo`; the rule keys it apart
      // from the yen ordinary deposit and claims no relation between them.
      else if (
        a === SMBC_FOREIGN_ORDINARY_AUD &&
        (input.policyVersion ?? SMBC_BANK_POLICY_VERSION) >= SMBC_BANK_POLICY_VERSION
      ) {
        account("deposit", "collector-single-foreign-ordinary-aud-scope");
        plan.account.label = "三井住友銀行 外貨普通預金（AUD）";
      }
      break;
    case "mizuho-bank":
      // The parser's reference: yen ordinary deposit, 3-digit branch code and
      // 7-digit account number exactly as the provider displays them.
      if (/^mizuho-bank:ordinary:\d{3}:\d{7}$/u.test(a))
        account("deposit", "provider-branch-and-account");
      break;
    case "st-george":
      if (/^st-george:[a-f0-9]{64}$/u.test(a)) account("deposit", "sha256-provider-bsb-account");
      break;
    case "sony-bank":
      if (/^sony-bank:deposit:(AUD|BRL|CAD|CHF|CNH|EUR|GBP|HKD|JPY|NZD|SEK|USD|ZAR)$/u.test(a))
        account("deposit", "provider-deposit-currency-scope");
      else if (a === "sony-bank:wallet")
        account("debit-card-activity", "wallet-card-activity-not-extra-deposit");
      else if (/^sony-bank:gross(?::asset:00[1-9]|:asset:01[01]|:loan:01[2-5])?$/u.test(a))
        account(
          "valuation-aggregate",
          "provider-gross-category-or-total-not-product-holding",
          "aggregate",
        );
      break;
    case "sbi-shinsei-bank":
      if (/^sbi-shinsei:.+$/u.test(a)) {
        const statement = SBI_SHINSEI_NON_ACCOUNTS.get(a);
        if (
          statement &&
          (input.policyVersion ?? SBI_SHINSEI_POLICY_VERSION) >= SBI_SHINSEI_POLICY_VERSION
        ) {
          account(statement.role, statement.reason, "aggregate");
          plan.account.label = statement.label;
        } else account("deposit", "provider-account-reference-with-native-unit");
        // The key is the same under every version, so a correction is a new
        // revision of the same source account, never a second subject.
        const native =
          string(input.subject) ??
          string(input.extra.currency) ??
          string(input.extra.currencyCode) ??
          input.instrument ??
          input.currency;
        if (native) plan.account.key.push("unit", native);
      }
      break;
    case "sumishin-sbi-bank":
      // The balance and statement pages open on the login's one main account.
      if (a === "sumishin-sbi-bank:main:ordinary:JPY")
        account("deposit", "main-account-yen-ordinary-scope");
      break;
    case "sbi-vc-trade":
      if (a === "sbi-vc-trade:main")
        account("exchange-account", "provider-exchange-scope-not-securities-account");
      break;
    case "yodobashi":
      if (input.instrument === "YODOBASHI_GOLD_POINT" && a === "yodobashi:member:points")
        account("reward-account", "provider-member-yodobashi");
      break;
    case "wester":
      if (
        (input.instrument === "WESTER_POINT" &&
          /^wester:member:points:(?:total|basic|limited)$/u.test(a)) ||
        // The history names no kind of point, so its rows are the member's.
        (input.kind === "transaction" &&
          input.currency === "WESTER_POINT" &&
          a === "wester:member:points")
      ) {
        account("reward-account", "provider-member-wester-points");
        plan.account.key = ["wester:member:points"];
      }
      break;
    case "ponta":
      if (input.instrument === "PONTA_POINT" && a === "ponta:member:points")
        account("reward-account", "provider-member-ponta");
      break;
    case "moppy":
      if (input.kind !== "balance" || input.instrument !== "MOPPY_POINT") break;
      if (a === "moppy:member:held" || a === "moppy:member:pending") {
        account("reward-account", "provider-member-moppy");
        plan.account.key = ["moppy:member"];
      }
      break;
    case "jal":
      if (
        a === "jal-mileage-bank:member:miles" &&
        ((input.kind === "balance" && input.instrument === "JMB_MILE") ||
          (input.kind === "transaction" && input.currency === "JMB_MILE"))
      ) {
        account("reward-account", "provider-member-jmb");
        plan.account.label = "JALマイレージバンク";
      }
      break;
    case "recruit-point": {
      if (input.kind !== "balance" || input.instrument !== "RECRUIT_POINT") break;
      if (a === "recruit-point:member:common") {
        account("reward-account", "provider-member-recruit-points");
      } else {
        const site = RECRUIT_LIMITED_SITES.find(
          (item) => a === "recruit-point:member:limited:" + item.key,
        );
        if (site) {
          account("reward-account", "provider-member-site-limited-recruit-points");
          plan.account.label = site.label + " 限定ポイント";
        }
      }
      break;
    }
    case "v-point":
      if (/^v-point:common:bucket-\d+$/u.test(a)) {
        const type = input.extra.point_type;
        const expiry = input.extra.expiration;
        const metadata = record(input.extra._kogane);
        if (
          typeof type === "number" &&
          Number.isSafeInteger(type) &&
          type >= 0 &&
          typeof expiry === "string" &&
          expiry.length <= 100 &&
          (metadata.pointType === undefined || metadata.pointType === type) &&
          (metadata.expiration === undefined || metadata.expiration === expiry)
        ) {
          account("reward-bucket", "provider-point-type-expiration-bucket");
          plan.account.key = ["v-point:common", "point_type", String(type), "expiration", expiry];
          plan.account.label = "Vポイント 共通ポイント区分";
        } else snapshot("reward-bucket", "reward-bucket-semantic-evidence-missing-or-conflicting");
      } else if (/^v-point:store-limited:group-\d+:item-\d+$/u.test(a))
        snapshot("reward-bucket", "reward-bucket-index-not-durable-identity");
      else if (/^v-point:smfg:(smbc|smcc)$/u.test(a))
        account(
          "reward-display-aggregate",
          "displayed-reward-balance-may-overlap-common-points",
          "aggregate",
        );
      else if (a === "v-point:member") account("reward-account", "provider-member-history-scope");
      break;
    case "v-point-pay":
      if (a === "v-point-pay:notification-events")
        account("wallet-notification-events", "notification-evidence-not-settlement-confirmation");
      else if (a === "v-point-pay:prepaid-yen")
        account("prepaid-wallet", "event-balance-in-yen-not-v-points");
      break;
    case "mobile-suica":
      if (a === "mobile-suica:sf")
        account("stored-value", "provider-sf-scope-without-physical-card-binding");
      break;
    case "moneyforward-me":
      if (/^moneyforward-me:moneyforward-account-v1-[0-9a-f]{64}$/u.test(a))
        account(
          "aggregator-mirror",
          "verified-hmac-account-service-tuple-not-direct-account-alias",
        );
      // The collector's unkeyed digest of the same tuple (ADR 0029): its own
      // account, never the v1 account of the same service.
      else if (/^moneyforward-me:moneyforward-account-v2-[0-9a-f]{64}$/u.test(a))
        account(
          "aggregator-mirror",
          "verified-digest-account-service-tuple-not-direct-account-alias",
        );
      break;
    case "paypay":
      if (a === "paypay")
        account("wallet-export", "export-scope-without-money-or-points-bucket-binding");
      break;
  }
  if (plan.account.reason === "unrecognized-source-account") plan.issues.push(plan.account.reason);
  const unit = input.instrument ?? input.currency;
  if (unit) addUnit(unit, "unit");
  const meta = record(input.extra._kogane);
  if (input.sourceId === "sony-bank" && a === "sony-bank:wallet") {
    const usage = string(record(meta.usageAmount).currency);
    if (usage) addUnit(usage, "usage-unit");
  }
  if (input.sourceId === "sbi-vc-trade") {
    const product = input.securityCode ?? string(input.extra.productId);
    if (product)
      plan.instruments.push({
        role: "security",
        kind: "product",
        namespace: "provider-product",
        scope: "sbi-vc-trade",
        value: product,
        label: product,
        status: "provider-local",
        reason: "provider-product-not-inferred-underlying-coin",
        details: {},
      });
    // Parser-supplied explicit pair fields only; never split product symbols.
    const pair = record(meta.currencyPair);
    const base = string(pair.base);
    const quote = string(pair.quote);
    if (base) addUnit(base, "trade-unit");
    if (quote && !unit) addUnit(quote, "unit");
    else if (quote && quote !== unit) plan.issues.push("execution-quote-unit-conflict");
  }
  return plan;

  function addUnit(code: string, role: InstrumentIdentity["role"]) {
    let identity = currencyIdentity(code, role);
    if (identity.status === "unresolved") {
      identity = { ...identity, scope: input.sourceId };
      if (input.sourceId === "sbi-vc-trade")
        identity = {
          ...identity,
          kind: "crypto",
          namespace: "provider-asset-code",
          status: "provider-local",
          reason: "explicit-exchange-asset-code-without-global-token-binding",
        };
    }
    if (
      !plan.instruments.some(
        (i) =>
          i.role === identity.role &&
          i.namespace === identity.namespace &&
          i.value === identity.value,
      )
    )
      plan.instruments.push(identity);
  }
}
