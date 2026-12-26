export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const trimmed = base64String.trim();
  const padding = "=".repeat((4 - (trimmed.length % 4)) % 4);
  const base64 = (trimmed + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i++) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function describePushError(err: unknown): string {
  const name =
    typeof err === "object" && err !== null && "name" in err
      ? String((err as { name?: unknown }).name)
      : "";
  switch (name) {
    case "NotAllowedError":
      return "Notifications are blocked. Allow notifications for this site in browser settings and try again.";
    case "AbortError":
      return "Browser push service could not create a subscription. Check that background push isn't blocked by browser privacy/network settings and retry.";
    case "InvalidStateError":
    case "InvalidAccessError":
      return "Push subscription state or server key is invalid. Clear site notification data and try again.";
    case "SecurityError":
      return "Push notifications require a secure HTTPS connection and enabled service workers.";
    case "NotSupportedError":
      return "This browser or profile does not support Web Push subscriptions.";
    default:
      return "Could not update wicket alerts right now.";
  }
}

export async function waitForActiveServiceWorker(
  timeoutMs = 10_000,
): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register("/sw.js");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Service worker activation timed out. Reload the page and try again."));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function getLocalPushSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator.serviceWorker.getRegistration !== "function") {
    return null;
  }
  const registration = await navigator.serviceWorker.getRegistration("/");
  if (!registration?.pushManager) return null;
  return registration.pushManager.getSubscription();
}
