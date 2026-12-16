import {
  communicationDeliveryOutbox, communicationPolicies, communicationReports,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import type { CompanyDeletionParticipant } from "../../lib/company-deletion.js";

export const communicationCompanyDeletion: CompanyDeletionParticipant = {
  async deleteCompanyData(tx, companyId) {
    await tx.delete(communicationDeliveryOutbox).where(eq(communicationDeliveryOutbox.companyId, companyId));
    await tx.delete(communicationReports).where(eq(communicationReports.companyId, companyId));
    await tx.delete(communicationPolicies).where(eq(communicationPolicies.companyId, companyId));
  },
};
