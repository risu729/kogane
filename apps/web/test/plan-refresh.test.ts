import { expect, test } from "bun:test";
import { notifyManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { refreshPlanQueries } from "../src/plan-refresh.tsx";

test("a fast stale-plan reread reaches its observer before focus is checked", async () => {
  const client = new QueryClient();
  const key = ["card-settlements", "detail", "synthetic"] as const;
  const observer = new QueryObserver(client, {
    queryKey: key,
    initialData: "proposed",
    refetchOnMount: false,
    queryFn: async () => "accepted",
  });
  // useQuery delivers store changes with notifyManager.batchCalls. The
  // answer is immediate, so the fetching count can already be zero while
  // the view still offers the original acceptance button.
  let shown = observer.getCurrentResult().data;
  const onChange = notifyManager.batchCalls(() => {
    shown = observer.getCurrentResult().data;
  });
  const unsubscribe = observer.subscribe(onChange);
  try {
    await refreshPlanQueries(client, (query) => query.queryKey[0] === key[0]);
    expect(client.isFetching()).toBe(0);
    expect(shown).toBe("accepted");
  } finally {
    unsubscribe();
    client.clear();
  }
});
