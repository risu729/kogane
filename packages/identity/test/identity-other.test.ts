import { describe, expect, test } from "bun:test";
import { otherIdentity } from "../src/other.ts";
import { currencyIdentity } from "../src/instruments.ts";
import type { IdentityInput } from "../src/types.ts";

function input(
  sourceId: string,
  sourceAccount: string,
  fields: Partial<IdentityInput> = {},
): IdentityInput {
  return {
    kind: "transaction",
    observationId: 1,
    parseRunId: 2,
    artifactId: 3,
    fetchRunId: 4,
    sourceId,
    producerId: "synthetic-producer",
    sourceAccount,
    currency: "JPY",
    instrument: null,
    securityCode: null,
    securityName: null,
    market: null,
    subject: null,
    extra: {},
    ...fields,
  };
}

describe("non-SBI account identification", () => {
  test("JMB mileage is local to the member and distinct from wallet and status balances", () => {
    const slot = "jal-mileage-bank:member:miles";
    const scope = { kind: "balance", currency: null, instrument: "JMB_MILE" } as const;
    const reward = otherIdentity(input("jal", slot, scope));
    expect(reward.account).toMatchObject({
      label: "JALマイレージバンク",
      key: [slot],
      status: "provider-local",
      role: "reward-account",
    });
    expect(reward.instruments).toMatchObject([
      { scope: "jal-mileage-bank", kind: "reward", namespace: "reward-program", value: "JMB_MILE" },
    ]);
    expect(
      otherIdentity(input("jal", slot, { ...scope, kind: "transaction" })).account.status,
    ).toBe("unresolved");
    // The activity rows name their unit as the currency of the same account.
    const activity = { kind: "transaction", currency: "JMB_MILE", instrument: null } as const;
    expect(otherIdentity(input("jal", slot, activity)).account).toEqual(reward.account);
    for (const instrument of ["JPY", "JAL_PAY_POINT", "FLY_ON"])
      expect(otherIdentity(input("jal", slot, { ...scope, instrument })).account.status).toBe(
        "unresolved",
      );
    for (const other of [
      "jal:member",
      "jal-mileage-bank:member:miles:extra",
      "jal-pay:member",
      "jal:member:status",
      "jal:card",
    ])
      expect(otherIdentity(input("jal", other, scope)).account.status).toBe("unresolved");
  });
  test("the Merpay point member is distinct from sales, cash and linked d POINT", () => {
    const source = "mercari-family";
    const slot = "merpay:member:points";
    const reward = otherIdentity(
      input(source, slot, { kind: "balance", currency: null, instrument: "MERPAY_POINT" }),
    );
    expect(reward.account).toMatchObject({
      label: "メルカリポイント",
      key: [slot],
      status: "provider-local",
      role: "reward-account",
    });
    expect(reward.instruments).toMatchObject([
      {
        scope: "merpay-points",
        kind: "reward",
        namespace: "reward-program",
        value: "MERPAY_POINT",
      },
    ]);
    expect(
      otherIdentity(input(source, slot, { kind: "transaction", currency: "JPY", instrument: null }))
        .account.status,
    ).toBe("unresolved");
    for (const instrument of ["JPY", "D_POINT", "MOPPY_POINT"])
      expect(
        otherIdentity(input(source, slot, { kind: "balance", currency: null, instrument })).account
          .status,
      ).toBe("unresolved");
    for (const other of [
      "merpay:member",
      "merpay:member:points:extra",
      "mercari:member:sales",
      "merpay:wallet",
      "d-point:member",
    ])
      expect(
        otherIdentity(
          input(source, other, { kind: "balance", currency: null, instrument: "MERPAY_POINT" }),
        ).account.status,
      ).toBe("unresolved");
  });
  test("Mercari sales identify only the member history without linking to a wallet", () => {
    const slot = "mercari:member:sales";
    const plan = otherIdentity(
      input("mercari-family", slot, { kind: "transaction", currency: "JPY", instrument: null }),
    );
    expect(plan.account).toMatchObject({
      key: [slot],
      role: "marketplace-sales",
      status: "provider-local",
    });
    expect(plan.instruments).toMatchObject([{ kind: "money", value: "JPY" }]);
    for (const name of [
      "mercari:member",
      "mercari:member:sales:extra",
      "merpay:wallet",
      "mercari:member:card",
    ])
      expect(
        otherIdentity(input("mercari-family", name, { kind: "transaction", currency: "JPY" }))
          .account.status,
      ).toBe("unresolved");
    expect(
      otherIdentity(input("mercari-family", slot, { kind: "balance", currency: "JPY" })).account
        .status,
    ).toBe("unresolved");
    expect(
      otherIdentity(input("mercari-family", slot, { kind: "transaction", currency: "USD" })).account
        .status,
    ).toBe("unresolved");
  });
  test("My Digital Connect card aliases stay separate from the exchangeable display", () => {
    const key = "mufg-card:card-syntheticfixture";
    expect(
      otherIdentity(input("mufg-card", key, { kind: "transaction", currency: "JPY" })).account,
    ).toMatchObject({ key: [key], status: "aggregate", role: "card-statement-aggregate" });
    const suffix = key + ":exchangeable";
    const reward = {
      kind: "balance" as const,
      currency: null,
      instrument: "MDC_EXCHANGEABLE_POINT",
    };
    const plan = otherIdentity(input("mufg-card", suffix, reward));
    expect(plan.account).toMatchObject({
      key: [suffix],
      status: "aggregate",
      role: "reward-display-aggregate",
    });
    expect(plan.instruments).toMatchObject([
      { scope: "mufg-card", kind: "reward", status: "provider-local" },
    ]);
    for (const bad of [key, "mufg-card:card-00:exchangeable", "mufg-card:member:points"])
      expect(otherIdentity(input("mufg-card", bad, reward)).account.status).toBe("unresolved");
  });
  test("the two Moppy slots resolve to one member without inferring exchange or pay links", () => {
    for (const slot of ["moppy:member:held", "moppy:member:pending"]) {
      const reward = otherIdentity(
        input("moppy", slot, { kind: "balance", currency: null, instrument: "MOPPY_POINT" }),
      );
      expect(
        otherIdentity(
          input("moppy", slot, { kind: "balance", currency: null, instrument: "PONTA_POINT" }),
        ).account.status,
      ).toBe("unresolved");
      expect(
        otherIdentity(
          input("moppy", slot, { kind: "transaction", currency: null, instrument: "MOPPY_POINT" }),
        ).account.status,
      ).toBe("unresolved");
      expect(reward.account).toMatchObject({
        key: ["moppy:member"],
        status: "provider-local",
        role: "reward-account",
      });
      expect(reward.instruments).toMatchObject([
        { scope: "moppy", kind: "reward", namespace: "reward-program", value: "MOPPY_POINT" },
      ]);
    }
    for (const other of [
      "moppy:member",
      "moppy:member:pending:extra",
      "moppy:member:coin",
      "moppy:member:pay",
      "ponta:member:points",
    ])
      expect(otherIdentity(input("moppy", other)).account.status).toBe("unresolved");
    expect(otherIdentity(input("ponta", "moppy:member:held")).account.status).toBe("unresolved");
  });
  test("PontaWeb resolves one member without assigning a Recruit or au account", () => {
    const slot = "ponta:member:points";
    const reward = otherIdentity(
      input("ponta", slot, { kind: "balance", currency: null, instrument: "PONTA_POINT" }),
    );
    expect(reward.account).toMatchObject({
      key: [slot],
      status: "provider-local",
      role: "reward-account",
    });
    expect(reward.instruments).toMatchObject([
      { scope: "ponta", kind: "reward", namespace: "reward-program", value: "PONTA_POINT" },
    ]);
    for (const other of [
      "ponta:member",
      "ponta:member:points:extra",
      "recruit-point:member:common",
      "au-pay:member",
    ])
      expect(
        otherIdentity(input("ponta", other, { instrument: "PONTA_POINT" })).account.status,
      ).toBe("unresolved");
    expect(otherIdentity(input("recruit-point", slot)).account.status).toBe("unresolved");
    expect(otherIdentity(input("ponta", slot, { instrument: "JPY" })).account.status).toBe(
      "unresolved",
    );
  });
  test("one WESTER member owns all three displayed amounts without a wallet or card link", () => {
    const member = "wester:member:points";
    for (const slot of ["total", "basic", "limited"]) {
      const reward = otherIdentity(
        input("wester", member + ":" + slot, {
          kind: "balance",
          currency: null,
          instrument: "WESTER_POINT",
        }),
      );
      expect(reward.account).toMatchObject({
        key: [member],
        status: "provider-local",
        role: "reward-account",
      });
      expect(reward.instruments).toMatchObject([
        { scope: "wester", kind: "reward", namespace: "reward-program", value: "WESTER_POINT" },
      ]);
    }
    // The history names no kind of point, so its rows are the member's.
    const row = { kind: "transaction", currency: "WESTER_POINT", instrument: null } as const;
    expect(otherIdentity(input("wester", member, row)).account).toMatchObject({
      key: [member],
      status: "provider-local",
      role: "reward-account",
    });
    expect(otherIdentity(input("wester", member + ":basic", row)).account.status).toBe(
      "unresolved",
    );
    for (const other of [
      member,
      "wester:member:points:charge",
      "wester:member:wallet",
      "wester:member:points:basic:extra",
      "icoca:card",
      "d-point:member",
    ])
      expect(
        otherIdentity(input("wester", other, { instrument: "WESTER_POINT" })).account.status,
      ).toBe("unresolved");
    expect(otherIdentity(input("d-point", member + ":basic")).account.status).toBe("unresolved");
    expect(
      otherIdentity(input("wester", member + ":basic", { instrument: "JPY" })).account.status,
    ).toBe("unresolved");
  });
  test("Yodobashi identifies one online membership and leaves possible linked cards unresolved", () => {
    const slot = "yodobashi:member:points";
    const reward = otherIdentity(
      input("yodobashi", slot, {
        kind: "balance",
        currency: null,
        instrument: "YODOBASHI_GOLD_POINT",
      }),
    );
    expect(reward.account).toMatchObject({
      key: [slot],
      status: "provider-local",
      role: "reward-account",
    });
    expect(reward.instruments).toMatchObject([
      {
        scope: "yodobashi",
        kind: "reward",
        namespace: "reward-program",
        value: "YODOBASHI_GOLD_POINT",
      },
    ]);
    for (const other of [
      "yodobashi:member",
      "yodobashi:member:points:extra",
      "store:card",
      "d-point:member",
    ])
      expect(
        otherIdentity(input("yodobashi", other, { instrument: "YODOBASHI_GOLD_POINT" })).account
          .status,
      ).toBe("unresolved");
    expect(otherIdentity(input("yodobashi", slot, { instrument: "JPY" })).account.status).toBe(
      "unresolved",
    );
    expect(otherIdentity(input("d-point", slot)).account.status).toBe("unresolved");
  });
  test("d POINT measures and history identify one membership, never a linked bank view", () => {
    for (const suffix of ["", ":total", ":limited", ":regular"]) {
      const reward = otherIdentity(
        input(
          "d-point",
          "d-point:member" + suffix,
          suffix
            ? { kind: "balance", currency: null, instrument: "D_POINT" }
            : { kind: "transaction", currency: "D_POINT" },
        ),
      );
      expect(reward.account).toMatchObject({
        key: ["d-point:member"],
        status: "provider-local",
        role: "reward-account",
      });
      expect(reward.instruments).toMatchObject([
        { scope: "d-point", kind: "reward", namespace: "reward-program", value: "D_POINT" },
      ]);
    }
    for (const other of [
      "d-point:member:extra",
      "d-point:member:total:other",
      "linked-bank",
      "recruit:member",
    ])
      expect(otherIdentity(input("d-point", other, { currency: "D_POINT" })).account.status).toBe(
        "unresolved",
      );
    expect(
      otherIdentity(input("d-point", "d-point:member", { currency: "JPY" })).account.status,
    ).toBe("unresolved");
  });
  test("only the yen deposit of the main account is a deposit of ドコモSMTBネット銀行", () => {
    const account = (reference: string) =>
      otherIdentity(input("sumishin-sbi-bank", reference)).account;
    expect(account("sumishin-sbi-bank:main:ordinary:JPY")).toMatchObject({
      label: "ドコモSMTBネット銀行 円普通預金",
      status: "provider-local",
      role: "deposit",
    });
    for (const other of ["sumishin-sbi-bank:main:ordinary:USD", "sumishin-sbi-bank:main"])
      expect(account(other).status).toBe("unresolved");
  });
  test("EX points and their history identify one membership, never a trip or a card", () => {
    const member = "smart-ex:member:points";
    for (const suffix of ["", ":total", ":basic", ":limited"]) {
      const reward = otherIdentity(
        input(
          "smart-ex",
          member + suffix,
          suffix
            ? { kind: "balance", currency: null, instrument: "EX_POINT" }
            : { kind: "transaction", currency: "EX_POINT" },
        ),
      );
      expect(reward.account).toMatchObject({
        key: [member],
        label: "EXポイント",
        status: "provider-local",
        role: "reward-account",
      });
      expect(reward.instruments).toMatchObject([
        { scope: "ex-point", kind: "reward", namespace: "reward-program", value: "EX_POINT" },
      ]);
    }
    for (const other of [member + ":regular", member + ":total:other", "wester:member:points"])
      expect(otherIdentity(input("smart-ex", other, { currency: "EX_POINT" })).account.status).toBe(
        "unresolved",
      );
    expect(otherIdentity(input("smart-ex", member, { currency: "JPY" })).account.status).toBe(
      "unresolved",
    );
    const purchases = { kind: "transaction", currency: "JPY" } as const;
    expect(
      otherIdentity(input("smart-ex", "smart-ex:member:usage", purchases)).account,
    ).toMatchObject({
      status: "provider-local",
      role: "merchant-purchases",
      label: "スマートEX 利用履歴",
    });
  });
  test("EPOS card, points and prepaid balances resolve only their own member reference", () => {
    const reward = otherIdentity(
      input("epos", "epos:member:points:total", {
        kind: "balance",
        currency: null,
        instrument: "EPOS_POINT",
      }),
    );
    expect(reward.account).toMatchObject({
      key: ["epos:member:points:total"],
      status: "provider-local",
      role: "reward-account",
    });
    expect(reward.instruments).toMatchObject([
      { scope: "epos", kind: "reward", namespace: "reward-program", value: "EPOS_POINT" },
    ]);
    const prepaid = otherIdentity(
      input("epos", "epos:member:prepaid", { kind: "balance", currency: null, instrument: "JPY" }),
    );
    expect(prepaid.account).toMatchObject({
      key: ["epos:member:prepaid"],
      status: "provider-local",
      role: "prepaid-wallet",
    });
    expect(otherIdentity(input("epos", "epos:member:card")).account).toMatchObject({
      key: ["epos:member:card"],
      status: "aggregate",
      role: "card-statement-aggregate",
    });
    expect(otherIdentity(input("epos", "epos:member:other")).account.status).toBe("unresolved");
  });

  test("Recruit common and restricted balances identify six independent reward slots", () => {
    const view = (slot: string, instrument = "RECRUIT_POINT") =>
      otherIdentity(
        input("recruit-point", "recruit-point:member:" + slot, {
          kind: "balance",
          currency: null,
          instrument,
        }),
      );
    const slots = [
      "common",
      "limited:jalan",
      "limited:hot-pepper-gourmet",
      "limited:hot-pepper-beauty",
      "limited:oisix",
      "limited:jalan-golf",
    ];
    const labels = new Set<string>();
    for (const slot of slots) {
      const plan = view(slot);
      expect(plan.account).toMatchObject({
        key: ["recruit-point:member:" + slot],
        role: "reward-account",
        status: "provider-local",
      });
      expect(plan.instruments[0]).toMatchObject({
        kind: "reward",
        scope: "recruit-point",
        value: "RECRUIT_POINT",
        status: "identified",
      });
      labels.add(plan.account.label);
    }
    expect(labels.size).toBe(6);
    for (const slot of [
      "limited",
      "limited:jalan:other",
      "limited:constructor",
      "total",
      "ponta",
    ]) {
      expect(view(slot).account.status).toBe("unresolved");
    }
    expect(view("common", "JPY").account.status).toBe("unresolved");
    expect(otherIdentity(input("myjcb", "recruit-point:member:common")).account.status).toBe(
      "unresolved",
    );
  });
  test("PRESTIA durable native references preserve currency and term identity, not product labels", () => {
    const ref = "prestia-bank:account:synthetic-account:USD";
    const first = otherIdentity(input("prestia", ref, { kind: "balance", currency: "USD" }));
    const later = otherIdentity(
      input("prestia", ref, {
        kind: "balance",
        currency: "USD",
        fetchRunId: 99,
        extra: { providerProductLabel: "synthetic-other-label" },
      }),
    );
    expect(first.account).toMatchObject({ status: "provider-local", role: "deposit", key: [ref] });
    expect(later.account.key).toEqual(first.account.key);
    expect(otherIdentity(input("prestia", ref.replace("USD", "JPY"))).account.key).not.toEqual(
      first.account.key,
    );
    expect(
      otherIdentity(input("prestia", ref + ":deposit:synthetic-term")).account.key,
    ).not.toEqual(first.account.key);
    expect(
      otherIdentity(input("prestia", "prestia-bank:group:foreign-deposits")).account,
    ).toMatchObject({ status: "aggregate", role: "valuation-aggregate" });
    expect(otherIdentity(input("prestia", "prestia-bank:relationship")).account).toMatchObject({
      status: "aggregate",
      role: "qualification-aggregate",
    });
    expect(otherIdentity(input("prestia", "prestia-bank:group:unobserved")).account.status).toBe(
      "unresolved",
    );
    expect(otherIdentity(input("prestia", "global-pass:card")).account.status).toBe("unresolved");
  });
  test("St.George identity is its provider account hash, independent of alias and fetch run", () => {
    const account = "st-george:" + "a".repeat(64);
    const first = otherIdentity(input("st-george", account, { currency: "AUD" }));
    const second = otherIdentity(
      input("st-george", account, {
        currency: "AUD",
        fetchRunId: 99,
        extra: { label: "Another alias" },
      }),
    );
    expect(first.account).toMatchObject({
      key: [account],
      label: "St.George",
      status: "provider-local",
      role: "deposit",
    });
    expect(second.account.key).toEqual(first.account.key);
    expect(
      otherIdentity(input("st-george", "st-george:" + "b".repeat(64))).account.key,
    ).not.toEqual(first.account.key);
    expect(otherIdentity(input("st-george", "st-george:index:0")).account.status).toBe(
      "unresolved",
    );
  });
  test("Mizuho ordinary deposits are provider-local by branch and account number", () => {
    const account = "mizuho-bank:ordinary:001:1234567";
    const balance = otherIdentity(
      input("mizuho-bank", account, { kind: "balance", currency: null, instrument: "JPY" }),
    );
    const transaction = otherIdentity(input("mizuho-bank", account, { fetchRunId: 99 }));
    expect(balance.account).toEqual({
      key: [account],
      label: "みずほ銀行 普通預金",
      role: "deposit",
      status: "provider-local",
      reason: "provider-branch-and-account",
    });
    expect(balance.issues).toEqual([]);
    // Balance and history rows of one account share the reference, across runs.
    expect(transaction.account.key).toEqual(balance.account.key);
    expect(transaction.instruments).toEqual([currencyIdentity("JPY", "unit")]);
    expect(
      otherIdentity(input("mizuho-bank", "mizuho-bank:ordinary:001:7654321")).account.key,
    ).not.toEqual(balance.account.key);
    for (const unexpected of [
      "mizuho-bank:ordinary:01:1234567",
      "mizuho-bank:ordinary:001:123456",
      "mizuho-bank:ordinary:001:12345678",
      "mizuho-bank:savings:001:1234567",
      "mizuho-bank:ordinary:001:1234567:extra",
      "mizuho-bank:ordinary-yen",
      "mizuho:ordinary:001:1234567",
    ]) {
      const plan = otherIdentity(input("mizuho-bank", unexpected));
      expect(plan.account).toMatchObject({
        key: [unexpected],
        label: "みずほ銀行 普通預金",
        status: "unresolved",
        reason: "unrecognized-source-account",
      });
      expect(plan.issues).toContain("unrecognized-source-account");
    }
  });
  test("Vpass durable binding is trusted input only and ignores ordinal, run and forged extra", () => {
    const binding = {
      cardToken: `vpass-card-v1-${"a".repeat(64)}`,
      bindingArtifactId: 10,
      financialUnitId: 20,
    };
    const first = otherIdentity(input("vpass", "vpass:card-001", { trustedVpassBinding: binding }));
    const next = otherIdentity(
      input("vpass", "vpass:card-002", {
        fetchRunId: 99,
        trustedVpassBinding: { ...binding, bindingArtifactId: 11, financialUnitId: 21 },
      }),
    );
    expect(first.account.key).toEqual(next.account.key);
    expect(first.account.status).toBe("provider-local");
    expect(first.account.key).toEqual(["vpass:card", binding.cardToken]);
    const forged = otherIdentity(
      input("vpass", "vpass:card-001", {
        extra: { trustedVpassBinding: binding, _kogane: { cardToken: binding.cardToken } },
      }),
    );
    expect(forged.account.status).toBe("unresolved");
    expect(forged.account.key).toEqual(["vpass:card-001", "fetch-run", "4"]);
  });
  test("ADR 0023: the collector's trusted token keys the same account reference as the importer's", () => {
    const binding = {
      cardToken: `vpass-card-v1-${"a".repeat(64)}`,
      bindingArtifactId: 10,
      financialUnitId: 20,
    };
    const importer = otherIdentity(
      input("vpass", "vpass:card-001", {
        producerId: "collector-r2-importer",
        trustedVpassBinding: binding,
      }),
    );
    const collector = otherIdentity(
      input("vpass", "vpass:card-002", {
        producerId: "collector-vpass",
        fetchRunId: 99,
        trustedVpassBinding: { ...binding, bindingArtifactId: 11, financialUnitId: 21 },
      }),
    );
    expect(collector.account.key).toEqual(importer.account.key);
    expect(collector.account.status).toBe("provider-local");
    expect(importer.account.reason).toBe("verified-importer-durable-card-binding");
    expect(collector.account.reason).toBe("verified-collector-durable-card-binding");
    // Without the store-verified binding, a collector row stays run-scoped.
    const unbound = otherIdentity(
      input("vpass", "vpass:card-001", { producerId: "collector-vpass", fetchRunId: 99 }),
    );
    expect(unbound.account.status).toBe("unresolved");
    expect(unbound.account.key).toEqual(["vpass:card-001", "fetch-run", "99"]);
  });
  test("ADR 0029: a v2 token keys its own account; v1 and v2 of one card stay apart", () => {
    const bound = (cardToken: string) =>
      otherIdentity(
        input("vpass", "vpass:card-001", {
          producerId: "collector-vpass",
          trustedVpassBinding: { cardToken, bindingArtifactId: 10, financialUnitId: 20 },
        }),
      ).account;
    const v2 = bound(`vpass-card-v2-${"a".repeat(64)}`);
    expect(v2.status).toBe("provider-local");
    expect(v2.key).toEqual(["vpass:card", `vpass-card-v2-${"a".repeat(64)}`]);
    expect(v2.key).not.toEqual(bound(`vpass-card-v1-${"a".repeat(64)}`).key);
    for (const token of [`vpass-card-v3-${"a".repeat(64)}`, `vpass-card-v2-${"A".repeat(64)}`]) {
      expect(bound(token).status).toBe("unresolved");
    }
  });
  test("V Point common semantic buckets survive ordinal and run changes", () => {
    const extra = {
      point_type: 0,
      expiration: "2027-03-31",
      _kogane: { pointType: 0, expiration: "2027-03-31" },
    };
    const first = otherIdentity(
      input("v-point", "v-point:common:bucket-0", { extra, instrument: "V_POINT", currency: null }),
    );
    const next = otherIdentity(
      input("v-point", "v-point:common:bucket-2", {
        extra,
        fetchRunId: 9,
        instrument: "V_POINT",
        currency: null,
      }),
    );
    expect(first.account.key).toEqual(next.account.key);
    expect(first.account.status).toBe("provider-local");
    expect(first.issues).toEqual([]);
    expect(first.account.key).not.toEqual(
      otherIdentity(
        input("v-point", "v-point:common:bucket-0", {
          extra: { ...extra, point_type: 1, _kogane: {} },
        }),
      ).account.key,
    );
    expect(first.account.key).not.toEqual(
      otherIdentity(
        input("v-point", "v-point:common:bucket-0", {
          extra: { ...extra, expiration: "2027-04-30", _kogane: {} },
        }),
      ).account.key,
    );
  });
  test("conflicting V Point type or expiry keeps a run-scoped unresolved bucket", () => {
    for (const extra of [
      { point_type: 0, expiration: "", _kogane: { pointType: 1 } },
      { point_type: 0, expiration: "", _kogane: { expiration: "different" } },
      { point_type: "0", expiration: "" },
      { point_type: 0 },
    ]) {
      const result = otherIdentity(input("v-point", "v-point:common:bucket-0", { extra }));
      expect(result.account.status).toBe("unresolved");
      expect(result.account.key).toContain("fetch-run");
    }
  });
  test("the MyJCB J-POINT total is the connection's reward account, apart from its statements", () => {
    const account = "myjcb:synthetic-connection:j-point:total";
    const plan = otherIdentity(
      input("myjcb", account, { kind: "balance", currency: null, instrument: "J_POINT" }),
    );
    expect(plan.account).toEqual({
      key: [account],
      label: "MyJCB J-POINT",
      role: "reward-account",
      status: "provider-local",
      reason: "provider-connection-jpoint-total",
    });
    expect(plan.issues).toEqual([]);
    // The same reference in another run is the same account.
    expect(
      otherIdentity(input("myjcb", account, { kind: "balance", fetchRunId: 99 })).account.key,
    ).toEqual(plan.account.key);
    // Another connection's total is another account, and the statement root
    // of the same connection keeps its own role and label.
    expect(
      otherIdentity(input("myjcb", "myjcb:other-connection:j-point:total")).account.key,
    ).not.toEqual(plan.account.key);
    expect(otherIdentity(input("myjcb", "myjcb:synthetic-connection:root")).account).toMatchObject({
      label: "MyJCB請求口座",
      role: "card-statement-aggregate",
    });
    for (const unexpected of [
      "myjcb:synthetic-connection:j-point",
      "myjcb:synthetic-connection:j-point:bucket-0",
      "myjcb:synthetic-connection:j-point:total:extra",
      "myjcb:Synthetic:j-point:total",
      "myjcb::j-point:total",
    ])
      expect(otherIdentity(input("myjcb", unexpected)).account).toMatchObject({
        status: "unresolved",
        reason: "unrecognized-source-account",
      });
  });

  test("the J-POINT account of the Kyoto debit card says so beside the root card's", () => {
    const label = (account: string) =>
      otherIdentity(input("myjcb", account, { kind: "balance", instrument: "J_POINT" })).account
        .label;
    for (const suffix of ["total", "acquired:2099-01-01"]) {
      expect(label(`myjcb:synthetic--kyoto-jcb-debit:j-point:${suffix}`)).toBe(
        "MyJCB J-POINT（京銀JCBデビット）",
      );
      expect(label(`myjcb:synthetic:j-point:${suffix}`)).toBe("MyJCB J-POINT");
      expect(label(`myjcb:synthetic--other:j-point:${suffix}`)).toBe("MyJCB J-POINT");
    }
  });

  test("a MyJCB J-POINT acquisition bucket keys the connection's total, never its own account", () => {
    // `myjcb-jpoint-history` files each acquisition date under its own
    // reference; ADR 0107 maps every one to the connection's J-POINT holding.
    const bucket = (connection: string, date: string) =>
      otherIdentity(
        input("myjcb", `myjcb:${connection}:j-point:acquired:${date}`, {
          kind: "balance",
          currency: null,
          instrument: "J_POINT",
        }),
      );
    const plan = bucket("synthetic-connection", "2099-01-01");
    expect(plan.account).toEqual({
      key: ["myjcb:synthetic-connection:j-point:total"],
      label: "MyJCB J-POINT",
      role: "reward-account",
      status: "provider-local",
      reason: "provider-jpoint-acquisition-bucket",
    });
    expect(plan.issues).toEqual([]);
    // Every date and every run of one connection is the total's reference.
    expect(bucket("synthetic-connection", "2099-02-01").account.key).toEqual(plan.account.key);
    expect(
      otherIdentity(input("myjcb", "myjcb:synthetic-connection:j-point:total", { fetchRunId: 99 }))
        .account.key,
    ).toEqual(plan.account.key);
    // Another connection's bucket is another connection's total.
    expect(bucket("other-connection", "2099-01-01").account.key).toEqual([
      "myjcb:other-connection:j-point:total",
    ]);
    for (const unexpected of [
      "myjcb:synthetic-connection:j-point:acquired:2099-01",
      "myjcb:synthetic-connection:j-point:acquired:20990101",
      "myjcb:synthetic-connection:j-point:acquired:2099-01-01:extra",
      "myjcb:Synthetic:j-point:acquired:2099-01-01",
    ])
      expect(otherIdentity(input("myjcb", unexpected)).account).toEqual({
        key: [unexpected],
        label: "MyJCB請求口座",
        role: "source-account",
        status: "unresolved",
        reason: "unrecognized-source-account",
      });
  });

  test("under policy 1 the SMBC AUD ordinary deposit stays the unrecognized default, one reference for every run", () => {
    // `smbc-foreign-ordinary-balance` emits this constant. Under policy 1 no
    // rule classifies it, so it takes the default plan, including the source's
    // yen-deposit label; policy 2 classifies it (ADR 0118).
    const aud = (fetchRunId: number) =>
      otherIdentity(
        input("smbc-bank", "smbc-bank:ordinary-foreign-aud", {
          kind: "balance",
          currency: null,
          instrument: "AUD",
          fetchRunId,
          policyVersion: 1,
        }),
      );
    const plan = aud(4);
    expect(plan.account).toEqual({
      key: ["smbc-bank:ordinary-foreign-aud"],
      label: "三井住友銀行 円普通預金",
      role: "source-account",
      status: "unresolved",
      reason: "unrecognized-source-account",
    });
    expect(plan.issues).toEqual(["unrecognized-source-account"]);
    expect(plan.instruments.map((item) => [item.role, item.value, item.status])).toEqual([
      ["unit", "AUD", "identified"],
    ]);
    expect(aud(5).account.key).toEqual(plan.account.key);
  });

  test.each([
    ["global-pass", "global-pass:card", "debit-card-activity", "provider-local"],
    ["myjcb", "myjcb:synthetic-connection:root", "card-statement-aggregate", "aggregate"],
    ["smbc-bank", "smbc-bank:ordinary-yen", "deposit", "provider-local"],
    ["sony-bank", "sony-bank:deposit:AUD", "deposit", "provider-local"],
    ["sony-bank", "sony-bank:wallet", "debit-card-activity", "provider-local"],
    ["sony-bank", "sony-bank:gross", "valuation-aggregate", "aggregate"],
    ["sony-bank", "sony-bank:gross:asset:001", "valuation-aggregate", "aggregate"],
    ["sony-bank", "sony-bank:gross:asset:011", "valuation-aggregate", "aggregate"],
    ["sony-bank", "sony-bank:gross:loan:012", "valuation-aggregate", "aggregate"],
    ["sony-bank", "sony-bank:gross:loan:015", "valuation-aggregate", "aggregate"],
    ["sbi-shinsei-bank", "sbi-shinsei:synthetic-ref", "deposit", "provider-local"],
    ["sbi-vc-trade", "sbi-vc-trade:main", "exchange-account", "provider-local"],
    ["v-point", "v-point:member", "reward-account", "provider-local"],
    ["v-point", "v-point:smfg:smbc", "reward-display-aggregate", "aggregate"],
    ["v-point", "v-point:smfg:smcc", "reward-display-aggregate", "aggregate"],
    [
      "v-point-pay",
      "v-point-pay:notification-events",
      "wallet-notification-events",
      "provider-local",
    ],
    ["v-point-pay", "v-point-pay:prepaid-yen", "prepaid-wallet", "provider-local"],
    ["mobile-suica", "mobile-suica:sf", "stored-value", "provider-local"],
    [
      "moneyforward-me",
      `moneyforward-me:moneyforward-account-v1-${"a".repeat(64)}`,
      "aggregator-mirror",
      "provider-local",
    ],
    [
      "moneyforward-me",
      `moneyforward-me:moneyforward-account-v2-${"a".repeat(64)}`,
      "aggregator-mirror",
      "provider-local",
    ],
    ["paypay", "paypay", "wallet-export", "provider-local"],
  ] as const)("%s %s recognizes the audited account scope", (source, account, role, status) => {
    const plan = otherIdentity(input(source, account));
    expect(plan.account.role).toBe(role);
    expect(plan.account.status).toBe(status);
    expect(plan.account.key[0]).toBe(account);
    expect(plan.issues).toEqual([]);
  });

  test.each([
    ["vpass", "vpass:card-001"],
    ["v-point", "v-point:common:bucket-0"],
    ["v-point", "v-point:store-limited:group-0:item-1"],
  ])("%s ordinals cannot merge across acquisitions", (source, account) => {
    const first = otherIdentity(input(source, account));
    const second = otherIdentity(input(source, account, { fetchRunId: 5 }));
    expect(first.account.status).toBe("unresolved");
    expect(first.account.key).not.toEqual(second.account.key);
    expect(first.issues).toHaveLength(1);
  });

  test.each([
    ["vpass", "vpass:root"],
    ["vpass", "vpass:card-1"],
    ["smbc-bank", "smbc-bank:ordinary-aud"],
    ["sbi-shinsei", "sbi-shinsei:synthetic-ref"],
    ["moneyforward-me", "moneyforward-me:account-001"],
    ["moneyforward-me", `moneyforward-me:moneyforward-account-v3-${"a".repeat(64)}`],
    ["moneyforward-me", `moneyforward-me:moneyforward-account-v2-${"A".repeat(64)}`],
    ["sony-bank", "sony-bank:gross:asset:012"],
    ["sony-bank", "sony-bank:deposit:XYZ"],
    ["myjcb", "myjcb:synthetic-connection:subcard"],
    ["unknown", "paypay"],
  ])("%s rejects unaudited account %s", (source, account) => {
    expect(otherIdentity(input(source, account)).account.status).toBe("unresolved");
  });

  test("the source label table answers only for its own entries, each unchanged", () => {
    // The table as it shipped before it became a Map.
    const shipped: [string, string][] = [
      ["vpass", "Vpassカード明細"],
      ["global-pass", "GLOBAL PASSデビット明細"],
      ["prestia", "SMBC信託銀行 PRESTIA"],
      ["myjcb", "MyJCB請求口座"],
      ["smbc-bank", "三井住友銀行 円普通預金"],
      ["mizuho-bank", "みずほ銀行 普通預金"],
      ["st-george", "St.George"],
      ["sony-bank", "ソニー銀行"],
      ["sbi-shinsei-bank", "SBI新生銀行 預金口座"],
      ["sbi-vc-trade", "SBI VCトレード口座"],
      ["v-point", "Vポイント"],
      ["v-point-pay", "VポイントPay"],
      ["mobile-suica", "モバイルSuica SF"],
      ["moneyforward-me", "MoneyForward連携口座"],
      ["paypay", "PayPay利用履歴"],
    ];
    for (const [source, label] of shipped)
      expect(otherIdentity(input(source, `${source}:synthetic-unaudited`)).account.label).toBe(
        label,
      );
    // An inherited name is not an entry: it gets the unidentified-source label,
    // never a function or Object.prototype.
    for (const source of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])
      expect(otherIdentity(input(source, `${source}:synthetic`)).account.label).toBe(
        "未識別の取得元口座",
      );
  });

  test("MF identity survives ordinal changes but never aliases by name", () => {
    const account = `moneyforward-me:moneyforward-account-v1-${"a".repeat(64)}`;
    const a = otherIdentity(
      input("moneyforward-me", account, { extra: { accountOrdinal: 1, name: "SMBC" } }),
    );
    const b = otherIdentity(
      input("moneyforward-me", account, {
        fetchRunId: 9,
        extra: { accountOrdinal: 8, name: "SMBC" },
      }),
    );
    expect(a.account.key).toEqual(b.account.key);
    expect(a.account.role).toBe("aggregator-mirror");
    expect(a.account.key).not.toEqual(
      otherIdentity(input("smbc-bank", "smbc-bank:ordinary-yen")).account.key,
    );
  });

  test("Shinsei native and yen valuation retain one native unit account", () => {
    const balance = otherIdentity(
      input("sbi-shinsei-bank", "sbi-shinsei:synthetic-ref", {
        kind: "balance",
        instrument: "AUD",
        currency: null,
        extra: { currency: "AUD" },
      }),
    );
    const valuation = otherIdentity(
      input("sbi-shinsei-bank", "sbi-shinsei:synthetic-ref", {
        kind: "valuation",
        subject: "AUD",
        extra: { currency: "AUD" },
      }),
    );
    expect(balance.account.key).toEqual(valuation.account.key);
    expect(balance.instruments[0]!.value).toBe("AUD");
    expect(valuation.instruments[0]!.value).toBe("JPY");
  });
});

describe("instrument semantic boundaries", () => {
  test("conflicting exchange quote cannot create two instruments with one role", () => {
    const plan = otherIdentity(
      input("sbi-vc-trade", "sbi-vc-trade:main", {
        currency: "USD",
        extra: { _kogane: { currencyPair: { base: "BTC", quote: "JPY" } } },
      }),
    );
    expect(plan.instruments.filter((i) => i.role === "unit")).toHaveLength(1);
    expect(plan.issues).toContain("execution-quote-unit-conflict");
  });
  test("CNH differs from ISO CNY; points differ from money; unlisted code stays unresolved", () => {
    expect(currencyIdentity("JPY").namespace).toBe("iso4217");
    expect(currencyIdentity("CNH").namespace).not.toBe(currencyIdentity("CNY").namespace);
    expect(currencyIdentity("V_POINT").kind).toBe("reward");
    expect(currencyIdentity("XYZ").status).toBe("unresolved");
    expect(currencyIdentity("usd").status).toBe("unresolved");
  });
  test("Sony preserves usage and settlement units independently", () => {
    const p = otherIdentity(
      input("sony-bank", "sony-bank:wallet", {
        extra: { _kogane: { usageAmount: { currency: "AUD" } } },
      }),
    );
    expect(p.instruments.map((i) => [i.role, i.value])).toEqual([
      ["unit", "JPY"],
      ["usage-unit", "AUD"],
    ]);
  });
  test("SBI VC products stay provider scoped and do not imply an underlying coin", () => {
    const p = otherIdentity(
      input("sbi-vc-trade", "sbi-vc-trade:main", {
        kind: "position",
        currency: null,
        securityCode: "BTCJPY",
      }),
    );
    expect(p.instruments).toHaveLength(1);
    expect(p.instruments[0]!.kind).toBe("product");
    expect(p.instruments[0]!.value).toBe("BTCJPY");
  });
  test("explicit execution pair resolves asset codes without copying financial payload", () => {
    const p = otherIdentity(
      input("sbi-vc-trade", "sbi-vc-trade:main", {
        currency: null,
        extra: {
          productId: "BTCJPY",
          confidential: "do-not-copy",
          _kogane: { currencyPair: { base: "BTC", quote: "JPY" } },
        },
      }),
    );
    expect(p.instruments.map((i) => [i.role, i.kind, i.value])).toEqual([
      ["security", "product", "BTCJPY"],
      ["trade-unit", "crypto", "BTC"],
      ["unit", "money", "JPY"],
    ]);
    expect(JSON.stringify(p)).not.toContain("do-not-copy");
    expect(p.instruments[1]!.status).toBe("provider-local");
  });
  test("declined notification with no monetary evidence invents no instrument", () => {
    const p = otherIdentity(
      input("v-point-pay", "v-point-pay:notification-events", { currency: null }),
    );
    expect(p.instruments).toEqual([]);
  });
});
