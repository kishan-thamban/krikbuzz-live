import { useEffect, useState } from "react";
import { Bell, BellOff, Loader2 } from "lucide-react";
import { api, ApiError } from "../lib/api.ts";
import { isPushSupported, urlBase64ToUint8Array } from "../lib/push.ts";
import { useAuthStore } from "../store/authStore.ts";

/**
 * Explicit user-controlled opt-in toggle for background wicket push alerts.
 * NEVER calls `Notification.requestPermission()` automatically on mount.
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
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    supported ? Notification.permission : "default",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    if (!shouldLoadSub || !currentSubKey) return;
    let cancelled = false;
    api
      .getMyPushSubscriptions(matchId)
      .then((res) => {
        if (!cancelled) {
          setSubKey(res.subscribed ? currentSubKey : null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSubKey(null);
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
        title="Notifications are blocked in your browser settings."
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

    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;

      if (subscribed) {
        const existing = await registration.pushManager.getSubscription();
        if (existing) {
          await api.unsubscribeWicketPush(matchId, existing.endpoint);
          await existing.unsubscribe().catch(() => undefined);
        } else {
          const mine = await api.getMyPushSubscriptions(matchId);
          for (const endpoint of mine.endpoints) {
            await api.unsubscribeWicketPush(matchId, endpoint);
          }
        }
        setSubKey(null);
        return;
      }

      if (!pushConfig.publicKey) {
        setError("Push configuration unavailable.");
        return;
      }

      // Request permission strictly inside this explicit user click handler.
      const nextPermission = await Notification.requestPermission();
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
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not update wicket alerts right now.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleToggle()}
        aria-pressed={subscribed}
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
        {subscribed ? "Wicket alerts on" : "Wicket alerts"}
      </button>
      {error && (
        <span role="alert" className="text-[11px] text-[#efd08e]">
          {error}
        </span>
      )}
    </div>
  );
}
