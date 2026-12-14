import { communicationApi } from "../api/communication";

export function CommunicationReportPreview({
  taskId, reportId, conversation = false,
}: { taskId: string; reportId: string; conversation?: boolean }) {
  return (
    <iframe
      title="Предпросмотр HTML-отчёта"
      className="h-96 w-full rounded-md border bg-background focus-visible:ring-2 focus-visible:ring-ring"
      src={communicationApi.asset(taskId, reportId, conversation, "preview")}
      sandbox=""
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
      tabIndex={0}
    />
  );
}
