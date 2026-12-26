/** The two login bindings, answered by a synthetic vault that knows one token. */
export const LOGIN_BINDINGS = {
  LOGIN: {
    login: async (token: string) =>
      token === "synthetic-token"
        ? {
            status: "ok",
            logins: [{ username: "private-user", password: "private-password", fields: {} }],
          }
        : { status: "refused" },
  },
  IDENTITY: { getToken: async () => "synthetic-token" },
};
