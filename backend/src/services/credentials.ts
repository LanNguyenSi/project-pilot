import { prisma } from "../lib/prisma.js";
import { encrypt, decrypt } from "../lib/crypto.js";

export type ServiceName = "project-forge" | "agent-tasks" | "deploy-panel";

export const VALID_SERVICES: ServiceName[] = ["project-forge", "agent-tasks", "deploy-panel"];

export function isValidService(s: string): s is ServiceName {
  return VALID_SERVICES.includes(s as ServiceName);
}

/**
 * Thrown when a stored credential exists but cannot be decrypted, for example
 * after SESSION_SECRET or CREDENTIAL_KEY changed, or when its key id is no longer configured. The user has to re-enter the credential.
 */
export class CredentialUnreadableError extends Error {
  readonly status = 409;
  readonly code = "credential_unreadable";
  constructor(readonly service: ServiceName) {
    super(`Stored ${service} credential is not readable. Re-enter it in /settings.`);
    this.name = "CredentialUnreadableError";
  }
}

export interface CredentialSummary {
  id: string;
  service: string;
  label: string | null;
  updatedAt: Date;
}

export async function upsertCredential(userId: string, service: ServiceName, token: string, label?: string) {
  const encrypted = await encrypt(token);

  return prisma.serviceCredential.upsert({
    where: { userId_service: { userId, service } },
    create: { userId, service, token: encrypted, label },
    update: { token: encrypted, label },
    select: { id: true, service: true, label: true, updatedAt: true },
  });
}

export async function getCredential(userId: string, service: ServiceName): Promise<string | null> {
  const cred = await prisma.serviceCredential.findUnique({
    where: { userId_service: { userId, service } },
  });

  if (!cred) return null;
  try {
    return await decrypt(cred.token);
  } catch {
    throw new CredentialUnreadableError(service);
  }
}

export async function listCredentials(userId: string): Promise<CredentialSummary[]> {
  const creds = await prisma.serviceCredential.findMany({
    where: { userId },
    select: { id: true, service: true, label: true, updatedAt: true },
  });
  return creds;
}

export async function deleteCredential(userId: string, service: ServiceName) {
  return prisma.serviceCredential.delete({
    where: { userId_service: { userId, service } },
  });
}
