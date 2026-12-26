import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WicketAlertsButton } from "../components/WicketAlertsButton.tsx";
import { describePushError, urlBase64ToUint8Array } from "../lib/push.ts";
import { api, ApiError } from "../lib/api.ts";
import { useAuthStore } from "../store/authStore.ts";

const VALID_VAPID_PUB =
  "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U";

const FAN_USER = {
  id: "u1",
  name: "Priya",
  email: "priya@example.com",
  role: "fan" as const,
  createdAt: "2026-12-25T00:00:00.000Z",
};

function makeFakeSub(endpoint = "https://wns2.notify.windows.com/w/?token=abc123") {
  const unsubscribeLocal = vi.fn().mockResolvedValue(true);
  return {
    unsubscribeLocal,
    sub: {
      endpoint,
      toJSON: () => ({
        endpoint,
        keys: {
          p256dh:
            "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      }),
      unsubscribe: unsubscribeLocal,
    },
  };
}

describe("WicketAlertsButton and push subscription flow", () => {
  const originalNotification = (globalThis as { Notification?: unknown }).Notification;
  const originalServiceWorker = navigator.serviceWorker;
  const originalPushManager = (globalThis as { PushManager?: unknown }).PushManager;
  const originalPermissions = (navigator as { permissions?: unknown }).permissions;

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
    Object.defineProperty(navigator, "permissions", {
      value: originalPermissions,
      configurable: true,
    });
  });

  it("decodes base64url VAPID public keys accurately (including whitespace)", () => {
    const bytes = urlBase64ToUint8Array(" AQAB ");
    expect(Array.from(bytes)).toEqual([1, 0, 1]);
    expect(urlBase64ToUint8Array(VALID_VAPID_PUB).length).toBe(65);
  });

  it("maps browser Push DOMException names to actionable messages", () => {
    expect(describePushError(Object.assign(new Error("x"), { name: "AbortError" }))).toMatch(
      /push service/i,
    );
    expect(describePushError(Object.assign(new Error("x"), { name: "NotAllowedError" }))).toMatch(
      /blocked/i,
    );
    expect(
      describePushError(Object.assign(new Error("x"), { name: "InvalidAccessError" })),
    ).toMatch(/invalid/i);
  });

  it("shows honest unsupported badge when browser lacks Push API", () => {
    delete (globalThis as { PushManager?: unknown }).PushManager;
    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    expect(screen.getByText("Alerts unsupported")).toBeInTheDocument();
  });

  it("opens login modal when clicked while logged out without prompting or subscribing", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    (globalThis as { Notification?: unknown }).Notification = {
      permission: "granted",
      requestPermission,
    };
    (globalThis as { PushManager?: unknown }).PushManager = class {};
    const register = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register, ready: new Promise(() => undefined) },
      configurable: true,
    });
    vi.spyOn(api, "getPushConfig").mockResolvedValue({
      enabled: true,
      publicKey: VALID_VAPID_PUB,
    });

    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    const btn = await screen.findByRole("button", { name: "Wicket alerts" });
    fireEvent.click(btn);
    expect(useAuthStore.getState().authModalOpen).toBe(true);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("never prompts on mount and handles explicit subscribe/unsubscribe when permission starts default", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    (globalThis as { Notification?: unknown }).Notification = {
      permission: "default",
      requestPermission,
    };
    (globalThis as { PushManager?: unknown }).PushManager = class {};

    const { sub, unsubscribeLocal } = makeFakeSub("https://fcm.googleapis.com/fcm/send/abc123");
    let currentSub: typeof sub | null = null;
    const pushManager = {
      getSubscription: vi.fn(async () => currentSub),
      subscribe: vi.fn(async () => {
        currentSub = sub;
        return sub;
      }),
    };
    const registration = { pushManager };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn().mockResolvedValue(registration),
        getRegistration: vi.fn().mockResolvedValue(registration),
        ready: Promise.resolve(registration),
      },
      configurable: true,
    });

    const configSpy = vi.spyOn(api, "getPushConfig").mockResolvedValue({
      enabled: true,
      publicKey: VALID_VAPID_PUB,
    });
    vi.spyOn(api, "getMyPushSubscriptions").mockResolvedValue({
      subscribed: false,
      endpoints: [],
    });
    const subSpy = vi.spyOn(api, "subscribeWicketPush").mockResolvedValue({
      subscription: { id: "s1", matchId: "demo", endpoint: sub.endpoint },
      duplicate: false,
    });
    const unsubSpy = vi.spyOn(api, "unsubscribeWicketPush").mockResolvedValue({
      removed: 1,
    });

    const { unmount: unmountLoading } = render(
      <WicketAlertsButton matchId="demo" serverEnabled={undefined} />,
    );
    expect(screen.getByText("Wicket alerts off")).toBeInTheDocument();
    expect(configSpy).not.toHaveBeenCalled();
    unmountLoading();

    const { unmount } = render(<WicketAlertsButton matchId="demo" serverEnabled={false} />);
    expect(screen.getByText("Wicket alerts off")).toBeInTheDocument();
    expect(configSpy).not.toHaveBeenCalled();
    unmount();

    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: FAN_USER,
        authStatus: "authenticated",
      });
    });

    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    const btn = await screen.findByRole("button", { name: "Wicket alerts" });
    expect(configSpy).toHaveBeenCalledTimes(1);
    expect(requestPermission).not.toHaveBeenCalled();

    fireEvent.click(btn);
    await waitFor(() => {
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledWith("demo", sub.toJSON());
      expect(screen.getByRole("button", { name: "Wicket alerts on" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Wicket alerts on" }));
    await waitFor(() => {
      expect(unsubSpy).toHaveBeenCalledWith("demo", sub.endpoint);
      expect(unsubscribeLocal).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Wicket alerts" })).toBeInTheDocument();
    });
  });

  it("skips redundant requestPermission when already granted, uses active ready SW, and subscribes even if another device is subscribed", async () => {
    const requestPermission = vi.fn();
    (globalThis as { Notification?: unknown }).Notification = {
      permission: "granted",
      requestPermission,
    };
    (globalThis as { PushManager?: unknown }).PushManager = class {};

    const { sub } = makeFakeSub("https://wns2.notify.windows.com/w/?token=edge-new");
    const staleReg = { pushManager: { getSubscription: vi.fn(), subscribe: vi.fn() } };
    const activeReg = {
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue(sub),
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn().mockResolvedValue(staleReg),
        getRegistration: vi.fn().mockResolvedValue(activeReg),
        ready: Promise.resolve(activeReg),
      },
      configurable: true,
    });

    vi.spyOn(api, "getPushConfig").mockResolvedValue({
      enabled: true,
      publicKey: VALID_VAPID_PUB,
    });
    vi.spyOn(api, "getMyPushSubscriptions").mockResolvedValue({
      subscribed: true,
      endpoints: ["https://fcm.googleapis.com/fcm/send/other-device"],
    });
    const subSpy = vi.spyOn(api, "subscribeWicketPush").mockResolvedValue({
      subscription: { id: "s2", matchId: "demo", endpoint: sub.endpoint },
      duplicate: false,
    });

    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: FAN_USER,
        authStatus: "authenticated",
      });
    });

    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    const btn = await screen.findByRole("button", { name: "Enable on this device" });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(requestPermission).not.toHaveBeenCalled();
      expect(staleReg.pushManager.subscribe).not.toHaveBeenCalled();
      expect(activeReg.pushManager.subscribe).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledWith("demo", sub.toJSON());
      expect(screen.getByRole("button", { name: "Wicket alerts on" })).toBeInTheDocument();
    });
  });

  it("reuses an existing local browser subscription and registers it on the backend without calling subscribe again", async () => {
    (globalThis as { Notification?: unknown }).Notification = {
      permission: "granted",
      requestPermission: vi.fn(),
    };
    (globalThis as { PushManager?: unknown }).PushManager = class {};

    const { sub } = makeFakeSub("https://wns2.notify.windows.com/w/?token=existing");
    const pushManager = {
      getSubscription: vi.fn().mockResolvedValue(sub),
      subscribe: vi.fn(),
    };
    const reg = { pushManager };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn().mockResolvedValue(reg),
        getRegistration: vi.fn().mockResolvedValue(reg),
        ready: Promise.resolve(reg),
      },
      configurable: true,
    });

    vi.spyOn(api, "getPushConfig").mockResolvedValue({
      enabled: true,
      publicKey: VALID_VAPID_PUB,
    });
    vi.spyOn(api, "getMyPushSubscriptions").mockResolvedValue({
      subscribed: false,
      endpoints: [],
    });
    const subSpy = vi.spyOn(api, "subscribeWicketPush").mockResolvedValue({
      subscription: { id: "s3", matchId: "demo", endpoint: sub.endpoint },
      duplicate: false,
    });

    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: FAN_USER,
        authStatus: "authenticated",
      });
    });

    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    fireEvent.click(await screen.findByRole("button", { name: "Wicket alerts" }));

    await waitFor(() => {
      expect(pushManager.subscribe).not.toHaveBeenCalled();
      expect(subSpy).toHaveBeenCalledWith("demo", sub.toJSON());
      expect(screen.getByRole("button", { name: "Wicket alerts on" })).toBeInTheDocument();
    });
  });

  it("surfaces denied state, missing PushManager, AbortError, and backend API errors cleanly", async () => {
    const notificationMock = {
      permission: "denied" as NotificationPermission,
      requestPermission: vi.fn(),
    };
    (globalThis as { Notification?: unknown }).Notification = notificationMock;
    (globalThis as { PushManager?: unknown }).PushManager = class {};

    let permStatus: { onchange: (() => void) | null } = { onchange: null };
    Object.defineProperty(navigator, "permissions", {
      value: {
        query: vi.fn().mockResolvedValue(permStatus),
      },
      configurable: true,
    });

    const { sub } = makeFakeSub();
    const regNoPush = {} as ServiceWorkerRegistration;
    const regAbort = {
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(null),
        subscribe: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error("push err"), { name: "AbortError" })),
      },
    };
    const regOk = {
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue(sub),
      },
    };

    const readyMock = vi
      .fn()
      .mockResolvedValueOnce(regNoPush)
      .mockResolvedValueOnce(regAbort)
      .mockResolvedValueOnce(regOk);
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn().mockResolvedValue(regOk),
        getRegistration: vi.fn().mockResolvedValue(null),
        get ready() {
          return readyMock();
        },
      },
      configurable: true,
    });

    vi.spyOn(api, "getPushConfig").mockResolvedValue({
      enabled: true,
      publicKey: VALID_VAPID_PUB,
    });
    vi.spyOn(api, "getMyPushSubscriptions").mockResolvedValue({
      subscribed: false,
      endpoints: [],
    });
    vi.spyOn(api, "subscribeWicketPush").mockRejectedValue(
      new ApiError(503, "Wicket push notifications are temporarily unavailable."),
    );

    act(() => {
      useAuthStore.setState({
        token: "jwt-fan",
        user: FAN_USER,
        authStatus: "authenticated",
      });
    });

    render(<WicketAlertsButton matchId="demo" serverEnabled={true} />);
    await waitFor(() => expect(screen.getByText("Alerts blocked")).toBeInTheDocument());

    // Simulate user enabling notifications in browser settings without page reload
    await act(async () => {
      notificationMock.permission = "granted";
      permStatus.onchange?.();
    });
    const btn = await screen.findByRole("button", { name: "Wicket alerts" });

    // 1) Missing pushManager on active registration
    fireEvent.click(btn);
    expect(
      await screen.findByText(/does not expose PushManager/i),
    ).toBeInTheDocument();

    // 2) AbortError from pushManager.subscribe()
    fireEvent.click(btn);
    expect(
      await screen.findByText(/Browser push service could not create a subscription/i),
    ).toBeInTheDocument();

    // 3) Backend POST 503 error does NOT falsely mark subscribed
    fireEvent.click(btn);
    expect(
      await screen.findByText("Wicket push notifications are temporarily unavailable."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Wicket alerts" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});
