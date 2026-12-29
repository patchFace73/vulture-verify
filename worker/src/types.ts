export type Source = 'domain' | 'outlook_graph' | 'imap' | 'url';
export interface Env {
  DB: D1Database; BUCKET: R2Bucket; ASSETS?: Fetcher;
  MASTER_KEY: string; MASTER_KEY_PREVIOUS?: string; APP_ORIGIN: string; DOMAINS: string[];
  CATCH_ALL: 'create' | 'reject'; MIN_ADDRESS_LEN?: number;
  MAX_ADDRESS_LEN?: number; ADDRESS_CHARSET?: string;
  MAINTENANCE_MODE?: string;
  MAINTENANCE_TOKEN?: string;
  RUNTIME?: 'cloudflare' | 'node';
}
export interface Principal {
  kind: 'owner' | 'key'; id: string; scopes: string[];
  mailboxIds: string[] | null;
  csrf?: string; reauthAt?: number;
}
export type App = { Bindings: Env; Variables: { principal: Principal } };
export interface Mailbox {
  id: string; source: Source; address: string; name: string; status: string;
  enabled: number; deleted_at: number | null; expires_at: number | null;
  ttl_seconds: number | null; retention_days: number | null;
  retention_mode: 'inherit' | 'permanent' | 'days';
  extraction_retention_seconds: number | null; delete_extracted_mail: number | null;
  credential_id: string | null; config: string; retry_after: number | null;
  auth_status?: string; read_status?: string;
}
export interface ParsedMail {
  sender: string; senderAddress: string; fromAddresses?: string[]; subject: string; text: string; html: string;
  headers: { key: string; value: string }[];
  attachments: { filename: string; mimeType: string; content: Uint8Array; disposition: string; contentId?: string }[];
  attachmentsTruncated?: boolean;
}
export interface MessageRow {
  id: string; mailbox_id: string; upstream_id: string; source: Source;
  sender: string; sender_address: string; subject: string; summary: string;
  received_at: number | null; expires_at: number | null; ttl_seconds: number;
  text_body: string | null; html_body: string | null;
  body_key: string | null; raw_key: string | null; parse_status: string;
  is_read: number; created_at: number; deleted_at: number | null;
  mailbox_folder: string; has_remote_attachments: number; attachments_truncated?: number;
}
