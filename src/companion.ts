import Router from '@koa/router';
import type { Context, Middleware } from 'koa';
import * as bodyParser from 'koa-bodyparser';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import type { PushSubscription } from 'web-push';

import { MongoCollections } from './mongo';
import {
  forwardPush,
  parsePushSubscription,
  pushErrorMessage,
  vapidDetails,
} from './web-push';

const companionPath = '/companion';
const apiPath = `${companionPath}/api/v1`;
const router = new Router({ prefix: apiPath });
const parseJson = bodyParser({ enableTypes: ['json'], jsonLimit: '8kb' });
const parseLiveJson = bodyParser({ enableTypes: ['json'], jsonLimit: '640kb' });
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const fiveMinutes = 5 * 60 * 1000;

interface PendingPairing {
  id: string;
  enrollmentHash?: string;
  browserHash?: string;
  expiresAt: Date;
}

type AlertMode = 'desktop' | 'all' | 'pinned' | 'off';

interface LiveSnapshot {
  iv: string;
  ciphertext: string;
  updatedAt: Date;
}

interface ActivePairing {
  id: string;
  browserHash: string;
  subscription?: PushSubscription;
  sentIds: string[];
  alertMode?: AlertMode;
  liveChannels?: LiveSnapshot;
}

interface Desktop {
  _id: string;
  pending?: PendingPairing;
  active?: ActivePairing;
}

const desktops = () =>
  MongoCollections.getCollection<Desktop>('companionDesktops');
const desktopStatusProjection = { 'active.liveChannels': 0 };

export async function initializeCompanion() {
  if (!vapidDetails()) {
    return;
  }
  await desktops().createIndexes([
    { key: { 'pending.id': 1 }, sparse: true, unique: true },
    { key: { 'active.id': 1 }, sparse: true, unique: true },
  ]);
}

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const isId = (value: unknown): value is string =>
  typeof value === 'string' && idPattern.test(value);
const isSecret = (value: unknown): value is string =>
  typeof value === 'string' && secretPattern.test(value);

function jsonObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {};
  }
  return body as Record<string, unknown>;
}

function bearer(ctx: Context) {
  return ctx.get('authorization').match(/^Bearer (\S+)$/i)?.[1];
}

function desktopId(ctx: Context) {
  const credential = bearer(ctx);
  if (!isSecret(credential)) {
    ctx.throw(401, 'Desktop credential required.');
    return;
  }
  return hash(credential);
}

function browserIdentity(ctx: Context) {
  const [id, secret, extra] = (bearer(ctx) ?? '').split('.');
  if (extra !== undefined || !isId(id) || !isSecret(secret)) {
    ctx.throw(401, 'Phone credential required.');
    return;
  }
  return { id, browserHash: hash(secret) };
}

const minute = 60 * 1000;
let rateWindow = 0;
const counters = new Map<string, number>();
function rateLimit(ctx: Context, key: string, limit: number) {
  const window = Math.floor(Date.now() / minute);
  if (window !== rateWindow) {
    counters.clear();
    rateWindow = window;
  }

  const count = counters.get(key) ?? 0;
  if (count >= limit || (count === 0 && counters.size >= 10000)) {
    ctx.set(
      'Retry-After',
      String(Math.ceil((minute - (Date.now() % minute)) / 1000)),
    );
    ctx.throw(429, 'Too many requests. Try again shortly.');
  }
  counters.set(key, count + 1);
}

function status(record: Desktop | null) {
  return {
    activeId: record?.active?.id ?? null,
    alertMode: record?.active?.alertMode ?? 'desktop',
    subscribed: Boolean(record?.active?.subscription),
    pendingId:
      record?.pending && record.pending.expiresAt > new Date()
        ? record.pending.id
        : null,
  };
}

router.get('/config', (ctx) => {
  ctx.body = { publicKey: vapidDetails().publicKey };
});

router.get('/desktop', async (ctx) => {
  ctx.body = status(
    await desktops().findOne(
      { _id: desktopId(ctx) },
      { projection: desktopStatusProjection },
    ),
  );
});

router.post('/invites', async (ctx) => {
  const _id = desktopId(ctx);
  rateLimit(ctx, `invite:${_id}`, 10);
  const { id, token } = jsonObject(ctx.request.body);
  if (!isId(id) || !isSecret(token)) {
    return ctx.throw(400, 'Invalid pairing invitation.');
  }

  const expiresAt = new Date(Date.now() + fiveMinutes);
  const record = await desktops().findOneAndUpdate(
    { _id },
    { $set: { pending: { id, enrollmentHash: hash(token), expiresAt } } },
    { upsert: true, returnDocument: 'after', projection: desktopStatusProjection },
  );
  ctx.status = 201;
  ctx.body = { ...status(record), expiresAt: expiresAt.toISOString() };
});

router.post('/claims', async (ctx) => {
  const { id, token } = jsonObject(ctx.request.body);
  if (!isId(id) || !isSecret(token)) {
    return ctx.throw(400, 'Invalid pairing code.');
  }

  const secret = randomBytes(32).toString('base64url');
  const result = await desktops().updateOne(
    {
      'pending.id': id,
      'pending.enrollmentHash': hash(token),
      'pending.expiresAt': { $gt: new Date() },
    },
    {
      $unset: { 'pending.enrollmentHash': '' },
      $set: { 'pending.browserHash': hash(secret) },
    },
  );
  if (!result.matchedCount) {
    ctx.throw(410, 'The pairing code expired or was already used.');
  }
  ctx.status = 201;
  ctx.body = { credential: `${id}.${secret}` };
});

router.get('/phone', async (ctx) => {
  const { id, browserHash } = browserIdentity(ctx);
  const active = await desktops().findOne({
    'active.id': id,
    'active.browserHash': browserHash,
  });
  if (active) {
    ctx.body = {
      paired: true,
      subscribed: Boolean(active.active.subscription),
      alertMode: active.active.alertMode ?? 'desktop',
      liveChannels: active.active.liveChannels ?? null,
    };
    return;
  }

  const pending = await desktops().findOne({
    'pending.id': id,
    'pending.browserHash': browserHash,
    'pending.expiresAt': { $gt: new Date() },
  });
  if (!pending) {
    ctx.throw(410, 'This pairing is no longer available.');
  }
  ctx.body = { paired: false, subscribed: false };
});

router.put('/alerts', async (ctx) => {
  const { id, browserHash } = browserIdentity(ctx);
  const { mode } = jsonObject(ctx.request.body);
  if (
    mode !== 'desktop' &&
    mode !== 'all' &&
    mode !== 'pinned' &&
    mode !== 'off'
  ) {
    return ctx.throw(400, 'Invalid phone alert setting.');
  }

  const result = await desktops().updateOne(
    { 'active.id': id, 'active.browserHash': browserHash },
    { $set: { 'active.alertMode': mode } },
  );
  if (!result.matchedCount) {
    ctx.throw(410, 'This pairing is no longer available.');
  }
  ctx.status = 204;
});

router.put('/live', async (ctx) => {
  const _id = desktopId(ctx);
  const { pairingId, iv, ciphertext } = jsonObject(ctx.request.body);
  if (
    !isId(pairingId) ||
    typeof iv !== 'string' ||
    !/^[A-Za-z0-9_-]{16}$/.test(iv) ||
    typeof ciphertext !== 'string' ||
    !/^[A-Za-z0-9_-]{23,600000}$/.test(ciphertext)
  ) {
    return ctx.throw(400, 'Invalid live-channel snapshot.');
  }

  const result = await desktops().updateOne(
    { _id, 'active.id': pairingId },
    {
      $set: {
        'active.liveChannels': { iv, ciphertext, updatedAt: new Date() },
      },
    },
  );
  if (!result.matchedCount) {
    ctx.throw(409, 'The phone pairing changed.');
  }
  ctx.status = 204;
});

router.put('/subscription', async (ctx) => {
  const { id, browserHash } = browserIdentity(ctx);
  const subscription = parsePushSubscription(ctx.request.body);
  if (!subscription) {
    ctx.throw(400, 'This push subscription is unsupported.');
  }
  const updated = await desktops().updateOne(
    { 'active.id': id, 'active.browserHash': browserHash },
    { $set: { 'active.subscription': subscription } },
  );
  if (!updated.matchedCount) {
    const activated = await desktops().updateOne(
      {
        'pending.id': id,
        'pending.browserHash': browserHash,
        'pending.expiresAt': { $gt: new Date() },
      },
      {
        $set: { active: { id, browserHash, subscription, sentIds: [] } },
        $unset: { pending: '' },
      },
    );
    if (!activated.matchedCount) {
      // A concurrent retry may have finished the activation.
      const current = await desktops().findOne({
        'active.id': id,
        'active.browserHash': browserHash,
      });
      if (!current) {
        ctx.throw(410, 'This pairing is no longer available.');
      }
    }
  }
  ctx.status = 204;
});

router.post('/events', async (ctx) => {
  const _id = desktopId(ctx);
  const { id, pairingId, iv, ciphertext } = jsonObject(ctx.request.body);
  if (
    !isId(id) ||
    !isId(pairingId) ||
    typeof iv !== 'string' ||
    !/^[A-Za-z0-9_-]{16}$/.test(iv) ||
    typeof ciphertext !== 'string' ||
    !/^[A-Za-z0-9_-]{23,3000}$/.test(ciphertext)
  ) {
    return ctx.throw(400, 'Invalid alert.');
  }

  const pairing = { _id, 'active.id': pairingId };
  const filter = {
    ...pairing,
    'active.subscription': { $exists: true },
    'active.sentIds': { $ne: id },
  };
  rateLimit(ctx, `publish:${_id}`, 120);

  const reserved = await desktops().findOneAndUpdate(
    filter,
    { $push: { 'active.sentIds': { $each: [id], $slice: -128 } } },
    { returnDocument: 'after', projection: { 'active.subscription': 1 } },
  );
  if (!reserved) {
    if (await desktops().findOne({ ...pairing, 'active.sentIds': id })) {
      ctx.status = 204;
      return;
    }
    ctx.throw(409, 'Enable notifications on the paired phone first.');
  }

  const subscription = reserved.active.subscription;
  const result = await forwardPush(
    subscription,
    JSON.stringify({ v: 1, id, pairingId, iv, ciphertext }),
    vapidDetails(),
  );
  if (
    result.status === 404 ||
    result.status === 410 ||
    result.reason === 'VapidPkHashMismatch'
  ) {
    await desktops().updateOne(
      {
        ...pairing,
        'active.subscription.endpoint': subscription.endpoint,
        'active.subscription.keys.auth': subscription.keys.auth,
      },
      { $unset: { 'active.subscription': '' } },
    );
    ctx.throw(410, 'The phone needs to re-enable notifications.');
  }
  if (
    result.status === undefined ||
    result.status < 200 ||
    result.status >= 300
  ) {
    console.warn(
      'companion_push_failed',
      result.status ?? 'no_http_response',
      result.reason ?? 'unknown',
    );
    ctx.status = 502;
    ctx.body = { error: pushErrorMessage(result) };
    return;
  }
  ctx.status = 204;
});

router.delete('/desktop', async (ctx) => {
  await desktops().deleteOne({ _id: desktopId(ctx) });
  ctx.status = 204;
});

const routes: Middleware = router.routes();
const assets = new Map([
  ['', ['index.html', 'html']],
  ['app.js', ['app.js', 'js']],
  ['live.js', ['live.js', 'js']],
  ['storage.js', ['storage.js', 'js']],
  ['sw.js', ['sw.js', 'js']],
  ['styles.css', ['styles.css', 'css']],
  [
    'manifest.webmanifest',
    ['manifest.webmanifest', 'application/manifest+json'],
  ],
  ['icon-192.png', ['icon-192.png', 'png']],
  ['icon-512.png', ['icon-512.png', 'png']],
]);

export const companionMiddleware: Middleware = async (ctx, next) => {
  if (ctx.path !== companionPath && !ctx.path.startsWith(`${companionPath}/`)) {
    await next();
    return;
  }

  ctx.set('Cache-Control', 'no-store');
  ctx.set('Referrer-Policy', 'no-referrer');
  ctx.set('X-Content-Type-Options', 'nosniff');
  ctx.set('Permissions-Policy', 'camera=(self), microphone=()');
  ctx.set(
    'Content-Security-Policy',
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  if (ctx.path.startsWith(`${apiPath}/`)) {
    try {
      if (!vapidDetails()) {
        ctx.throw(503, 'Companion push is unavailable on this server.');
      }
      const address = ctx.req.socket.remoteAddress ?? 'unknown';
      rateLimit(ctx, `requests:${address}`, 1200);
      if (
        ctx.path === `${apiPath}/claims` ||
        ctx.path === `${apiPath}/invites`
      ) {
        rateLimit(ctx, `enrollment:${address}`, 120);
      }
      const parseBody =
        ctx.path === `${apiPath}/live` ? parseLiveJson : parseJson;
      await parseBody(ctx, () => routes(ctx, async () => {}));
    } catch (error) {
      ctx.status = error.status ?? 500;
      ctx.body = {
        error:
          error.expose && ctx.status < 500
            ? error.message
            : 'Companion service unavailable.',
      };
      if (ctx.status >= 500) {
        console.warn('companion_request_failed', ctx.method, ctx.status);
      }
    }
    return;
  }

  if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
    ctx.status = 405;
    return;
  }
  if (ctx.path === companionPath) {
    ctx.redirect(`${companionPath}/`);
    return;
  }
  const asset = assets.get(ctx.path.slice(companionPath.length + 1));
  if (ctx.path === `${companionPath}/qr-decoder.js`) {
    ctx.type = 'js';
    ctx.body = createReadStream(require.resolve('jsqr'));
    return;
  }
  if (asset) {
    const [file, type] = asset;
    ctx.type = type;
    ctx.body = createReadStream(join(__dirname, '../companion', file));
  }
};
