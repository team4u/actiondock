import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ActionDockError, CONFIG_DECRYPT_FAILED } from "../errors";
import { decryptConfigValue, encryptConfigValue, type ConfigEncryptionKey } from "../security/config-cipher";
import { isManagedId } from "./parse";

const SECRET_LENGTH = 43;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const EMPTY_DIGEST = Buffer.alloc(32);
const TOKEN_PREFIX = "ad_";

export function tokenIdFromCredential(token: unknown): string | undefined {
  if (typeof token !== "string" || token.length !== TOKEN_PREFIX.length + 36 + 1 + SECRET_LENGTH || !token.startsWith(TOKEN_PREFIX)) {
    return undefined;
  }
  const id = token.slice(3, 39);
  const secret = token.slice(40);
  if (isManagedId(id) && token[39] === "_" && SECRET_PATTERN.test(secret) && Buffer.from(secret, "base64url").toString("base64url") === secret) {
    return id;
  }
}

function digestToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export function matchesDigest(token: string, digest?: Uint8Array): boolean {
  return timingSafeEqual(digestToken(token), digest ?? EMPTY_DIGEST) && digest !== undefined;
}

export function redactCredentials(value: string): string {
  return value.replace(/ad_[0-9a-f-]{36}_[A-Za-z0-9_-]{43}/g, "[REDACTED]");
}

export class ManagedCredentials {
  private readonly scope: string;
  private readonly key: ConfigEncryptionKey;

  constructor(serviceId: string, key: ConfigEncryptionKey) {
    this.scope = `managed-access:${serviceId}`;
    this.key = key;
  }

  issue(id: string): { token: string; digest: Uint8Array; ciphertext: string } {
    const token = `${TOKEN_PREFIX}${id}_${randomBytes(32).toString("base64url")}`;
    return { token, digest: digestToken(token), ciphertext: encryptConfigValue(token, this.scope, id, this.key) };
  }

  reveal(id: string, ciphertext: string, digest: Uint8Array): string {
    const token = decryptConfigValue(ciphertext, this.scope, id, this.key);
    if (typeof token !== "string" || tokenIdFromCredential(token) !== id || !matchesDigest(token, digest)) {
      throw new ActionDockError(CONFIG_DECRYPT_FAILED, "Stored managed credential does not match its digest", { tokenId: id });
    }
    return token;
  }
}
