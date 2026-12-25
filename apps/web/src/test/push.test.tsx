import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WicketAlertsButton } from "../components/WicketAlertsButton.tsx";
import { urlBase64ToUint8Array } from "../lib/push.ts";
import { api } from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

describe("WicketAlertsButton and service worker push handlers", () => {
  const originalNotification = (globalThis as { Notification?: unknown }).Notification;
  const originalServiceWorker = navigator.serviceWorker;
  const originalPushManager = (globalThis as { PushManager?: unknown }).PushManager;

  beforeEach(() => {
    vi.restoreAllMocks();
    act(() => {
      useAuthStore.setState({
        token: null,
        user: null,
        authStatus: "unauthenticated",
        authModalOpen: false,
      });
    });
  });

  afterEach(() => {
    if (originalNotification !== undefined) {
      (globalThis as { Notification?: unknown }).Notification = originalNotification;
    } else {
      delete (globalThis as { Notification?: unknown }).Notification;
    }
    if (originalPushManager !== undefined) {
      (globalThis as { PushManager?: unknown }).PushManager = originalPushManager;
    } else {
      delete (globalThis as { PushManager?: unknown }).PushManager;
    }
    Object.defineProperty(navigator, "serviceWorker", {
      value: originalServiceWorker,
      configurable: true,
    });
  });

  it("decodes base64url VAPID public keys accurately", () => {
    const bytes = urlBase64ToUint8Array("AQAB");
    expect(Array.from(bytes)).toEqual([1, 0, 1]);
  });

  it("shows honest unsupported badge when browser lacks Push API", () => {
    delete (globalThis as { PushManager?: unknown }).PushManager;
    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    expect(screen.getByText("Alerts unsupported")).toBeInTheDocument();
  });

  it("never prompts for permission automatically and handles explicit subscribe/unsubscribe", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    const mockNotification = { permission: "default", requestPermission };
    (globalThis as { Notification?: unknown }).Notification = mockNotification;
    (globalThis as { PushManager?: unknown }).PushManager = class {};

    const unsubscribeLocal = vi.fn().mockResolvedValue(true);
    const fakeSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
      toJSON: () => ({
        endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      }),
      unsubscribe: unsubscribeLocal,
    };

    const pushManager = {
      getSubscription: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(fakeSub),
      subscribe: vi.fn().mockResolvedValue(fakeSub),
    };
    const registration = { pushManager };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn().mockResolvedValue(registration),
        ready: Promise.resolve(registration),
      },
      configurable: true,
    });

    const configSpy = vi.spyOn(api, "getPushConfig").mockResolvedValue({
      enabled: true,
      publicKey: "AQAB",
    });
    vi.spyOn(api, "getMyPushSubscriptions").mockResolvedValue({
      subscribed: false,
      endpoints: [],
    });
    const subSpy = vi.spyOn(api, "subscribeWicketPush").mockResolvedValue({
      subscription: { id: "s1", matchId: "demo", endpoint: fakeSub.endpoint },
      duplicate: false,
    });
    const unsubSpy = vi.spyOn(api, "unsubscribeWicketPush").mockResolvedValue({
      removed: 1,
    });

    // Unknown (loading) AND disabled server state -> NEVER call /api/push/config or request permission

    const { unmount: unmountLoading } = render(
      <WicketAlertsButton matchId="demo" serverEnabled={undefined} />,
    );
    expect(screen.getByText("Wicket alerts off")).toBeInTheDocument();
    expect(configSpy).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
    unmountLoading();

    const { unmount } = render(<WicketAlertsButton matchId="demo" serverEnabled={false} />);
    expect(screen.getByText("Wicket alerts off")).toBeInTheDocument();
    expect(configSpy).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
    unmount();

    // Logged in + server enabled -> fetches config, STILL never requests permission until clicked
    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: {
          id: "u1",
          name: "Priya",
          email: "priya@example.com",
          role: "fan",
          createdAt: "2026-12-25T00:00:00.000Z",
        },
        authStatus: "authenticated",
      });
    });

    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    const btn = await screen.findByRole("button", { name: "Wicket alerts" });
    expect(configSpy).toHaveBeenCalledTimes(1);
    expect(requestPermission).not.toHaveBeenCalled();

    // Explicit click -> requests permission and subscribes
    fireEvent.click(btn);
    await waitFor(() => {
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Wicket alerts on" })).toBeInTheDocument();
    });

    // Second click -> unsubscribes server & browser
    fireEvent.click(screen.getByRole("button", { name: "Wicket alerts on" }));
    await waitFor(() => {
      expect(unsubSpy).toHaveBeenCalledWith("demo", fakeSub.endpoint);
      expect(unsubscribeLocal).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Wicket alerts" })).toBeInTheDocument();
    });
  });
});
