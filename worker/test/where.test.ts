import { describe, expect, it } from "vitest";
import { FemtoError, type Issue } from "../src/core/errors";
import { allows, fromRequest, parseWhere, whereKinds, within, WHERE_MAX, WORKERS_EGRESS, type From, type WhereRule } from "../src/core/where";

/** The issues parseWhere refuses with (it throws once: validation_failed, "Invalid where"). */
function issues(raw: unknown, path?: string): Issue[] {
  try {
    parseWhere(raw, path);
  } catch (e) {
    expect(e).toBeInstanceOf(FemtoError);
    const err = e as FemtoError;
    expect(err.code).toBe("validation_failed");
    expect(err.message).toBe("Invalid where");
    return err.issues ?? [];
  }
  throw new Error("parseWhere accepted " + JSON.stringify(raw));
}
const ip1 = (value: string) => parseWhere({ ip: [value] })!.ip![0];
const host1 = (value: string) => parseWhere({ host: [value] })!.host![0];
const ipIssue = (value: unknown) => issues({ ip: [value] });
const hostIssue = (value: unknown) => issues({ host: [value] });

const NOT_AN_ADDRESS = "Not an IP address or range (such as 203.0.113.0/24 or 2001:db8::/32)";
const ZERO = "/0 is every address; leave ip out to allow any address";
const NOT_A_HOST = "Not a host name (such as admin.example.com)";
const EGRESS = "This range holds 2a06:98c0:3600::103, the address every Worker on Cloudflare calls from, so it would let all of them in";

describe("parseWhere: shape", () => {
  it("null means anywhere", () => {
    expect(parseWhere(null)).toBeNull();
  });
  it("keeps only the kinds given", () => {
    expect(parseWhere({ ip: ["203.0.113.7"] })).toEqual({ ip: ["203.0.113.7"] });
    expect(parseWhere({ host: ["admin.example.com"] })).toEqual({ host: ["admin.example.com"] });
    expect(parseWhere({ host: ["a.example.com"], ip: ["10.0.0.0/8"] })).toEqual({ ip: ["10.0.0.0/8"], host: ["a.example.com"] });
  });
  it("refuses what is not an object", () => {
    for (const raw of ["x", 1, true, [], [{ ip: ["1.2.3.4"] }]]) {
      expect(issues(raw)).toEqual([{
        path: "where", message: "where must be an object with ip and/or host, or null for anywhere",
        expected: "{ ip?: string[], host?: string[] } | null",
      }]);
    }
  });
  it("refuses {}", () => {
    expect(issues({})).toEqual([{ path: "where", message: "where needs ip or host (or null for anywhere)" }]);
  });
  it("refuses an unknown kind", () => {
    expect(issues({ cf: ["x"] })).toEqual([{ path: "where.cf", message: "unknown property", expected: "ip, host" }]);
    expect(issues({ ip: ["1.2.3.4"], country: "JP" })).toEqual([{ path: "where.country", message: "unknown property", expected: "ip, host" }]);
  });
  it("refuses a list that is not an array, empty or longer than 20", () => {
    const ipMsg = "ip must be a list of 1 to 20 IP addresses or ranges";
    const hostMsg = "host must be a list of 1 to 20 host names";
    expect(issues({ ip: "1.2.3.4" })).toEqual([{ path: "where.ip", message: ipMsg }]);
    expect(issues({ ip: [] })).toEqual([{ path: "where.ip", message: ipMsg }]);
    expect(issues({ ip: null })).toEqual([{ path: "where.ip", message: ipMsg }]);
    expect(issues({ host: "a.example.com" })).toEqual([{ path: "where.host", message: hostMsg }]);
    expect(issues({ host: [] })).toEqual([{ path: "where.host", message: hostMsg }]);
    expect(WHERE_MAX).toBe(20);
    const manyIps = (n: number) => Array.from({ length: n }, (_, i) => `10.0.${i}.1`);
    expect(parseWhere({ ip: manyIps(20) })!.ip).toHaveLength(20);
    expect(issues({ ip: manyIps(21) })).toEqual([{ path: "where.ip", message: ipMsg }]);
    const manyHosts = (n: number) => Array.from({ length: n }, (_, i) => `h${i}.example.com`);
    expect(parseWhere({ host: manyHosts(20) })!.host).toHaveLength(20);
    expect(issues({ host: manyHosts(21) })).toEqual([{ path: "where.host", message: hostMsg }]);
  });
  it("collects every issue at once", () => {
    expect(issues({ ip: ["x", "10.0.0.0/8", "1.2.3.4/0"], host: ["a b", "https://ok.example.com"], extra: 1 })).toEqual([
      { path: "where.extra", message: "unknown property", expected: "ip, host" },
      { path: "where.ip[0]", message: NOT_AN_ADDRESS },
      { path: "where.ip[2]", message: ZERO },
      { path: "where.host[0]", message: NOT_A_HOST },
      { path: "where.host[1]", message: "Not a host name; did you mean ok.example.com?" },
    ]);
  });
  it("builds every path from the path it is given", () => {
    expect(issues(1, "keys[3].where")).toEqual([expect.objectContaining({ path: "keys[3].where" })]);
    expect(issues({}, "keys[3].where")).toEqual([expect.objectContaining({ path: "keys[3].where" })]);
    expect(issues({ ip: ["x"], host: [1], cf: 1 }, "keys[3].where").map((i) => i.path)).toEqual([
      "keys[3].where.cf", "keys[3].where.ip[0]", "keys[3].where.host[0]",
    ]);
    expect(issues({ ip: [] }, "keys[3].where")[0].path).toBe("keys[3].where.ip");
    expect(issues({ host: [] }, "keys[3].where")[0].path).toBe("keys[3].where.host");
    expect(issues({ ip: ["1.2.3.4", "1.2.3.4/32"] }, "keys[3].where")).toEqual([
      { path: "keys[3].where.ip[1]", message: "Same as keys[3].where.ip[0]" },
    ]);
    expect(issues({ host: ["a.com", "A.com"] }, "keys[3].where")).toEqual([
      { path: "keys[3].where.host[1]", message: "Same as keys[3].where.host[0]" },
    ]);
  });
});

describe("parseWhere: IPv4", () => {
  it("stores a single address without a prefix and a range with one", () => {
    expect(ip1("203.0.113.7")).toBe("203.0.113.7");
    expect(ip1("203.0.113.7/32")).toBe("203.0.113.7");
    expect(ip1("203.0.113.0/24")).toBe("203.0.113.0/24");
    expect(ip1("0.0.0.0/32")).toBe("0.0.0.0");
    expect(ip1("255.255.255.255")).toBe("255.255.255.255");
    expect(ip1("128.0.0.0/1")).toBe("128.0.0.0/1");
  });
  it("refuses anything that is not four decimal octets", () => {
    for (const v of ["010.0.0.1", "1.2.3.04", "1.2.3", "1.2.3.4.5", "256.0.0.1", "1.2.3.-4", "1.2.3.4/33", "1.2.3.4/", "1.2.3.4/024",
      "1.2.3.4/-1", "1.2.3.4/x", "1.2.3.4/8/8", "", " 1.2.3.4", "1.2.3.4 ", "0x7f.0.0.1", "1..3.4", 7, null, { a: 1 }, ["1.2.3.4"]]) {
      expect(ipIssue(v), String(v)).toEqual([{ path: "where.ip[0]", message: NOT_AN_ADDRESS }]);
    }
  });
  it("refuses host bits and names the masked network", () => {
    expect(ipIssue("203.0.113.7/24")).toEqual([{
      path: "where.ip[0]", message: "203.0.113.7/24 has bits set after the prefix; did you mean 203.0.113.0/24?",
    }]);
    expect(ipIssue("10.1.0.0/7")[0].message).toBe("10.1.0.0/7 has bits set after the prefix; did you mean 10.0.0.0/7?");
  });
  it("refuses /0", () => {
    expect(ipIssue("0.0.0.0/0")).toEqual([{ path: "where.ip[0]", message: ZERO }]);
    expect(ipIssue("1.2.3.4/0")).toEqual([{ path: "where.ip[0]", message: ZERO }]);
  });
});

describe("parseWhere: IPv6", () => {
  it("stores RFC 5952 canonical text", () => {
    const cases: [string, string][] = [
      ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
      ["2001:0db8::0001", "2001:db8::1"],
      ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],        // equal runs: the first is compressed
      ["2001:db8:0:1:0:0:0:1", "2001:db8:0:1::1"],          // the longest run is compressed
      ["1:0:0:2:0:0:0:3", "1:0:0:2::3"],
      ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],     // a single zero group is not compressed
      ["2001:db8:0:0:1:1:1:1", "2001:db8::1:1:1:1"],
      ["1:2:3:4:5:6:7::", "1:2:3:4:5:6:7:0"],
      ["::2:3:4:5:6:7:8", "0:2:3:4:5:6:7:8"],
      ["0:0:0:0:0:0:0:0", "::"],
      ["::", "::"],
      ["::1", "::1"],
      ["1::", "1::"],
      ["0:0:0:0:0:0:0:1", "::1"],
      ["2001:db8::1.2.3.4", "2001:db8::102:304"],           // an embedded IPv4 tail
      ["::1.2.3.4", "::102:304"],
      ["64:ff9b::192.0.2.33", "64:ff9b::c000:221"],
      ["2001:db8::/32", "2001:db8::/32"],
      ["2001:db8:0:0:0:0:0:0/32", "2001:db8::/32"],
      ["2001:DB8::/33", "2001:db8::/33"],
      ["fe80::/10", "fe80::/10"],
      ["2001:db8::1/128", "2001:db8::1"],
      ["::/128", "::"],
    ];
    for (const [given, stored] of cases) expect(ip1(given), given).toBe(stored);
  });
  it("refuses text that is not RFC 4291", () => {
    for (const v of [
      "1::2::3", ":::", "2001:db8:::1", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8::", "::1:2:3:4:5:6:7:8", "12345::1",
      "g::1", ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7:", "1.2.3.4::", "::1.2.3", "::1.2.3.04", "::1.2.3.4:1", "2001:db8::/129", "2001:db8::/",
      "::1/", "[2001:db8::1]",
    ]) {
      expect(ipIssue(v), v).toEqual([{ path: "where.ip[0]", message: NOT_AN_ADDRESS }]);
    }
  });
  it("refuses a zone", () => {
    expect(ipIssue("fe80::1%eth0")).toEqual([{ path: "where.ip[0]", message: "An IP range has no zone (the part after %)" }]);
    expect(ipIssue("fe80::1%1")[0].message).toBe("An IP range has no zone (the part after %)");
  });
  it("refuses host bits and names the masked network", () => {
    expect(ipIssue("2001:db8::1/32")).toEqual([{
      path: "where.ip[0]", message: "2001:db8::1/32 has bits set after the prefix; did you mean 2001:db8::/32?",
    }]);
    expect(ipIssue("2001:db8:0:0:0:0:0:1/64")[0].message).toBe(
      "2001:db8:0:0:0:0:0:1/64 has bits set after the prefix; did you mean 2001:db8::/64?",
    );
  });
  it("refuses /0", () => {
    expect(ipIssue("::/0")).toEqual([{ path: "where.ip[0]", message: ZERO }]);
  });
  it("refuses a range that holds the address every Worker calls from", () => {
    expect(WORKERS_EGRESS).toBe("2a06:98c0:3600::103");
    for (const v of [
      "2a06:98c0::/29", "2a06:98c0:3600::/48", "2a06:98c0:3600::103", "2a06:98c0:3600:0:0:0:0:103/128", "2a06:98c0:3600::100/120",
      "2a06::/16", "2000::/3",
    ]) {
      expect(ipIssue(v), v).toEqual([{ path: "where.ip[0]", message: EGRESS }]);
    }
    // the refusal wins over the host-bits advice, which would only lead to a second refusal
    expect(ipIssue("2a06:98c0:3600::1/48")).toEqual([{ path: "where.ip[0]", message: EGRESS }]);
    expect(ip1("2a06:98c0:3601::/48")).toBe("2a06:98c0:3601::/48");
    expect(ip1("2a06:98c0:3600::104")).toBe("2a06:98c0:3600::104");
    expect(ip1("2a06:98c0:3600::/120")).toBe("2a06:98c0:3600::/120");      // ::0 to ::ff, not ::103
    expect(ip1("2a07::/16")).toBe("2a07::/16");
  });
});

describe("parseWhere: IPv4-mapped IPv6", () => {
  it("is stored as the IPv4 address or range (prefix minus 96)", () => {
    expect(ip1("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ip1("::ffff:cb00:7107")).toBe("203.0.113.7");
    expect(ip1("::ffff:203.0.113.7/128")).toBe("203.0.113.7");
    expect(ip1("::ffff:203.0.113.0/120")).toBe("203.0.113.0/24");
    expect(ip1("::ffff:0.0.0.0/97")).toBe("0.0.0.0/1");
  });
  it("refuses a mapped range under /96, and keeps the checks of the IPv4 form", () => {
    expect(ipIssue("::ffff:203.0.113.0/95")).toEqual([{ path: "where.ip[0]", message: NOT_AN_ADDRESS }]);
    expect(ipIssue("::ffff:0:0/64")).toEqual([{ path: "where.ip[0]", message: NOT_AN_ADDRESS }]);
    expect(ipIssue("::ffff:0:0/96")).toEqual([{ path: "where.ip[0]", message: ZERO }]);
    expect(ipIssue("::ffff:203.0.113.7/120")).toEqual([{
      path: "where.ip[0]", message: "::ffff:203.0.113.7/120 has bits set after the prefix; did you mean 203.0.113.0/24?",
    }]);
  });
  it("is the same as the IPv4 form for duplicates", () => {
    expect(issues({ ip: ["203.0.113.7", "::ffff:203.0.113.7"] })).toEqual([{ path: "where.ip[1]", message: "Same as where.ip[0]" }]);
  });
});

describe("parseWhere: duplicates", () => {
  it("names the first index, after normalization, per kind", () => {
    expect(issues({ ip: ["203.0.113.7", "10.0.0.0/8", "203.0.113.7/32", "203.0.113.7"] })).toEqual([
      { path: "where.ip[2]", message: "Same as where.ip[0]" },
      { path: "where.ip[3]", message: "Same as where.ip[0]" },
    ]);
    expect(issues({ ip: ["2001:db8::1", "2001:0DB8:0:0:0:0:0:1"] })).toEqual([{ path: "where.ip[1]", message: "Same as where.ip[0]" }]);
    expect(issues({ host: ["a.example.com", "b.example.com", "A.EXAMPLE.com"] })).toEqual([
      { path: "where.host[2]", message: "Same as where.host[0]" },
    ]);
  });
  it("does not count a range and a longer prefix of it, or a refused value, as the same", () => {
    expect(parseWhere({ ip: ["2001:db8::/32", "2001:db8::/33"] })!.ip).toHaveLength(2);
    expect(issues({ ip: ["x", "x"] })).toEqual([
      { path: "where.ip[0]", message: NOT_AN_ADDRESS },
      { path: "where.ip[1]", message: NOT_AN_ADDRESS },
    ]);
  });
  it("keeps the kinds apart", () => {
    expect(parseWhere({ ip: ["203.0.113.7"], host: ["a.example.com"] })).toEqual({ ip: ["203.0.113.7"], host: ["a.example.com"] });
  });
});

describe("parseWhere: hosts", () => {
  it("lower-cases and turns an IDN into punycode", () => {
    expect(host1("Admin.Example.COM")).toBe("admin.example.com");
    expect(host1("localhost")).toBe("localhost");
    expect(host1("a-b.example.com")).toBe("a-b.example.com");
    expect(host1("a--b.example.com")).toBe("a--b.example.com");
    expect(host1("1a.example.com")).toBe("1a.example.com");
    expect(host1("bücher.example")).toBe("xn--bcher-kva.example");
    expect(host1("xn--bcher-kva.example")).toBe("xn--bcher-kva.example");
  });
  it("accepts a host of 253 characters and a label of 63", () => {
    const long = [..."abc"].map((c) => c.repeat(63)).join(".") + "." + "d".repeat(61);
    expect(long).toHaveLength(253);
    expect(host1(long)).toBe(long);
    expect(hostIssue(long + "d")).toEqual([{ path: "where.host[0]", message: NOT_A_HOST }]);
    expect(hostIssue("a".repeat(64) + ".example.com")).toEqual([{ path: "where.host[0]", message: NOT_A_HOST }]);
    expect(host1("a".repeat(63) + ".example.com")).toBe("a".repeat(63) + ".example.com");
  });
  it("suggests the host name when the value is a URL or has a port, path, query or user", () => {
    const did = (name: string) => [{ path: "where.host[0]", message: `Not a host name; did you mean ${name}?` }];
    expect(hostIssue("https://admin.example.com")).toEqual(did("admin.example.com"));
    expect(hostIssue("https://Admin.Example.com:8443/x?y=1#z")).toEqual(did("admin.example.com"));
    expect(hostIssue("admin.example.com:8080")).toEqual(did("admin.example.com"));
    expect(hostIssue("admin.example.com/path")).toEqual(did("admin.example.com"));
    expect(hostIssue("admin.example.com?x=1")).toEqual(did("admin.example.com"));
    expect(hostIssue("user@admin.example.com")).toEqual(did("admin.example.com"));
    expect(hostIssue("localhost:3000")).toEqual(did("localhost"));
    expect(hostIssue("admin.example.com ")).toEqual(did("admin.example.com"));
    expect(hostIssue("http://bücher.example/")).toEqual(did("xn--bcher-kva.example"));
  });
  it("gives no suggestion when the extracted name would not be accepted either", () => {
    const bad = [{ path: "where.host[0]", message: NOT_A_HOST }];
    for (const v of [
      "*.example.com", "https://*.example.com/", "a b.example.com", "example.com.", "https://example.com./", "a..b",
      ".example.com", "-a.example.com", "a-.example.com", "a_b.example.com", "", "http://", "https://", "example.123", "1.2.3", "999.1.1.1",
      "http://203.0.113.7:8080", "203.0.113.7/24", "[2001:db8::1]:443",
    ]) {
      expect(hostIssue(v), JSON.stringify(v)).toEqual(bad);
    }
  });
  it("refuses a value that is not a string", () => {
    for (const v of [1, null, true, { host: "a.example.com" }, ["a.example.com"]]) {
      expect(hostIssue(v), String(v)).toEqual([{ path: "where.host[0]", message: NOT_A_HOST }]);
    }
  });
  it("sends an IP literal to ip", () => {
    for (const v of ["203.0.113.7", "[2001:db8::1]", "2001:db8::1", "::1", "[::1]"]) {
      expect(hostIssue(v), v).toEqual([{ path: "where.host[0]", message: "An IP address goes in ip, not host" }]);
    }
  });
});

describe("fromRequest", () => {
  it("reads the header as one address, canonical", () => {
    expect(fromRequest("203.0.113.7", "https://x.example.com/")).toEqual({ ip: "203.0.113.7", host: "x.example.com" });
    expect(fromRequest("2001:DB8:0:0:0:0:0:1", "https://x.example.com/").ip).toBe("2001:db8::1");
    expect(fromRequest("::ffff:203.0.113.7", "https://x.example.com/").ip).toBe("203.0.113.7");
  });
  it("is null for a missing or unreadable header (never a guess)", () => {
    for (const h of [null, undefined, "", "garbage", "203.0.113.0/24", "203.0.113.7, 10.0.0.1", " 203.0.113.7", "fe80::1%eth0", "010.0.0.1", "::ffff:203.0.113.0/120"]) {
      expect(fromRequest(h, "https://x.example.com/").ip, String(h)).toBeNull();
    }
  });
  it("takes the host from the URL: lower case, punycode, no port", () => {
    expect(fromRequest(null, "https://Admin.Example.com:8443/api/x?y=1").host).toBe("admin.example.com");
    expect(fromRequest(null, "https://bücher.example/").host).toBe("xn--bcher-kva.example");
    expect(fromRequest(null, "http://localhost:8787/").host).toBe("localhost");
  });
});

const from = (ip: string | null, host = "admin.example.com"): From => ({ ip, host });

describe("allows", () => {
  it("allows everything for no rule", () => {
    expect(allows(null, from(null))).toBe(true);
    expect(allows(null, from("203.0.113.7"))).toBe(true);
  });
  it("matches an address inside a range, a single address and the range edges", () => {
    const rule: WhereRule = { ip: ["203.0.113.0/24", "198.51.100.9"] };
    expect(allows(rule, from("203.0.113.0"))).toBe(true);
    expect(allows(rule, from("203.0.113.255"))).toBe(true);
    expect(allows(rule, from("203.0.114.0"))).toBe(false);
    expect(allows(rule, from("203.0.112.255"))).toBe(false);
    expect(allows(rule, from("198.51.100.9"))).toBe(true);
    expect(allows(rule, from("198.51.100.10"))).toBe(false);
  });
  it("matches IPv6 ranges", () => {
    const rule: WhereRule = { ip: ["2001:db8::/32"] };
    expect(allows(rule, from("2001:db8::1"))).toBe(true);
    expect(allows(rule, from("2001:db8:ffff:ffff:ffff:ffff:ffff:ffff"))).toBe(true);
    expect(allows(rule, from("2001:db9::"))).toBe(false);
    expect(allows(rule, from("2001:db7:ffff:ffff:ffff:ffff:ffff:ffff"))).toBe(false);
  });
  it("never lets one family match the other", () => {
    expect(allows({ ip: ["0.0.0.0/1"] }, from("::1"))).toBe(false);
    expect(allows({ ip: ["::/1"] }, from("1.2.3.4"))).toBe(false);
    expect(allows({ ip: ["::/128"] }, from("0.0.0.0"))).toBe(false);
    expect(allows({ ip: ["0.0.0.1"] }, from("::1"))).toBe(false);
    expect(allows({ ip: ["::1", "10.0.0.0/8"] }, from("10.1.2.3"))).toBe(true);
  });
  it("fails closed for a missing address, whatever the ranges", () => {
    expect(allows({ ip: ["203.0.113.7"] }, from(null))).toBe(false);
    expect(allows({ ip: ["203.0.113.7"], host: ["admin.example.com"] }, from(null))).toBe(false);
  });
  it("matches a host by equality only", () => {
    const rule: WhereRule = { host: ["admin.example.com", "localhost"] };
    expect(allows(rule, from(null, "admin.example.com"))).toBe(true);
    expect(allows(rule, from("203.0.113.7", "localhost"))).toBe(true);
    expect(allows(rule, from(null, "example.com"))).toBe(false);
    expect(allows(rule, from(null, "x.admin.example.com"))).toBe(false);
    expect(allows(rule, from(null, "admin.example.com.evil.test"))).toBe(false);
  });
  it("needs every kind the rule has (and), any value within a kind (or)", () => {
    const rule: WhereRule = { ip: ["203.0.113.0/24", "198.51.100.0/24"], host: ["a.example.com", "b.example.com"] };
    expect(allows(rule, from("203.0.113.7", "a.example.com"))).toBe(true);
    expect(allows(rule, from("198.51.100.7", "b.example.com"))).toBe(true);
    expect(allows(rule, from("203.0.113.7", "c.example.com"))).toBe(false);
    expect(allows(rule, from("10.0.0.1", "a.example.com"))).toBe(false);
    expect(allows(rule, from("10.0.0.1", "c.example.com"))).toBe(false);
  });
});

describe("within", () => {
  const r = (rule: WhereRule) => rule;
  it("handles the null cases", () => {
    expect(within(null, null)).toBe(true);
    expect(within(r({ ip: ["10.0.0.0/8"] }), null)).toBe(true);
    expect(within(null, r({ ip: ["10.0.0.0/8"] }))).toBe(false);
    expect(within(null, r({ host: ["a.example.com"] }))).toBe(false);
  });
  it("accepts the same rule and a narrower one", () => {
    const parent = r({ ip: ["10.0.0.0/8", "192.168.1.0/24"], host: ["a.example.com", "b.example.com"] });
    expect(within(parent, parent)).toBe(true);
    expect(within(r({ ip: ["10.1.0.0/16"], host: ["a.example.com"] }), parent)).toBe(true);
    expect(within(r({ ip: ["10.1.2.3", "192.168.1.0/25"], host: ["b.example.com"] }), parent)).toBe(true);
  });
  it("refuses a wider range or one that only overlaps", () => {
    const parent = r({ ip: ["10.1.0.0/16"] });
    expect(within(r({ ip: ["10.0.0.0/8"] }), parent)).toBe(false);
    expect(within(r({ ip: ["10.1.0.0/15"] }), parent)).toBe(false);
    expect(within(r({ ip: ["10.2.0.0/16"] }), parent)).toBe(false);
    expect(within(r({ ip: ["10.1.0.1", "10.2.0.1"] }), parent)).toBe(false);
  });
  it("needs every child value inside some parent value, and every parent kind in the child", () => {
    const parent = r({ ip: ["10.0.0.0/8"], host: ["a.example.com"] });
    expect(within(r({ ip: ["10.1.0.0/16"] }), parent)).toBe(false);              // the host kind is missing
    expect(within(r({ host: ["a.example.com"] }), parent)).toBe(false);          // the ip kind is missing
    expect(within(r({ ip: ["10.1.0.0/16"], host: ["b.example.com"] }), parent)).toBe(false);
    expect(within(r({ ip: ["10.1.0.0/16"], host: ["a.example.com", "b.example.com"] }), parent)).toBe(false);
  });
  it("lets the child add a kind", () => {
    expect(within(r({ ip: ["10.1.0.0/16"], host: ["a.example.com"] }), r({ ip: ["10.0.0.0/8"] }))).toBe(true);
    expect(within(r({ ip: ["10.1.0.0/16"], host: ["a.example.com"] }), r({ host: ["a.example.com"] }))).toBe(true);
  });
  it("never counts one family inside the other", () => {
    expect(within(r({ ip: ["::1"] }), r({ ip: ["0.0.0.0/1"] }))).toBe(false);
    expect(within(r({ ip: ["1.2.3.4"] }), r({ ip: ["::/1"] }))).toBe(false);
    expect(within(r({ ip: ["2001:db8:1::/48"] }), r({ ip: ["2001:db8::/32"] }))).toBe(true);
    expect(within(r({ ip: ["2001:db8::/31"] }), r({ ip: ["2001:db8::/32"] }))).toBe(false);
  });
  it("compares hosts by equality", () => {
    expect(within(r({ host: ["a.example.com"] }), r({ host: ["a.example.com"] }))).toBe(true);
    expect(within(r({ host: ["x.a.example.com"] }), r({ host: ["a.example.com"] }))).toBe(false);
  });
});

describe("whereKinds", () => {
  it("names the kinds the rule has", () => {
    expect(whereKinds({ ip: ["10.0.0.0/8"] })).toBe("IP ranges");
    expect(whereKinds({ host: ["a.example.com"] })).toBe("host names");
    expect(whereKinds({ ip: ["10.0.0.0/8"], host: ["a.example.com"] })).toBe("IP ranges and host names");
  });
});
