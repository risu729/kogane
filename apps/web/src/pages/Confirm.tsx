// The correction confirmation screen (addendum 11 §5, A09).
//
// Five things this screen must not do: recompute the difference in the
// browser, show a caller's own claim about impact, offer an action the server
// has not advertised, reuse an approval after the targets moved, or report a
// change as finished when it is only accepted. The counts, the staleness and
// the receipt state all come from the server.
import { displayLabel, ownEntry } from "../labels.ts";
import { useCallback, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFeatures } from "../api.ts";
import { useCardOwnership } from "../card-ownership-api.ts";
import { CardOwnershipDetails, OWNERSHIP_ROLES, ownerLabel } from "../card-ownership-display.tsx";
import {
  PURCHASE_LINK_INVALIDATION,
  plannedProposalId,
  plannedPurchaseEventIds,
  purchaseLinkAction,
  purchaseLinkPins,
  purchaseLinkPinsMatch,
  useCardPurchaseReads,
  type CardPurchaseCandidate,
  type PurchaseLinkPin,
} from "../card-purchases-api.ts";
import {
  CANDIDATE_ACTION_LABELS,
  CandidateCodes,
  candidateEffect,
  CandidateOrigin,
  CandidateSides,
  CandidateStatusBadge,
} from "../purchase-display.tsx";
import { useCardSettlement } from "../reconciliation-api.ts";
import { CardSettlementDetails } from "../reconciliation-display.tsx";
import { BusyButton } from "../busy-button.tsx";
import { Link } from "../router.tsx";
import { Badge, EmptyState, Kv, KvRow, Notice, Nullable, Panel, QueryBoundary } from "../ui.tsx";
import { WithdrawnTransfer } from "../withdrawn-transfer.tsx";
import {
  COMMAND_KIND_LABELS,
  CommandError,
  IDENTITY_RELEASE_KIND,
  INVALIDATION_LABELS,
  postCommand,
  RELEASE_PLAN_NOTE,
  RELEASE_PUBLISHED_NOTE,
  type ApprovalView,
  type ReceiptView,
  type SimulationReportView,
} from "../command-api.ts";

/** What a plan names a recorded event by. */
const EVENT_SUBJECT = "economic-event:";

const RECEIPT_STATE: Record<string, { tone: "ok" | "warn" | "bad"; label: string; note: string }> =
  {
    accepted: {
      tone: "warn",
      label: "受理",
      note: "判断は保存されました。読み取りモデルへの反映はまだ完了していません。",
    },
    published: {
      tone: "ok",
      label: "反映済み",
      note: "判断が保存され、対象の読み取りモデルへの反映も完了しました。",
    },
    failed: {
      tone: "bad",
      label: "失敗",
      note: "この操作は完了していません。記録を確認してください。",
    },
  };

const PIN_LABELS: Record<PurchaseLinkPin["role"], string> = {
  proposal: "候補の判断の版",
  relation: "未確定・確定の関係の記録数",
  pending: "未確定の明細の利用の版",
  posted: "確定の明細の利用の版",
};

/** Each subject the plan pinned, against what the candidate on screen says it is at. */
function PurchaseLinkPins({
  candidate,
  expected,
}: {
  candidate: CardPurchaseCandidate;
  expected: Record<string, number>;
}): ReactNode {
  return (
    <Kv>
      {purchaseLinkPins(candidate).map((pin) => {
        const planned = Object.hasOwn(expected, pin.subjectRef)
          ? (expected[pin.subjectRef] ?? null)
          : null;
        const matches = planned === pin.shown;
        return (
          <KvRow key={pin.subjectRef} label={PIN_LABELS[pin.role]}>
            計画時 <Nullable value={planned} placeholder="固定なし" /> · 表示中の候補 {pin.shown}{" "}
            <Badge tone={matches ? "ok" : "bad"}>{matches ? "一致" : "不一致"}</Badge>
            <br />
            <code className="wrap-any">{pin.subjectRef}</code>
          </KvRow>
        );
      })}
    </Kv>
  );
}

/**
 * Whether a commit's failure is the server's answer that it wrote nothing: a
 * closed refusal (a client error other than a timeout), or `commit_failed`,
 * whose batch rolled back whole. Any other failure (no answer, a timeout, a
 * server fault, an answer that could not be read) can follow a commit that
 * landed; sending the same operation id again answers with its receipt
 * (addendum 10 §6), so the plan is not read again in the meantime.
 */
function commitRefused(error: unknown): boolean {
  return (
    error instanceof CommandError &&
    ((error.status >= 400 && error.status < 500 && error.status !== 408) ||
      error.code === "commit_failed")
  );
}

function targetLabel(value: string | null, release = false): ReactNode {
  return value === null ? (
    <Nullable
      value={null}
      placeholder={release ? "未定（次の識別で自動方針が決定）" : "未定（方針が決定）"}
    />
  ) : (
    <code>{value}</code>
  );
}

export function ConfirmPage({ planId }: { planId: string }): ReactNode {
  const features = useFeatures();
  const client = useQueryClient();
  const [approval, setApproval] = useState<ApprovalView | null>(null);
  const [receipt, setReceipt] = useState<ReceiptView | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  // One operation id per approval: a resend of the same confirmation is the
  // same operation, so a lost response never commits twice (addendum 10 §6).
  const [operationId, setOperationId] = useState<string | null>(null);
  // Set from the moment a commit is sent until the server refuses it: a
  // re-read the server answers after the commit landed would be the stale
  // answer below.
  const [commitSent, setCommitSent] = useState(false);

  // A committed plan is not simulated again: its own commit moved the
  // revisions it pinned, so the server would answer it stale, or refuse it
  // (a card settlement no longer proposed), and either answer would read as a
  // refused approval. The screen keeps the plan it confirmed, labelled as read
  // before the commit; the receipt below says what the commit did.
  const report = useQuery({
    queryKey: ["command", "simulate", planId],
    enabled: receipt === null && !commitSent,
    queryFn: ({ signal }) =>
      postCommand<{ report: SimulationReportView }>("simulate", { planId }, signal).then(
        (value) => value.report,
      ),
    retry: false,
  });

  const requiresSettlement = report.data?.simulation.kind.startsWith("card-settlement.") === true;
  const settlementTarget = report.data?.simulation.targets.find((target) =>
    target.subjectRef.startsWith("card-settlement:"),
  );
  const settlementProposalId =
    requiresSettlement && settlementTarget
      ? settlementTarget.subjectRef.slice("card-settlement:".length)
      : null;
  const settlement = useCardSettlement(settlementProposalId);
  const ownershipTarget = report.data?.simulation.targets.find((target) =>
    /^relation:(liable_party|beneficial_owner)\|account:/u.test(target.subjectRef),
  );
  const ownershipMatch = ownershipTarget
    ? /^relation:(liable_party|beneficial_owner)\|account:([^|]+)\|(party:[^|]+)$/u.exec(
        ownershipTarget.subjectRef,
      )
    : null;
  // Only an ownership review (a relation decision on a candidate) carries the
  // review's checks. A debit-account record that applies the owner default
  // invalidates the same read but names no candidate, and its pins are judged
  // by the server alone (ADR 0139, amendment 2026-12-12).
  const requiresOwnership =
    (report.data?.simulation.kind === "relation.accept" ||
      report.data?.simulation.kind === "relation.reject") &&
    report.data.simulation.invalidations.includes("review:card-ownership");
  const ownershipProposalId =
    requiresOwnership && settlementTarget
      ? settlementTarget.subjectRef.slice("card-settlement:".length)
      : null;
  const ownership = useCardOwnership(ownershipProposalId);
  const ownershipSide = ownership.data?.sides.find(
    (side) => side.role === ownershipMatch?.[1] && side.accountId === ownershipMatch?.[2],
  );
  const ownershipDeclaration = report.data?.simulation.ownershipDeclaration;
  const ownershipReady =
    !requiresOwnership ||
    (features.cardOwnershipReview &&
      ownership.data !== undefined &&
      ownershipSide !== undefined &&
      ownershipSide.blockers.length === 0 &&
      (!ownershipDeclaration ||
        (ownershipDeclaration.role === ownershipSide.role &&
          (ownershipDeclaration.scope === "owner-default"
            ? ownershipSide.ownerDefaultBlockers
            : ownershipSide.selfDeclarationBlockers
          ).length === 0)) &&
      ownershipMatch !== null &&
      ownership.data.revision ===
        report.data?.expectedRevisions[`card-settlement:${ownershipProposalId}`] &&
      ownershipSide.mappingRevision ===
        report.data?.expectedRevisions[`account_mapping:${ownershipSide.sourceAccountId}`] &&
      ownershipSide.ownershipRevision ===
        report.data?.expectedRevisions[
          `ownership:${ownershipSide.role}|${ownershipSide.accountId}`
        ]);

  const settlementRevisionMatches =
    !requiresSettlement ||
    (settlement.data != null &&
      settlementTarget !== undefined &&
      settlement.data.revision === report.data?.expectedRevisions[settlementTarget.subjectRef]);
  const settlementActionAllowed =
    !requiresSettlement ||
    (settlement.data != null &&
      (report.data?.simulation.kind === "card-settlement.accept"
        ? settlement.data.status === "proposed" && settlement.data.acceptanceBlockers.length === 0
        : report.data?.simulation.kind === "card-settlement.reject"
          ? settlement.data.status === "proposed"
          : report.data?.simulation.kind === "card-settlement.withdraw" &&
            settlement.data.status === "accepted"));
  const settlementReady =
    (!requiresSettlement || features.cardSettlementReconciliation) &&
    settlementRevisionMatches &&
    settlementActionAllowed;

  // Taking a recorded transfer back cannot be undone: the screen names it.
  const withdrawnTransferId =
    report.data?.simulation.kind === "economic-event.withdraw"
      ? (report.data.simulation.targets
          .find((target) => target.subjectRef.startsWith(EVENT_SUBJECT))
          ?.subjectRef.slice(EVENT_SUBJECT.length) ?? null)
      : null;

  // A pending-to-posted review (relation.accept / relation.reject carrying
  // the proposal marker): the candidate is read back from the purchases the
  // plan pinned (whichever lists it), and approval waits until every pin is
  // what it shows.
  const requiresPurchaseLink =
    report.data?.simulation.invalidations.includes(PURCHASE_LINK_INVALIDATION) === true;
  const plannedSubjects = report.data
    ? [
        ...Object.keys(report.data.expectedRevisions),
        ...report.data.simulation.targets.map((target) => target.subjectRef),
      ]
    : [];
  const linkProposalId = requiresPurchaseLink ? plannedProposalId(plannedSubjects) : null;
  const linkEventIds = requiresPurchaseLink
    ? plannedPurchaseEventIds(plannedSubjects, report.data?.expectedRevisions ?? {})
    : [];
  const purchaseReads = useCardPurchaseReads(linkEventIds);
  const listed = (read: (typeof purchaseReads)[number]) =>
    read.data?.items[0]?.candidates.find((candidate) => candidate.proposalId === linkProposalId);
  const linkRead = purchaseReads.find((read) => listed(read) !== undefined);
  const linkCandidate = linkProposalId === null || !linkRead ? undefined : listed(linkRead);
  // The read the panel reports on: the one listing the candidate, else one
  // still loading or failed, and "not found" only once every read is done.
  const purchase =
    linkRead ??
    purchaseReads.find((read) => read.data === undefined && !read.isError) ??
    purchaseReads.find((read) => read.isError) ??
    purchaseReads[0];
  const linkEventId =
    linkRead === undefined
      ? (linkEventIds[0] ?? null)
      : (linkEventIds[purchaseReads.indexOf(linkRead)] ?? null);
  // The action is the server's (the proposal target's next status in the
  // simulation), never inferred here from the candidate's statuses.
  const linkAction =
    report.data && linkProposalId !== null
      ? purchaseLinkAction(
          report.data.simulation.kind,
          report.data.simulation.targets,
          linkProposalId,
        )
      : null;
  const linkPinsMatch =
    report.data !== undefined &&
    linkCandidate !== undefined &&
    purchaseLinkPinsMatch(report.data.expectedRevisions, linkCandidate);
  const linkActionAllowed =
    linkCandidate !== undefined &&
    linkAction !== null &&
    linkCandidate.actions.includes(linkAction);
  const purchaseLinkReady =
    !requiresPurchaseLink ||
    (features.cardPurchaseRecognition && linkPinsMatch && linkActionAllowed);

  const approveMutation = useMutation({
    mutationFn: async (digest: string) => {
      const value = await postCommand<{ approval: ApprovalView }>(
        "approve",
        { planId, planDigest: digest },
        new AbortController().signal,
      );
      return value.approval;
    },
    onSuccess: (value) => {
      setApproval(value);
      setOperationId(`op-${value.approvalId.slice(3, 35)}`);
    },
  });

  const commitMutation = useMutation({
    mutationFn: async (input: { approvalId: string; operationId: string }) => {
      const value = await postCommand<{ receipt: ReceiptView }>(
        "commit",
        { planId, approvalId: input.approvalId, operationId: input.operationId },
        new AbortController().signal,
      );
      return value.receipt;
    },
    onMutate: () => {
      setCommitSent(true);
      // A re-read already in flight (a refocused window) could be answered
      // after the commit lands, and would show that stale answer.
      void client.cancelQueries({ queryKey: ["command", "simulate", planId] });
    },
    // A refused commit changed nothing; the plan is read again as before. A
    // commit whose answer was lost may have landed: the plan stays as read,
    // and the same confirmation can be sent again.
    onError: (error) => {
      if (commitRefused(error)) setCommitSent(false);
    },
    onSuccess: (value) => {
      setReceipt(value);
      // Read the item the plan reviewed again, so its panel shows it after
      // the decision rather than the answer read before it.
      for (const queryKey of [
        ["card-settlements"],
        ["card-ownership"],
        ["card-purchases"],
        ["activity"],
      ])
        void client.invalidateQueries({ queryKey });
    },
  });

  // One re-check at a time: the button ignores a press while one is
  // outstanding, so a slower earlier answer can never replace a newer receipt
  // on screen.
  const [checkingReceipt, setCheckingReceipt] = useState(false);
  const refreshReceipt = useCallback(() => {
    if (operationId === null) return;
    setReceiptError(null);
    setCheckingReceipt(true);
    void postCommand<{ receipt: ReceiptView }>(
      "operation",
      { operationId },
      new AbortController().signal,
    )
      .then((value) => setReceipt(value.receipt))
      .catch((error: unknown) =>
        // A refusal is named by its fixed message (receipt_not_found, ...);
        // either way the accepted decision is never sent again from here.
        setReceiptError(
          `${
            error instanceof CommandError ? error.message : "反映状況を確認できませんでした。"
          }受理済みの判断を再送せず、状況確認をやり直してください。`,
        ),
      )
      .finally(() => setCheckingReceipt(false));
  }, [operationId]);

  // A committed plan's own decision moves the revisions it pinned, so the
  // reviewed item, read again after the commit, no longer matches the plan's
  // pins or offers its action. The checks below guard approval and commit;
  // once the receipt is on screen they are done, and their warnings would
  // misstate the commit as refused. Every receipt is written in the batch
  // that writes its decision, so the warnings drop for any receipt; only an
  // accepted or published one reads as committed, and any other status
  // (`failed`) says so and points to the receipt panel.
  const decided = receipt !== null;
  const committed = receipt?.status === "accepted" || receipt?.status === "published";
  // A commit sent and not refused may have landed, so its decision may be what
  // the reviewed item, read again (a refocused window, a reconnect), now
  // shows. Its warnings would misstate that decision as a change since
  // planning, and its checks would block the resend of the same operation id,
  // which answers with the receipt if it landed and is checked against every
  // pinned revision again by the server if it did not (addendum 10 §6).
  const checksDone = decided || commitSent;
  const stale = report.data?.stale === true;
  const canAct =
    report.data !== undefined &&
    features.known &&
    features.commands &&
    !stale &&
    (commitSent || (settlementReady && ownershipReady && purchaseLinkReady));

  return (
    <>
      <div className="page-head">
        <h1>変更の確認</h1>
        <p className="lede">
          サーバーが試算した対象と差分を確認し、承認してから確定します。確定するまで判断は保存されません。
        </p>
      </div>
      <QueryBoundary query={report} label="確認内容">
        {(data) => (
          <>
            <Panel
              id="plan-summary"
              title={displayLabel(COMMAND_KIND_LABELS, data.simulation.kind)}
              note={
                features.known && !features.commands
                  ? "この接続先は確認操作を提供していません。内容の表示のみ行えます。"
                  : undefined
              }
            >
              {committed ? (
                <Notice role="status">
                  この計画は確定しました。この画面の計画の内容は確定前に読んだものです。確定の結果は下の操作の記録で確認してください。
                </Notice>
              ) : decided ? (
                <Notice tone="bad" role="status">
                  この計画の判断は保存されましたが、操作は失敗として記録されています。この画面の計画の内容は確定前に読んだものです。下の操作の記録を確認してください。
                </Notice>
              ) : data.stale ? (
                <Notice tone="bad" role="alert">
                  この計画が読み取った版から対象が変わりました。古い承認は適用されません。再試算した計画で
                  確認し直してください。
                </Notice>
              ) : null}
              <div className="panel-body">
                <Kv>
                  <KvRow label="計画ID">
                    <code>{data.planId}</code>
                  </KvRow>
                  <KvRow label="状態">
                    {committed ? (
                      <Badge tone="ok">確定済み</Badge>
                    ) : decided ? (
                      <Badge tone="bad">操作の記録を確認してください</Badge>
                    ) : data.stale ? (
                      <Badge tone="bad">対象が変更されています</Badge>
                    ) : (
                      <Badge tone="ok">確認した内容のまま</Badge>
                    )}
                  </KvRow>
                  {data.stale && !decided ? (
                    <KvRow label="再試算後の計画ID">
                      <code>{data.resimulatedPlanId}</code>
                    </KvRow>
                  ) : null}
                </Kv>
              </div>
            </Panel>

            {requiresOwnership ? (
              <Panel id="ownership-review" title="口座の保有者の判断">
                <div className="panel-body">
                  {!features.cardOwnershipReview ? (
                    <Notice tone="bad" inline role="alert">
                      保有者の根拠を取得できない接続先のため、承認・確定できません。
                    </Notice>
                  ) : (
                    <QueryBoundary query={ownership} label="保有者の根拠">
                      {() =>
                        ownershipSide && ownershipMatch ? (
                          <>
                            <p>
                              <strong>{OWNERSHIP_ROLES[ownershipSide.role]}</strong>:{" "}
                              {ownerLabel(ownershipMatch[3]!)} の関係を
                              {data.simulation.kind === "relation.reject" ? "却下" : "採用"}します。
                            </p>
                            <CardOwnershipDetails side={ownershipSide} />
                            {ownershipDeclaration?.scope === "owner-default" ? (
                              <Notice tone="warn" inline role="note">
                                根拠は所有者の既定（保有者の記録がない口座は本人のものとみなす、2026-11-07
                                の決定）、適用日は {ownershipDeclaration.declaredOn} です。
                                銀行・カード会社が名義や法的本人性を確認した証明ではありません。
                              </Notice>
                            ) : ownershipDeclaration ? (
                              <Notice tone="warn" inline role="note">
                                根拠は本人申告（名義未確認）、申告日は{" "}
                                {ownershipDeclaration.declaredOn} です。
                                入力した識別名が本人であるという申告を記録します。銀行・カード会社が名義や法的本人性を確認した証明ではありません。
                              </Notice>
                            ) : null}
                            <p>
                              選択した原本・解析版・口座の対応に結び付けて、期間を限定しない関係を記録します。
                              {ownershipDeclaration?.scope === "owner-default"
                                ? "適用日は過去の保有期間の証明ではありません。"
                                : "申告日は過去の保有期間の証明ではなく、識別名だけで保有者を証明するものでもありません。"}
                            </p>
                          </>
                        ) : (
                          <Notice tone="bad" inline role="alert">
                            計画した口座と根拠の詳細を取得できません。
                          </Notice>
                        )
                      }
                    </QueryBoundary>
                  )}
                  {!checksDone && !ownershipReady && ownership.isSuccess ? (
                    <Notice tone="bad" inline role="alert">
                      口座または保有者の記録が計画作成後に変わっています。新しい計画で確認し直してください。
                    </Notice>
                  ) : null}
                  <p className="footnote">
                    保有者の判断を保存してもカード決済は採用されません。次の定期処理で新しい照合候補が作成された後、請求と銀行引落を別に確認してください。
                  </p>
                  {ownershipProposalId ? (
                    <p className="footnote">
                      <Link to={`/reconciliation/${ownershipProposalId}/ownership`}>
                        口座の保有者の確認に戻る
                      </Link>
                    </p>
                  ) : null}
                </div>
              </Panel>
            ) : null}
            {requiresSettlement ? (
              <Panel id="settlement-review" title="請求・銀行原本と金額の確認">
                <div className="panel-body">
                  {!features.cardSettlementReconciliation ? (
                    <Notice tone="bad" inline role="alert">
                      照合の詳細を取得できない接続先のため、承認・確定できません。
                    </Notice>
                  ) : (
                    <QueryBoundary
                      query={settlement}
                      label="照合の根拠"
                      isEmpty={(review) => review === null}
                      empty="対象の照合候補が見つかりません。"
                    >
                      {(review) =>
                        review === null ? null : <CardSettlementDetails review={review} />
                      }
                    </QueryBoundary>
                  )}
                  {!checksDone && !settlementRevisionMatches && settlement.isSuccess ? (
                    <Notice tone="bad" inline role="alert">
                      候補の判断が計画作成後に更新されています。新しい計画で確認し直してください。
                    </Notice>
                  ) : null}
                  {!checksDone && !settlementActionAllowed && settlement.isSuccess ? (
                    <Notice tone="bad" inline role="alert">
                      この候補では計画した操作を実行できません。条件と根拠を一覧で確認し直してください。
                    </Notice>
                  ) : null}
                  {data.simulation.kind === "card-settlement.withdraw" ? (
                    <Notice tone="warn" inline>
                      解除するのは請求と引落の対応付けです。銀行の出金原本は残り、現金が返却されたことにはなりません。
                    </Notice>
                  ) : null}
                  <p className="footnote">
                    <Link
                      to={
                        settlementProposalId === null
                          ? "/reconciliation"
                          : `/reconciliation/${settlementProposalId}`
                      }
                    >
                      照合候補に戻る
                    </Link>
                  </p>
                </div>
              </Panel>
            ) : null}

            {requiresPurchaseLink ? (
              <Panel id="purchase-link-review" title="未確定と確定の明細の対応">
                <div className="panel-body settlement-details">
                  {!features.cardPurchaseRecognition ? (
                    <Notice tone="bad" inline role="alert">
                      カード利用の説明を取得できない接続先のため、承認・確定できません。
                    </Notice>
                  ) : purchase === undefined || linkProposalId === null ? (
                    <Notice tone="bad" inline role="alert">
                      計画した候補と利用の記録を特定できないため、承認・確定できません。カード利用の画面から計画し直してください。
                    </Notice>
                  ) : (
                    <QueryBoundary
                      query={purchase}
                      label="候補と利用の記録"
                      isEmpty={() => linkCandidate === undefined}
                      empty="計画した候補が、対象の利用に見つかりません。承認・確定できません。"
                    >
                      {() =>
                        linkCandidate === undefined ? null : (
                          <>
                            {linkAction === null ? null : (
                              <p>
                                <strong>{CANDIDATE_ACTION_LABELS[linkAction]}</strong>:{" "}
                                {candidateEffect(linkCandidate, linkAction)}
                              </p>
                            )}
                            <Kv>
                              <KvRow label="候補の状態">
                                <CandidateStatusBadge candidate={linkCandidate} />{" "}
                                <CandidateOrigin candidate={linkCandidate} />
                              </KvRow>
                              <KvRow label="再確認が必要になる表示">
                                <code>{PURCHASE_LINK_INVALIDATION}</code>
                                （カード利用の対応候補と説明）
                              </KvRow>
                            </Kv>
                            <h3>計画が固定した版</h3>
                            <PurchaseLinkPins
                              candidate={linkCandidate}
                              expected={data.expectedRevisions}
                            />
                            <CandidateSides candidate={linkCandidate} />
                            <CandidateCodes candidate={linkCandidate} />
                          </>
                        )
                      }
                    </QueryBoundary>
                  )}
                  {!checksDone && linkCandidate !== undefined && !linkPinsMatch ? (
                    <Notice tone="bad" inline role="alert">
                      候補の判断または利用の記録が計画作成後に変わっています。新しい計画で確認し直してください。
                    </Notice>
                  ) : null}
                  {!checksDone && linkCandidate !== undefined && !linkActionAllowed ? (
                    <Notice tone="bad" inline role="alert">
                      この候補では計画した操作を実行できません。カード利用の画面で条件と根拠を確認し直してください。
                    </Notice>
                  ) : null}
                  <p className="footnote">
                    金額や日付が近いだけでは統合しません。2件の明細を1件の利用として扱うのは、承認・確定した判断だけです。
                  </p>
                  {linkEventId === null ? null : (
                    <p className="footnote">
                      <Link to={`/purchases/${linkEventId}`}>カード利用の説明に戻る</Link>
                    </p>
                  )}
                </div>
              </Panel>
            ) : null}

            {withdrawnTransferId === null ? null : (
              <Panel id="withdrawn-transfer" title="取り消す振替">
                <WithdrawnTransfer eventId={withdrawnTransferId} decided={checksDone} />
              </Panel>
            )}

            <Panel id="plan-targets" title="対象" count={data.simulation.targets.length}>
              {data.simulation.targets.length === 0 ? (
                <div className="panel-body">
                  <EmptyState>対象がありません。</EmptyState>
                </div>
              ) : (
                <div className="table-scroll" role="region" aria-label="変更の対象" tabIndex={0}>
                  <table className="settlement-targets">
                    <caption>
                      {checksDone
                        ? "対象ごとの版と対応先。版は計画時と、確定前に読んだサーバーの値です。"
                        : "対象ごとの版と対応先。版は計画時とサーバーの現在の値です。"}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">対象</th>
                        <th scope="col">計画時の版</th>
                        <th scope="col">現在の版</th>
                        <th scope="col">現在の対応先</th>
                        <th scope="col">変更後の対応先</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.simulation.targets.map((row) => (
                        <tr key={row.subjectRef}>
                          <th scope="row">
                            <code>{row.subjectRef}</code>
                          </th>
                          <td>{data.expectedRevisions[row.subjectRef] ?? row.currentRevision}</td>
                          <td>
                            <Nullable
                              value={data.currentRevisions[row.subjectRef]}
                              placeholder="現在の版の報告なし"
                            />
                          </td>
                          <td>{targetLabel(row.currentTargetRef)}</td>
                          <td>
                            {targetLabel(
                              row.proposedTargetRef,
                              data.simulation.kind === IDENTITY_RELEASE_KIND,
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>

            <Panel
              id="plan-diff"
              title="サーバーが計算した差分"
              note={
                requiresSettlement
                  ? "変更計画には件数と対象の識別子を記録します。照合の金額は上の原本・決済情報で確認します。"
                  : requiresPurchaseLink
                    ? "変更計画には件数と対象の識別子を記録します。明細の金額は上の取得元の表示で確認します。"
                    : withdrawnTransferId !== null
                      ? "変更計画には件数と対象の識別子を記録します。振替の金額は上の「取り消す振替」で確認します。"
                      : "件数と対象の識別子のみです。金額はこの画面では扱いません。"
              }
            >
              <div className="panel-body">
                <Kv>
                  {/* A release changes no mapping and reprocesses nothing: the
                      counts say which records the released mapping covers. */}
                  {data.simulation.kind === IDENTITY_RELEASE_KIND ? (
                    <>
                      <KvRow label="解除する対応付けの明細">
                        {data.simulation.before.attributedObservations}{" "}
                        件（この確定では対応付けは変わりません）
                      </KvRow>
                      <KvRow label="関係の件数">
                        {data.simulation.before.relations} 件 → {data.simulation.after.relations} 件
                      </KvRow>
                      <KvRow label="対象の参照を含む解析実行">
                        {data.simulation.affectedParseRuns} 件（この確定では再処理しません）
                      </KvRow>
                    </>
                  ) : (
                    <>
                      <KvRow label="対応付けが変わる明細">
                        {data.simulation.before.attributedObservations} 件 →{" "}
                        {data.simulation.after.attributedObservations} 件
                      </KvRow>
                      <KvRow label="関係の件数">
                        {data.simulation.before.relations} 件 → {data.simulation.after.relations} 件
                      </KvRow>
                      <KvRow label="再処理対象の解析実行">
                        {data.simulation.affectedParseRuns} 件
                      </KvRow>
                    </>
                  )}
                  <KvRow label="影響する取得元">
                    {data.simulation.affectedScopes.length === 0 ? (
                      <Nullable value={null} placeholder="なし" />
                    ) : (
                      data.simulation.affectedScopes.join("、")
                    )}
                  </KvRow>
                  <KvRow label="無効化される読み取りモデル">
                    {[
                      ...new Set(
                        data.simulation.invalidations.map((code) =>
                          displayLabel(INVALIDATION_LABELS, code),
                        ),
                      ),
                    ].join("、")}
                  </KvRow>
                  <KvRow label="反映先">{data.simulation.outboxTargets.join("、")}</KvRow>
                </Kv>
                {data.simulation.kind === IDENTITY_RELEASE_KIND ? (
                  <Notice inline role="note">
                    {RELEASE_PLAN_NOTE}
                  </Notice>
                ) : null}
              </div>
            </Panel>

            <Panel
              id="plan-actions"
              title="承認と確定"
              note={
                !features.known
                  ? "接続先の機能を確認しています…"
                  : !features.commands
                    ? "この接続先では確認操作が有効ではないため、承認・確定は行えません。"
                    : undefined
              }
            >
              <div className="panel-body">
                <div className="button-row">
                  {/* In flight, each waits (`BusyButton`): a refusal leaves the
                      focus on it. Once approved, 承認する cannot be pressed again,
                      nor 確定する once a receipt is shown: those are disabled. */}
                  <BusyButton
                    busy={approveMutation.isPending}
                    disabled={!canAct || approval !== null}
                    onClick={() => approveMutation.mutate(data.planDigest)}
                  >
                    {approveMutation.isPending
                      ? "承認中…"
                      : approval === null
                        ? "承認する"
                        : "承認済み"}
                  </BusyButton>
                  <BusyButton
                    busy={commitMutation.isPending}
                    disabled={
                      !canAct || approval === null || operationId === null || receipt !== null
                    }
                    onClick={() =>
                      approval !== null && operationId !== null
                        ? commitMutation.mutate({ approvalId: approval.approvalId, operationId })
                        : undefined
                    }
                  >
                    {commitMutation.isPending ? "確定中…" : "確定する"}
                  </BusyButton>
                </div>
                {approveMutation.isError ? (
                  <Notice tone="bad" inline role="alert">
                    {approveMutation.error instanceof CommandError
                      ? approveMutation.error.message
                      : "承認できませんでした。"}
                  </Notice>
                ) : null}
                {commitMutation.isError ? (
                  <Notice tone="bad" inline role="alert">
                    {!commitRefused(commitMutation.error)
                      ? // No refusal came back, so the commit may have landed
                        // and the item checks above stay silent: say so, and
                        // that the resend is the same operation (addendum 10 §6).
                        "確定の応答を受け取れなかったため、判断が保存されたかどうか分かりません。時間をおいて再試行してください。「確定する」は同じ操作IDで送るため二重には保存されず、保存済みならその操作の記録を表示します。"
                      : commitMutation.error instanceof CommandError
                        ? commitMutation.error.message
                        : "確定できませんでした。"}
                  </Notice>
                ) : null}
                <p className="footnote">
                  承認は試算した内容への同意、確定はその適用です。対象が変わると承認は無効になります。
                </p>
              </div>
            </Panel>

            {receipt === null ? null : (
              <Panel id="plan-receipt" title="操作の記録">
                <Notice
                  tone={
                    ownEntry(RECEIPT_STATE, receipt.status)?.tone === "bad"
                      ? "bad"
                      : ownEntry(RECEIPT_STATE, receipt.status)?.tone === "warn"
                        ? "warn"
                        : undefined
                  }
                  role="status"
                >
                  {receipt.status === "published" && data.simulation.kind === IDENTITY_RELEASE_KIND
                    ? RELEASE_PUBLISHED_NOTE
                    : (ownEntry(RECEIPT_STATE, receipt.status)?.note ?? "")}
                </Notice>
                <div className="panel-body">
                  <Kv>
                    <KvRow label="操作ID">
                      <code>{receipt.operationId}</code>
                    </KvRow>
                    <KvRow label="状態">
                      <Badge tone={ownEntry(RECEIPT_STATE, receipt.status)?.tone ?? "neutral"}>
                        {ownEntry(RECEIPT_STATE, receipt.status)?.label ?? receipt.status}
                      </Badge>
                    </KvRow>
                    <KvRow label="受理">{receipt.acceptedAt}</KvRow>
                    <KvRow label="反映完了">
                      <Nullable value={receipt.publishedAt} placeholder="未完了" />
                    </KvRow>
                    <KvRow label="判断の記録">
                      <code>{receipt.decisionRevisionId}</code>
                    </KvRow>
                  </Kv>
                  {receiptError ? (
                    <Notice tone="bad" inline role="alert">
                      {receiptError}
                    </Notice>
                  ) : null}
                  {receipt.status === "accepted" ? (
                    <div className="button-row">
                      <BusyButton busy={checkingReceipt} onClick={refreshReceipt}>
                        {checkingReceipt ? "反映状況を確認中…" : "反映状況を再確認"}
                      </BusyButton>
                    </div>
                  ) : null}
                </div>
              </Panel>
            )}
          </>
        )}
      </QueryBoundary>
    </>
  );
}
