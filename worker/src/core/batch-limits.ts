/**
 * The body cap of a batch, on every plan. Its own module so the CLI can import it without the Worker's write path
 * (batch.ts pulls in the Markdown WASM module, which the CLI build cannot load).
 */
export const MAX_BATCH_BYTES = 10 * 1024 * 1024;
