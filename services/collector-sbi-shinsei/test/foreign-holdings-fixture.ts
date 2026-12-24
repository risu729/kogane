/** `getForeignCurrencyProductDetails` as observed on 2026-11-09, with synthetic values. */
export function foreignHoldings(overview: Record<string, unknown>): Record<string, any> {
  return {
    header: {
      adapterResultCode: "0",
      adapterErrorMessageId: "",
      lastCalledApi: "synthetic-api",
      lastCalledApiMessage: "",
    },
    responseParam: {
      accountsNewOverview: {
        sdBalance: "0",
        fcyCASABalance: "0",
        savingsDetails: [],
        debuntureDetails: [],
        loanDetails: [],
        moduleDetails: [],
        ...overview,
      },
      recordCount: "0",
      freeTransferCount: "0",
      customerCategory: "synthetic",
      systemResponseTime: "synthetic",
      atmFee: "0",
    },
  };
}
