import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { amountSign, formatAmount, isDecimalMinorUnit, minorUnitExponent } from "../src/money.ts";

// Divide exact cents arithmetically and let Intl group the whole units.
// This model never slices a padded decimal string or calls production code.
const integer = new Intl.NumberFormat("en-US");
const cents = new Intl.NumberFormat("en-US", { minimumIntegerDigits: 2 });

function withCents(minor: bigint) {
  const magnitude = minor < 0n ? -minor : minor;
  return `${minor < 0n ? "-" : ""}${integer.format(magnitude / 100n)}.${cents.format(magnitude % 100n)}`;
}

const amounts = fc.record({
  minor: fc.bigInt({ min: -(10n ** 24n), max: 10n ** 24n }),
  unit: fc.constantFrom("JPY", "USD", "AUD", "ANA_MILE", "constructor", ""),
});

oracleProperty({
  id: "money-exact-minor-units",
  owns: ["src/money.ts"],
  law: {
    statement:
      "A minor-unit integer keeps its sign and every digit at the stated currency scale. Unknown units stay unscaled and labelled.",
    authority:
      "ADR 0072, exact decimal display, and the amount formatting contract in experiments/observation-pipeline-local/test/api.test.ts",
    limits:
      "JPY, USD and AUD plus representative unknown units, through 25 digits. No exchange rates or currency conversions.",
  },
  histories: {
    arbitrary: amounts,
    runs: 64,
    fixedSeeds: [729],
    fixed: [
      { name: "beyond binary64", history: { minor: 9007199254740993n, unit: "USD" } },
      { name: "negative cent", history: { minor: -1n, unit: "AUD" } },
      { name: "zero cents", history: { minor: 0n, unit: "USD" } },
      { name: "grouped yen", history: { minor: 1234567n, unit: "JPY" } },
      { name: "inherited key", history: { minor: -1234n, unit: "constructor" } },
      { name: "missing unit", history: { minor: 1n, unit: "" } },
    ],
  },
  model({ minor, unit }) {
    const scale = unit === "JPY" ? 0 : unit === "USD" || unit === "AUD" ? 2 : undefined;
    const digits = scale === 2 ? withCents(minor) : integer.format(minor);
    const suffix = unit ? ` ${unit}` : "";
    return {
      display: digits + suffix + (scale === undefined ? " (minor units)" : ""),
      sign: minor === 0n ? "zero" : minor < 0n ? "negative" : "positive",
      scale,
    };
  },
  driver({ minor, unit }, observe) {
    const values: (bigint | string | number)[] = [minor, String(minor)];
    if (Number.isSafeInteger(Number(minor))) values.push(Number(minor));
    for (const value of values) {
      observe(typeof value, {
        display: formatAmount(value, unit),
        sign: amountSign(value),
        scale: minorUnitExponent(unit),
      });
    }
  },
  check(_, observations, expected) {
    for (const { checkpoint, value } of observations) {
      const error = differs(checkpoint, "exact amount", value, expected);
      if (error) return error;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rounding the JSON integer loses a cent",
      law: "exact amount",
      history: { fixed: "beyond binary64" },
      driver({ minor, unit }, observe) {
        observe("string", {
          display: formatAmount(Number(minor), unit),
          sign: amountSign(minor),
          scale: minorUnitExponent(unit),
        });
      },
    },
  ],
});

oracleProperty({
  id: "money-verbatim-fallback",
  owns: ["src/money.ts"],
  law: {
    statement:
      "Absent minor units use the stored decimal text. Invalid minor units remain literal and have unknown sign.",
    authority:
      "The amount formatting contract in experiments/observation-pipeline-local/test/api.test.ts",
    limits: "Representative absent values, non-integers and invalid API strings.",
  },
  histories: [
    { value: null, text: "1568.400", display: "1568.400 USD" },
    { value: undefined, text: "", display: "" },
    { value: null, text: null, display: "" },
    { value: undefined, text: undefined, display: "" },
    { value: 1.5, text: null, display: "1.5 USD" },
    ...["", " ", "+1", "0x10", "1e3", "1\n", "1.0", "１"].map((value) => ({
      value,
      text: null,
      display: `${value} USD`,
    })),
  ],
  model({ display }) {
    return { display, sign: "unknown", decimal: false };
  },
  driver({ value, text }, observe) {
    observe("literal", {
      display: formatAmount(value, "USD", text),
      sign: amountSign(value),
      decimal: isDecimalMinorUnit(value),
    });
  },
  check(_, trace, expected) {
    return differs("literal", "verbatim", trace[0]?.value, expected) ?? pass;
  },
});
