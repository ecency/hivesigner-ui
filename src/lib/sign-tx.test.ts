import { PrivateKey, Transaction } from '@ecency/sdk/hive';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { Operation } from './hive-uri';
import {
  broadcastOperations,
  openOutcome,
  resolveSigner,
  signOperations,
  successSeen,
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
  /** The time of the last block a node knows, when it is not the device's. */
  let nodeTime: string | undefined;
  const taken: string[] = [];

  beforeEach(() => {
    // Not the zone of the chain, whose times do not name theirs.
    vi.stubEnv('TZ', 'Asia/Kolkata');
    vi.useFakeTimers({ now: Date.parse('2026-12-24T12:00:00Z') });
    status = nodeTime = undefined;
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
        time: nodeTime ?? new Date().toISOString().slice(0, 19),
        last_irreversible_block_num: 99_999_990,
      });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    localStorage.clear();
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
    expect(outcome).not.toBeInstanceOf(Error);
    expect(outcome).toMatchObject({ id: expect.stringMatching(/^\w{40}$/) });
    expect(new Set(taken).size).toBe(1);
  });

  it('finds out by itself when it gets into a block a moment later', async () => {
    onArrival = () => {
      setTimeout(() => {
        status = 'within_irreversible_block';
      }, 6_000);
      return new Response('Bad gateway', { status: 502 });
    };
    let at = 0;
    const before = Date.now();
    const sent = broadcastOperations(pay, wif, 'alice').then(
      () => {
        at = Date.now();
      },
      () => {},
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await sent;
    expect(at - before).toBeGreaterThan(5_000);
    expect(at - before).toBeLessThan(12_000);
  });

  it('is a failure when the chain says that it expired', async () => {
    status = 'expired_irreversible';
    const outcome = await send();
    expect(outcome.message).toMatch(/expired/);
    expect(outcome).not.toBeInstanceOf(UnclearOutcome);
  });

  it('is neither while nobody can be asked, and can be asked about later', async () => {
    const outcome = await send();
    expect(outcome).toBeInstanceOf(UnclearOutcome);
    expect(outcome.id).toMatch(/^\w{40}$/);
    // The words of the browser are no answer of a node.
    expect(outcome.answer).toBeUndefined();
    const settle = async () => {
      const settled = outcome.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      return settled;
    };
    expect(await settle()).toBe('unknown');
    status = 'within_irreversible_block';
    expect(await settle()).toBe('included');
    status = 'expired_irreversible';
    expect(await settle()).toBe('expired');
    // Another branch of the chain can still have it.
    status = 'expired_reversible';
    expect(await settle()).toBe('unknown');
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
      refused(-32003, 'payer has not enough RC mana for transaction: no funds'),
      refused(-32000, 'missing required active authority:Missing Active'),
      refused(-32000, 'Bad Cast:Invalid cast, no funds'),
      refused(-32000, 'Parse Error:no funds'),
      refused(-32000, 'Assert Exception:no funds'),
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

  /** The first node gives no answer, and the next one refuses. */
  const lostThenRefused = () => {
    onArrival = () => {
      onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
      return new Response('Bad gateway', { status: 502 });
    };
  };

  it('believes the chain, not a node that is behind', async () => {
    // The first one took it; the next one does not know yet that there is money.
    lostThenRefused();
    status = 'unknown';
    setTimeout(() => {
      status = 'within_mempool';
    }, 2_500);
    setTimeout(() => {
      status = 'within_reversible_block';
    }, 9_000);
    expect(await send()).toEqual({ id: expect.stringMatching(/^\w{40}$/) });
  });

  it('is unclear when one node gave no answer and another one refused, whatever they know', async () => {
    for (status of ['unknown', 'within_mempool', 'too_old', undefined]) {
      lostThenRefused();
      const outcome = await send();
      expect(outcome).toBeInstanceOf(UnclearOutcome);
      expect(outcome.answer).toMatch(/nil/);
    }
  });

  it('is a failure after that once the chain says that it expired', async () => {
    lostThenRefused();
    status = 'unknown';
    setTimeout(() => {
      status = 'expired_irreversible';
    }, 20_000);
    const outcome = await send();
    expect(outcome).not.toBeInstanceOf(UnclearOutcome);
    expect(outcome.message).toMatch(/expired/);
  });

  it('is unclear in time when nobody answers a question about it either', async () => {
    const real = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (/broadcast|find_transaction/.test(String(init.body)))
        await new Promise((resolve) => setTimeout(resolve, 15_000));
      return real(url, init);
    });
    const before = Date.now();
    let at = 0;
    const sent = broadcastOperations(pay, wif, 'alice').catch((error) => {
      at = Date.now();
      return error;
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await sent).toBeInstanceOf(UnclearOutcome);
    expect(at - before).toBeLessThanOrEqual(45_000);
  });

  it('is unclear when a node broke down on it instead of refusing it', async () => {
    for (const breakdown of [
      () => new Response('Bad gateway', { status: 502 }),
      refused(-32603, 'Internal Error'),
      refused(-32603, 'Internal Error: the answer had a parse error'),
      refused(-32000, 'Unknown error - parsing rpc message failed'),
      refused(-32003, 'Unable to acquire WRITE lock'),
      // An answer that is no JSON, in the words of Safari.
      () =>
        Object.assign(new Response('<html>'), {
          json: async () => {
            throw new SyntaxError("JSON Parse error: Unrecognized token '<'");
          },
        }),
      refused(1000, 'Request Timeout'),
      // Of the gateway before the node, which may have passed it on.
      refused(-32700, 'Unable to send request to endpoint.'),
      refused(-32600, 'Received an invalid response from the endpoint.'),
      refused(-32602, 'Unable to parse endpoint data.'),
      // Of a node that is behind, or not made for this, after one that took it.
      refused(-32601, 'Method not found'),
      refused(-32003, 'Assert Exception:Could not find method broadcast'),
      refused(-32003, 'transaction tapos exception:trx.ref_block_prefix'),
      refused(-32003, 'transaction expiration exception:now < expiration'),
      () => {
        throw new TypeError('The network connection was lost.');
      },
    ]) {
      onArrival = breakdown;
      status = undefined;
      expect(await send()).toBeInstanceOf(UnclearOutcome);
      status = 'within_reversible_block';
      expect(await send()).not.toBeInstanceOf(Error);
    }
  });

  const link = (expiration: string) => ({
    ref_block_num: 1,
    ref_block_prefix: 2,
    expiration,
    extensions: [],
    operations: pay,
  });

  it('is a failure without a connection: nothing left the device', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    for (const header of [undefined, link('2026-12-25T11:00:00')]) {
      const sent = broadcastOperations(pay, wif, 'alice', header).catch(
        (error) => error,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await sent).message).toBe('Failed to fetch');
    }
  });

  it('does not trust a browser that says it is offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    expect(await send()).toBeInstanceOf(UnclearOutcome);
  });

  const approve = async (expiration: string) => {
    const sent = broadcastOperations(pay, wif, 'alice', link(expiration)).catch(
      (error) => error,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return sent;
  };

  it('finds what a link brought when it was sent before', async () => {
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    status = 'within_reversible_block';
    const { id } = await signOperations(
      pay,
      wif,
      'alice',
      link('2026-12-24T13:00:00'),
    );
    expect(await approve('2026-12-24T13:00:00')).toEqual({ id });
  });

  it('is a failure when every node refuses what a link brought and nobody can be asked', async () => {
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    const outcome = await approve('2026-12-24T13:00:00');
    expect(outcome).not.toBeInstanceOf(UnclearOutcome);
    expect(outcome.message).toMatch(/balance >= amount/);
  });

  it('asks for more than two blocks after a refusal', async () => {
    lostThenRefused();
    status = 'unknown';
    setTimeout(() => {
      status = 'within_mempool';
    }, 8_000);
    setTimeout(() => {
      status = 'within_reversible_block';
    }, 11_000);
    expect(await send()).toEqual({ id: expect.stringMatching(/^\w{40}$/) });
  });

  it('does not send what a link brought too late', async () => {
    for (const expiration of ['2026-12-24T11:59:59', '2026-12-24T12:00:00']) {
      vi.setSystemTime('2026-12-24T12:00:00Z');
      status = 'expired_irreversible';
      const outcome = await approve(expiration);
      expect(outcome).not.toBeInstanceOf(UnclearOutcome);
      expect(outcome.message).toMatch(/expired. It did not go through/);
    }
    expect(taken).toEqual([]);
  });

  it('does not know whether an old one went through before', async () => {
    for (status of ['too_old', 'expired_reversible', undefined]) {
      const outcome = await approve('2026-12-20T12:00:00');
      expect(outcome).not.toBeInstanceOf(UnclearOutcome);
      expect(outcome.message).toMatch(/expired. If you approved it before/);
    }
    expect(taken).toEqual([]);
  });

  it('sends one that has some seconds left', async () => {
    onArrival = (id) => Response.json({ jsonrpc: '2.0', id, result: {} });
    expect(await approve('2026-12-24T12:00:30')).not.toBeInstanceOf(Error);
    expect(taken).toHaveLength(1);
  });

  it('refuses an expiration that would be signed as another one', async () => {
    for (const expiration of ['2026-12-25T11:00:00Z', 'soon', undefined]) {
      expect((await approve(expiration as string)).message).toMatch(/invalid/);
      await expect(
        signOperations(pay, wif, 'alice', link(expiration as string)),
      ).rejects.toThrow(/invalid/);
    }
    expect(taken).toEqual([]);
  });

  it('does not take one clock for the other', async () => {
    onArrival = refused(-32602, 'Unable to parse endpoint data.');
    // A node that is two hours behind, then a device that is two days behind.
    nodeTime = '2026-12-24T10:00:00';
    expect(await approve('2026-12-25T11:00:00')).toBeInstanceOf(UnclearOutcome);
    vi.setSystemTime('2026-12-22T12:00:00Z');
    nodeTime = '2026-12-24T12:00:00';
    expect(await approve('2026-12-25T11:00:00')).toBeInstanceOf(UnclearOutcome);
  });

  it('is a success when what a link brought is on chain already', async () => {
    // Approved, and approved again later on from the same link.
    status = 'within_irreversible_block';
    const expiration = '2026-12-24T11:59:59';
    const { id } = await signOperations(pay, wif, 'alice', link(expiration));
    expect(id).toMatch(/^\w{40}$/);
    expect(await approve(expiration)).toEqual({ id });
    expect(taken).toEqual([]);
  });

  it('does not send what expires later than the chain allows', async () => {
    for (const late of ['2026-12-25T12:00:01', '2026-12-26T12:00:00']) {
      const sent = broadcastOperations(pay, wif, 'alice', link(late)).catch(
        (error) => error,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = await Promise.race([sent, 'still waiting']);
      expect(outcome).not.toBeInstanceOf(UnclearOutcome);
      expect(outcome.message).toMatch(/24 hours/);
      expect(outcome.message).toBe(i18n.t('sign.expires_too_late'));
      vi.setSystemTime('2026-12-24T12:00:00Z');
    }
    expect(taken).toHaveLength(0);
  });

  it('waits for the third node when two do not answer', async () => {
    let asked = 0;
    const real = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (/broadcast/.test(String(init.body)))
        await new Promise((resolve) =>
          setTimeout(resolve, ++asked < 3 ? 15_000 : 2_000),
        );
      return real(url, init);
    });
    onArrival = (id) => {
      if (asked < 3) throw new DOMException('Too slow.', 'TimeoutError');
      return Response.json({ jsonrpc: '2.0', id, result: {} });
    };
    expect(await send()).not.toBeInstanceOf(Error);
    expect(asked).toBe(3);
  });

  it('does not wait for hours when the link brought a late expiration', async () => {
    const answer = broadcastOperations(
      pay,
      wif,
      'alice',
      link('2026-12-25T11:00:00'),
    ).catch((error) => error);
    await vi.advanceTimersByTimeAsync(45_000);
    const outcome = await Promise.race([answer, 'still waiting']);
    expect(expiration).toBe('2026-12-25T11:00:00');
    expect(outcome).toBeInstanceOf(UnclearOutcome);
  });

  it('is open when a node refuses what a link brought and another one still holds it', async () => {
    // Approved a moment ago from the same link; the money is not in a block yet.
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    status = 'within_mempool';
    const outcome = await approve('2026-12-24T13:00:00');
    expect(outcome).toBeInstanceOf(UnclearOutcome);
    expect(outcome.answer).toMatch(/balance >= amount/);
    // The other screens show the message alone.
    expect(outcome.message).toMatch(/\. .*balance >= amount/);
  });

  it('is a failure at once when a link is refused and no node knows it', async () => {
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    status = 'unknown';
    const sent = broadcastOperations(
      pay,
      wif,
      'alice',
      link('2026-12-24T13:00:00'),
    ).catch((error) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    const outcome = await Promise.race([sent, 'still waiting']);
    expect(outcome).not.toBeInstanceOf(UnclearOutcome);
    expect(outcome.message).toMatch(/balance >= amount/);
  });

  it('stays open when a link without an answer is approved again after a reload and refused', async () => {
    status = 'unknown';
    expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(UnclearOutcome);
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    vi.resetModules();
    const again = await import('./sign-tx');
    const sent = again
      .broadcastOperations(pay, wif, 'alice', link('2026-12-24T13:00:00'))
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const outcome = await sent;
    expect(outcome).toBeInstanceOf(again.UnclearOutcome);
    expect(outcome.answer).toMatch(/balance >= amount/);
  });

  it('is a failure each time a link is refused that no node ever took', async () => {
    status = 'unknown';
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    for (let time = 0; time < 2; time++) {
      const outcome = await approve('2026-12-24T13:00:00');
      expect(outcome).not.toBeInstanceOf(UnclearOutcome);
      expect(outcome.message).toMatch(/balance >= amount/);
    }
  });

  it('knows of a link that was left while it was sent', async () => {
    status = 'unknown';
    onArrival = () => new Promise<Response>(() => {}) as never;
    // The page is closed before there is an outcome.
    void broadcastOperations(
      pay,
      wif,
      'alice',
      link('2026-12-24T13:00:00'),
    ).catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(UnclearOutcome);
  });

  it('looks for the answer once the time for sending is over', async () => {
    // Two nodes take it and never answer; the chain has it.
    onArrival = () => new Promise<Response>(() => {}) as never;
    setTimeout(() => {
      status = 'within_reversible_block';
    }, 37_000);
    expect(await send()).toEqual({ id: expect.stringMatching(/^\w{40}$/) });
  });

  it('sends what expires in exactly 24 hours', async () => {
    onArrival = (id) => Response.json({ jsonrpc: '2.0', id, result: {} });
    expect(await approve('2026-12-25T12:00:00')).not.toBeInstanceOf(Error);
    expect(taken).toHaveLength(1);
  });

  it('ends in time when the clock of the device is put back meanwhile', async () => {
    const sent = broadcastOperations(pay, wif, 'alice').catch((error) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.setSystemTime('2026-12-24T11:00:00Z');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await Promise.race([sent, 'still waiting'])).toBeInstanceOf(
      UnclearOutcome,
    );
  });

  it('asks the chain when the device wakes up', async () => {
    const real = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return real(url, init);
    });
    onArrival = () => new Response('Bad gateway', { status: 502 });
    status = 'unknown';
    const sent = broadcastOperations(pay, wif, 'alice').catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.setSystemTime('2026-12-24T12:10:00Z');
    status = 'within_irreversible_block';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.race([sent, 'still waiting'])).toEqual({
      id: expect.stringMatching(/^\w{40}$/),
    });
  });

  it('asks about what a link brought also when the page slept before it read the refusal', async () => {
    const real = fetch;
    const clock = performance.now.bind(performance);
    let slept = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock() + slept);
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const answer = await real(url, init);
      if (/broadcast/.test(String(init.body))) {
        slept = 600_000;
        vi.setSystemTime('2026-12-24T12:10:00Z');
      } else await new Promise((resolve) => setTimeout(resolve, 50));
      return answer;
    });
    onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
    status = 'within_reversible_block';
    const outcome = await approve('2026-12-24T13:00:00');
    vi.mocked(performance.now).mockRestore();
    expect(outcome.message ?? '').not.toMatch(/^Assert Exception/);
  });

  describe('a link that was sent before', () => {
    const took = (id: number) =>
      Response.json({ jsonrpc: '2.0', id, result: {} });
    const refusal = refused(-32003, 'Assert Exception:balance >= amount: nil');
    const kept = () =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith('hs_sent:'))
        .map((key) => key.slice('hs_sent:'.length));

    it('stays open without a connection, also when another tab sent it meanwhile', async () => {
      expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(
        UnclearOutcome,
      );
      const [[key, sent]] = Object.entries({ ...localStorage });
      vi.stubGlobal('fetch', async () => {
        localStorage.setItem(key, sent);
        throw new TypeError('Failed to fetch');
      });
      expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(
        UnclearOutcome,
      );
      localStorage.clear();
      expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(
        UnclearOutcome,
      );
    });

    it('is written alone, as another tab can write about its own link meanwhile', async () => {
      await approve('2026-12-24T12:30:00');
      const [first] = kept();
      const write = vi.spyOn(Storage.prototype, 'setItem');
      await approve('2026-12-24T12:40:00');
      const written = write.mock.calls.flat().join();
      write.mockRestore();
      expect(written).not.toContain(first);
      expect(kept()).toHaveLength(2);
    });

    it('is open when another tab sent it, however alike their random numbers are', async () => {
      let next = 0.5;
      const random = vi.spyOn(Math, 'random').mockImplementation(() => {
        next += 2 ** -40;
        return next;
      });
      status = 'unknown';
      onArrival = (id) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(refusal(id)), 6_000),
        ) as never;
      const here = broadcastOperations(
        pay,
        wif,
        'alice',
        link('2026-12-24T13:00:00'),
      ).catch((error) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      onArrival = () => new Promise<Response>(() => {}) as never;
      void broadcastOperations(
        pay,
        wif,
        'alice',
        link('2026-12-24T13:00:00'),
      ).catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      random.mockRestore();
      expect(await here).toBeInstanceOf(UnclearOutcome);
    });

    it('stays open when a node had taken it and another one refuses it', async () => {
      onArrival = took;
      expect(await approve('2026-12-24T13:00:00')).not.toBeInstanceOf(Error);
      // This one is behind: it knows neither the money nor the transaction.
      onArrival = refusal;
      status = 'unknown';
      expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(
        UnclearOutcome,
      );
    });

    it('stays open after its expiry until the chain can be asked, for a day', async () => {
      await approve('2026-12-24T12:00:50');
      expect(await approve('2026-12-24T12:00:50')).toBeInstanceOf(
        UnclearOutcome,
      );
      const notSent = await approve('2026-12-24T12:00:40');
      expect(notSent.message).toMatch(/approved it before/);
      status = 'too_old';
      vi.setSystemTime('2026-12-25T13:00:00Z');
      const later = await approve('2026-12-24T12:00:50');
      expect(later.message).toMatch(/approved it before/);
    });

    it('is not forgotten because of another one, or of a clock that is ahead', async () => {
      await approve('2026-12-24T12:30:00');
      const [first] = kept();
      expect(first).toMatch(/^\w{40}$/);
      vi.setSystemTime('2026-12-24T14:00:00Z');
      nodeTime = '2026-12-24T12:02:00';
      onArrival = refusal;
      status = 'unknown';
      await approve('2026-12-24T12:40:00');
      expect(kept()).toEqual([first]);
      vi.setSystemTime('2026-12-25T13:00:00Z');
      nodeTime = undefined;
      onArrival = took;
      await approve('2026-12-25T14:00:00');
      expect(kept()).toHaveLength(1);
      expect(kept()).not.toContain(first);
    });

    // By a clock and a node that are behind it expires too late now. It did not then.
    it('is open also when it seems to expire too late now', async () => {
      expect(await approve('2026-12-25T11:59:00')).toBeInstanceOf(
        UnclearOutcome,
      );
      vi.setSystemTime('2026-12-24T11:50:00Z');
      expect(await approve('2026-12-25T11:59:00')).toBeInstanceOf(
        UnclearOutcome,
      );
    });

    it('is open also when a node answers without the time', async () => {
      await approve('2026-12-24T13:00:00');
      const real = fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const { id, method } = JSON.parse(String(init.body));
        return /global_properties/.test(method)
          ? Response.json({ jsonrpc: '2.0', id, result: null })
          : real(url, init);
      });
      expect(await approve('2026-12-24T13:00:00')).toBeInstanceOf(
        UnclearOutcome,
      );
    });

    it('is open when another tab sends it before a node refuses it here', async () => {
      status = 'unknown';
      onArrival = (id) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(refusal(id)), 6_000),
        ) as never;
      const here = broadcastOperations(
        pay,
        wif,
        'alice',
        link('2026-12-24T13:00:00'),
      ).catch((error) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      onArrival = () => new Promise<Response>(() => {}) as never;
      vi.resetModules();
      const there = await import('./sign-tx');
      void there
        .broadcastOperations(pay, wif, 'alice', link('2026-12-24T13:00:00'))
        .catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await here).toBeInstanceOf(UnclearOutcome);
    });
  });

  describe('an ordinary link, which gets a new id each time', () => {
    const took = (id: number) =>
      Response.json({ jsonrpc: '2.0', id, result: {} });
    const pays = async (request = 'pay bob', lib = { broadcastOperations }) => {
      const sent = lib
        .broadcastOperations(pay, wif, 'alice', undefined, request)
        .catch((error) => error);
      await vi.advanceTimersByTimeAsync(60_000);
      return sent;
    };
    const ask = async (open: UnclearOutcome | null) => {
      const settled = open?.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      return settled;
    };

    it('stays open after a reload, and is not sent a second time', async () => {
      const outcome = await pays();
      expect(outcome).toBeInstanceOf(UnclearOutcome);
      const sent = new Set(taken).size;
      vi.resetModules();
      const again = await import('./sign-tx');
      expect(again.openOutcome('pay bob')?.id).toBe(outcome.id);
      onArrival = took;
      const second = await pays('pay bob', again);
      expect(second).toBeInstanceOf(again.UnclearOutcome);
      expect(second.id).toBe(outcome.id);
      expect(new Set(taken).size).toBe(sent);
      expect(again.openOutcome('pay carol')).toBeNull();
    });

    it.each([
      ['within_irreversible_block', 'included'],
      ['expired_irreversible', 'expired'],
    ])('can be used again once the chain says %s', async (said, settled) => {
      await pays();
      const open = openOutcome('pay bob');
      status = 'unknown';
      expect(await ask(open)).toBe('unknown');
      expect(openOutcome('pay bob')).not.toBeNull();
      status = said;
      expect(await ask(open)).toBe(settled);
      successSeen('pay bob', open?.id ?? '');
      expect(openOutcome('pay bob')).toBeNull();
      onArrival = took;
      expect(await pays()).toEqual({ id: expect.stringMatching(/^\w{40}$/) });
    });

    it('is open when the page was left while it was sent', async () => {
      onArrival = () => new Promise<Response>(() => {}) as never;
      void broadcastOperations(pay, wif, 'alice', undefined, 'pay bob').catch(
        () => {},
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(openOutcome('pay bob')).not.toBeNull();
    });

    // Its page may be gone by then, and the link would ask for the same payment again.
    it.each([
      ['a node took', took, undefined],
      [
        'the chain has',
        () => new Response('Bad gateway', { status: 502 }),
        'within_reversible_block',
      ],
    ])(
      'stays open after a success that nobody saw: %s',
      async (_, answer, said) => {
        onArrival = answer;
        status = said;
        const { id } = await pays();
        expect(id).toMatch(/^\w{40}$/);
        const open = openOutcome('pay bob');
        expect(open?.id).toBe(id);
        const sent = taken.length;
        expect((await pays()).id).toBe(id);
        expect(taken).toHaveLength(sent);
        status = 'within_reversible_block';
        expect(await ask(open)).toBe('included');
        expect(openOutcome('pay bob')?.id).toBe(id);
        successSeen('pay bob', 'f00d');
        expect(openOutcome('pay bob')?.id).toBe(id);
        successSeen('pay bob', id);
        successSeen('pay bob', id);
        expect(openOutcome('pay bob')).toBeNull();
        // Another tab may be about to send the same: it has to see this.
        expect(Object.values({ ...localStorage })).toEqual([
          expect.stringMatching(/^\d+ \w{40} seen$/),
        ]);
        onArrival = took;
        expect((await pays()).id).not.toBe(id);
      },
    );

    it('is not sent when another tab paid while this one asked the chain', async () => {
      onArrival = took;
      const real = fetch;
      const there = `${Date.now() + 60_000} ${'f'.repeat(40)} seen`;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        localStorage.setItem('hs_sent:pay bob', there);
        return real(url, init);
      });
      const outcome = await pays();
      expect(outcome).toBeInstanceOf(UnclearOutcome);
      expect(outcome.id).toBe('f'.repeat(40));
      expect(taken).toEqual([]);
      status = 'within_reversible_block';
      expect(await ask(outcome)).toBe('included');
      // Seen before the click, it is no reason to ask.
      expect(await pays()).toEqual({ id: expect.stringMatching(/^\w{40}$/) });
    });

    it('is sent once when it is approved twice at the same moment', async () => {
      onArrival = took;
      const [one, other] = await Promise.all([pays(), pays()]);
      expect(taken).toHaveLength(1);
      expect(one.id).toBe(other.id);
      expect([one, other].map((it) => it instanceof UnclearOutcome)).toEqual([
        false,
        true,
      ]);
    });

    describe('in two tabs, which see a moment late what the other one wrote', () => {
      const inTwoTabs = async () => {
        onArrival = took;
        vi.resetModules();
        const other = await import('./sign-tx');
        const write = Storage.prototype.setItem;
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
          this: Storage,
          ...entry
        ) {
          setTimeout(() => write.apply(this, entry), 40);
        });
        return Promise.all([pays(), pays('pay bob', other)]);
      };
      const lock = (request: LockManager['request']) =>
        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          value: { request },
        });
      afterEach(() => {
        Reflect.deleteProperty(navigator, 'locks');
        vi.mocked(Storage.prototype.setItem).mockRestore?.();
      });

      it('is sent once', async () => {
        let last: Promise<unknown> = Promise.resolve();
        lock((async (name: string, _: LockOptions, step: () => unknown) => {
          expect(name).toBe('hs_sent:pay bob');
          last = last.then(step);
          return last;
        }) as never);
        const [one, two] = await inTwoTabs();
        expect(taken).toHaveLength(1);
        expect(one).not.toBeInstanceOf(Error);
        // Of the other tab's own class.
        expect(two).toBeInstanceOf(Error);
        expect(two.id).toBe(one.id);
      });

      it('does not wait for ever for a tab that sleeps', async () => {
        lock(
          ((_: string, { signal }: LockOptions) =>
            new Promise((_, reject) =>
              signal?.addEventListener('abort', () => reject(signal.reason)),
            )) as never,
        );
        onArrival = took;
        expect((await pays()).id).toMatch(/^\w{40}$/);
        expect(taken).toHaveLength(1);
      });
    });

    it('ends when the clock of the device was days ahead', async () => {
      vi.setSystemTime('2026-12-27T12:00:00Z');
      expect(await pays()).toBeInstanceOf(UnclearOutcome);
      expect(openOutcome('pay bob')).not.toBeNull();
      vi.setSystemTime('2026-12-24T12:05:00Z');
      expect(openOutcome('pay bob')).toBeNull();
    });

    it('is not open after an outcome', async () => {
      onArrival = refused(-32003, 'Assert Exception:balance >= amount: nil');
      expect((await pays()).message).toMatch(/^Assert Exception/);
      expect(openOutcome('pay bob')).toBeNull();
      onArrival = () => new Response('Bad gateway', { status: 502 });
      status = 'expired_irreversible';
      expect((await pays()).message).toMatch(/expired/);
      expect(openOutcome('pay bob')).toBeNull();
      expect(localStorage).toHaveLength(0);
    });

    it('is open when another tab sent it while this one asked the chain', async () => {
      const first = await pays();
      const [[key, kept]] = Object.entries({ ...localStorage });
      localStorage.clear();
      const sent = taken.length;
      const real = fetch;
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        localStorage.setItem(key, kept);
        return real(url, init);
      });
      expect((await pays()).id).toBe(first.id);
      expect(taken).toHaveLength(sent);
      localStorage.clear();
      vi.stubGlobal('fetch', async () => {
        localStorage.setItem(key, kept);
        throw new TypeError('Failed to fetch');
      });
      expect((await pays()).id).toBe(first.id);
    });

    it('stays open when an older one of the same link is settled', async () => {
      const older = await pays();
      localStorage.clear();
      const newer = await pays();
      expect(newer.id).not.toBe(older.id);
      status = 'within_irreversible_block';
      expect(await ask(older)).toBe('included');
      expect(openOutcome('pay bob')?.id).toBe(newer.id);
    });

    it('is given up a day after its expiry, when no node knows it any more', async () => {
      await pays();
      vi.setSystemTime('2026-12-25T11:59:00Z');
      expect(openOutcome('pay bob')).not.toBeNull();
      vi.setSystemTime('2026-12-25T12:02:00Z');
      expect(openOutcome('pay bob')).toBeNull();
    });

    it('is asked about also without a storage', async () => {
      const denied = () => {
        throw new DOMException('denied', 'SecurityError');
      };
      vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
      const open = await pays();
      expect(open).toBeInstanceOf(UnclearOutcome);
      expect(openOutcome('pay bob')).toBeNull();
      status = 'within_irreversible_block';
      expect(await ask(open)).toBe('included');
    });
  });

  it('sends whatever is in the storage, and without one', async () => {
    const taken = { id: expect.stringMatching(/^\w{40}$/) };
    onArrival = (id) => Response.json({ jsonrpc: '2.0', id, result: {} });
    expect(await send()).toEqual(taken);
    expect(localStorage).toHaveLength(0);
    localStorage.setItem('hs_sent:other', 'text');
    localStorage.setItem('theme', 'dark');
    expect(await approve('2026-12-24T23:00:00')).toEqual(taken);
    expect(localStorage.getItem('hs_sent:other')).toBeNull();
    expect(localStorage.getItem('theme')).toBe('dark');
    const denied = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    expect(await approve('2026-12-24T23:00:00')).toEqual(taken);
  });
});
