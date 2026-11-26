/**
 * TALK_KEYROT1 - real-libsodium unit tests for the conversation-key epoch logic.
 *
 *   cd REBELUTION.talk && node --test src/lib/keyEpochCore.test.ts
 *
 * Headless Node (types stripped), no DB. Excluded from tsconfig by the test-file glob.
 * The "wire" is simulated with the SAME primitives e2ee.ts uses: crypto_box_seal for the
 * per-device copy, XChaCha20-Poly1305 for the body.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sodium from 'libsodium-wrappers-sumo';
import {
  decryptAnyEpoch,
  epochsNewestFirst,
  newestKey,
  nextAttemptEpoch,
  nextEpoch,
  rotationTargets,
  shouldRotate,
  type Keyring,
} from './keyEpochCore.ts';

const ready = sodium.ready;

function enc(ck: Uint8Array, msg: string): Uint8Array {
  const n = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_string(msg), null, null, n, ck);
  const out = new Uint8Array(n.length + ct.length);
  out.set(n, 0);
  out.set(ct, n.length);
  return out;
}
function open(ck: Uint8Array, packed: Uint8Array): string {
  const npub = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  return sodium.to_string(
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, packed.slice(npub), null, packed.slice(0, npub), ck),
  );
}
const newCk = () => sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
function device(beeId: string, deviceId: string) {
  const kp = sodium.crypto_box_keypair();
  return { beeId, deviceId, publicKey: kp.publicKey, privateKey: kp.privateKey };
}
type Dev = ReturnType<typeof device>;
/** What the server would store: one sealed copy per target device per epoch. */
function sealTo(targets: Dev[], ck: Uint8Array) {
  return targets.map((d) => ({ d, sealed: sodium.crypto_box_seal(ck, d.publicKey) }));
}
/** A device's keyring from the rows sealed to it. */
function ringFor(me: Dev, rows: Map<number, { d: Dev; sealed: Uint8Array }[]>): Keyring {
  const ring: Keyring = new Map();
  for (const [epoch, copies] of rows) {
    for (const c of copies) {
      if (c.d !== me) continue;
      ring.set(epoch, sodium.crypto_box_seal_open(c.sealed, me.publicKey, me.privateKey));
    }
  }
  return ring;
}

test('nextEpoch is one past the highest visible epoch, 1 when none', () => {
  assert.equal(nextEpoch([]), 1);
  assert.equal(nextEpoch([1]), 2);
  assert.equal(nextEpoch([1, 3, 2]), 4);
  assert.equal(nextEpoch(new Set([5]).values()), 6);
});

test('newestKey / epochsNewestFirst pick the highest epoch', async () => {
  await ready;
  const a = newCk();
  const b = newCk();
  const ring: Keyring = new Map([
    [1, a],
    [3, b],
  ]);
  assert.equal(newestKey(ring)?.epoch, 3);
  assert.equal(sodium.to_hex(newestKey(ring)!.ck), sodium.to_hex(b));
  assert.deepEqual(epochsNewestFirst(ring), [3, 1]);
  assert.equal(newestKey(new Map()), null);
});

test('removal: the removed member cannot read epoch+1; remaining members read old AND new', async () => {
  await ready;
  const owner = device('owner', 'od');
  const bob = device('bob', 'bd');
  const carol = device('carol', 'cd');
  const everyone = [owner, bob, carol];

  // epoch 1, all three
  const ck1 = newCk();
  const rows = new Map<number, { d: Dev; sealed: Uint8Array }[]>();
  rows.set(1, sealTo(everyone, ck1));
  const before = enc(ck1, 'hello everyone');

  // owner removes carol, rotates to the REMAINING members only
  const remaining = ['owner', 'bob'];
  const targets = rotationTargets(remaining, everyone);
  assert.deepEqual(targets.map((t) => t.beeId), ['owner', 'bob']);
  const ck2 = newCk();
  rows.set(2, sealTo(targets, ck2));
  const after = enc(ck2, 'carol is gone');

  const ownerRing = ringFor(owner, rows);
  const bobRing = ringFor(bob, rows);
  const carolRing = ringFor(carol, rows);

  assert.equal(newestKey(ownerRing)?.epoch, 2);
  // remaining members: history (epoch 1) and the new message (epoch 2) both open
  for (const ring of [ownerRing, bobRing]) {
    assert.equal((await decryptAnyEpoch(ring, (ck) => open(ck, before))).value, 'hello everyone');
    const r = await decryptAnyEpoch(ring, (ck) => open(ck, after));
    assert.equal(r.value, 'carol is gone');
    assert.equal(r.epoch, 2);
  }
  // removed member: still reads the OLD epoch (history) but NOT the new one
  assert.equal(carolRing.size, 1);
  assert.equal((await decryptAnyEpoch(carolRing, (ck) => open(ck, before))).value, 'hello everyone');
  await assert.rejects(decryptAnyEpoch(carolRing, (ck) => open(ck, after)));
});

test('a rotation sealed to the removed member would be a leak: rotationTargets drops them even if their key row exists', async () => {
  await ready;
  const a = device('a', '1');
  const b = device('b', '1');
  const b2 = device('b', '2');
  const gone = device('gone', '1');
  const gone2 = device('gone', '2');
  const t = rotationTargets(['a', 'b'], [a, b, b2, gone, gone2, b]); // b listed twice
  assert.deepEqual(t.map((x) => `${x.beeId}/${x.deviceId}`), ['a/1', 'b/1', 'b/2']);
});

test('multi-device: every remaining device of a remaining member gets the new epoch', async () => {
  await ready;
  const phone = device('bob', 'phone');
  const laptop = device('bob', 'laptop');
  const owner = device('owner', 'od');
  const gone = device('gone', 'gd');
  const rows = new Map<number, { d: Dev; sealed: Uint8Array }[]>();
  const ck1 = newCk();
  rows.set(1, sealTo([owner, phone, laptop, gone], ck1));
  const ck2 = newCk();
  rows.set(2, sealTo(rotationTargets(['owner', 'bob'], [owner, phone, laptop, gone]), ck2));
  assert.equal(newestKey(ringFor(phone, rows))?.epoch, 2);
  assert.equal(newestKey(ringFor(laptop, rows))?.epoch, 2);
  assert.equal(newestKey(ringFor(gone, rows))?.epoch, 1, 'removed device stays on epoch 1');
});

test('two removals in a row: epochs 2 then 3, the first-removed member holds neither', async () => {
  await ready;
  const owner = device('owner', 'od');
  const bob = device('bob', 'bd');
  const carol = device('carol', 'cd');
  const dave = device('dave', 'dd');
  const all = [owner, bob, carol, dave];
  const rows = new Map<number, { d: Dev; sealed: Uint8Array }[]>();
  rows.set(1, sealTo(all, newCk()));
  rows.set(2, sealTo(rotationTargets(['owner', 'bob', 'dave'], all), newCk())); // carol removed
  rows.set(3, sealTo(rotationTargets(['owner', 'bob'], all), newCk())); // dave removed
  assert.equal(newestKey(ringFor(carol, rows))?.epoch, 1);
  assert.equal(newestKey(ringFor(dave, rows))?.epoch, 2, 'dave read epoch 2 before his own removal, never 3');
  assert.equal(newestKey(ringFor(bob, rows))?.epoch, 3);
  assert.equal(nextEpoch(ringFor(bob, rows).keys()), 4);
});

test('race: a refused epoch makes the loser go one PAST the highest visible, bounded', () => {
  assert.equal(nextAttemptEpoch(3, 1), 4);
  assert.equal(nextAttemptEpoch(3, 2), 4);
  assert.equal(nextAttemptEpoch(3, 3), null, 'gives up after maxAttempts');
  assert.equal(nextAttemptEpoch(0, 1), 1);
});

test('shouldRotate: owed by server flag OR local pending, never without a held key', () => {
  assert.equal(shouldRotate({ serverFlag: true, localPending: false, holdsKey: true }), true);
  assert.equal(shouldRotate({ serverFlag: false, localPending: true, holdsKey: true }), true);
  assert.equal(shouldRotate({ serverFlag: false, localPending: false, holdsKey: true }), false);
  assert.equal(shouldRotate({ serverFlag: true, localPending: true, holdsKey: false }), false, 'keyless device must not mint');
});

test('leave: next sender rotates; the leaver (no longer a participant) is excluded', async () => {
  await ready;
  const bob = device('bob', 'bd');
  const carol = device('carol', 'cd'); // leaves
  const rows = new Map<number, { d: Dev; sealed: Uint8Array }[]>();
  rows.set(1, sealTo([bob, carol], newCk()));
  // server flagged rotation needed on leave; bob (next sender) rotates to remaining = [bob]
  assert.equal(shouldRotate({ serverFlag: true, localPending: false, holdsKey: true }), true);
  rows.set(2, sealTo(rotationTargets(['bob'], [bob, carol]), newCk()));
  assert.equal(newestKey(ringFor(bob, rows))?.epoch, 2);
  assert.equal(newestKey(ringFor(carol, rows))?.epoch, 1);
});

test('decryptAnyEpoch on an empty keyring rejects (caller maps it to keyPending, not undecryptable)', async () => {
  await assert.rejects(decryptAnyEpoch(new Map(), () => 'x'), /no conversation key held/);
});
