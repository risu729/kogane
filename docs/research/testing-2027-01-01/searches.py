"""Recheck the bounded searches in searches.md. Run at the Kogane root."""

import json
import subprocess
import tempfile
from pathlib import Path

BASE = "852ab1ef2690a5774f626bdd4cae57675787da6d"
FIXED = "54f80c4301f8960e3c99fec055c583d7edb1ad94"
HELPER = Path("tests/support/interleavings.ts")


def read(revision, path):
    return subprocess.check_output(["git", "show", f"{revision}:{path}"], text=True)


def instrument(original, before):
    # A WeakSet counts objects without retaining the statements. The set
    # lasts for one test file, while the counters reset at each exploration.
    preamble = """
import { createHash } from "node:crypto";
const prepared = new WeakSet();
let stats;
let timedQueries;
function count(statement, timedSql) {
  stats.calls++;
  if (timedSql !== null) {
    stats.timed++;
    timedQueries.add(timedSql);
    if (!prepared.has(statement)) stats.objects++;
    prepared.add(statement);
  }
}
"""
    start = """
  stats = { calls: 0, timed: 0, objects: 0 };
  timedQueries = new Set();
  const history = createHash("sha256");
  function report() {
    const row = { states: seen.size, paths, violations: [...violations],
      taken: [...taken], digest: history.digest("hex"), stats, uniqueTimed: timedQueries.size };
    process.stdout.write("SEARCH " + JSON.stringify(row) + "\\n");
    return { states: seen.size, paths, violations, taken };
  }
"""
    query = (
        ": this.sqlite.query(sql);"
        if before
        else "const statement = this.sqlite.query(query);"
    )
    timed_sql = (
        """timed ? sql.replaceAll("'now'", "'" + now + "'") : null"""
        if before
        else "query !== sql ? query : null"
    )
    result = "return { states: seen.size, paths, violations, taken };"
    seen = "const seen = new Set<string>();"
    visit = "if (seen.has(key)) continue;"
    if (
        original.count(query),
        original.count(result),
        original.count(seen),
        original.count(visit),
    ) != (1, 2, 1, 1):
        raise ValueError(
            "Unexpected explorer source. Use the revisions in searches.md."
        )
    source = original.replace(query, f"{query}\n      count(statement, {timed_sql});")
    source = source.replace(result, "return report();").replace(seen, start + seen)
    return preamble + source.replace(
        visit, 'history.update(key).update("\\n");\n        ' + visit
    )


def measure(folder, before, cases):
    for name in ("packages", "services"):
        (folder / name).symlink_to(Path.cwd() / name, target_is_directory=True)
    (folder / HELPER.parent).mkdir(parents=True)
    (folder / HELPER).write_text(
        instrument(read(BASE if before else FIXED, HELPER), before)
    )
    for case in cases:
        (folder / case).write_bytes(case.read_bytes())
    # Keep the normal Bun deadlines and show both runner results. A test can
    # time out after printing the measurements. Compare them independently.
    result = subprocess.run(
        ["bun", "test", *(folder / case for case in cases)],
        stdout=subprocess.PIPE,
        text=True,
        check=False,
    )
    rows = [
        json.loads(line.removeprefix("SEARCH "))
        for line in result.stdout.splitlines()
        if line.startswith("SEARCH ")
    ]
    print(
        "before" if before else "after",
        "exit",
        result.returncode,
        "searches",
        len(rows),
        flush=True,
    )
    return result.returncode, rows


def main():
    cases = sorted(Path("tests").glob("*-interleavings.test.ts"))
    if len(cases) != 4 or any(case.read_text() != read(BASE, case) for case in cases):
        raise ValueError("Expected the four original scenarios")
    with tempfile.TemporaryDirectory() as old, tempfile.TemporaryDirectory() as new:
        a, before = measure(Path(old), True, cases)
        b, after = measure(Path(new), False, cases)
    if len(before) != 16 or len(after) != 16:
        raise ValueError("Incomplete searches")
    objects = [0, 0]
    for n, (left, right) in enumerate(zip(before, after, strict=True), 1):
        old = left["stats"].pop("objects")
        new = right["stats"].pop("objects")
        objects[0] += old
        objects[1] += new
        if left != right:
            raise ValueError(f"Search {n} differs", left, right)
        print(
            "SEARCH",
            json.dumps(
                {"search": n, "objectsBefore": old, "objectsAfter": new, **left}
            ),
        )
    totals = (
        sum(r["states"] for r in after),
        sum(r["paths"] for r in after),
        sum(len(r["violations"]) for r in after),
        sum(r["stats"]["calls"] for r in after),
        sum(r["stats"]["timed"] for r in after),
    )
    print("States, paths, violations, SQL calls, timed calls", totals)
    print("Timed statement objects before and after", objects)
    if totals != (62082, 204623, 7, 1569081, 625358) or objects != [625358, 8091]:
        raise ValueError("Counts differ from the dated measurement")
    if a or b:
        raise SystemExit(f"Counts agree. Bun exited {a} before and {b} after.")


if __name__ == "__main__":
    main()
