import { useEffect, useState } from "react";
import { Bell, BellOff, Loader2 } from "lucide-react";
import { api, ApiError } from "../lib/api.ts";
import {
  describePushError,
  getLocalPushSubscription,
  isPushSupported,
  urlBase64ToUint8Array,
  waitForActiveServiceWorker,
} from "../lib/push.ts";
import { useAuthStore } from "../store/authStore.ts";

/**
 * Explicit user-controlled opt-in toggle for background wicket push alerts.
 * NEVER calls `Notification.requestPermission()` or `pushManager.subscribe()`
 * automatically on mount.
 */
export function WicketAlertsButton({
  matchId,
  serverEnabled,
}: {
  matchId: string;
  serverEnabled?: boolean;
}) {
  const { user, openAuthModal } = useAuthStore();
  const [supported] = useState(() => isPushSupported());
  const [pushConfig, setPushConfig] = useState<{
    enabled: boolean;
    publicKey: string | null;
  }>({ enabled: false, publicKey: null });
  const [subKey, setSubKey] = useState<string | null>(null);
  const [hasOtherDeviceSub, setHasOtherDeviceSub] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    supported ? Notification.permission : "default",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep Notification.permission fresh if the user updates site settings externally.
  useEffect(() => {
    if (!supported) return;
    const syncPermission = () => {
      setPermission(Notification.permission);
    };
    syncPermission();
    window.addEventListener("focus", syncPermission);
    document.addEventListener("visibilitychange", syncPermission);

    let statusRef: PermissionStatus | null = null;
    if (navigator.permissions && typeof navigator.permissions.query === "function") {
      navigator.permissions
        .query({ name: "notifications" })
        .then((status) => {
          statusRef = status;
          status.onchange = syncPermission;
        })
        .catch(() => undefined);
    }

    return () => {
      window.removeEventListener("focus", syncPermission);
      document.removeEventListener("visibilitychange", syncPermission);
      if (statusRef) {
        statusRef.onchange = null;
      }
    };
  }, [supported]);

  // Wait until /api/capabilities explicitly confirms wicket push is enabled
  // so disabled deployments never make an unnecessary /api/push/config call.
  const shouldLoadConfig = supported && serverEnabled === true;
  useEffect(() => {
    if (!shouldLoadConfig) return;
    let cancelled = false;
    api
      .getPushConfig()
      .then((cfg) => {
        if (cancelled) return;
        setPushConfig({
          enabled: cfg.enabled && Boolean(cfg.publicKey),
          publicKey: cfg.publicKey,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setPushConfig({ enabled: false, publicKey: null });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [shouldLoadConfig]);

  const configEnabled = shouldLoadConfig && pushConfig.enabled;
  const currentSubKey = user ? `${user.id}:${matchId}` : null;
  const shouldLoadSub = Boolean(supported && currentSubKey && configEnabled);

  useEffect(() => {
    if (!shouldLoadSub || !currentSubKey) {
      return;
    }
    let cancelled = false;
    Promise.all([
      api.getMyPushSubscriptions(matchId),
      getLocalPushSubscription().catch(() => null),
    ])
      .then(([res, localSub]) => {
        if (cancelled) return;
        const serverEndpoints = res.endpoints ?? [];
        const localEndpoint = localSub?.endpoint ?? null;
        // Consider THIS browser subscribed only when its own endpoint is registered
        // on the backend. If the user subscribed on another device/browser, keep the
        // button in the "enable" state so clicking creates a subscription here.
        const thisBrowserSubscribed = Boolean(
          localEndpoint && serverEndpoints.includes(localEndpoint),
        );
        setSubKey(thisBrowserSubscribed ? currentSubKey : null);
        setHasOtherDeviceSub(
          !thisBrowserSubscribed && res.subscribed && serverEndpoints.length > 0,
        );
      })
      .catch(() => {
        if (!cancelled) {
          setSubKey(null);
          setHasOtherDeviceSub(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [shouldLoadSub, currentSubKey, matchId]);

  const subscribed = Boolean(currentSubKey && subKey === currentSubKey);

  if (!supported) {
    return (
      <span
        className="kb-badge kb-badge-neutral px-2.5 py-1 text-[11px]"
        title="Your browser does not support Web Push notifications."
      >
        <BellOff className="h-3 w-3" aria-hidden="true" />
        Alerts unsupported
      </span>
    );
  }

  if (!configEnabled) {
    return (
      <span
        className="kb-badge kb-badge-neutral px-2.5 py-1 text-[11px]"
        title="Background wicket push notifications are disabled on the server."
      >
        <BellOff className="h-3 w-3" aria-hidden="true" />
        Wicket alerts off
      </span>
    );
  }

  if (permission === "denied") {
    return (
      <span
        className="kb-badge kb-badge-warning px-2.5 py-1 text-[11px]"
        title="Notifications are blocked in your browser settings. Allow notifications for this site and reload or refocus this tab."
      >
        <BellOff className="h-3 w-3" aria-hidden="true" />
        Alerts blocked
      </span>
    );
  }

  async function handleToggle() {
    setError(null);
    if (!user || !currentSubKey) {
      openAuthModal("login");
      return;
    }

    const currentPermission = Notification.permission;
    setPermission(currentPermission);
    if (!subscribed && currentPermission === "denied") {
      setError("Notifications are blocked in your browser settings.");
      return;
    }

    setBusy(true);
    try {
      const registration = await waitForActiveServiceWorker();
      if (!registration.pushManager) {
        setError("This browser does not expose PushManager on the service worker.");
        return;
      }

      if (subscribed) {
        const existing = await registration.pushManager.getSubscription();
        if (existing) {
          await api.unsubscribeWicketPush(matchId, existing.endpoint);
          await existing.unsubscribe().catch(() => undefined);
        }
        setSubKey(null);
        return;
      }

      if (!pushConfig.publicKey) {
        setError("Push configuration unavailable.");
        return;
      }

      // Skip calling requestPermission() when permission is already "granted"
      // so the browser proceeds immediately to pushManager.subscribe().
      let nextPermission: NotificationPermission = Notification.permission;
      if (nextPermission !== "granted") {
        nextPermission = await Notification.requestPermission();
      }
      setPermission(nextPermission);
      if (nextPermission !== "granted") {
        setError(
          nextPermission === "denied"
            ? "Notifications were blocked in browser settings."
            : "Notification permission was not granted.",
        );
        return;
      }

      let pushSub = await registration.pushManager.getSubscription();
      if (!pushSub) {
        pushSub = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(pushConfig.publicKey),
        });
      }

      const json = pushSub.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!json.endpoint || !p256dh || !auth) {
        setError("Browser returned an incomplete push subscription.");
        return;
      }

      await api.subscribeWicketPush(matchId, {
        endpoint: json.endpoint,
        keys: { p256dh, auth },
      });
      setSubKey(currentSubKey);
      setHasOtherDeviceSub(false);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error && err.message.startsWith("Service worker activation timed out")) {
        setError(err.message);
      } else {
        setError(describePushError(err));
      }
    } finally {
      setBusy(false);
    }
  }

  const label = subscribed
    ? "Wicket alerts on"
    : !user
      ? "Wicket alerts"
      : hasOtherDeviceSub
        ? "Enable on this device"
        : "Wicket alerts";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleToggle()}
        aria-pressed={subscribed}
        title={
          !user
            ? "Log in to enable wicket notifications on this device."
            : hasOtherDeviceSub
              ? "Active on another device; click to subscribe this browser."
              : undefined
        }
        className={`kb-btn min-h-[36px] px-3 text-xs ${
          subscribed ? "kb-btn-accent" : "kb-btn-secondary"
        }`}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : subscribed ? (
          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <BellOff className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        {label}
      </button>
      {error && (
        <span role="alert" className="text-[11px] text-[#efd08e]">
          {error}
        </span>
      )}
    </div>
  );
}
