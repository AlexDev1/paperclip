import { useQuery, useQueryClient } from "@tanstack/react-query";
import { communicationApi } from "../../api/communication";
import { useCompanyLiveEvent } from "../../context/LiveUpdatesProvider";
import { reportIsPending } from "./CommunicationReportList";

export function useTaskCommunication(taskId: string, companyId: string, conversation: boolean, enabled = true) {
  const client = useQueryClient();
  const queryKey = ["communication", "subject", taskId, conversation] as const;
  const canRead = enabled && !!taskId && !taskId.startsWith("chat:");
  const query = useQuery({
    enabled: canRead,
    queryKey,
    queryFn: () => communicationApi.task(taskId, conversation),
    staleTime: 15_000,
    refetchInterval: ({ state }) => state.data?.reports.some(reportIsPending) ? 5_000 : false,
    retry: false,
  });
  useCompanyLiveEvent((event) => {
    if (canRead && event.companyId === companyId && event.type === "activity.logged" && event.payload.issueId === taskId
        && typeof event.payload.action === "string" && event.payload.action.startsWith("communication.")) {
      void client.invalidateQueries({ queryKey });
    }
  });
  return query;
}
