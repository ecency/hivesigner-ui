// Sign and broadcast a parsed sign request, on top of @ecency/sdk/hive.
//
// The parsed operations still carry the `__signer` placeholder in fields the
// schema defaulted (e.g. a vote's `voter`, a transfer's `from`); it is resolved
// to the signing account here, the same substitution the Nuxt app did at sign
// time. ref_block_num / ref_block_prefix / expiration are filled by the SDK's
// Transaction.addOperation (it fetches dynamic global properties via the
// failover callRPC), so this module does not touch them.
import {
  nodeCallCounts,
  PrivateKey,
  RPCError,
  Transaction,
} from '@ecency/sdk/hive';
import i18n from '@/i18n';
import { findTransaction, getDynamicGlobalProperties } from './hive';
import type { Operation, UnresolvedTx } from './hive-uri';

const SIGNER = /__signer/g;

/**
 * Replace the `__signer` placeholder with `username` throughout a value. Matches
 * hive-uri's resolver: it replaces every occurrence inside any string, not only
 * an exact "__signer" value - a follow custom_json embeds it inside the `json`
 * string (e.g. {"follower":"__signer",...}), which an exact-match would miss.
 */
function resolvePlaceholders(value: unknown, username: string): unknown {
  // A function replacer: a string replacement would reinterpret `$&` / `$1`
  // patterns, and `username` can come from the caller-supplied `s` param.
  if (typeof value === 'string') return value.replace(SIGNER, () => username);
  if (Array.isArray(value))
    return value.map((v) => resolvePlaceholders(v, username));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value))
      out[k] = resolvePlaceholders(v, username);
    return out;
  }
  return value;
}

/** The operations with every `__signer` resolved to the account name. */
export function resolveSigner(
  operations: Operation[],
  username: string,
): Operation[] {
  return operations.map(([name, payload]) => [
    name,
    resolvePlaceholders(payload, username) as Record<string, unknown>,
  ]);
}

/** The chain writes its times in UTC without saying so. */
const chainTime = (time: unknown) => Date.parse(`${time}Z`);

/** A whole pre-built transaction with `__signer` resolved throughout. */
function resolveTx(tx: UnresolvedTx, username: string): UnresolvedTx {
  return resolvePlaceholders(tx, username) as UnresolvedTx;
}

export interface BroadcastOutcome {
  id: string;
  blockNum?: number;
  trxNum?: number;
  /** Present for a sign-only (no_broadcast) result. */
  signature?: string;
}

/**
 * Build an unsigned transaction. `operations` are the PROCESSED operations that
 * the confirm screen displays; they are always what gets signed, so the user
 * signs exactly what they saw.
 *
 * For a /sign/tx request `preservedTx` supplies the caller's own
 * ref_block_num / ref_block_prefix / expiration, so a co-signer's signature
 * applies to the caller's TAPOS window. Only those three fields plus any
 * existing `signatures` are taken: the caller's object is attacker-controlled
 * and anything else in it (notably `extensions`, which the serializer DOES
 * include in the signed digest) would be signed without ever being displayed.
 * `extensions` is therefore forced empty.
 *
 * Note the resulting tx id matches the caller's only when schema processing
 * changed nothing; processing normalises amounts, truncates memos and injects
 * defaults, so a multisig integrator must read the id back from the result
 * rather than assume it equals the id of the tx they sent.
 */
async function buildTx(
  operations: Operation[],
  username: string,
  preservedTx?: UnresolvedTx,
): Promise<Transaction> {
  if (preservedTx) {
    // Otherwise the SDK signs the year 1970 instead.
    if (Number.isNaN(chainTime(preservedTx.expiration)))
      throw new Error(i18n.t('errors.unknown'));
    const existing = preservedTx.signatures;
    const tx = resolveTx(
      {
        ref_block_num: preservedTx.ref_block_num,
        ref_block_prefix: preservedTx.ref_block_prefix,
        expiration: preservedTx.expiration,
        extensions: [],
        operations,
        ...(Array.isArray(existing) &&
        existing.every((s) => typeof s === 'string')
          ? { signatures: existing }
          : {}),
      },
      username,
    );
    return new Transaction({ transaction: tx as never });
  }
  const tx = new Transaction();
  for (const [name, payload] of resolveSigner(operations, username)) {
    // The SDK types operation names/payloads narrowly; our ops come from a
    // decoded URL, so cast at this boundary.
    await tx.addOperation(name as never, payload as never);
  }
  return tx;
}

function signatures(tx: Transaction): string[] {
  const inner = tx.transaction as { signatures?: string[] };
  if (!inner.signatures) inner.signatures = [];
  return inner.signatures;
}

/**
 * Sign WITHOUT broadcasting (a no_broadcast / `nb` request): the caller asked
 * only for a signature. Returns the tx id and the signature THIS key added
 * (not signatures[0], which for a partially-signed multisig tx is another
 * party's signature).
 */
export async function signOperations(
  operations: Operation[],
  wif: string,
  username: string,
  preservedTx?: UnresolvedTx,
): Promise<BroadcastOutcome> {
  const tx = await buildTx(operations, username, preservedTx);
  const before = signatures(tx).length;
  tx.sign(PrivateKey.fromString(wif));
  return { id: tx.digest().txId, signature: signatures(tx)[before] };
}

export type Settled = 'included' | 'expired' | 'unknown';

/**
 * The transaction left, its answer was lost, and nobody could be asked: it may
 * be on chain. Whoever says "it failed" here makes the user pay a second time.
 */
export class UnclearOutcome extends Error {
  constructor(
    readonly id: string,
    /** Asks the chain once more. */
    readonly settle: () => Promise<Settled>,
    options?: ErrorOptions,
  ) {
    super(i18n.t('sign.unclear_hint'), options);
    this.name = 'UnclearOutcome';
    // Screens without a place of their own for it show the message alone.
    if (this.answer) this.message += ` ${this.answer}`;
  }

  /** What the last node said, when one did. */
  get answer(): string | undefined {
    return this.cause instanceof RPCError ? this.cause.message : undefined;
  }
}

/**
 * How long somebody watches a button before they reload and pay again. The SDK
 * goes on: it looks for the transaction until that has expired, which with the
 * expiration of a /sign/tx link can be a day.
 */
const LONGEST_WAIT_MS = 45_000;
/** Of that: two nodes that do not answer (15 seconds each) and one that does. */
const LONGEST_SENDING_MS = 35_000;
/** A block. */
const CHECK_INTERVAL_MS = 3_000;
/** The chain takes nothing that expires later than this. */
const LONGEST_EXPIRATION_MS = 24 * 3600_000;

function noLongerThan<T>(ms: number, answer: Promise<T>): Promise<T> {
  return Promise.race([
    answer,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('No answer from the nodes.')), ms);
    }),
  ]);
}

/**
 * The chain does not want it: every node would say so. Any other answer is of
 * one node or its gateway only, and does not say whether the transaction had
 * been passed on by then, or whether the node asked before took it: one that is
 * behind does not know the block it refers to, a busy one does not look at it, and
 * clocks differ.
 */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof RPCError &&
    (error.code === -32003 ||
      /^(Assert Exception|missing required|Bad Cast|Parse Error)/i.test(
        error.message,
      )) &&
    !/(tapos|transaction expiration) exception|could not find|unable to acquire/i.test(
      error.message,
    )
  );
}

/** What the chain calls it; empty when nobody could be asked. */
async function statusOf(id: string, expiration: number): Promise<string> {
  try {
    const time = new Date(expiration).toISOString().slice(0, 19);
    return (await findTransaction(id, time))?.status ?? '';
  } catch {
    return '';
  }
}

/** Requests that a node did not answer well, since the page was opened. */
const failures = () =>
  Object.values(nodeCallCounts()).reduce((sum, { failed }) => sum + failed, 0);

async function lookUp(id: string, expiration: number): Promise<Settled> {
  const status = await statusOf(id, expiration);
  if (/^within_.*_block$/.test(status)) return 'included';
  if (status === 'expired_irreversible') return 'expired';
  return 'unknown';
}

/**
 * What this browser sent for a link.
 *
 * A transaction that a link brought, by its id: the expiration and a mark of who
 * sent it. Approved again it is the same transaction, and a node that refuses it
 * then says nothing about what became of it before.
 *
 * Any other request, by what it asks for: the expiration and the id. Approved
 * again it would be another transaction, beside one that may be on chain. So it
 * stays until it failed for certain, or its success was seen. Then it is marked as
 * seen: another tab may be about to send the same.
 *
 * One entry each, as another tab can write its own meanwhile.
 */
const SENT_KEY = 'hs_sent:';

function sentMark(what: string): string | null {
  try {
    return localStorage.getItem(SENT_KEY + what);
  } catch {
    return null;
  }
}

function keepSent(what: string, mark: string | null) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(SENT_KEY)) continue;
      const end = Number.parseInt(localStorage.getItem(key) ?? '', 10);
      // A day longer than a block can take it: the clock of the device may be
      // wrong, and the chain may not have been asked yet.
      if (!(end + LONGEST_EXPIRATION_MS > Date.now()))
        localStorage.removeItem(key);
    }
    if (mark) localStorage.setItem(SENT_KEY + what, mark);
    else localStorage.removeItem(SENT_KEY + what);
  } catch {
    // Without storage a reload forgets it.
  }
}

/** What one tab writes takes a moment to be seen by the others. */
const UNTIL_SEEN_MS = 200;
/** A tab that sleeps can hold up the others. */
const LONGEST_TURN_MS = 3_000;

/** For a step that reads and writes: the tabs take turns, where the browser knows how. */
function inTurn(name: string, step: () => void): Promise<void> {
  const run = () => new Promise<void>((done) => done(step()));
  if (!navigator.locks) return run();
  return new Promise((done) => {
    const late = new AbortController();
    setTimeout(() => late.abort(), LONGEST_TURN_MS);
    navigator.locks
      .request(name, { signal: late.signal }, () => {
        done(run());
        return new Promise((next) => setTimeout(next, UNTIL_SEEN_MS));
      })
      .catch(() => done(run()));
  });
}

/** It failed for certain. Not one that was sent for the same request since. */
function forget(request: string | undefined, mark: string) {
  if (request && sentMark(request) === mark) keepSent(request, null);
}

const SEEN = ' seen';

/** The user knows that it went through: asked for once more, it is on purpose. */
export function successSeen(request: string | undefined, id: string) {
  const mark = request && sentMark(request);
  if (mark && mark.split(' ')[1] === id && !mark.endsWith(SEEN))
    keepSent(request, mark + SEEN);
}

/** `mark` as it is kept for a request that is no prepared transaction. */
function openRequest(
  request: string | undefined,
  mark: string,
  cause?: unknown,
): UnclearOutcome {
  const [expiration, id] = mark.split(' ');
  const settle = async () => {
    const settled = await lookUp(id, Number(expiration));
    if (settled === 'expired') forget(request, mark);
    return settled;
  };
  return new UnclearOutcome(id, settle, { cause });
}

/** What was sent for this request before, when nobody knows what became of it. */
export function openOutcome(request?: string): UnclearOutcome | null {
  const mark = request && sentMark(request);
  // After a day the nodes no longer know, and what expires more than a day from now
  // was built by a clock that was wrong, and no node took it: asking again would
  // never end.
  return mark &&
    !mark.endsWith(SEEN) &&
    Math.abs(Number.parseInt(mark, 10) - Date.now()) < LONGEST_EXPIRATION_MS
    ? openRequest(request, mark)
    : null;
}

/**
 * Build, sign and broadcast the operations through the SDK failover client.
 * `username` resolves `__signer`. Throws the node's error on rejection, and
 * UnclearOutcome when nobody knows whether the transaction arrived. `request`
 * says what is asked for, so that it is not sent again while that is so.
 */
export async function broadcastOperations(
  operations: Operation[],
  wif: string,
  username: string,
  preservedTx?: UnresolvedTx,
  request?: string,
): Promise<BroadcastOutcome> {
  const before = request && sentMark(request);
  // Here, or in another tab since the click, whatever became of it there.
  const throwOpen = () => {
    const mark = request && sentMark(request);
    const open =
      mark && mark !== before
        ? openRequest(request, mark)
        : openOutcome(request);
    if (open) throw open;
  };
  // It also comes before an error, which would read as if the one that was sent had
  // failed.
  const tx = await buildTx(operations, username, preservedTx).finally(
    throwOpen,
  );
  const { txId } = tx.digest();
  const expiration = chainTime(tx.transaction?.expiration);
  // Read each time: another tab can send it meanwhile.
  const wasSent = () => sentMark(txId) !== null;
  // With a number of its own, to see that nobody else sent it since.
  const mine = `${expiration} ${preservedTx ? Math.random() : txId}`;
  const unclear = (cause?: unknown) =>
    preservedTx
      ? new UnclearOutcome(txId, () => lookUp(txId, expiration), { cause })
      : openRequest(request, mine, cause);
  if (preservedTx) {
    // Asked before anything is sent, as buildTx does for the others: without a
    // connection, or too late, a failure is just that. Unless it was sent before.
    const chain = await getDynamicGlobalProperties().catch((e) => {
      throw wasSent() ? unclear(e) : e;
    });
    // A node can answer with nothing. Then the clock of the device has to do.
    const now = chainTime(chain?.time) || Date.now();
    if (expiration <= now) {
      // The same link may have been approved before.
      const settled = await lookUp(txId, expiration);
      if (settled === 'included') return { id: txId };
      // After a day the nodes no longer know: asking again would never end.
      if (
        settled === 'unknown' &&
        wasSent() &&
        now < expiration + LONGEST_EXPIRATION_MS
      )
        throw unclear();
      throw new Error(
        i18n.t(settled === 'expired' ? 'sign.expired' : 'sign.expired_before'),
      );
    }
    // By both clocks, as a node can be behind. No node would take it now, but one
    // could a moment later.
    if (expiration - Math.max(now, Date.now()) > LONGEST_EXPIRATION_MS)
      throw wasSent() ? unclear() : new Error(i18n.t('sign.expires_too_late'));
  }
  tx.sign(PrivateKey.fromString(wif));
  const isFirst = !wasSent();
  if (preservedTx) keepSent(txId, mine);
  else if (request)
    await inTurn(SENT_KEY + request, () => {
      throwOpen();
      keepSent(request, mine);
    });
  // Not the time of day: that can be set meanwhile.
  const until = performance.now() + LONGEST_WAIT_MS;
  const failuresBefore = failures();
  try {
    const result = (await noLongerThan(LONGEST_SENDING_MS, tx.broadcast())) as {
      id?: string;
      tx_id?: string;
      block_num?: number;
      trx_num?: number;
    };
    return {
      id: result.id ?? result.tx_id ?? txId,
      blockNum: result.block_num,
      trxNum: result.trx_num,
    };
  } catch (e) {
    const inTime = <T>(answer: Promise<T>) =>
      noLongerThan(until - performance.now(), answer);
    // A refusal settles it only when no node was asked before that gave no answer:
    // that one may have taken it, and another one can be behind and not know it.
    if (isRefusal(e) && failures() === failuresBefore && isFirst) {
      // What a link brought may have been sent before. This ends by itself, and
      // is not cut: after a sleep of the page there would be no time left to ask.
      const status = preservedTx ? await statusOf(txId, expiration) : '';
      const isAlone = (sentMark(txId) ?? mine) === mine;
      if (!/^within_/.test(status) && isAlone) {
        // No node has it.
        if (preservedTx) keepSent(txId, null);
        forget(request, mine);
        throw e;
      }
    }
    const look = () =>
      inTime(lookUp(txId, expiration)).catch((): Settled => 'unknown');
    let settled = await look();
    while (
      settled === 'unknown' &&
      performance.now() + CHECK_INTERVAL_MS < until
    ) {
      await new Promise((resolve) => setTimeout(resolve, CHECK_INTERVAL_MS));
      settled = await look();
    }
    if (settled === 'expired') forget(request, mine);
    if (settled === 'included') return { id: txId };
    if (settled === 'expired')
      throw new Error(i18n.t('sign.expired'), { cause: e });
    throw unclear(e);
  }
}
