import { sha256 } from "./signin.js";

/**
 * Interview keys in KV, named by the key's hash: reading the namespace must not be a way
 * to talk to the agent. The hash is also the key's public id in the admin API.
 */
const KEY_PREFIX = "key2:";
/**
 * Keys issued before the switch sit under the key itself. They live at most a day, so they
 * are read where they are and left to expire rather than rewritten: a copy made while an
 * admin revokes the original would bring the revoked key back.
 */
export const LEGACY_KEY_PREFIX = "key:";

export const keyName = (id) => `${KEY_PREFIX}${id}`;

/**
 * What the list shows instead of the key: enough to tell two apart on screen, not enough
 * to use. A list readable by anyone holding a session would otherwise hand out every live key.
 */
export function keyHint(token) {
  const prefix = token.startsWith("vibe_") ? "vibe_" : "";
  const body = token.slice(prefix.length);
  if (body.length <= 8) return `${prefix}…`;
  return `${prefix}${body.slice(0, 4)}…${body.slice(-4)}`;
}

/**
 * The record of a key that is in KV and not past its expiry, with its id; otherwise null.
 * KV drops an expired entry on its own, but not to the second and not at every location at
 * once, so the stored expiry is the one that counts. A record without one is not honoured:
 * every key is issued with an expiry, and there is no permanent one.
 */
export async function liveKey(token, env) {
  if (!token || !env.KEYS) return null;
  const id = await sha256(token);
  const raw = (await env.KEYS.get(keyName(id))) ?? (await env.KEYS.get(`${LEGACY_KEY_PREFIX}${token}`));
  if (raw === null) return null;
  const record = JSON.parse(raw);
  if (!(record.expiresAt > Date.now())) return null;
  return { id, record };
}

/** Every stored key as { name, id, hint }, whichever format it was written in. */
export async function storedKeys(env) {
  const [current, legacy] = await Promise.all([
    env.KEYS.list({ prefix: KEY_PREFIX }),
    env.KEYS.list({ prefix: LEGACY_KEY_PREFIX }),
  ]);
  const fromCurrent = current.keys.map(({ name }) => ({ name, id: name.slice(KEY_PREFIX.length), hint: null }));
  const fromLegacy = await Promise.all(
    legacy.keys.map(async ({ name }) => {
      const token = name.slice(LEGACY_KEY_PREFIX.length);
      return { name, id: await sha256(token), hint: keyHint(token) };
    }),
  );
  return [...fromCurrent, ...fromLegacy];
}

/** liveKey for a caller who holds only the id, e.g. through a socket ticket. */
export async function liveKeyById(id, env) {
  if (!id || !env.KEYS) return null;
  const name = await keyNameById(id, env);
  const raw = name && (await env.KEYS.get(name));
  if (!raw) return null;
  const record = JSON.parse(raw);
  return record.expiresAt > Date.now() ? { id, record } : null;
}

/** The KV name of the key whose id this is, or null. */
export async function keyNameById(id, env) {
  if ((await env.KEYS.get(keyName(id))) !== null) return keyName(id);
  // Legacy names are the key itself, so finding one by id takes a scan; keys are few.
  const { keys } = await env.KEYS.list({ prefix: LEGACY_KEY_PREFIX });
  for (const { name } of keys) {
    if ((await sha256(name.slice(LEGACY_KEY_PREFIX.length))) === id) return name;
  }
  return null;
}
