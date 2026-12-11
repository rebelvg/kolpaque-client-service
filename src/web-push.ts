import * as webPush from 'web-push';

export function vapidDetails() {
  const subject = process.env.COMPANION_VAPID_SUBJECT;
  const publicKey = process.env.COMPANION_VAPID_PUBLIC_KEY;
  const privateKey = process.env.COMPANION_VAPID_PRIVATE_KEY;
  if (!subject || !publicKey || !privateKey) {
    return;
  }

  return { subject, publicKey, privateKey };
}

export function parsePushSubscription(
  value: unknown,
): webPush.PushSubscription | undefined {
  if (!value || typeof value !== 'object') {
    return;
  }
  const { endpoint, keys } = value as webPush.PushSubscription;
  if (
    typeof endpoint !== 'string' ||
    endpoint.length > 2048 ||
    !keys ||
    typeof keys.p256dh !== 'string' ||
    !/^B[A-Za-z0-9_-]{86}$/.test(keys.p256dh) ||
    typeof keys.auth !== 'string' ||
    !/^[A-Za-z0-9_-]{22}$/.test(keys.auth)
  ) {
    return;
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return;
  }

  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !(
      (url.hostname === 'fcm.googleapis.com' &&
        url.pathname.startsWith('/fcm/send/')) ||
      (url.hostname === 'updates.push.services.mozilla.com' &&
        url.pathname.startsWith('/wpush/')) ||
      (/^[a-z0-9-]+\.push\.apple\.com$/.test(url.hostname) &&
        url.pathname.startsWith('/'))
    )
  ) {
    return;
  }

  return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

export async function forwardPush(
  subscription: webPush.PushSubscription,
  payload: string,
  vapid: NonNullable<ReturnType<typeof vapidDetails>>,
): Promise<number> {
  try {
    const result = await webPush.sendNotification(subscription, payload, {
      vapidDetails: vapid,
      TTL: 300,
      contentEncoding: 'aes128gcm',
      urgency: 'high',
      timeout: 8000,
    });
    return result.statusCode;
  } catch (error) {
    return typeof error?.statusCode === 'number' ? error.statusCode : 502;
  }
}
