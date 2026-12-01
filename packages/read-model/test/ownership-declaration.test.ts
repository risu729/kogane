import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  OWNERSHIP_DECLARATION_CONTEXT_SQL,
  ownershipDeclarationContextBinds,
  ownershipDeclarationBlockers,
  declarationAccountScope,
  type OwnershipDeclarationContext,
} from "../src/ownership-declaration.ts";

/** The columns the context reads, as stub tables (the migrated schema is tested in storage-d1). */
const MAPPING_TABLES = `CREATE TABLE accounts(id TEXT,role TEXT,status TEXT);
  CREATE TABLE account_mappings(id TEXT,account_id TEXT,source_account_id TEXT,revision INTEGER,method TEXT,status TEXT);
  CREATE VIEW current_account_mappings AS SELECT m.* FROM account_mappings m
   WHERE NOT EXISTS(SELECT 1 FROM account_mappings n WHERE n.source_account_id=m.source_account_id AND n.revision>m.revision);
  CREATE TABLE account_mapping_roles(account_mapping_id TEXT PRIMARY KEY,role TEXT);`;

test("self-declaration refuses all recorded ownership history and direct contrary evidence only", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE entity_relations(kind TEXT,from_ref TEXT,to_ref TEXT,status TEXT)");
  db.exec(`${MAPPING_TABLES}
  INSERT INTO accounts VALUES('card','card-statement','provider-local');
  INSERT INTO account_mappings VALUES('am-card','card','sa',1,'rule','provider-local');`);
  const refs = ["card-settlement:one", "balance:11", "parse_run:1", "account_mapping:map"];
  const binds = ownershipDeclarationContextBinds("card", "sa", refs, "liable_party");
  const context = () =>
    db.query(OWNERSHIP_DECLARATION_CONTEXT_SQL).get(...binds) as OwnershipDeclarationContext;
  const add = (kind: string, from: string, to: string, status = "accepted") =>
    db.query("INSERT INTO entity_relations VALUES(?,?,?,?)").run(kind, from, to, status);
  expect(ownershipDeclarationBlockers(context())).toEqual([]);
  db.exec("UPDATE account_mappings SET status='aggregate'");
  expect(ownershipDeclarationBlockers(context())).toEqual(["single_account_scope_unconfirmed"]);
  db.exec("UPDATE account_mappings SET status='provider-local'");
  add("liable_party", "unrelated", "party:other");
  add("same_account", "card", "unrelated");
  add("contradicts", "unrelated", "balance:99");
  expect(ownershipDeclarationBlockers(context())).toEqual([]);
  for (const role of ["liable_party", "beneficial_owner"]) {
    for (const account of ["card", "account:card"]) {
      add(role, account, "party:other", "rejected");
      expect(ownershipDeclarationBlockers(context())).toEqual(["ownership_claims_require_review"]);
    }
  }
  expect(context().ownership_claims).toBe(4);
  for (const ref of ["card", "account:card", "source_account:sa", ...refs]) {
    for (const reverse of [false, true]) {
      add("contradicts", reverse ? "unrelated" : ref, reverse ? ref : "unrelated", "rejected");
    }
  }
  expect(context().contrary_claims).toBe(14);
  expect(ownershipDeclarationBlockers(context())).toEqual([
    "ownership_claims_require_review",
    "contrary_evidence_recorded",
  ]);
});

test("the owner default (ADR 0082) admits a card root, a sole-personal declaration does not, and neither admits a placeholder", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE entity_relations(kind TEXT,from_ref TEXT,to_ref TEXT,status TEXT)");
  db.exec(`${MAPPING_TABLES}
  INSERT INTO accounts VALUES('root','card-statement-aggregate','aggregate');
  INSERT INTO account_mappings VALUES('am-root','root','sa',1,'rule','aggregate');`);
  const refs = ["card-settlement:one", "balance:11", "parse_run:1", "account_mapping:map"];
  const blockers = (
    scope: "sole-personal" | "owner-default",
    role: "liable_party" | "beneficial_owner" = "liable_party",
  ) =>
    ownershipDeclarationBlockers(
      db
        .query(OWNERSHIP_DECLARATION_CONTEXT_SQL)
        .get(
          ...ownershipDeclarationContextBinds("root", "sa", refs, role, scope),
        ) as OwnershipDeclarationContext,
    );
  expect(blockers("sole-personal")).toEqual(["single_account_scope_unconfirmed"]);
  expect(blockers("owner-default")).toEqual([]);
  // A card root is a liable party's account, never a deposit.
  expect(blockers("owner-default", "beneficial_owner")).toEqual([
    "single_account_scope_unconfirmed",
  ]);
  for (const status of ["unresolved", "candidate"]) {
    db.exec(`UPDATE account_mappings SET status='${status}'`);
    expect(blockers("owner-default")).toEqual(["single_account_scope_unconfirmed"]);
  }
  db.exec("UPDATE account_mappings SET status='aggregate'");
  db.query(
    "INSERT INTO entity_relations VALUES('liable_party','root','party:other','rejected')",
  ).run();
  expect(blockers("owner-default")).toEqual(["ownership_claims_require_review"]);
  expect(declarationAccountScope("beneficial_owner", "owner-default")).toEqual({
    roles: ["deposit"],
    statuses: ["identified", "provider-local"],
  });
});

test("the role and status are the current mapping's, not the first identity run's on the entity (#1599)", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE entity_relations(kind TEXT,from_ref TEXT,to_ref TEXT,status TEXT)");
  // The first run classified the reference as an unresolved placeholder; a
  // later policy's rule revision reclassified it as an individually scoped
  // deposit (the shape of ADR 0118's AUD account).
  db.exec(`${MAPPING_TABLES}
  INSERT INTO accounts VALUES('aud','source-account','unresolved'),('other','source-account','provider-local');
  INSERT INTO account_mappings VALUES('am-aud','aud','sa-aud',1,'rule','unresolved'),
   ('am-aud-r2','aud','sa-aud',2,'rule','provider-local');`);
  const refs = [
    "card-settlement:one",
    "transaction:12",
    "parse_run:2",
    "account_mapping:am-aud-r2",
  ];
  const blockers = (
    role: "liable_party" | "beneficial_owner" = "beneficial_owner",
    account = "aud",
  ) =>
    ownershipDeclarationBlockers(
      db
        .query(OWNERSHIP_DECLARATION_CONTEXT_SQL)
        .get(
          ...ownershipDeclarationContextBinds(account, "sa-aud", refs, role),
        ) as OwnershipDeclarationContext,
    );
  // No role recorded for the revision: the entity's placeholder role decides.
  expect(blockers()).toEqual(["single_account_scope_unconfirmed"]);
  db.exec(
    "INSERT INTO account_mapping_roles VALUES('am-aud','source-account'),('am-aud-r2','deposit')",
  );
  expect(blockers()).toEqual([]);
  // A deposit is never a card's liable-party account.
  expect(blockers("liable_party")).toEqual(["single_account_scope_unconfirmed"]);
  // The mapping's status decides, not the entity's: an unresolved current
  // revision is refused even when the entity reads individually scoped.
  db.exec("UPDATE accounts SET role='deposit', status='provider-local' WHERE id='aud'");
  db.exec("UPDATE account_mappings SET status='unresolved' WHERE id='am-aud-r2'");
  expect(blockers()).toEqual(["single_account_scope_unconfirmed"]);
  db.exec("UPDATE account_mappings SET status='provider-local' WHERE id='am-aud-r2'");
  db.exec("UPDATE accounts SET role='source-account', status='unresolved' WHERE id='aud'");
  // A later rule revision with no recorded role does not take an earlier
  // revision's: the entity's role decides until a run records its own.
  db.exec(
    "INSERT INTO account_mappings VALUES('am-aud-r3','aud','sa-aud',3,'rule','provider-local')",
  );
  expect(blockers()).toEqual(["single_account_scope_unconfirmed"]);
  db.exec("INSERT INTO account_mapping_roles VALUES('am-aud-r3','deposit')");
  // A manual revision onto the same entity keeps the newest recorded role of
  // that reference onto it, as its label and status keep its current claims.
  db.exec(
    "INSERT INTO account_mappings VALUES('am-aud-r4','aud','sa-aud',4,'manual','provider-local')",
  );
  expect(blockers()).toEqual([]);
  // A manual revision onto another entity takes that entity's role.
  db.exec(
    "INSERT INTO account_mappings VALUES('am-aud-r5','other','sa-aud',5,'manual','provider-local')",
  );
  expect(blockers("beneficial_owner", "other")).toEqual(["single_account_scope_unconfirmed"]);
  db.exec("UPDATE accounts SET role='deposit' WHERE id='other'");
  expect(blockers("beneficial_owner", "other")).toEqual([]);
});
