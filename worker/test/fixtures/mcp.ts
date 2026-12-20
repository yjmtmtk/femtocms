import { SELF, env } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach } from "vitest";
import { findActiveKey } from "../../src/core/key-auth";
import { issueChildKey } from "../../src/core/keys";
import { paidFetch } from "./plan";
import { userCtx } from "./users";

// MCP clients of the test Worker. Every client connect() opens is closed after each test of the file that imports this.
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

/** An MCP client connected with this key (`paid`: the site is on Workers Paid). */
export async function connect(key: string, opts: { paid?: boolean } = {}): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://cms.test/mcp"), {
    fetch: (input, init) => (opts.paid ? paidFetch(input as string, init) : SELF.fetch(input as string, init)),
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Out = any;

/** Calls a tool and returns its raw result. */
export const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Out;

/** The `error` of a refused tool call. */
export const errorOf = (r: Out) => JSON.parse(r.content[0].text).error;

/** An app key of this root key (of the owner), as a connector's sign-in page makes it (a child key). */
export async function appKey(root: string): Promise<string> {
  const parent = (await findActiveKey(env.DB, root))!;
  return (await issueChildKey(userCtx("admin", "u_owner", "owner"), { parentKeyId: parent.keyId, clientId: "https://app.example/c.json", label: "App" }))!.key;
}
