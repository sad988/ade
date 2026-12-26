import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { adeEventsSub, getQueueRpc, type QueueState } from "../../shared/contracts";

/** The live queue; null until it is known. */
export function useQueueState(hostId: string): QueueState | null {
  const queryClient = useQueryClient();
  const getQueue = useRpc(getQueueRpc);
  const query = useQuery({ queryKey: ["ade", "queue", hostId], queryFn: () => getQueue({}) });
  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "queue_updated") {
      queryClient.setQueryData<{ queue: QueueState }>(["ade", "queue", hostId], { queue: event.queue });
    }
  });
  return query.data?.queue ?? null;
}
