import { expect, test } from "bun:test";
import { coreDatabase } from "./sqlite.ts";

test("the Layer A stub accepts the registry columns a new source migration supplies", () => {
  const db = coreDatabase("9999");
  try {
    db.exec(`INSERT INTO sources (id, provider, display_name)
      VALUES ('synthetic-new', 'Synthetic provider', 'Synthetic display')`);
    expect(db.query("SELECT id, provider, display_name FROM sources").all()).toEqual([
      { id: "synthetic-new", provider: "Synthetic provider", display_name: "Synthetic display" },
    ]);
  } finally {
    db.close();
  }
});
