/** Hex MD5 of `data`, computed in the test (workerd's WebCrypto has MD5) to check what R2 reports. */
export async function md5(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return [...new Uint8Array(await crypto.subtle.digest("MD5", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
