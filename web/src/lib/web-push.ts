/* WEBPUSH1 — browser Web Push subscription for Waggles web.
 *
 * CALL ONLY FROM A USER TAP. enableWebPush() asks the browser for notification
 * permission; asking on page load is what browsers punish, so the toggle
 * component is the only caller.
 *
 * Content-blind: the subscription (endpoint + two keys) is stored via the
 * comms_web_push_subscribe RPC. Message content never touches push.
 *
 * Needs NEXT_PUBLIC_VAPID_PUBLIC_KEY (the PUBLIC half of the VAPID pair; the
 * private half is an edge secret the owner sets, never in the client).
 */

import { getBrowserClient } from '@/lib/supabase/client';

export type WebPushResult =
  | 'ok'
  | 'unsupported'
  | 'ios-needs-home-screen'
  | 'no-key'
  | 'denied'
  | 'error';

const VAPID_PUBLIC = (process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? '').trim();

/** True on iPhone/iPad Safari outside the Home Screen app — where Web Push is not offered. */
export function isIosOutsideHomeScreen(): boolean {
  if (typeof window === 'undefined') return false;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  return ios && !standalone;
}

/** Whether this browser can offer Web Push at all right now. */
export function webPushSupported(): boolean {
  if (typeof window === 'undefined') return false;
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function urlBase64ToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const b64 = (b64url + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToUrlBase64(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Whether this browser already holds a live subscription for this worker. */
export async function currentWebPushSubscribed(): Promise<boolean> {
  if (!webPushSupported()) return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    return (await reg.pushManager.getSubscription()) !== null;
  } catch {
    return false;
  }
}

/** Ask for permission, subscribe this browser, and store the subscription. User-tap only. */
export async function enableWebPush(): Promise<WebPushResult> {
  if (!webPushSupported()) {
    return isIosOutsideHomeScreen() ? 'ios-needs-home-screen' : 'unsupported';
  }
  if (!VAPID_PUBLIC) return 'no-key';
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return 'denied';

    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    const sub =
      existing ??
      (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToBytes(VAPID_PUBLIC),
      }));

    const endpoint = sub.endpoint;
    const p256dh = bytesToUrlBase64(sub.getKey('p256dh'));
    const auth = bytesToUrlBase64(sub.getKey('auth'));
    if (!endpoint || !p256dh || !auth) return 'error';

    const { error } = await getBrowserClient().rpc('comms_web_push_subscribe', {
      p_endpoint: endpoint,
      p_p256dh: p256dh,
      p_auth_secret: auth,
    });
    if (error) return 'error';
    return 'ok';
  } catch {
    return 'error';
  }
}
