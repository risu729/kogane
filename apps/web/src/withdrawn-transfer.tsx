// The transfer a withdrawal takes back, on the confirmation: a plan carries
// counts and ids only, and a transfer taken back cannot be recorded again.
import type { ReactNode } from "react";
import { useActivity } from "./activity-api.ts";
import { useIdentityAccountList } from "./identity-api.ts";
import { Link } from "./router.tsx";
import { TransferTable, type Names } from "./transfer-table.tsx";
import { EmptyState, Notice, QueryBoundary } from "./ui.tsx";

export function WithdrawnTransfer({
  eventId,
  decided,
}: {
  eventId: string;
  /** The commit was sent: the record as read before it stays, and is not read again. */
  decided: boolean;
}): ReactNode {
  const list = useActivity("transfer", null, !decided);
  const accountList = useIdentityAccountList("", 0);
  const accounts: Names = new Map(
    (accountList.data?.rows ?? []).map((row) => [row.account, row.label]),
  );
  return (
    <div className="panel-body">
      <QueryBoundary query={list} label="取り消す振替" coverageNotice={false}>
        {(page) => {
          const events = page.items.filter((event) => event.eventId === eventId);
          return events.length === 0 ? (
            <EmptyState>
              {page.nextCursor === null
                ? "この振替は記録の一覧にありません。すでに取り消されています。"
                : "この振替は記録の一覧の最初のページにありません。一覧で内容を確認してから承認してください。"}
            </EmptyState>
          ) : (
            <div
              className="table-scroll"
              role="region"
              aria-label="取り消す振替の内容"
              tabIndex={0}
            >
              <TransferTable events={events} accounts={accounts} />
            </div>
          );
        }}
      </QueryBoundary>
      <Notice tone="warn" inline role="note">
        取り消した振替は、あとから記録し直せません。2件の明細は、結び付きのない明細に戻ります。
      </Notice>
      <p className="footnote">
        <Link to="/activity">振替・売買の記録に戻る</Link>
      </p>
    </div>
  );
}
