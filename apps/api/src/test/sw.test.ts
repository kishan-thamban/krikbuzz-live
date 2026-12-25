import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

describe("service worker push and notificationclick handlers (apps/web/public/sw.js)", () => {
  it("renders wicket notifications, focuses/opens matching match URLs, and rejects external URLs", async () => {
    const swPath = path.resolve(process.cwd(), "../web/public/sw.js");
    const swCode = fs.readFileSync(swPath, "utf8");
    const listeners = new Map<string, (event: unknown) => void>();
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const openWindow = vi.fn().mockResolvedValue(undefined);
    const focus = vi.fn().mockResolvedValue(undefined);
    const matchAll = vi.fn().mockResolvedValue([]);

    const sandbox = {
      URL,
      caches: {
        open: vi.fn(),
        keys: vi.fn().mockResolvedValue([]),
        delete: vi.fn(),
        match: vi.fn(),
      },
      fetch: vi.fn(),
      self: {
        location: { origin: "https://krikbuzz.example" },
        registration: { showNotification },
        clients: { matchAll, openWindow, claim: vi.fn() },
        skipWaiting: vi.fn(),
        addEventListener: (type: string, cb: (event: unknown) => void) => {
          listeners.set(type, cb);
        },
      },
    };
    vm.runInNewContext(swCode, sandbox);

    let waited: Promise<unknown> | undefined;
    listeners.get("push")?.({
      data: {
        json: () => ({
          title: "WICKET! IND vs AUS",
          body: "Virat Kohli (caught) off Starc · India 45/2 (5.3)",
          url: "/matches/demo",
          tag: "wicket-push:demo:33",
        }),
        text: () => "",
      },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(showNotification).toHaveBeenCalledWith(
      "WICKET! IND vs AUS",
      expect.objectContaining({
        body: "Virat Kohli (caught) off Starc · India 45/2 (5.3)",
        tag: "wicket-push:demo:33",
        data: { url: "/matches/demo" },
      }),
    );

    const close = vi.fn();
    listeners.get("notificationclick")?.({
      notification: { close, data: { url: "/matches/demo" } },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(close).toHaveBeenCalledTimes(1);
    expect(openWindow).toHaveBeenCalledWith("https://krikbuzz.example/matches/demo");

    // External URLs and scheme-relative URLs are strictly sanitized to "/"
    listeners.get("notificationclick")?.({
      notification: { close, data: { url: "https://evil.example/phish" } },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(openWindow).toHaveBeenCalledWith("https://krikbuzz.example/");

    listeners.get("notificationclick")?.({
      notification: { close, data: { url: "//evil.example/phish" } },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(openWindow).toHaveBeenLastCalledWith("https://krikbuzz.example/");

    // Existing open tab on the exact match URL is focused instead of opening a duplicate
    matchAll.mockResolvedValueOnce([
      { url: "https://krikbuzz.example/matches/demo", focus },
    ]);
    listeners.get("notificationclick")?.({
      notification: { close, data: { url: "/matches/demo" } },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
