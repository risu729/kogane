// Only invented values in the shape the pages load. No customer number.
const TIME = "20960301090000000";

export const sumishinSbiBalance = () => ({
  schema: "sumishin-sbi-bank-balance-v1",
  params: {
    transactionDate: TIME,
    neoBankCode: "",
    sumBal: "12300",
    mainAccountData: [
      {
        pdName: "円普通",
        bal: "12300",
        crncyCode: "01",
        exRate: "-",
        excgToYen: "12300",
        unsettledAmt: "0",
        busCode: "01",
        pdType: "001",
        payableBal: "12300",
        finalTransDate: "20960210",
        acctType: "01",
      },
    ],
    // The same deposit again, which must not become a second balance.
    yenOrdinaryBalData: [{ pdName: "代表口座", bal: "12300", acctType: "01" }],
    prpsAccountData: [] as object[],
    etradeSettleAcctBalData: [] as object[],
    yenTermDepositBalData: [] as object[],
    yenStructureDepositBalData: [] as object[],
    otherOrdinaryBalData: [] as object[],
    otherTermDepositBalData: [] as object[],
    loanData: [] as object[],
  },
});

const row = (id: string, day: string, deposit: string, withdrawal: string, balance: string) => ({
  irideDetailNo: id.padStart(24, "0"),
  accountBalance: "12300",
  billTypeAbbreviated: "00",
  dpstWthdrwlDate: "209602" + day,
  sumry: "架空の取引",
  depositAmount: deposit,
  withdrawalAmount: withdrawal,
  balance,
  ediData: "",
  sumryCode: "000",
  invoiceFlg: "0",
  memoOutput: "",
});

/** February 2096, newest row first; the last two rows differ only in id and balance. */
export const sumishinSbiMonth = () => {
  const rows = [
    row("7", "10", "0", "200", "12300"),
    row("9", "03", "1500", "0", "12500"),
    row("3", "03", "1500", "0", "11000"),
  ];
  return {
    schema: "sumishin-sbi-bank-activity-v1",
    request: {
      acctBusPdCode: "0101001",
      crncyCode: "01",
      dspYearMonth: "209602",
      scStartKey: "",
    },
    params: {
      transactionDate: TIME,
      neoBankCode: "",
      nefssErrFlag: "",
      accountBalance: "12300",
      scStartKey: "",
      ttlNumOfTransDtl: String(rows.length),
      sbji020201Tr01: rows,
    },
  };
};

export const sumishinSbiEmptyMonth = () => {
  const month = sumishinSbiMonth();
  return { ...month, params: { ...month.params, ttlNumOfTransDtl: "0", sbji020201Tr01: [] } };
};
