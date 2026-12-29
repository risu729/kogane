import { sonyBankDocumentMetadata } from "./sony-document-metadata.ts";
import { sonyBankRealisedGains } from "./sony-realised-gains.ts";
import { vpassBenefitProgress } from "./vpass-benefit.ts";
import { vpassCreditSnapshot } from "./vpass-credit.ts";
import { sbiIncomePayments, sbiRealisedGains } from "./sbi-income-history.ts";
import type { Parser } from "../types.ts";
import { moneyForwardDetailBalances } from "./moneyforward-detail-balances.ts";
import { moneyForwardLinkStatus } from "./moneyforward-link-status.ts";
// Build identity of every parser below (design review D03): the registry is
// what a Worker reads, so the digests travel with it.
export { PARSER_CODE_DIGESTS, PARSER_DIGESTS } from "./digests.ts";
import { prestiaBankActivity } from "./prestia-bank-activity.ts";
import { prestiaBankBalances } from "./prestia-bank-html.ts";
import { prestiaBankStatement } from "./prestia-bank-statement.ts";
import { recruitPointBalances } from "./recruit-point.ts";
import { jmbMileageBalance } from "./jmb.ts";
import { jmbMileageActivity } from "./jmb-activity.ts";
import { merpayPointsBalance } from "./merpay.ts";
import { mercariSalesHistory } from "./mercari.ts";
import { mufgCardOverview, mufgCardConfirmedUsage, mufgCardUnconfirmedUsage } from "./mufg-card.ts";
import { moppyBalance } from "./moppy.ts";
import { pontaBalance } from "./ponta.ts";
import { westerPointsBalance } from "./wester.ts";
import { westerPointsHistory } from "./wester-history.ts";
import { cardUseNotice } from "./card-use-notice.ts";
import { yodobashiBalance } from "./yodobashi.ts";
import { paypayCsv } from "./paypay-csv.ts";
import { mobileSuicaSfHistory } from "./mobile-suica-sf-history.ts";
import { mizuhoAccountList, mizuhoOrdinaryHistory } from "./mizuho.ts";
import {
  moneyForwardEvidenceOnly,
  moneyForwardMonthlyTransactions,
} from "./moneyforward-parser.ts";
import {
  myJcbCreditLedger,
  myJcbCreditStatement,
  myJcbEvidenceOnly,
  myJcbPastMonthBalances,
} from "./myjcb.ts";
import { myJcbDocuments } from "./myjcb-documents.ts";
import { myJcbJPointBalance } from "./myjcb-jpoint.ts";
import { myJcbJPointHistory } from "./myjcb-jpoint-history.ts";
import { dPointBalance, dPointHistory } from "./d-point.ts";
import { smartExPointsBalance, smartExPointsHistory } from "./smart-ex.ts";
import { smartExUsageHistory } from "./smart-ex-usage.ts";
import {
  eposMonthlyUsage,
  eposPayments,
  eposPaymentHistory,
  eposPoints,
  eposPrepaidBalance,
} from "./epos.ts";
import { myJcbDebitLedger, myJcbDebitOtherStatement } from "./myjcb-debit.ts";
import { myJcbSkipPaymentSchedule } from "./myjcb-skip-payment-schedule.ts";
import {
  sonyBankGrossBalance,
  sonyBankHistoryCsv,
  sonyBankHistoryJson,
  sonyBankWalletHistory,
} from "./sony-bank.ts";
import { globalPassActivity } from "./global-pass-activity-parser.ts";
import { sbiAccountAssetsCurrent } from "./sbi-account-assets-current.ts";
import { sbiAccountAssetsHistory } from "./sbi-account-assets-history.ts";
import { sbiDomesticCashPositions } from "./sbi-domestic-cash-positions.ts";
import { sbiDomesticTradeRecords } from "./sbi-domestic-trade-records.ts";
import { sbiForeignCashBalances } from "./sbi-foreign-cash-balances.ts";
import { sbiForeignCashHistory } from "./sbi-foreign-cash-history.ts";
import { sbiForeignCashPositions } from "./sbi-foreign-cash-positions.ts";
import { sbiForeignTradeRecords } from "./sbi-foreign-trade-records.ts";
import { sbiYenDetailHistory } from "./sbi-yen-detail-history.ts";
import { sbiVcAccountMargin } from "./sbi-vc-account-margin.ts";
import { sbiVcCashBalances } from "./sbi-vc-cash-balances.ts";
import { sbiVcCashflows } from "./sbi-vc-cashflows.ts";
import { sbiVcDocuments } from "./sbi-vc-documents.ts";
import { sbiDocuments } from "./sbi-documents.ts";
import { sbiVcExecutions } from "./sbi-vc-executions.ts";
import { sbiVcMonthEndValuations } from "./sbi-vc-month-end-valuations.ts";
import { sbiVcPositionSummary } from "./sbi-vc-position-summary.ts";
import { smbcDirectBalance, smbcDirectTransactions } from "./smbc-direct.ts";
import { smbcForeignOrdinaryBalance, smbcForeignOrdinaryHistory } from "./smbc-foreign-ordinary.ts";
import { stGeorgeBalances, stGeorgeTransactions } from "./st-george.ts";
import { sbiShinseiMonthlyReport } from "./sbi-shinsei-monthly-report.ts";
import { sbiShinseiBalanceSummaryAndStage } from "./sbi-shinsei-balance-summary-and-stage.ts";
import { sbiShinseiExchangeRate } from "./sbi-shinsei-exchange-rate.ts";
import { sbiShinseiSavingsActivity } from "./sbi-shinsei-savings-activity.ts";
import { sbiShinseiTopBalancesAndActivity } from "./sbi-shinsei-top-balances-and-activity.ts";
import { sbiShinseiYenDepositAccount } from "./sbi-shinsei-yen-deposit-account.ts";
import { sumishinSbiBankActivity, sumishinSbiBankBalance } from "./sumishin-sbi-bank.ts";
import { vPointBalanceInfo, vPointHistoryPage, vPointSmfgPoint } from "./v-point.ts";
import { vPointPayNotificationEvent } from "./v-point-pay.ts";
import { vpassStatementPage } from "./vpass.ts";

export const PARSERS: readonly Parser[] = [
  sonyBankDocumentMetadata,
  sonyBankRealisedGains,
  sbiDocuments,
  prestiaBankBalances,
  prestiaBankActivity,
  prestiaBankStatement,
  globalPassActivity,
  mobileSuicaSfHistory,
  mizuhoAccountList,
  mizuhoOrdinaryHistory,
  moneyForwardMonthlyTransactions,
  moneyForwardEvidenceOnly,
  moneyForwardDetailBalances,
  moneyForwardLinkStatus,
  myJcbCreditLedger,
  myJcbCreditStatement,
  myJcbPastMonthBalances,
  myJcbEvidenceOnly,
  myJcbSkipPaymentSchedule,
  myJcbJPointBalance,
  myJcbDocuments,
  myJcbJPointHistory,
  dPointBalance,
  dPointHistory,
  smartExPointsBalance,
  smartExPointsHistory,
  smartExUsageHistory,
  eposMonthlyUsage,
  eposPayments,
  eposPaymentHistory,
  eposPoints,
  eposPrepaidBalance,
  myJcbDebitLedger,
  myJcbDebitOtherStatement,
  sonyBankGrossBalance,
  sonyBankHistoryJson,
  sonyBankHistoryCsv,
  sonyBankWalletHistory,
  sbiDomesticCashPositions,
  sbiAccountAssetsCurrent,
  sbiAccountAssetsHistory,
  sbiIncomePayments,
  sbiRealisedGains,
  sbiYenDetailHistory,
  sbiDomesticTradeRecords,
  sbiForeignTradeRecords,
  sbiForeignCashPositions,
  sbiForeignCashBalances,
  sbiForeignCashHistory,
  sbiVcCashBalances,
  sbiVcAccountMargin,
  sbiVcPositionSummary,
  sbiVcExecutions,
  sbiVcCashflows,
  sbiVcDocuments,
  sbiVcMonthEndValuations,
  smbcDirectBalance,
  smbcDirectTransactions,
  smbcForeignOrdinaryBalance,
  smbcForeignOrdinaryHistory,
  stGeorgeBalances,
  stGeorgeTransactions,
  sbiShinseiTopBalancesAndActivity,
  sbiShinseiSavingsActivity,
  sbiShinseiYenDepositAccount,
  sbiShinseiExchangeRate,
  sbiShinseiBalanceSummaryAndStage,
  sbiShinseiMonthlyReport,
  sumishinSbiBankBalance,
  sumishinSbiBankActivity,
  vPointBalanceInfo,
  vPointSmfgPoint,
  vPointHistoryPage,
  vPointPayNotificationEvent,
  vpassStatementPage,
  vpassCreditSnapshot,
  vpassBenefitProgress,
  recruitPointBalances,
  jmbMileageBalance,
  jmbMileageActivity,
  merpayPointsBalance,
  mercariSalesHistory,
  moppyBalance,
  mufgCardOverview,
  mufgCardConfirmedUsage,
  mufgCardUnconfirmedUsage,
  pontaBalance,
  westerPointsBalance,
  westerPointsHistory,
  yodobashiBalance,
  cardUseNotice,
  paypayCsv,
];
