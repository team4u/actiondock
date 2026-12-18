import type { RunOrigin } from "@actiondock/sdk";

export interface ManagedAccessIdentity {
  serviceId: string;
  tokenId: string;
  viewId: string;
  viewRevision: number;
  credentialVersion: number;
}

export type ManagedAccessFilter = Pick<ManagedAccessIdentity, "serviceId"> & Partial<ManagedAccessIdentity>;

const identityFields = ["serviceId", "tokenId", "viewId", "viewRevision", "credentialVersion"] as const;

export function matchesManagedAccess(identity: ManagedAccessIdentity, filter: ManagedAccessFilter): boolean {
  return identity.serviceId === filter.serviceId &&
    identityFields.every((field) => filter[field] === undefined || identity[field] === filter[field]);
}

export function sameManagedAccess(a?: ManagedAccessIdentity, b?: ManagedAccessIdentity): boolean {
  return a && b ? identityFields.every((field) => a[field] === b[field]) : a === b;
}

const principalPrefix = "managed:";
export const MANAGED_IDEMPOTENCY_PREFIX = "managed:";

export function managedPrincipal(origin?: RunOrigin): string | undefined {
  if (!origin?.authenticated || origin.serviceId === undefined || origin.tokenId === undefined ||
      origin.viewId === undefined || origin.viewRevision === undefined || origin.credentialVersion === undefined) {
    return undefined;
  }
  return principalPrefix + Buffer.from(JSON.stringify(identityFields.map((field) => origin[field]))).toString("base64url");
}

export function matchesManagedPrincipal(principal: string, filter: ManagedAccessFilter): boolean {
  if (!principal.startsWith(principalPrefix)) return false;
  try {
    const values: unknown = JSON.parse(Buffer.from(principal.slice(principalPrefix.length), "base64url").toString());
    return Array.isArray(values) && values.length === identityFields.length && values[0] === filter.serviceId &&
      identityFields.every((field, index) => filter[field] === undefined || values[index] === filter[field]);
  } catch {
    return false;
  }
}

export function managedIdempotencyScope(owner: { serviceId: string; tokenId: string }): string {
  return MANAGED_IDEMPOTENCY_PREFIX + Buffer.from(JSON.stringify([owner.serviceId, owner.tokenId])).toString("base64url") + ":";
}

export function managedIdempotencyOwner(origin: RunOrigin | undefined, staticOwner: string): string {
  return origin?.authenticated && origin.serviceId !== undefined && origin.tokenId !== undefined
    ? managedIdempotencyScope({ serviceId: origin.serviceId, tokenId: origin.tokenId }) + staticOwner
    : staticOwner;
}
