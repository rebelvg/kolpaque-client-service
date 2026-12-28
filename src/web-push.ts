import { createECDH } from 'node:crypto';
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

type VapidDetails = NonNullable<ReturnType<typeof vapidDetails>>;

interface PushResult {
  status?: number;
  reason?: string;
}

function vapidError(vapid: VapidDetails): string | undefined {
  let subject: URL;
  try {
    subject = new URL(vapid.subject);
  } catch {
    return 'invalid_vapid_subject';
  }
  if (!['https:', 'mailto:'].includes(subject.protocol)) {
    return 'invalid_vapid_subject';
  }
  if (
    !/^B[A-Za-z0-9_-]{86}$/.test(vapid.publicKey) ||
    !/^[A-Za-z0-9_-]{43}$/.test(vapid.privateKey)
  ) {
    return 'invalid_vapid_keys';
  }

  const key = createECDH('prime256v1');
  try {
    key.setPrivateKey(Buffer.from(vapid.privateKey, 'base64url'));
  } catch {
    return 'invalid_vapid_keys';
  }
  if (!key.getPublicKey().equals(Buffer.from(vapid.publicKey, 'base64url'))) {
    return 'mismatched_vapid_keys';
  }
}

const providerReasons = new Set([
  'BadAuthorizationHeader',
  'BadJwtToken',
  'BadVapidPublicKey',
  'BadWebPushRequest',
  'IdleTimeout',
  'PayloadTooLarge',
  'TooManyRequests',
  'VapidPkHashMismatch',
]);
const networkErrors = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function pushFailure(error: unknown): PushResult {
  const failure = error as {
    statusCode?: number;
    body?: string;
    code?: string;
    message?: string;
  } | null;
  if (typeof failure?.statusCode === 'number') {
    let reason: string | undefined;
    if (typeof failure.body === 'string') {
      try {
        const reported = JSON.parse(failure.body)?.reason;
        if (providerReasons.has(reported)) {
          reason = reported;
        }
      } catch {
        // Some providers return plain text. Keep only the HTTP status.
      }
    }
    return { status: failure.statusCode, reason };
  }
  if (failure?.code && networkErrors.has(failure.code)) {
    return { reason: failure.code };
  }
  return {
    reason:
      failure?.message === 'Socket timeout' ? 'ETIMEDOUT' : 'request_failed',
  };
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
  vapid: VapidDetails,
): Promise<PushResult> {
  const reason = vapidError(vapid);
  if (reason) {
    return { reason };
  }

  try {
    const result = await webPush.sendNotification(subscription, payload, {
      vapidDetails: vapid,
      TTL: 30 * 60,
      contentEncoding: 'aes128gcm',
      urgency: 'high',
      timeout: 8000,
    });
    return { status: result.statusCode };
  } catch (error) {
    return pushFailure(error);
  }
}

export function pushErrorMessage({ status, reason }: PushResult): string {
  switch (reason) {
    case 'invalid_vapid_subject':
      return 'Set COMPANION_VAPID_SUBJECT to a mailto: address or HTTPS URL on the relay.';
    case 'invalid_vapid_keys':
      return 'The relay has invalid VAPID keys. Check both COMPANION_VAPID key settings.';
    case 'mismatched_vapid_keys':
      return 'The VAPID keys on the relay do not match. Set the public and private keys from the same key pair.';
  }
  if (status) {
    return `The push provider rejected the alert (HTTP ${status}${reason ? `, ${reason}` : ''}).`;
  }
  if (reason && networkErrors.has(reason)) {
    return `The relay could not connect to the push provider (${reason}).`;
  }
  return 'The relay could not prepare the Web Push request.';
}
