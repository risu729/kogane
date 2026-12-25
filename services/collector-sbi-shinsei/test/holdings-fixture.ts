// The two holdings lists as observed on 2026-11-09, with synthetic values.
type Lists = Record<string, unknown>;

const header = {
  adapterResultCode: "0",
  adapterErrorMessageId: "",
  lastCalledApi: "synthetic-api",
  lastCalledApiMessage: "",
};
const holdings = {
  sdBalance: "0",
  fcyCASABalance: "0",
  savingsDetails: [],
  debuntureDetails: [],
  loanDetails: [],
  moduleDetails: [],
};

/** `getYenProductDetails`. */
export const yenHoldings = (lists: Lists): Record<string, any> => ({
  header,
  responseParam: { ...holdings, ...lists, systemResponseTime: "synthetic", recordCount: "0" },
});

/** `getForeignCurrencyProductDetails`. */
export const foreignHoldings = (lists: Lists): Record<string, any> => ({
  header,
  responseParam: {
    accountsNewOverview: { ...holdings, ...lists },
    systemResponseTime: "synthetic",
    recordCount: "0",
  },
});

export const NO_CONTRACT = { tdDetails: [], sdDetails: [] };
