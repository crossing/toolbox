// What the mail Worker and the gateway agree on: how a forwarded mail names the
// request it answers, and where in the bucket it waits to be collected.

const CODE = /gateway-copy-([0-9a-f]{32})(?![0-9a-f])/;

export function findCode(text: string): string | null {
  return CODE.exec(text)?.[1] ?? null;
}

export async function hashCode(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Under staged/, so the bucket's 7-day rule clears what is never collected. No owner is called "_mail". */
export function mailKey(codeHash: string): string {
  return `staged/_mail/${codeHash}`;
}

/** Metadata on an empty object: the mail came, and was refused for this reason. */
export const REFUSED = "refused";
