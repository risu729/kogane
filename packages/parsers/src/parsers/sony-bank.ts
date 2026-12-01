import type { ArtifactMeta, Observation, Parser } from "../types.ts";
import { decodeSonyCsv } from "./sony-csv.ts";
import { containerClaim } from "./coverage.ts";
import {
  amountToMinorUnits,
  csvWarningText,
  minorUnitExponent,
  decodeUtf8,
  parseCsv,
  unitScopeAdmitted,
  type CsvWarning,
} from "./util.ts";
import {
  exactDecimal,
  exactKeys,
  exactMoney,
  normalizedDate,
  stableFingerprint,
  strictObject,
  strictSafeInteger,
  strictString,
} from "./sbi-strict.ts";

/** Sony-only provider query with an intentionally omitted start date. */
export interface SonyBankArtifactMeta extends ArtifactMeta {
  retainedHistoryEnd?: string;
}

const CURRENCIES = [
  "AUD",
  "BRL",
  "CAD",
  "CHF",
  "CNH",
  "EUR",
  "GBP",
  "HKD",
  "JPY",
  "NZD",
  "SEK",
  "USD",
  "ZAR",
] as const;
const HISTORY_ENVELOPE = [
  "countCnt",
  "errors",
  "responseBizCommon",
  "returnCnt",
  "transactionHistInfo",
] as const;
const FIRST_PAGE_ENVELOPE = [...HISTORY_ENVELOPE, "currencyMst", "ordinaryDepAcInfo"] as const;
const ROW_BASE = [
  "abridgmentObj",
  "additionAndSubtractionSegment",
  "currencyCd",
  "transactionAftBal",
  "transactionAmt",
  "transactionDt",
] as const;
const ROW_EXCHANGE = [...ROW_BASE, "applicationExchRt"] as const;
const ROW_FOREIGN_EXCHANGE = [
  ...ROW_EXCHANGE,
  "currencyCdSpndl",
  "currencyCdStl",
  "otherPrtyCcyCd",
] as const;
const PAGE_SIZE = 3;
/**
 * Closed reason of a gross asset row whose `assetAcqRsltFlg` is "0". Whether
 * the flag means "not held" or "acquisition failed" has not been observed, so
 * the row's balance is published as unknown rather than as zero.
 */
export const GROSS_ASSET_UNACQUIRED_REASON = "sony_gross_asset_acquisition_flag_unconfirmed";
const CUSTOMER_DISPLAY_ORDER = "customerDispOrdr";

export const sonyBankGrossBalance: Parser = {
  name: "sony-bank-gross-balance",
  // Patch release: shared Sony module keeps exact decimals for non-table currencies (issue 1231).
  // 1.0.7: patch release for the shared module's WALLET change; output unchanged.
  // 1.0.8: patch release for the shared module's history-JSON account entry; output unchanged.
  // 1.1.0: an asset row with assetAcqRsltFlg "0" publishes no amount and
  // carries a closed reason instead (issue 1601): what the flag means (not
  // held, or acquisition failed) was never observed, so its "0" balance is not
  // a zero.
  version: "1.1.0",
  accepts: (artifact) => artifact.sourceId === "sony-bank" && artifact.dataset === "gross-balance",
  parse(bytes, artifact) {
    requireSuccessfulRun(artifact);
    requireJson(artifact);
    const body = strictObject(JSON.parse(decodeUtf8(bytes)), "gross balance");
    exactKeys(
      body,
      [
        "assetBalAcTypTyp",
        "assetTtl",
        "errors",
        "loanBalAcTypTyp",
        "loanTtl",
        "responseBizCommon",
        "updateDttm",
      ],
      "gross balance",
    );
    commonSuccess(body);
    const assets = exactArray(body.assetBalAcTypTyp, 11, "asset balances");
    const loans = exactArray(body.loanBalAcTypTyp, 4, "loan balances");
    const asOf = providerInstant(body.updateDttm, "updateDttm");
    const observations: Observation[] = [];
    const seen = new Set<string>();
    for (const [index, value] of assets.entries()) {
      const row = strictObject(value, `asset balances[${index}]`);
      exactKeys(
        row,
        ["assetAcqRsltFlg", "assetBalance", "assetGrsBalanceAccountType", "assetItmDispFlg"],
        `asset balances[${index}]`,
      );
      const accountType = enumText(
        row.assetGrsBalanceAccountType,
        Array.from({ length: 11 }, (_, i) => String(i + 1).padStart(3, "0")),
        "asset account type",
      );
      unique(seen, accountType, "asset account type");
      const acquired = enumText(row.assetAcqRsltFlg, ["0", "1"], "asset acquisition flag") === "1";
      enumText(row.assetItmDispFlg, ["0", "1"], "asset display flag");
      const money = exactMoney(row.assetBalance, "JPY", "asset balance");
      const sourceAccount = `sony-bank:gross:asset:${accountType}`;
      const locator = `json:$.assetBalAcTypTyp[${index}]`;
      observations.push(
        acquired
          ? balance(sourceAccount, "gross_asset_balance", money, "JPY", locator, row, asOf)
          : // The provider balance stays in extra as raw evidence; it is not
            // published as an amount (INV05: an unknown is a reason, not a zero).
            {
              kind: "balance",
              sourceAccount,
              metric: "gross_asset_balance",
              instrument: "JPY",
              ...(asOf ? { asOf } : {}),
              rawLocator: locator,
              extra: { ...row, _kogane: { amountUnknownReason: GROSS_ASSET_UNACQUIRED_REASON } },
            },
      );
    }
    for (const [index, value] of loans.entries()) {
      const row = strictObject(value, `loan balances[${index}]`);
      exactKeys(
        row,
        ["loanAcqRsltFlg", "loanBalance", "loanGrsBalanceAccountType", "loanItmDispFlg"],
        `loan balances[${index}]`,
      );
      const accountType = enumText(
        row.loanGrsBalanceAccountType,
        ["012", "013", "014", "015"],
        "loan account type",
      );
      unique(seen, accountType, "loan account type");
      enumText(row.loanAcqRsltFlg, ["1"], "loan acquisition flag");
      enumText(row.loanItmDispFlg, ["0"], "loan display flag");
      const money = exactMoney(row.loanBalance, "JPY", "loan balance");
      observations.push(
        balance(
          `sony-bank:gross:loan:${accountType}`,
          "gross_loan_balance",
          money,
          "JPY",
          `json:$.loanBalAcTypTyp[${index}]`,
          row,
          asOf,
        ),
      );
    }
    for (const [field, subject, metric] of [
      ["assetTtl", "assets", "gross_asset_total"],
      ["loanTtl", "loans", "gross_loan_total"],
    ] as const) {
      const money = exactMoney(body[field], "JPY", field);
      observations.push({
        kind: "valuation",
        sourceAccount: "sony-bank:gross",
        subject,
        metric,
        amountMinor: money.minor,
        amountText: money.text,
        amountScale: money.scale,
        currency: "JPY",
        asOf,
        rawLocator: `json:$.${field}`,
        extra: { updateDttm: body.updateDttm },
      });
    }
    // The audited contract fixes the container at 11 asset rows, 4 loan rows
    // and 2 totals; anything else is rejected above, so a returned result is
    // always the complete container.
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: observations.length,
          expectedCount: 17,
          evidenceRefs: [
            "json:$.assetBalAcTypTyp[length=11]",
            "json:$.loanBalAcTypTyp[length=4]",
            "json:$.assetTtl",
            "json:$.loanTtl",
          ],
        }),
      ],
    };
  },
};

export const sonyBankHistoryJson: Parser = {
  name: "sony-bank-history-json",
  // Exact decimals for CAD/CHF/EUR/GBP/HKD/NZD/SEK/ZAR history, no invented minor units (issue 1231).
  // 1.0.6: patch release for the shared module's WALLET change; output unchanged.
  // 1.1.0: a first page's rows record the page currency's `ordinaryDepAcInfo`
  // entry as `_kogane.bankAccount`; a currency listed twice is refused.
  // 1.1.1: patch release for the shared module's gross-balance change; output unchanged.
  version: "1.1.1",
  accepts: (artifact) =>
    artifact.sourceId === "sony-bank" &&
    /^(yen-history|foreign-history-[a-z]{3})-page-\d{4}$/u.test(artifact.dataset ?? ""),
  parse(bytes, artifact) {
    requireSuccessfulRun(artifact);
    requireJson(artifact);
    const match = /^(yen-history|foreign-history-([a-z]{3}))-page-(\d{4})$/u.exec(
      artifact.dataset ?? "",
    );
    if (!match) throw new Error("Sony history dataset is invalid");
    const page = Number(match[3]);
    if (page < 1 || page > 1000) throw new Error("Sony history page is out of range");
    const expectedCurrency = historyCurrency(artifact.dataset!);
    const window = historyWindow(artifact);
    const body = strictObject(JSON.parse(decodeUtf8(bytes)), "Sony history page");
    exactKeys(body, page === 1 ? FIRST_PAGE_ENVELOPE : HISTORY_ENVELOPE, "Sony history page");
    commonSuccess(body);
    const bankAccount = page === 1 ? validateMasterData(body, expectedCurrency) : null;
    const total = strictSafeInteger(body.countCnt, "countCnt", { minimum: 0, maximum: 3000 });
    const returned = strictSafeInteger(body.returnCnt, "returnCnt", {
      minimum: 0,
      maximum: PAGE_SIZE,
    });
    const rows = exactArray(body.transactionHistInfo, returned, "transactionHistInfo");
    const expected = Math.max(0, Math.min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE));
    if (returned !== expected || (total === 0 && page !== 1))
      throw new Error("Sony history pagination is incomplete");
    const observations: Observation[] = [];
    const occurrences = new Map<string, number>();
    for (const [index, value] of rows.entries()) {
      const row = strictObject(value, `transactionHistInfo[${index}]`);
      const keys = Object.keys(row).sort();
      if (![ROW_BASE, ROW_EXCHANGE, ROW_FOREIGN_EXCHANGE].some((shape) => sameKeys(keys, shape)))
        throw new Error("Sony history row schema drift");
      const currency = enumText(row.currencyCd, CURRENCIES, "currencyCd");
      if (currency !== expectedCurrency) throw new Error("Sony history dataset currency mismatch");
      const direction = enumText(
        row.additionAndSubtractionSegment,
        ["1", "2"],
        "additionAndSubtractionSegment",
      );
      const amount = exactUnsignedMoney(row.transactionAmt, currency, "transactionAmt");
      const after = historyMoney(row.transactionAftBal, currency, "transactionAftBal");
      const asOf = normalizedDate(row.transactionDt, "transactionDt");
      requireWithinWindow(asOf, window, "transactionDt");
      const description = strictString(row.abridgmentObj, "abridgmentObj", { max: 512 });
      if (Object.hasOwn(row, "applicationExchRt"))
        exactDecimal(row.applicationExchRt, "applicationExchRt");
      for (const field of ["currencyCdSpndl", "currencyCdStl", "otherPrtyCcyCd"] as const)
        if (Object.hasOwn(row, field)) enumText(row[field], CURRENCIES, field);
      const locator = `json:$.transactionHistInfo[${index}]`;
      const signed = signedHistoryAmount(amount, direction === "1");
      const identity = historyIdentity(currency, asOf, signed, after);
      const occurrence = takeOccurrence(occurrences, identity);
      observations.push({
        kind: "transaction",
        sourceAccount: `sony-bank:deposit:${currency}`,
        externalId: `sony-bank-history:${identity}:${occurrence}`,
        status: "posted",
        ...(signed.minor === undefined ? {} : { amountMinor: signed.minor }),
        amountText: signed.text,
        amountScale: amount.scale,
        currency,
        description,
        asOf,
        rawLocator: locator,
        extra: {
          ...row,
          _kogane: {
            page,
            totalCount: total,
            sourceView: "provider-json",
            direction: direction === "1" ? "credit" : "debit",
            identityOrigin: "date+signed-amount+after-balance+currency+occurrence",
            window,
            ...(bankAccount === null ? {} : { bankAccount }),
          },
        },
      });
      observations.push(
        balance(
          `sony-bank:deposit:${currency}`,
          "available_after_transaction",
          after,
          currency,
          `${locator}.transactionAftBal`,
          {
            transaction: row,
            page,
            totalCount: total,
            ...(bankAccount === null ? {} : { _kogane: { bankAccount } }),
          },
          asOf,
        ),
      );
    }
    return { observations, warnings: [] };
  },
};

export const sonyBankHistoryCsv: Parser = {
  name: "sony-bank-history-csv",
  // Exact decimals for CAD/CHF/EUR/GBP/HKD/NZD/SEK/ZAR history, no invented minor units (issue 1231).
  // 1.0.7: patch release for the shared module's WALLET change; output unchanged.
  // 1.0.8: patch release for the shared module's history-JSON account entry; output unchanged.
  // 1.0.9: patch release for the shared module's gross-balance change; output unchanged.
  version: "1.0.9",
  accepts: (artifact) =>
    artifact.sourceId === "sony-bank" &&
    /^(yen-history|foreign-history-[a-z]{3})-csv$/u.test(artifact.dataset ?? ""),
  parse(bytes, artifact) {
    requireSuccessfulRun(artifact);
    const csvWarnings: CsvWarning[] = [];
    const rows = parseCsv(decodeSonyCsv(bytes, artifact.mime), csvWarnings);
    const warnings = csvWarnings.map(csvWarningText);
    const damagedRows = new Set(csvWarnings.map((warning) => warning.row));
    const foreign = artifact.dataset !== "yen-history-csv";
    const expectedCurrency = historyCurrency(artifact.dataset!);
    const window = historyWindow(artifact);
    const header = foreign
      ? ["取引日", "摘要", "参考情報", "通貨", "預入額", "引出額", "差引残高", "為替レート"]
      : ["取引日", "摘要", "参考情報", "通貨", "預入額", "引出額", "差引残高"];
    if (rows.length < 1 || !sameSequence(rows[0]!, header))
      throw new Error("Sony history CSV header drift");
    const observations: Observation[] = [];
    const occurrences = new Map<string, number>();
    // sortSelect=00002 is newest-first, including transactions on one day.
    // Emit oldest-first so insertion-order balance ties choose the final row;
    // preserve original CSV row numbers for evidence and damaged-row recovery.
    const indices = Array.from({ length: rows.length - 1 }, (_, index) => index + 1);
    if ((artifact as SonyBankArtifactMeta).retainedHistoryEnd !== undefined) indices.reverse();
    for (const index of indices) {
      const row = rows[index]!;
      if (row.length !== header.length) throw new Error("Sony history CSV cardinality drift");
      try {
        const [date, description, reference, rawCurrency, deposit, withdrawal, after, rate] = row;
        const currency = enumText(rawCurrency, CURRENCIES, "CSV currency");
        if (currency !== expectedCurrency)
          throw new Error("Sony history dataset currency mismatch");
        const credit = deposit !== "";
        if (credit === (withdrawal !== ""))
          throw new Error("Sony history CSV direction is ambiguous");
        const money = exactUnsignedMoney(credit ? deposit : withdrawal, currency, "CSV amount");
        const balanceMoney = historyMoney(after, currency, "CSV balance");
        const japaneseDate = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/u.exec(date ?? "");
        const asOf = normalizedDate(
          japaneseDate
            ? `${japaneseDate[1]}-${japaneseDate[2]!.padStart(2, "0")}-${japaneseDate[3]!.padStart(2, "0")}`
            : date,
          "CSV date",
        );
        requireWithinWindow(asOf, window, "CSV date");
        // Providers leave this field blank for foreign-currency movements that
        // do not report a conversion. Preserve the blank in extra; infer no rate.
        if (foreign && rate !== "") exactDecimal(rate, "CSV exchange rate");
        const extra = Object.fromEntries(header.map((name, offset) => [name, row[offset]]));
        const normalizedDescription = strictString(description, "CSV description", { max: 512 });
        const signed = signedHistoryAmount(money, credit);
        const identity = historyIdentity(currency, asOf, signed, balanceMoney);
        const occurrence = takeOccurrence(occurrences, identity);
        observations.push({
          kind: "transaction",
          sourceAccount: `sony-bank:deposit:${currency}`,
          externalId: `sony-bank-history:${identity}:${occurrence}`,
          status: "posted",
          ...(signed.minor === undefined ? {} : { amountMinor: signed.minor }),
          amountText: signed.text,
          amountScale: money.scale,
          currency,
          description: normalizedDescription,
          asOf,
          rawLocator: `csv:row=${index + 1}`,
          extra: {
            ...extra,
            _kogane: {
              reference,
              sourceView: "official-csv",
              direction: credit ? "credit" : "debit",
              identityOrigin: "date+signed-amount+after-balance+currency+occurrence",
              window,
            },
          },
        });
        observations.push(
          balance(
            `sony-bank:deposit:${currency}`,
            "available_after_transaction",
            balanceMoney,
            currency,
            `csv:row=${index + 1},column=差引残高`,
            extra,
            asOf,
          ),
        );
      } catch (error) {
        if (!damagedRows.has(index + 1)) throw error;
        // A literal quote can make a date or amount unreadable. Preserve that
        // row as evidence, without inventing economics or a deduplication id.
        warnings.push(
          `row ${index + 1}: malformed CSV row has unreadable values; economics and identity left empty`,
        );
        observations.push({
          kind: "transaction",
          sourceAccount: `sony-bank:deposit:${expectedCurrency}`,
          currency: expectedCurrency,
          rawLocator: `csv:row=${index + 1}`,
          extra: {
            ...Object.fromEntries(header.map((name, offset) => [name, row[offset]])),
            _kogane: { sourceView: "official-csv", window },
          },
        });
      }
    }
    return { observations, warnings };
  },
};

const WALLET_HEADERS = [
  "お取引日",
  "お取引内容",
  "お取引通貨 金額",
  "現地手数料",
  "ATM手数料",
  "海外取引経費",
  "確定日",
  "承認番号",
  "備考",
  "ご利用通貨 金額",
  "現地手数料",
  "換算レート",
] as const;

export const sonyBankWalletHistory: Parser = {
  name: "sony-bank-wallet-history",
  // 1.0.8: a transaction amount or fee in a currency outside the minor-unit
  // table (EUR, GBP, ...) keeps its exact decimal and no amountMinor, as
  // history does since 1.0.5/1.0.6 (issue 1231); 1.0.7 refused the month.
  // 1.0.9: patch release for the shared module's history-JSON account entry; output unchanged.
  // 1.0.10: patch release for the shared module's gross-balance change; output unchanged.
  version: "1.0.10",
  accepts: (artifact) =>
    artifact.sourceId === "sony-bank" && /^wallet-history-\d{6}$/u.test(artifact.dataset ?? ""),
  parse(bytes, artifact) {
    requireSuccessfulRun(artifact);
    if (artifact.mime.toLowerCase() !== "text/html; charset=utf-8") {
      throw new Error("Sony WALLET media type drift");
    }
    const html = decodeUtf8(bytes);
    const selects = [...html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/giu)].filter(
      (match) => attribute(match[1] ?? "", "name") === "W131301.referenceDate",
    );
    if (selects.length !== 1) {
      throw new Error("Sony WALLET month selector drift");
    }
    const optionTags = [...(selects[0]![2] ?? "").matchAll(/<option\b([^>]*)>/giu)];
    const allOptions = optionTags.map((match) => ({
      value: attribute(match[1] ?? "", "value") ?? "",
      selected: /\bselected(?:\s*=|\s|$)/iu.test(match[1] ?? ""),
    }));
    const emptyOptions = allOptions.filter((option) => option.value === "");
    if (emptyOptions.length > 1 || emptyOptions.some((option) => option.selected))
      throw new Error("Sony WALLET month placeholder drift");
    const options = allOptions.filter((option) => option.value !== "");
    if (
      options.length < 1 ||
      options.length > 15 ||
      options.some((option) => !/^\d{8}$/u.test(option.value)) ||
      new Set(options.map((option) => option.value.slice(0, 6))).size !== options.length
    ) {
      throw new Error("Sony WALLET month options drift");
    }
    for (const option of options) {
      normalizedDate(
        `${option.value.slice(0, 4)}-${option.value.slice(4, 6)}-${option.value.slice(6)}`,
        "Sony WALLET month option",
      );
    }
    const explicitlySelected = options.filter((option) => option.selected);
    if (explicitlySelected.length > 1) throw new Error("Sony WALLET selected month drift");
    const selected = (explicitlySelected[0] ?? options[0])!.value.slice(0, 6);
    if (selected !== artifact.dataset!.slice(-6)) {
      throw new Error("Sony WALLET selected month drift");
    }
    const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/giu)];
    if (
      tables.length === 0 &&
      [...html.matchAll(/>\s*ご利用明細はありません。\s*</gu)].length === 1
    ) {
      return { observations: [], warnings: [] };
    }
    const observations: Observation[] = [];
    const warnings: string[] = [];
    const matchingTables = tables.filter((table) => {
      const headers = [...(table[1] ?? "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)].map(
        (match) => visibleText(match[1] ?? ""),
      );
      return sameSequence(headers, WALLET_HEADERS);
    });
    if (matchingTables.length !== 1) throw new Error("Sony WALLET table schema drift");
    const table = matchingTables[0]!;
    const bodies = [...(table[1] ?? "").matchAll(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/giu)];
    if (bodies.length !== 1) throw new Error("Sony WALLET table body drift");
    const rows = [...(bodies[0]![1] ?? "").matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)].map(
      (match) =>
        [...(match[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)].map((cell) =>
          visibleText(cell[1] ?? ""),
        ),
    );
    if (
      rows.length % 2 !== 0 ||
      rows.some((row, index) => row.length !== (index % 2 === 0 ? 9 : 4))
    ) {
      throw new Error("Sony WALLET transaction cardinality drift");
    }
    const occurrences = new Map<string, number>();
    for (let index = 0; index < rows.length; index += 2) {
      const main = rows[index]!;
      const supplement = rows[index + 1]!;
      const asOf = normalizedDate(main[0], "WALLET transaction date");
      if (asOf.slice(0, 7).replace("-", "") !== artifact.dataset!.slice(-6)) {
        throw new Error("Sony WALLET transaction date is outside the selected month");
      }
      const transactionMoney = walletMoney(main[2]!, "WALLET transaction amount");
      // The audited desktop rows leave the optional original-currency amount
      // blank for these transactions. Keep the raw blank and explicit null;
      // the separately reported transaction amount remains authoritative.
      const usageMoney =
        supplement[0] === "" ? null : walletMoney(supplement[0]!, "WALLET usage amount", true);
      for (const [value, label] of [
        [main[3], "local fee"],
        [main[4], "ATM fee"],
        [main[5], "overseas expense"],
        [supplement[1], "usage local fee"],
      ] as const)
        if (value !== "" && value !== "-") {
          if (/^[+\-△▲]?[\d,]+(?:\.\d+)?$/u.test(value!)) {
            // A provider fee may be a bare decimal. Validate and retain it
            // as source text without assigning a currency or minor-unit value.
            exactDecimal(value!.replace(/^[△▲]/u, "-"), `WALLET ${label}`);
          } else walletMoney(value!, `WALLET ${label}`);
        }
      if (supplement[2] !== "" && supplement[2] !== "-")
        exactDecimal(supplement[2]!.replaceAll(",", ""), "WALLET exchange rate");
      const status =
        main[6] === "未確定"
          ? "pending"
          : (normalizedDate(main[6], "WALLET settlement date"), "posted");
      const source = {
        primary: Object.fromEntries(
          WALLET_HEADERS.slice(0, 9).map((header, offset) => [header, main[offset]]),
        ),
        supplement: Object.fromEntries(
          WALLET_HEADERS.slice(9).map((header, offset) => [header, supplement[offset]]),
        ),
      };
      const fingerprint = stableFingerprint(source);
      const hasApprovalNumber = main[7] !== "" && main[7] !== "-";
      const stableIdentity = stableFingerprint(
        hasApprovalNumber
          ? {
              transactionDate: main[0],
              approvalNumber: main[7],
              usageAmount: supplement[0],
            }
          : {
              transactionDate: main[0],
              description: main[1],
              usageAmount: supplement[0],
            },
      );
      const occurrence = takeOccurrence(occurrences, stableIdentity);
      const hasDirection = transactionMoney.explicitSign;
      if (!hasDirection) {
        warnings.push(
          `html:table=${tables.indexOf(table)},row=${index}: WALLET amount has no explicit direction; signed amount omitted`,
        );
      }
      observations.push({
        kind: "transaction",
        sourceAccount: "sony-bank:wallet",
        externalId: `sony-bank-wallet:${stableIdentity}:${occurrence}`,
        status,
        ...(hasDirection
          ? {
              ...(transactionMoney.minor === null ? {} : { amountMinor: transactionMoney.minor }),
              amountText: transactionMoney.text,
              amountScale: transactionMoney.scale,
            }
          : {}),
        currency: transactionMoney.currency,
        description: strictString(main[1], "WALLET description", { max: 512 }),
        asOf,
        rawLocator: `html:table=${tables.indexOf(table)},row=${index}`,
        extra: {
          ...source,
          _kogane: {
            usageAmount: usageMoney,
            sourceView: "wallet-monthly-html",
            direction: hasDirection
              ? negativeDecimal(transactionMoney.text)
                ? "outflow"
                : "inflow"
              : "unknown",
            directionOrigin: hasDirection ? "provider-explicit-sign" : "unavailable",
            identityOrigin: hasApprovalNumber
              ? "date+approval-number+usage-amount+occurrence"
              : "date+description+usage-amount+occurrence",
            sourceFingerprint: fingerprint,
          },
        },
      });
    }
    return { observations, warnings };
  },
};

function commonSuccess(body: Record<string, unknown>): void {
  const errors = exactArray(body.errors, 0, "errors");
  if (errors.length !== 0) throw new Error("Sony provider returned errors");
  const common = strictObject(body.responseBizCommon, "responseBizCommon");
  exactKeys(common, ["bizResult", "exceptionRsn"], "responseBizCommon");
  enumText(common.bizResult, ["0"], "bizResult");
  exactArray(common.exceptionRsn, 0, "exceptionRsn");
}

/**
 * The provider's own account entry for one currency, as the first history
 * page lists it in `ordinaryDepAcInfo`. Values are copied as observed (the
 * patterns below), never padded or trimmed.
 */
interface SonyBankAccountEntry {
  basis: "provider-account-list-v1";
  branchCode: string;
  accountNumber: string;
  /** Provider `accountTyp` as observed (`01` on JPY, `02` on foreign currencies). */
  providerAccountType: string;
  currency: string;
  locator: string;
}

function validateMasterData(
  body: Record<string, unknown>,
  pageCurrency: string,
): SonyBankAccountEntry | null {
  const currencies = exactArray(body.currencyMst, 13, "currencyMst");
  const seen = new Set<string>();
  for (const [index, value] of currencies.entries()) {
    const row = strictObject(value, `currencyMst[${index}]`);
    exactKeys(row, ["currencyCd", "currencyNm", CUSTOMER_DISPLAY_ORDER], `currencyMst[${index}]`);
    unique(seen, enumText(row.currencyCd, CURRENCIES, "currencyCd"), "currencyCd");
    strictString(row.currencyNm, "currencyNm", { max: 64 });
    const order = exactDecimal(row[CUSTOMER_DISPLAY_ORDER], CUSTOMER_DISPLAY_ORDER);
    if (order.scale !== 0) throw new Error(`${CUSTOMER_DISPLAY_ORDER} is not an integer`);
  }
  const accounts = exactArray(body.ordinaryDepAcInfo, 11, "ordinaryDepAcInfo");
  const accountCurrencies = new Set<string>();
  let pageAccount: SonyBankAccountEntry | null = null;
  for (const [index, value] of accounts.entries()) {
    const row = strictObject(value, `ordinaryDepAcInfo[${index}]`);
    exactKeys(
      row,
      ["accountNum", "accountStat", "accountTyp", "branchNum", "currencyCd"],
      `ordinaryDepAcInfo[${index}]`,
    );
    enumText(row.accountStat, ["1"], "accountStat");
    const accountType = enumText(row.accountTyp, ["01", "02"], "accountTyp");
    const currency = enumText(row.currencyCd, CURRENCIES, "currencyCd");
    // Any repeated currency is list drift, refused even when the page's own
    // currency is listed once: the list is the provider's whole account set.
    unique(accountCurrencies, currency, "ordinaryDepAcInfo currencyCd");
    const accountNumber = strictString(row.accountNum, "accountNum", {
      pattern: /^\d+$/u,
      max: 16,
    });
    const branchCode = strictString(row.branchNum, "branchNum", { pattern: /^\d+$/u, max: 8 });
    if (currency === pageCurrency)
      pageAccount = {
        basis: "provider-account-list-v1",
        branchCode,
        accountNumber,
        providerAccountType: accountType,
        currency,
        locator: `json:$.ordinaryDepAcInfo[${index}]`,
      };
  }
  return pageAccount;
}

function balance(
  sourceAccount: string,
  metric: string,
  money: { minor?: number | undefined; text: string; scale: number },
  currency: string,
  rawLocator: string,
  extra: Record<string, unknown>,
  asOf?: string,
): Observation {
  return {
    kind: "balance",
    sourceAccount,
    metric,
    ...(money.minor === undefined ? {} : { amountMinor: money.minor }),
    amountText: money.text,
    amountScale: money.scale,
    instrument: currency,
    ...(asOf ? { asOf } : {}),
    rawLocator,
    extra,
  };
}

function exactArray(value: unknown, length: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length !== length)
    throw new Error(`${label} cardinality drift`);
  return value;
}
function enumText(value: unknown, allowed: readonly string[], label: string): string {
  const text = strictString(value, label, { empty: true, max: 16 });
  if (!allowed.includes(text)) throw new Error(`${label} enum drift`);
  return text;
}
function sameKeys(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    [...actual].sort().every((value, index) => value === [...expected].sort()[index])
  );
}
function sameSequence(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length && actual.every((value, index) => value === expected[index])
  );
}
function unique(seen: Set<string>, value: string, label: string): void {
  if (seen.has(value)) throw new Error(`${label} duplicated`);
  seen.add(value);
}
function requireJson(artifact: ArtifactMeta): void {
  if (artifact.mime !== "application/json") throw new Error("Sony JSON media type drift");
}
function requireSuccessfulRun(artifact: ArtifactMeta): void {
  if (
    (artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
    !unitScopeAdmitted(artifact)
  ) {
    throw new Error("Sony parser requires a successful failure-free fetch run");
  }
}
function historyCurrency(dataset: string): string {
  if (dataset.startsWith("yen-history")) return "JPY";
  const match = /^foreign-history-([a-z]{3})-(?:page-\d{4}|csv)$/u.exec(dataset);
  const currency = match?.[1]?.toUpperCase();
  if (
    !currency ||
    currency === "JPY" ||
    !CURRENCIES.includes(currency as (typeof CURRENCIES)[number])
  ) {
    throw new Error("Sony history dataset currency is invalid");
  }
  return currency;
}
function historyWindow(artifact: ArtifactMeta): { from: string | null; to: string } {
  const retainedEnd = (artifact as SonyBankArtifactMeta).retainedHistoryEnd;
  if (retainedEnd !== undefined) {
    if (artifact.sourceId !== "sony-bank" || artifact.runWindow !== undefined)
      throw new Error("Sony retained history metadata is invalid");
    return { from: null, to: normalizedDate(retainedEnd, "Sony history window end") };
  }
  if (!artifact.runWindow) throw new Error("Sony history fetch window is missing");
  const from = normalizedDate(artifact.runWindow.from, "Sony history window start");
  const to = normalizedDate(artifact.runWindow.to, "Sony history window end");
  if (from !== null && from > to) throw new Error("Sony history fetch window is reversed");
  return { from, to };
}
function requireWithinWindow(
  date: string,
  window: { from: string | null; to: string },
  label: string,
): void {
  if ((window.from !== null && date < window.from) || date > window.to)
    throw new Error(`${label} is outside the fetch window`);
}
/**
 * A deposit-history amount. Kogane's minor-unit table (`money.ts`) names only
 * JPY, USD and AUD; Sony also keeps CAD, CHF, EUR, GBP, HKD, NZD, SEK and ZAR
 * ordinary deposits. For a currency with a known exponent the amount must be
 * exact in its minor units, as before. For any other currency the exact
 * provider decimal is kept and no minor-unit integer is invented, the way the
 * SBI Shinsei parsers record foreign savings (1.0.5 / 1.0.6, issue 1231).
 */
function historyMoney(
  value: unknown,
  currency: string,
  label: string,
): { text: string; scale: number; minor: number | undefined } {
  if (minorUnitExponent(currency) !== undefined) return exactMoney(value, currency, label);
  return { ...exactDecimal(value, label), minor: undefined };
}
function exactUnsignedMoney(value: unknown, currency: string, label: string) {
  if (typeof value === "string" && /^[+-]/u.test(value.trim())) {
    throw new Error(`${label} must be unsigned`);
  }
  const money = historyMoney(value, currency, label);
  if ((money.minor ?? 0) < 0 || money.text.startsWith("-"))
    throw new Error(`${label} must be unsigned`);
  return money;
}
function signedHistoryAmount(
  money: { text: string; minor: number | undefined },
  credit: boolean,
): { text: string; minor: number | undefined } {
  if (money.minor !== undefined) {
    const minor = credit ? money.minor : -money.minor;
    return { text: minor < 0 ? `-${money.text}` : money.text, minor };
  }
  const zero = /^0(?:\.0+)?$/u.test(money.text);
  return { text: credit || zero ? money.text : `-${money.text}`, minor: undefined };
}
/**
 * Row identity. Known-exponent currencies keep their published minor-unit
 * fingerprint unchanged; the others use canonical exact decimals, so "1.50"
 * in the CSV and "1.5" in a JSON page name the same row.
 */
function historyIdentity(
  currency: string,
  asOf: string,
  amount: { text: string; minor: number | undefined },
  after: { text: string; minor: number | undefined },
): string {
  if (amount.minor !== undefined && after.minor !== undefined)
    return stableFingerprint({
      currency,
      asOf,
      amountMinor: amount.minor,
      afterMinor: after.minor,
    });
  return stableFingerprint({
    currency,
    asOf,
    amountDecimal: canonicalDecimal(amount.text),
    afterDecimal: canonicalDecimal(after.text),
  });
}
function canonicalDecimal(text: string): string {
  const negative = text.startsWith("-");
  let digits = text.replace(/^[+-]/u, "");
  if (digits.includes(".")) digits = digits.replace(/0+$/u, "").replace(/\.$/u, "");
  digits = digits.replace(/^0+(?=\d)/u, "");
  return negative && digits !== "0" ? `-${digits}` : digits;
}
function takeOccurrence(occurrences: Map<string, number>, identity: string): number {
  const occurrence = occurrences.get(identity) ?? 0;
  occurrences.set(identity, occurrence + 1);
  return occurrence;
}
/**
 * The provider's update time. The ISO form with `+09:00` is kept verbatim; the
 * zone-less slash or space form is kept as a zone-less local date-time, as
 * before. Either is refused, never repaired, when its calendar date or its
 * clock time does not exist (1.0.2: 1.0.1 checked the clock of the ISO form
 * only, so `2026/09/01 24:61:99` became an `asOf`).
 */
function providerInstant(value: unknown, label: string): string {
  if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+09:00$/u.test(value)
  ) {
    normalizedDate(value.slice(0, 10), label);
    if (!existingClockTime(value.slice(11, 19)) || !Number.isFinite(Date.parse(value)))
      throw new Error(`${label} is invalid`);
    return value;
  }
  const text = strictString(value, label, {
    max: 40,
    pattern: /^\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}$/u,
  });
  const normalized = text.replaceAll("/", "-").replace(" ", "T");
  normalizedDate(normalized.slice(0, 10), label);
  if (!existingClockTime(normalized.slice(11, 19))) throw new Error(`${label} is invalid`);
  return normalized;
}

/** Whether `hh:mm:ss` names a clock time that exists (no leap second, no 24:00). */
function existingClockTime(time: string): boolean {
  return (
    Number(time.slice(0, 2)) <= 23 &&
    Number(time.slice(3, 5)) <= 59 &&
    Number(time.slice(6, 8)) <= 59
  );
}

function attribute(attributes: string, name: string): string | null {
  const match = attributes.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "iu"));
  return match?.[1] ?? null;
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;|&#160;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * A WALLET amount with its currency. `minor` is null when the currency has no
 * exponent in the minor-unit table (`money.ts`): the exact decimal is kept and
 * no minor-unit integer is invented, as for history (issue 1231). A currency
 * the table names must still be exact in its minor units. Without
 * `preserveProviderCurrency` the code must be one of Sony's currencies.
 */
function walletMoney(
  value: string,
  label: string,
  preserveProviderCurrency = false,
): { currency: string; text: string; scale: number; minor: number | null; explicitSign: boolean } {
  const text = value.trim();
  const currencyFirst = text.match(/^([A-Z]{3})[\s:]*([+\-△▲]?[\d,]+(?:\.\d+)?)$/u);
  const amountFirst = text.match(/^([+\-△▲]?[\d,]+(?:\.\d+)?)[\s:]*([A-Z]{3})$/u);
  const match = currencyFirst
    ? { currency: currencyFirst[1], amount: currencyFirst[2] }
    : amountFirst
      ? { currency: amountFirst[2], amount: amountFirst[1] }
      : null;
  if (!match) throw new Error(`${label} shape drift`);
  const currency = preserveProviderCurrency
    ? strictString(match.currency, `${label} currency`, { pattern: /^[A-Z]{3}$/u })
    : enumText(match.currency, CURRENCIES, `${label} currency`);
  const minor = amountToMinorUnits(match.amount!, currency);
  if (minor === undefined && !preserveProviderCurrency && minorUnitExponent(currency) !== undefined)
    throw new Error(`${label} is not exact`);
  const decimal = exactDecimal(match.amount!.replace(/^[△▲]/u, "-"), label);
  return {
    currency,
    minor: minor ?? null,
    ...decimal,
    explicitSign: /^[+\-△▲]/u.test(match.amount!),
  };
}

/** Whether an exact decimal text is below zero (`-0.00` is not). */
function negativeDecimal(text: string): boolean {
  return text.startsWith("-") && !/^-0*(?:\.0*)?$/u.test(text);
}
