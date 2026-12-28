import { describe, expect, it } from "vitest";
import { publicPage } from "../src/about";

const get = (path: string, method = "GET") => publicPage(new Request(`https://gw.example.test${path}`, { method }), new URL(`https://gw.example.test${path}`));

describe("the public pages", () => {
  it("say what the gateway is and link the policy", async () => {
    const home = get("/")!;
    expect(home.status).toBe(200);
    expect(await home.text()).toContain('href="/privacy"');
  });

  it("carry what Google requires of the policy", async () => {
    const text = (await get("/privacy")!.text()).replace(/\s+/g, " ");
    for (const part of ["What it uses", "What it keeps", "Who receives it", "How to remove it", "Limited Use requirements"]) {
      expect(text).toContain(part);
    }
  });

  it("name nobody", async () => {
    for (const path of ["/", "/privacy"]) expect(await get(path)!.text()).not.toMatch(/@[a-z0-9-]+\.[a-z]/i);
  });

  it("leave every other path and method alone", () => {
    for (const [path, method] of [["/manage", "GET"], ["/privacy/x", "GET"], ["/", "POST"]] as const) expect(get(path, method)).toBeNull();
  });
});
