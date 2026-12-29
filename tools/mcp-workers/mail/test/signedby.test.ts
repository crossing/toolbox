import { describe, expect, it } from "vitest";
import { signedBy } from "../src/index";

const check = (...values: string[]) => signedBy(values.map((value) => ({ key: "authentication-results", value })) as never);

describe("signedBy", () => {
  it.each<[string, string[]]>([
    ["mx.cloudflare.net; dkim=pass header.d=a.test header.s=s1 header.b=AbC; dmarc=pass header.from=a.test", ["a.test"]],
    ["mx.cloudflare.net 1; dkim=pass (2048-bit key) header.d=A.test; dkim=pass header.d=b.test", ["a.test", "b.test"]],
    ["mx.cloudflare.net; dkim=fail header.d=a.test; dkim=pass header.d=b.test", ["b.test"]],
    ["mx.cloudflare.net; dkim=passed header.d=a.test", []],
    ["mx.cloudflare.net; dkim=pass", []],
    ["mx.cloudflare.net; dkim=pass header.d=a.test header.d=b.test", []],
    ["mx.cloudflare.net; dkim=pass header.d=a.test,b.test", []],
    ['mx.cloudflare.net; spf=fail smtp.mailfrom="x; dkim=pass header.d=a.test"; dkim=none', []],
    ["mx.cloudflare.net; spf=fail (x (y); dkim=pass header.d=a.test ); dkim=none", []],
    ["mx.cloudflare.net; spf=fail (x; dkim=pass header.d=a.test", []],
    ["mx.evil.test (mx.cloudflare.net); dkim=pass header.d=a.test", []],
    ["mx.cloudflare.net.evil.test; dkim=pass header.d=a.test", []],
  ])("%s → %j", (value, domains) => expect(check(value)).toEqual(domains));

  it("reads the first header only", () => {
    expect(check("mx.cloudflare.net; dkim=none", "mx.cloudflare.net; dkim=pass header.d=a.test")).toEqual([]);
    expect(check()).toEqual([]);
  });
});
