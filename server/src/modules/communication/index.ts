import type { Db } from "@paperclipai/db";
import { persistActivity } from "../../services/activity-log.js";
import { createPostgresCommunicationStore } from "./adapters/postgres.js";
import { createCommunicationRevisionCommands } from "./application/revisions.js";

export { CommunicationFailure, type CommunicationActor, type PolicyScope } from "./domain/revisions.js";

export function createCommunication(db: Db) {
  return createCommunicationRevisionCommands(createPostgresCommunicationStore(db, async (tx, activity) => {
    await persistActivity(tx as unknown as Db, activity);
  }));
}
