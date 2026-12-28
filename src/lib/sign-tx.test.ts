import { PrivateKey, Transaction } from '@ecency/sdk/hive';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Operation } from './hive-uri';
import {
  broadcastOperations,
  resolveSigner,
  signOperations,
  UnclearOutcome,
} from './sign-tx';

describe('resolveSigner', () => {
  it('replaces __signer with the account name in a vote', () => {
    const ops: Operation[] = [
      ['vote', { voter: '__signer', author: 'a', permlink: 'p', weight: 1 }],
    ];
    expect(resolveSigner(ops, 'alice')).toEqual([
      ['vote', { voter: 'alice', author: 'a', permlink: 'p', weight: 1 }],
    ]);
  });

  it('replaces __signer in the from-field', () => {
    const ops: Operation[] = [
      [
        'transfer',
        { from: '__signer', to: 'bob', amount: '1.000 HIVE', memo: 'x' },
      ],
    ];
    expect(resolveSigner(ops, 'alice')[0][1].from).toBe('alice');
  });

  it('recurses into nested arrays and objects', () => {
    const ops: Operation[] = [
      [
        'custom_json',
        { required_posting_auths: ['__signer'], id: 'x', json: '{}' },
      ],
    ];
    expect(resolveSigner(ops, 'alice')[0][1].required_posting_auths).toEqual([
      'alice',
    ]);
  });

  it('replaces __signer EMBEDDED in a custom_json json string (follow op)', () => {
    // A follow custom_json carries the follower inside the json STRING, not as a
    // top-level field; an exact-match replace would leave it as __signer.
    const json = JSON.stringify([
      'follow',
      { follower: '__signer', following: 'bob', what: ['blog'] },
    ]);
    const ops: Operation[] = [['custom_json', { id: 'follow', json }]];
    const out = resolveSigner(ops, 'alice')[0][1].json as string;
    expect(out).toContain('"follower":"alice"');
    expect(out).not.toContain('__signer');
  });

  it('leaves operations without a placeholder unchanged', () => {
    const ops: Operation[] = [
      ['vote', { voter: 'someone', author: 'a', permlink: 'p', weight: 1 }],
    ];
    expect(resolveSigner(ops, 'alice')).toEqual(ops);
  });
});

describe('signing a /sign/tx request (preserved header)', () => {
  // A preserved header supplies ref_block/expiration, so this path needs no
  // chain read and the real SDK can sign it in a unit test.
  const header = {
    ref_block_num: 1234,
    ref_block_prefix: 987654321,
    expiration: '2035-01-01T00:00:00',
    extensions: [] as unknown[],
  };
  const ops: Operation[] = [
    [
      'vote',
      { voter: '__signer', author: 'alice', permlink: 'p', weight: 10000 },
    ],
  ];
  const wif = PrivateKey.fromLogin(
    'hivesignertest',
    'password123',
    'posting',
  ).toString();

  /** The tx id of the same operations under a clean, extension-free header. */
  function expectedTxId(): string {
    const tx = new Transaction({
      transaction: {
        ...header,
        operations: resolveSigner(ops, 'alice'),
      } as never,
    });
    return tx.digest().txId;
  }

  it('signs the DISPLAYED operations, not the raw ones the caller sent', async () => {
    const out = await signOperations(
      resolveSigner(ops, 'alice'),
      wif,
      'alice',
      {
        ...header,
        // The caller's own (unprocessed) operations differ from the displayed set.
        operations: [
          [
            'vote',
            { voter: '__signer', author: 'attacker', permlink: 'x', weight: 1 },
          ],
        ],
      } as never,
    );
    expect(out.id).toBe(expectedTxId());
    expect(out.signature).toBeTruthy();
  });

  it('never signs caller-supplied transaction extensions', async () => {
    // extensions ARE part of the signed digest, so if they survived, the tx id
    // would differ from the clean-header id.
    const out = await signOperations(
      resolveSigner(ops, 'alice'),
      wif,
      'alice',
      {
        ...header,
        extensions: ['attacker-controlled-bytes'],
        operations: ops,
      } as never,
    );
    expect(out.id).toBe(expectedTxId());
  });

  it('returns the signature THIS key added, not a co-signer already on the tx', async () => {
    const other = 'deadbeef'.repeat(16);
    const out = await signOperations(
      resolveSigner(ops, 'alice'),
      wif,
      'alice',
      {
        ...header,
        signatures: [other],
        operations: ops,
      } as never,
    );
    expect(out.signature).toBeTruthy();
    expect(out.signature).not.toBe(other);
  });
});

describe('a broadcast whose answer is lost', () => {
  const wif = PrivateKey.fromLogin('alice', 'a password', 'active').toString();
  const pay: Operation[] = [
    ['transfer', { from: 'alice', to: 'bob', amount: '1.000 HIVE', memo: '' }],
  ];
  /** What the chain tells about a transaction, by its id. */
  let status: string | undefined;
  /** What a node says when the transaction arrives. */
  let onArrival: (id: number) => Response;
  let expiration = '';
  const taken: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-24T12:00:00Z') });
    status = undefined;
    taken.length = 0;
    onArrival = () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init.body));
      const answer = (result: unknown) =>
        Response.json({ jsonrpc: '2.0', id, result });
      if (/broadcast/.test(method)) {
        taken.push(JSON.stringify(params[0].signatures ?? params));
        expiration = params[0].expiration;
        return onArrival(id);
      }
      if (/find_transaction/.test(method)) {
        if (!status) throw new TypeError('Failed to fetch');
        return answer({ status });
      }
      return answer({
        head_block_number: 100_000_000,
        head_block_id: '05f5e1000123456789abcdef0123456789abcdef',
        time: new Date().toISOString().slice(0, 19),
        last_irreversible_block_num: 99_999_990,
      });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const send = async () => {
    const sent = broadcastOperations(pay, wif, 'alice').then(
      (outcome) => outcome,
      (error) => error,
    );
    await vi.advanceTimersByTimeAsync(180_000);
    return sent;
  };

  it('is a success when the transaction is in a block', async () => {
    status = 'within_reversible_block';
    const outcome = await send();
    expect(outcome).toMatchObject({ id: expect.stringMatching(/^\w{40}$/) });
    expect(new Set(taken).size).toBe(1);
  });

  it('is a failure when the chain says that it expired', async () => {
    status = 'expired_irreversible';
    const outcome = await send();
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(UnclearOutcome);
  });

  it('is neither while nobody can be asked, and can be asked about later', async () => {
    const outcome = await send();
    expect(outcome).toBeInstanceOf(UnclearOutcome);
    expect(outcome.id).toMatch(/^\w{40}$/);
    const settle = async () => {
      const settled = outcome.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      return settled;
    };
    expect(await settle()).toBe('unknown');
    status = 'within_irreversible_block';
    expect(await settle()).toBe('included');
    status = 'expired_reversible';
    expect(await settle()).toBe('expired');
    // Known to the node, but in no block yet.
    status = 'within_mempool';
    expect(await settle()).toBe('unknown');
    status = 'too_old';
    expect(await settle()).toBe('unknown');
    expect(new Set(taken).size).toBe(1);
  });

  const refused = (code: number, message: string) => (id: number) =>
    Response.json({ jsonrpc: '2.0', id, error: { code, message } });

  it('is a failure at once when the chain refuses it', async () => {
    for (const refusal of [
      refused(-32003, 'Assert Exception:balance >= amount: no funds'),
      refused(-32000, 'missing required active authority:Missing Active'),
      refused(-32602, 'Invalid params: no funds'),
    ]) {
      onArrival = refusal;
      const before = Date.now();
      let at = 0;
      const sent = broadcastOperations(pay, wif, 'alice').catch((error) => {
        at = Date.now();
        return error;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await sent).not.toBeInstanceOf(UnclearOutcome);
      expect((await sent).message).toMatch(/no funds|Missing Active/);
      expect(at - before).toBeLessThan(5_000);
    }
  });

  it('is unclear when a node broke down on it instead of refusing it', async () => {
    for (const breakdown of [
      () => new Response('Bad gateway', { status: 502 }),
      refused(-32603, 'Internal Error'),
      refused(1000, 'Request Timeout'),
      () => {
        throw new TypeError('The network connection was lost.');
      },
    ]) {
      onArrival = breakdown;
      status = undefined;
      expect(await send()).toBeInstanceOf(UnclearOutcome);
      status = 'within_reversible_block';
      expect(await send()).toMatchObject({ id: expect.any(String) });
    }
  });

  it('is a failure on a device that is offline: nothing left it', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    onArrival = () => {
      throw new TypeError('Failed to fetch');
    };
    expect((await send()).message).toBe('Failed to fetch');
  });

  it('does not wait for hours when the link brought a late expiration', async () => {
    const answer = broadcastOperations(pay, wif, 'alice', {
      ref_block_num: 1,
      ref_block_prefix: 2,
      expiration: '2026-12-25T11:00:00',
      extensions: [],
      operations: pay,
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(45_000);
    const outcome = await Promise.race([answer, 'still waiting']);
    expect(expiration).toBe('2026-12-25T11:00:00');
    expect(outcome).toBeInstanceOf(UnclearOutcome);
  });
});
