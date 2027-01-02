"""Replay the PRESTIA calendar check or the six synthetic HTTP scenarios."""

import argparse
import hashlib
import json
import re
import subprocess
import tempfile
from calendar import monthrange
from collections import Counter
from datetime import date, timedelta
from pathlib import Path

# Ask the real Bun planner for the selected form indices or the years to request.
PLANNER = """
import { statementPlan } from "./services/collector-prestia-bank/src/statements.ts";
const inputs = JSON.parse(await Bun.stdin.text());
for (const { dates, menus, offered } of inputs) {
  const codes = [];
  for (const day of dates) {
    for (const forced of [false, true]) {
      const plan = statementPlan(day, forced);
      for (const menu of menus) {
        const years = plan.years(offered, menu);
        if (plan.full) {
          codes.push("F" + years.join(","));
        } else {
          if (years.length !== 0) throw new Error("daily plan scheduled a year search");
          const selected = [];
          for (let index = 0; index < menu.length; index++) {
            if (plan.wanted(menu[index])) selected.push(index);
          }
          codes.push("D" + selected.join(","));
        }
      }
    }
  }
  console.log(JSON.stringify(codes));
}
"""


def months():
    for year in range(2000, 2400):
        for month in range(1, 13):
            current = date(year, month, 1)
            days = monthrange(year, month)[1]
            previous = current - timedelta(days=1)
            following = current + timedelta(days=days)
            menus = []
            for most_recent in [previous, current, following]:
                item = most_recent
                menu = []
                for _ in range(12):
                    menu.append(item.strftime("%Y-%m"))
                    item = item.replace(day=1) - timedelta(days=1)
                menus.append(menu)
            yield {
                "dates": [
                    date(year, month, d).strftime("%Y/%m/%d")
                    for d in range(1, days + 1)
                ],
                "menus": menus,
                "offered": list(range(year, year - 7, -1)),
            }


def transport(variant):
    # Reuse only the synthetic provider and helpers from the recorded test.
    # Its collect() passes the in-memory fetcher to the real collector.
    root = Path("services/collector-prestia-bank").resolve()
    fixture = root / "test/activity.test.ts"
    prefix, _, _ = fixture.read_text().partition(
        'describe("PRESTIA deposit-account activity walk"'
    )
    expected = "fe677e6411b975fc85dbdbc31e4a795003f736ea947c41e6579c051ee8cfded7"
    if hashlib.sha256(prefix.encode()).hexdigest() != expected:
        raise ValueError("Use the synthetic provider revision listed in README.md")
    # Resolve the relative imports before moving the fixture to a temporary file.
    prefix = re.sub(
        r'from "(\.[^"]+)"',
        lambda m: "from " + json.dumps(str((fixture.parent / m[1]).resolve())),
        prefix,
    )
    cases = """
for (const [clock, requested, refuse] of [
  ["2039-11-30T14:59:59.999Z", false, false],
  ["2039-11-30T14:59:59.999Z", false, true],
  ["2039-11-30T14:59:59.999Z", true, false],
  ["2039-11-30T15:00:00.000Z", false, false],
  ["2040-01-01T15:00:00.000Z", false, false],
  ["2040-02-01T15:00:00.000Z", false, false],
] as const) {
  test(clock + " requested " + requested + " refusal " + refuse, async () => {
    const pdf = (path: string) => path.endsWith("ACESLSTnext2.prst");
    const { server, run } = collect(
      (path, _fields, month) => refuse && pdf(path) && month === "2039/12"
        ? new Response(null, { status: 503 }) : undefined,
      Date.parse(clock), requested,
    );
    const result = await run;
    const indices = server.calls.filter(c => pdf(c.path)).map(c => c.fields.get("_SUBINDEX"));
    const months = result.statements.map(s => s.issueMonth);
    expect(result.signoffFailed).toBe(false);
    expect(server.calls.at(-1)?.path).toBe("/ib/top/TOMETOPportalsignoff.prst");
    console.log("RESULT " + JSON.stringify({
      clock, requested, refuse, pdfs: indices.length, subindex: indices.slice(0, 4),
      months: months.slice(0, 4), listed: result.statementListedCount,
      error: result.statementError ?? null, signoff: !result.signoffFailed,
    }));
  });
}
"""
    with tempfile.TemporaryDirectory() as folder:
        test = Path(folder) / "requests.test.ts"
        test.write_text(prefix + cases)
        output = subprocess.check_output(["bun", "test", test], cwd=root, text=True)
    actual = [
        json.loads(line.removeprefix("RESULT "))
        for line in output.splitlines()
        if line.startswith("RESULT ")
    ]
    saved = Path(__file__).with_name("prestia-transport.jsonl")
    recorded = [json.loads(line)[variant] for line in saved.read_text().splitlines()]
    if len(actual) != 6 or actual != recorded:
        raise ValueError(variant, actual)
    print(variant, "six synthetic transport scenarios matched")


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--transport", action="store_true", help="run the HTTP cases")
    args = parser.parse_args()
    source = Path("services/collector-prestia-bank/src/statements.ts")
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    variants = {
        "9e1aaa41aa09a0bf6306b793f6d1d382c3b7e712113a5486dc8e149e922b14a7": "before",
        "77cd3e12d729be438fd382aa38f5007ace37758df71655da48d1b666546b2677": "after",
    }
    if digest not in variants:
        raise ValueError("Use a statement planner revision listed in README.md")
    variant = variants[digest]
    if args.transport:
        transport(variant)
        return
    cmd = ["bun", "--no-install", "-e", PLANNER]
    inputs = list(months())
    output = subprocess.run(
        cmd, input=json.dumps(inputs), text=True, stdout=subprocess.PIPE, check=True
    )
    counts, failures, first = Counter(), Counter(), {}
    for month, line in zip(inputs, output.stdout.splitlines(), strict=True):
        codes = iter(json.loads(line))
        for ymd in month["dates"]:
            today = date.fromisoformat(ymd.replace("/", "-"))
            previous = today.replace(day=1) - timedelta(days=1)
            allowed = {today.strftime("%Y-%m"), previous.strftime("%Y-%m")}
            counts["dates"] += 1
            for forced in [False, True]:
                for kind, menu in zip(
                    ("previous", "current", "ahead"), month["menus"], strict=True
                ):
                    if forced or today.day == 1:
                        eligible_years = [
                            str(y) for y in month["offered"] if y <= int(menu[0][:4])
                        ]
                        group = "requested" if forced else "monthly"
                        expected = "F" + ",".join(eligible_years)
                    else:
                        expected = "D" + ",".join(
                            str(i) for i, m in enumerate(menu) if m in allowed
                        )
                        group = "daily-" + kind
                        counts["daily-row-checks"] += len(menu)
                    result = next(codes)
                    counts[group] += 1
                    if result != expected:
                        failures[group] += 1
                        first.setdefault(
                            group,
                            {
                                "date": ymd,
                                "menu": menu,
                                "result": result,
                                "expected": expected,
                            },
                        )
        if next(codes, None) is not None:
            raise ValueError("Unexpected extra results")
    if counts != {
        "dates": 146097,
        "daily-row-checks": 5086692,
        "monthly": 14400,
        "requested": 438291,
        "daily-previous": 141297,
        "daily-current": 141297,
        "daily-ahead": 141297,
    }:
        raise ValueError(counts)
    if failures != ({"daily-ahead": 141297} if variant == "before" else {}):
        raise ValueError([failures, first])
    print(
        json.dumps(
            {
                "variant": variant,
                "planner": digest,
                "cases": counts,
                "failures": failures,
                "first": first,
            },
            sort_keys=True,
            indent=2,
        )
    )


if __name__ == "__main__":
    run()
