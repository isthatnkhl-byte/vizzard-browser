import type { PendingVaultSavePrompt, VaultEntryView } from "../../../shared/types";

export interface VaultLoginDetails {
  workspaceId: string;
  origin: string;
  username: string;
  password: string;
}

export interface VaultUseToken {
  id: string;
  entryId: string;
  origin: string;
  purpose: "login_autofill" | "totp_autofill" | "payment_fill";
  expiresAt: number;
  consumedAt?: number;
}

export interface StoredMcpConnection {
  id: string;
  name: string;
  endpoint: string;
  authType: "none" | "bearer" | "oauth";
  secret: string;
  updatedAt: number;
}

export interface VaultPort {
  isEncryptionAvailable(): boolean;
  listEntries(workspaceId?: string): VaultEntryView[];
  upsertEntry(
    workspaceId: string,
    origin: string,
    username: string,
    password: string,
  ): VaultEntryView;
  getEntryMeta?(entryId: string): { workspaceId: string; origin: string } | null;
  getCredentials(entryId: string): VaultLoginDetails | null;
  deleteEntry(entryId: string): boolean;
  clearWorkspace(workspaceId: string): void;
  setTotpSecret(entryId: string, rawSecretOrUri: string): boolean;
  getTotpCode(entryId: string): { code: string; remainingSec: number } | null;
  listMcpConnections?(): StoredMcpConnection[];
  saveMcpConnection?(connection: StoredMcpConnection): void;
  deleteMcpConnection?(id: string): boolean;
  createSavePrompt?(input: Omit<PendingVaultSavePrompt, "id">): PendingVaultSavePrompt;
}
