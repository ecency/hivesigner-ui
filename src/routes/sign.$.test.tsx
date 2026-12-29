import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDictionary } from '../test-i18n';
import { wholeText } from '../test-text';

// Regression tests for the sign route wiring (findings: no_broadcast must not
// broadcast; HP requests must wait for a real rate). Real parseSignRequest runs;
// only the chain side effects and account state are mocked.
const h = vi.hoisted(() => ({
  splat: 'vote',
  search: {} as Record<string, string>,
  vests: { rate: 1, ready: true },
  accounts: { selectedAccount: 'alice', unlocked: ['alice'] },
  keys: { posting: '5Kposting', active: '5Kactive' } as Record<
    string,
    string
  > | null,
  signOperations: vi.fn(),
  broadcastOperations: vi.fn(),
  openOutcome: vi.fn(),
  successSeen: vi.fn(),
  unlockAccount: vi.fn(),
}));

const sig = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock('@/lib/integration-signal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/integration-signal')>()),
  reportIntegrationIssue: sig.report,
}));
vi.mock('@sentry/browser', () => ({
  captureFeedback: vi.fn(),
  getClient: () => undefined,
}));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (opts: unknown) => ({
    ...(opts as object),
    useParams: () => ({ _splat: h.splat }),
    useSearch: () => h.search,
  }),
  Link: ({
    children,
    to,
    search,
  }: {
    children: unknown;
    to: string;
    search?: Record<string, string>;
  }) => (
    <a href={to} data-search={search ? JSON.stringify(search) : undefined}>
      {children as never}
    </a>
  ),
  useRouter: () => ({
    state: { location: { pathname: '/', searchStr: '' } },
    subscribe: () => () => {},
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  // The real queryFn (getVestsToSp) resolves to a NUMBER; model that.
  useQuery: () => ({ data: h.vests.rate, isSuccess: h.vests.ready }),
}));
vi.mock('@/lib/hive', () => ({ getVestsToSp: vi.fn() }));
// The accounts on the device, for the switcher's list, unless a test says.
vi.mock('@/lib/use-accounts', () => ({
  useAccounts: () => ({ usernames: ['alice', 'bob'], ...h.accounts }),
}));
vi.mock('@/lib/accounts', () => ({
  getKeys: () => h.keys,
  stillSelected: (name: string) => name === h.accounts.selectedAccount,
  accountIsEncrypted: () => true,
  unlockAccount: h.unlockAccount,
}));
// Mock only the signing/broadcast calls. resolveSigner stays REAL: the route
// uses it to resolve __signer for display, and the whole point is that display
// and signing share one resolver, so stubbing it would hide a divergence.
vi.mock('@/lib/sign-tx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sign-tx')>()),
  signOperations: h.signOperations,
  broadcastOperations: h.broadcastOperations,
  openOutcome: h.openOutcome,
  successSeen: h.successSeen,
}));

import { RPCError } from '@ecency/sdk/hive';
import { UnclearOutcome } from '@/lib/sign-tx';
import { Route } from './sign.$';

const Sign = (Route as unknown as { component: ComponentType }).component;

beforeEach(() => {
  h.splat = 'vote';
  h.search = { author: 'a', permlink: 'p', weight: '10000' };
  h.vests = { rate: 1, ready: true };
  h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  h.keys = { posting: '5Kposting', active: '5Kactive' };
  h.signOperations
    .mockReset()
    .mockResolvedValue({ id: 'tx1', signature: 'SIG' });
  h.broadcastOperations.mockReset().mockResolvedValue({ id: 'tx1' });
  h.openOutcome.mockReset().mockReturnValue(null);
  h.successSeen.mockReset();
  h.unlockAccount.mockReset().mockResolvedValue({});
});

describe('sign route', () => {
  it('broadcasts a normal vote on approve', async () => {
    const user = userEvent.setup();
    render(<Sign />);
    await user.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(h.broadcastOperations).toHaveBeenCalled());
    expect(h.signOperations).not.toHaveBeenCalled();
  });

  it('a no_broadcast request signs but never broadcasts', async () => {
    // ?nb via an encoded op is awkward here; drive it through the vote path with
    // a no_broadcast flag by encoding is covered in lib tests. Here we assert the
    // route branch: set nb through the search the parser reads.
    h.splat = 'vote';
    // Build an nb request: the parser reads no_broadcast from a hive-uri; simulate
    // by using the op form. Use a signed op with nb through the encoded path.
    const { encodeOp } = await import('@/lib/hive-uri');
    const uri = encodeOp(
      ['vote', { voter: 'alice', author: 'a', permlink: 'p', weight: 1 }],
      { no_broadcast: true },
    );
    const [path, qs] = uri.replace('hive://sign/', '').split('?');
    h.splat = path;
    h.search = Object.fromEntries(new URLSearchParams(qs));
    const user = userEvent.setup();
    render(<Sign />);
    await user.click(screen.getByRole('button', { name: /sign/i }));
    await waitFor(() => expect(h.signOperations).toHaveBeenCalled());
    expect(h.broadcastOperations).not.toHaveBeenCalled();
  });

  it('warns when the request acts as an account other than the selected one', async () => {
    // A transfer whose `from` is a treasury the user co-manages: without this
    // warning it reads as the user spending their own funds.
    h.splat = 'transfer';
    h.search = { from: 'treasury', to: 'attacker', amount: '10.000 HIVE' };
    render(<Sign />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This does not act as @alice but as @treasury. Only continue if you manage that account too.',
    );
  });

  it('shows no actor warning when the operation acts as the selected account', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    render(<Sign />);
    await screen.findByRole('button', { name: /approve/i });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('resolves __signer in the rendered summary instead of showing the token', async () => {
    // No `from` given: the schema defaults it to __signer.
    h.splat = 'transfer';
    h.search = { to: 'bob', amount: '2.000 HIVE' };
    render(<Sign />);
    await screen.findByRole('button', { name: /approve/i });
    expect(document.body.textContent).not.toContain('__signer');
    expect(document.body.textContent).toContain('@alice');
  });

  it('blocks approval of an HP request until the rate has loaded', async () => {
    h.search = { to: 'bob', amount: '1 HP' };
    h.splat = 'transfer';
    h.vests = { rate: 1, ready: false }; // rate not loaded yet
    render(<Sign />);
    const btn = screen.getByRole('button', { name: /approve/i });
    expect(btn).toBeDisabled();
    expect(
      screen.getByText(/loading the current hive power rate/i),
    ).toBeInTheDocument();
  });

  it('says why approval waits on the rate while the account is still locked too', async () => {
    h.search = { to: 'bob', amount: '1 HP' };
    h.splat = 'transfer';
    h.vests = { rate: 1, ready: false };
    h.accounts = { selectedAccount: 'alice', unlocked: [] };
    render(<Sign />);
    expect(screen.getByRole('button', { name: /approve/i })).toBeDisabled();
    expect(
      screen.getByText(/loading the current hive power rate/i),
    ).toBeInTheDocument();
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });
});

describe('an unknown operation', () => {
  it('shows an announced error, offers a report, and signals the op and reason', () => {
    h.splat = 'not-a-real-op';
    h.search = { foo: 'bar' };
    render(<Sign />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    // The only button is the user's Report, not an approve control.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      expect.stringMatching(/report/i),
    ]);
    expect(sig.report).toHaveBeenCalledWith('sign_request_invalid', {
      op: 'not-a-real-op',
      reason: 'unknown_operation',
    });
  });
});

describe('untrusted text cannot push the layout sideways', () => {
  // A real browser measurement found three overflows here: a long permlink in the
  // TITLE pushed the authority badge ~3000px off-screen, an encrypted memo (one
  // unbroken base58 run) made the page 7x the viewport, and a long custom_json
  // KEY pushed its own value out of view. jsdom cannot measure layout, so these
  // assert the wrapping classes that prevent it instead.
  const WRAPS = /\b(break-all|break-words)\b/;

  it('wraps the operation title and lets the header row wrap', async () => {
    h.splat = 'vote';
    h.search = { author: 'alice', permlink: 'a'.repeat(250), weight: '10000' };
    render(<Sign />);
    // The title is copy around the request's values (each its own element).
    // The line is keyed by language inside the element that lays it out.
    const line = await screen.findByText(wholeText(/^Upvote @alice\/a+$/));
    const title = line.parentElement as HTMLElement;
    expect(WRAPS.test(title.className), title.className).toBe(true);
    // min-w-0 is what actually lets a flex child shrink below min-content.
    expect(title.className).toContain('min-w-0');
    expect(title.parentElement?.className).toContain('flex-wrap');
  });

  it('wraps the detail line, which carries the memo', async () => {
    h.splat = 'transfer';
    h.search = { to: 'bob', amount: '1.000 HIVE', memo: `#${'A'.repeat(300)}` };
    render(<Sign />);
    const line = await screen.findByText(wholeText(/^Memo: #A+$/));
    const detail = line.parentElement as HTMLElement;
    expect(WRAPS.test(detail.className), detail.className).toBe(true);
  });

  it('keeps a schema label whole and wraps the value beside it', async () => {
    h.splat = 'transfer';
    h.search = { from: 'treasury', to: 'bob', amount: '1.000 HIVE' };
    render(<Sign />);
    const label = await screen.findByText('From:');
    // A known label must not break letter by letter: at 320px "Permlink:"
    // rendered as P/e/r/m/l/i/n/k beside a long value when it carried break-all.
    expect(label.className).toContain('whitespace-nowrap');
    expect(label.className).toContain('shrink-0');
    const value = label.nextElementSibling as HTMLElement;
    expect(WRAPS.test(value.className), `value: ${value.className}`).toBe(true);
  });

  it('wraps a label that is a caller-chosen JSON key, so it cannot push its value off-screen', async () => {
    h.splat = 'custom_json';
    h.search = {
      id: 'x',
      required_posting_auths: '["alice"]',
      json: JSON.stringify({
        averyveryveryverylongattackerchosenkeywithoutanybreaks: 1,
      }),
    };
    render(<Sign />);
    // The raw-operation <pre> also contains the key; the row label is a span.
    const label = (await screen.findAllByText(/averyvery/)).find(
      (el) => el.tagName === 'SPAN',
    ) as HTMLElement;
    expect(label, 'row label rendered').toBeDefined();
    expect(WRAPS.test(label.className), label.className).toBe(true);
    expect(label.className).not.toContain('whitespace-nowrap');
  });
});

describe('the signing account is visible', () => {
  it('names the selected account with its avatar and a switch that keeps the request', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    render(<Sign />);
    const chip = await screen.findByTestId('current-account');
    expect(chip).toHaveTextContent(/signing as/i);
    expect(chip).toHaveTextContent('@alice');
    expect(chip.querySelector('img')).toHaveAttribute(
      'src',
      expect.stringContaining('/u/alice/avatar/'),
    );
    // In place (#146); adding an account not on the device comes back here.
    await userEvent.click(
      screen.getByRole('button', { name: /switch an account/i }),
    );
    const add = screen.getByRole('link', { name: /add another/i });
    expect(JSON.parse(add.getAttribute('data-search') ?? '{}').next).toBe(
      window.location.pathname + window.location.search,
    );
  });

  it('calls the account "selected", not "signing", when the request needs someone else', async () => {
    h.splat = 'vote';
    h.search = {
      voter: 'bob',
      author: 'a',
      permlink: 'p',
      weight: '1',
      s: 'bob',
    };
    render(<Sign />);
    const chip = await screen.findByTestId('current-account');
    expect(chip).toHaveTextContent(/selected account/i);
    expect(chip).not.toHaveTextContent(/signing as/i);
    expect(chip).toHaveTextContent('@alice');
    // The warning still names who has to sign, and the accounts are open
    // to pick that one, with no page to go to (#146).
    expect(document.body.textContent).toMatch(/signed by @bob/i);
    expect(
      screen.getAllByTestId('account-row').map((r) => r.textContent),
    ).toContainEqual(expect.stringContaining('@bob'));
    expect(screen.queryByRole('link', { name: /switch/i })).toBeNull();
  });

  it('removes the switch while the operation is in flight', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    let finish: (v: unknown) => void = () => {};
    h.broadcastOperations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<Sign />);
    expect(
      await screen.findByRole('button', { name: /switch/i }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /switch/i })).toBeNull(),
    );
    expect(screen.getByTestId('current-account')).toHaveTextContent('@alice');
    finish({ id: 'tx' });
  });

  it('a failure for one account is not shown under another picked in place (#146)', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    h.broadcastOperations.mockRejectedValueOnce(
      new Error('RC exhausted for alice'),
    );
    const user = userEvent.setup();
    const view = render(<Sign />);
    await user.click(await screen.findByRole('button', { name: /approve/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'RC exhausted for alice',
    );
    // The switch stays on the screen: it re-renders for bob, not remounts.
    h.accounts = { ...h.accounts, selectedAccount: 'bob', unlocked: ['bob'] };
    view.rerender(<Sign />);
    expect(screen.getByTestId('current-account')).toHaveTextContent('@bob');
    // (The request names alice, so a warning about that is up; the failure
    // is not.)
    expect(screen.queryByText(/RC exhausted/)).toBeNull();
    // Still alice's, should she be picked again.
    h.accounts = {
      ...h.accounts,
      selectedAccount: 'alice',
      unlocked: ['alice'],
    };
    view.rerender(<Sign />);
    expect(screen.getByText(/RC exhausted for alice/)).toBeInTheDocument();
  });

  describe('when nobody knows whether a payment arrived', () => {
    const settle = vi.fn();
    beforeEach(() => {
      h.splat = 'transfer';
      h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
      settle.mockReset();
      h.broadcastOperations.mockRejectedValueOnce(
        new UnclearOutcome('f00dfeed', settle, {
          cause: new RPCError({
            code: -32003,
            message: 'tapos exception:trx.ref_block_prefix',
          }),
        }),
      );
    });
    let view: ReturnType<typeof render>;
    const pay = async () => {
      const user = userEvent.setup();
      view = render(<Sign />);
      await user.click(await screen.findByRole('button', { name: /approve/i }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/not known yet/i);
      expect(alert).not.toHaveTextContent(/was not broadcast/i);
      expect(screen.getByRole('link', { name: /f00dfeed/ })).toHaveAttribute(
        'href',
        expect.stringContaining('f00dfeed'),
      );
      expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
      return () =>
        user.click(screen.getByRole('button', { name: /check again/i }));
    };

    it('shows what the node said, for who made the link', async () => {
      await pay();
      expect(screen.getByText(/trx.ref_block_prefix/)).toBeInTheDocument();
    });

    it('asks the chain, and says that it worked', async () => {
      const checkAgain = await pay();
      settle.mockResolvedValue('included');
      await checkAgain();
      expect(
        await screen.findByText(/broadcast successfully/i),
      ).toBeInTheDocument();
      expect(h.broadcastOperations).toHaveBeenCalledOnce();
      const [asked] = h.openOutcome.mock.calls[0];
      expect(h.successSeen).toHaveBeenCalledWith(asked, 'f00dfeed');
    });

    it('names the site that it goes back to', async () => {
      h.search = { ...h.search, redirect_uri: 'https://app.example/done' };
      await pay();
      expect(screen.getByText('app.example')).toBeVisible();
    });

    it('does not send it anew while that is open', async () => {
      const checkAgain = await pay();
      settle.mockResolvedValue('unknown');
      await checkAgain();
      await waitFor(() => expect(settle).toHaveBeenCalledOnce());
      expect(await screen.findByRole('status')).toHaveTextContent(
        /Checked at .*\d.* not known yet/,
      );
      expect(screen.getByRole('alert')).toHaveTextContent(/not known yet/i);
      await checkAgain();
      await waitFor(() => expect(settle).toHaveBeenCalledTimes(2));
      expect(h.broadcastOperations).toHaveBeenCalledOnce();
    });

    it('can be approved again once it is certain that it did not', async () => {
      const checkAgain = await pay();
      settle.mockResolvedValue('expired');
      await checkAgain();
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/was not broadcast/i);
      expect(alert).toHaveTextContent(/expired. It did not go through/);
      expect(h.broadcastOperations).toHaveBeenCalledOnce();
      await userEvent.click(screen.getByRole('button', { name: /approve/i }));
      await waitFor(() =>
        expect(h.broadcastOperations).toHaveBeenCalledTimes(2),
      );
    });

    it('asks once at a time, and goes back to the app with a late success', async () => {
      h.search = { ...h.search, redirect_uri: 'https://app.example/done' };
      const assign = vi.fn();
      vi.stubGlobal('location', { ...window.location, assign });
      const checkAgain = await pay();
      let land = (_: string) => {};
      settle.mockImplementation(
        () =>
          new Promise((r) => {
            land = r;
          }),
      );
      await checkAgain();
      const button = screen.getByRole('button', { name: '…' });
      expect(button).toBeDisabled();
      await userEvent.click(button);
      expect(settle).toHaveBeenCalledOnce();
      expect(assign).not.toHaveBeenCalled();
      land('included');
      await waitFor(() =>
        expect(assign).toHaveBeenCalledWith(
          'https://app.example/done?id=f00dfeed',
        ),
      );
      vi.unstubAllGlobals();
    });

    it('does not pull somebody who left back to the app', async () => {
      h.search = { ...h.search, redirect_uri: 'https://app.example/done' };
      const assign = vi.fn();
      vi.stubGlobal('location', { ...window.location, assign });
      const checkAgain = await pay();
      let land = (_: string) => {};
      settle.mockImplementation(
        () =>
          new Promise((r) => {
            land = r;
          }),
      );
      await checkAgain();
      cleanup();
      land('included');
      await new Promise((r) => setTimeout(r, 20));
      expect(assign).not.toHaveBeenCalled();
      expect(h.successSeen).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it('says that it expired also when another account was picked meanwhile', async () => {
      const checkAgain = await pay();
      let land = (_: string) => {};
      settle.mockImplementation(
        () =>
          new Promise((r) => {
            land = r;
          }),
      );
      await checkAgain();
      h.accounts = { selectedAccount: 'bob', unlocked: ['bob'] };
      view.rerender(<Sign />);
      land('expired');
      expect(await screen.findByText(/It did not go through/)).toBeVisible();
      h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
    });

    it('does not show when it asked about an earlier one', async () => {
      const checkAgain = await pay();
      settle.mockResolvedValue('unknown');
      await checkAgain();
      expect(await screen.findByRole('status')).toHaveTextContent(/Checked at/);
      settle.mockResolvedValue('expired');
      await checkAgain();
      h.broadcastOperations.mockRejectedValueOnce(
        new UnclearOutcome('beefcafe', settle),
      );
      await userEvent.click(
        await screen.findByRole('button', { name: /approve/i }),
      );
      expect(
        await screen.findByRole('link', { name: /beefcafe/ }),
      ).toBeVisible();
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('is there again after a reload, instead of the request', async () => {
      h.openOutcome.mockReturnValue(new UnclearOutcome('f00dfeed', settle));
      render(<Sign />);
      expect(screen.getByRole('alert')).toHaveTextContent(/not known yet/i);
      expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
      settle.mockResolvedValue('expired');
      await userEvent.click(
        screen.getByRole('button', { name: /check again/i }),
      );
      expect(
        await screen.findByRole('button', { name: /approve/i }),
      ).toBeEnabled();
      expect(h.broadcastOperations).not.toHaveBeenCalled();
    });

    it('stays when another account is picked', async () => {
      await pay();
      h.accounts = { selectedAccount: 'bob', unlocked: ['bob'] };
      view.rerender(<Sign />);
      expect(screen.getByRole('alert')).toHaveTextContent(/not known yet/i);
      expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
      h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
    });
  });

  describe('what a link is remembered by', () => {
    /** Asked about when the page opens, and passed on when it is approved. */
    const kept = async (splat: string, search: Record<string, string>) => {
      h.splat = splat;
      h.search = search;
      h.openOutcome.mockClear();
      h.broadcastOperations.mockClear();
      const { unmount } = render(<Sign />);
      await userEvent.click(
        screen.getByRole('button', { name: /approve|sign/i }),
      );
      await waitFor(() =>
        expect(
          h.broadcastOperations.mock.calls.length +
            h.signOperations.mock.calls.length,
        ).toBeGreaterThan(0),
      );
      unmount();
      const passed = h.broadcastOperations.mock.calls[0]?.[4];
      expect(h.openOutcome.mock.calls[0]?.[0]).toBe(passed);
      return passed;
    };
    const pay = { to: 'bob', amount: '1.000 HIVE', memo: 'order 7' };

    it('is what it asks for, whatever the way back and the order', async () => {
      const first = await kept('transfer', pay);
      // Nobody can read the memo in it.
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(
        await kept('transfer', {
          redirect_uri: 'https://shop.example/done?try=2',
          memo: 'order 7',
          amount: '1.000 HIVE',
          to: 'bob',
        }),
      ).toBe(first);
      expect(await kept('transfer', { ...pay, memo: 'order 8' })).not.toBe(
        first,
      );
      expect(await kept('transfer', { ...pay, s: 'alice' })).not.toBe(first);
    });

    it('does not follow the rate of HP', async () => {
      const power = { delegatee: 'bob', vesting_shares: '10.000 HP' };
      h.vests = { rate: 0.0005, ready: true };
      const first = await kept('delegateVestingShares', power);
      h.vests = { rate: 0.0006, ready: true };
      expect(await kept('delegateVestingShares', power)).toBe(first);
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(
        await kept('delegateVestingShares', {
          ...power,
          vesting_shares: '10.000000 VESTS',
        }),
      ).not.toBe(first);
    });

    it('tells which of its amounts is in HP', async () => {
      const { encodeOps } = await import('@/lib/hive-uri');
      const both = (bob: string, carol: string) => {
        const to = (delegatee: string, vesting_shares: string) => [
          'delegate_vesting_shares',
          { delegator: '__signer', delegatee, vesting_shares },
        ];
        const uri = encodeOps([to('bob', bob), to('carol', carol)] as never);
        return kept(uri.replace('hive://sign/', ''), {});
      };
      const first = await both('10 HP', '20 VESTS');
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(await both('10 VESTS', '20 HP')).not.toBe(first);
      expect(await both('10 HP', '20 VESTS')).toBe(first);
    });

    it('is nothing for a signature alone, or a transaction that keeps its id', async () => {
      expect(await kept('transfer', { ...pay, nb: '' })).toBeUndefined();
      const { encodeTx } = await import('@/lib/hive-uri');
      const uri = encodeTx({
        ref_block_num: 1,
        ref_block_prefix: 2,
        expiration: '2026-12-24T13:00:00',
        extensions: [],
        operations: [['transfer', { from: 'alice', ...pay }]],
      } as never);
      expect(await kept(uri.replace('hive://sign/', ''), {})).toBeUndefined();
      expect(h.broadcastOperations).toHaveBeenCalledOnce();
    });
  });

  it('names nobody when no account is selected', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    h.accounts = { selectedAccount: '', unlocked: [] } as never;
    render(<Sign />);
    await screen.findByRole('link', { name: /continue/i });
    expect(screen.queryByTestId('current-account')).toBeNull();
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });
});

describe('the request survives import and unlock', () => {
  // A passcode user arriving from an app deep link used to be sent to the
  // account list to unlock, and back. The passcode is asked for here, and the
  // same click approves (#145).
  it('a locked account is unlocked and approves in one click, never leaving the request', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    h.accounts = { selectedAccount: 'alice', unlocked: [] };
    // Locked: no keys in memory until the unlock opens them.
    const opened = h.keys;
    h.keys = null;
    h.unlockAccount.mockImplementation(async () => {
      h.keys = opened;
      return opened;
    });
    const user = userEvent.setup();
    render(<Sign />);
    expect(screen.queryByRole('link', { name: /unlock/i })).toBeNull();
    const button = screen.getByRole('button', { name: /approve/i });
    expect(button).toBeDisabled();
    await user.type(screen.getByLabelText(/passcode/i), 'pass');
    await user.click(button);
    await waitFor(() => expect(h.broadcastOperations).toHaveBeenCalled());
    expect(h.unlockAccount).toHaveBeenCalledWith(
      'alice',
      'pass',
      expect.any(Function),
    );
    // Signed with the key the unlock opened, read after it, not before.
    expect(h.broadcastOperations.mock.calls[0][1]).toBe('5Kactive');
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });

  it('leaving while the unlock runs broadcasts nothing and redirects nowhere', async () => {
    h.splat = 'transfer';
    h.search = {
      from: 'alice',
      to: 'bob',
      amount: '1.000 HIVE',
      redirect_uri: 'https://app.example/done',
    };
    h.accounts = { selectedAccount: 'alice', unlocked: [] };
    const opened = h.keys;
    h.keys = null;
    let release = () => {};
    h.unlockAccount.mockImplementation(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      h.keys = opened;
      return opened;
    });
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const user = userEvent.setup();
    const view = render(<Sign />);
    await user.type(screen.getByLabelText(/passcode/i), 'pass');
    await user.click(screen.getByRole('button', { name: /approve/i }));
    // The unlock is running and the switch link is still live: the user
    // takes it, and this screen goes.
    view.unmount();
    release();
    await waitFor(() => expect(h.unlockAccount).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(h.broadcastOperations).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });

  it('leaving while the broadcast runs does not pull the user to the callback', async () => {
    h.splat = 'transfer';
    h.search = {
      from: 'alice',
      to: 'bob',
      amount: '1.000 HIVE',
      redirect_uri: 'https://app.example/done',
    };
    let land = () => {};
    h.broadcastOperations.mockImplementation(
      () =>
        new Promise((r) => {
          land = () => r({ id: 'tx1' });
        }),
    );
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const user = userEvent.setup();
    const view = render(<Sign />);
    await user.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(h.broadcastOperations).toHaveBeenCalled());
    view.unmount();
    land();
    await new Promise((r) => setTimeout(r, 20));
    expect(assign).not.toHaveBeenCalled();
    // Back on the link, it says so instead of asking for it again.
    expect(h.successSeen).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('a success is seen when it is on the screen, not in a tab behind others', async () => {
    let isHidden = true;
    const hidden = vi
      .spyOn(document, 'hidden', 'get')
      .mockImplementation(() => isHidden);
    render(<Sign />);
    await userEvent.click(screen.getByRole('button', { name: /approve/i }));
    await screen.findByText(/broadcast successfully/i);
    expect(h.successSeen).not.toHaveBeenCalled();
    isHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    const asked = h.broadcastOperations.mock.calls[0][4];
    expect(asked).toMatch(/^[0-9a-f]{64}$/);
    expect(h.successSeen).toHaveBeenCalledWith(asked, 'tx1');
    hidden.mockRestore();
  });

  it('a success is seen by the app that the user goes back to', async () => {
    h.search = { ...h.search, redirect_uri: 'https://app.example/done' };
    const assign = vi.fn(() => expect(h.successSeen).toHaveBeenCalled());
    vi.stubGlobal('location', { ...window.location, assign });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    render(<Sign />);
    await userEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    hidden.mockRestore();
    vi.unstubAllGlobals();
  });

  it('stays a success when the way back to the app does not work', async () => {
    h.search = { ...h.search, redirect_uri: 'https://app.example/done' };
    vi.stubGlobal('location', {
      ...window.location,
      assign: () => {
        throw new Error('refused');
      },
    });
    const thrown = vi.fn((e: PromiseRejectionEvent | Error) => e);
    process.on('unhandledRejection', thrown);
    render(<Sign />);
    await userEvent.click(screen.getByRole('button', { name: /approve/i }));
    expect(
      await screen.findByText(/broadcast successfully/i),
    ).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/was not broadcast/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    process.off('unhandledRejection', thrown);
    vi.unstubAllGlobals();
  });

  it('signs nothing once another account is selected during the unlock', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    h.accounts = { selectedAccount: 'alice', unlocked: [] };
    const opened = h.keys;
    h.keys = null;
    h.unlockAccount.mockImplementation(async () => {
      // Another tab chose bob; this tab adopts it with the unlock.
      h.accounts = { selectedAccount: 'bob', unlocked: ['alice'] };
      h.keys = opened;
      return opened;
    });
    const user = userEvent.setup();
    render(<Sign />);
    await user.type(screen.getByLabelText(/passcode/i), 'pass');
    await user.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(h.unlockAccount).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(h.broadcastOperations).not.toHaveBeenCalled();
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });

  it('a wrong passcode signs nothing', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    h.accounts = { selectedAccount: 'alice', unlocked: [] };
    h.unlockAccount.mockRejectedValue(new Error('keystore: wrong passcode'));
    const user = userEvent.setup();
    render(<Sign />);
    await user.type(screen.getByLabelText(/passcode/i), 'nope{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /wrong passcode/i,
    );
    expect(h.broadcastOperations).not.toHaveBeenCalled();
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });

  it('the import link carries the request as next', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    h.accounts = { selectedAccount: '', unlocked: [] } as never;
    render(<Sign />);
    const link = await screen.findByRole('link', { name: /continue/i });
    expect(link).toHaveAttribute('href', '/import');
    expect(JSON.parse(link.getAttribute('data-search') ?? '{}')).toHaveProperty(
      'next',
    );
    h.accounts = { selectedAccount: 'alice', unlocked: ['alice'] };
  });
});

describe('a translated page', () => {
  // A page translator rewrites whatever it is not told to leave alone. The
  // request's own values are shown exactly; the copy around them is not
  // marked, so it can still be translated.
  const kept = (el: Element) =>
    Array.from(el.querySelectorAll('[translate="no"]'), (n) => n.textContent);

  it('keeps the values of a request out of translation, and the copy in it', async () => {
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE', memo: 'hi' };
    render(<Sign />);
    const title = await screen.findByText(wholeText('Send 1.000 HIVE to @bob'));
    expect(title).not.toHaveAttribute('translate');
    expect(kept(title)).toEqual(['1.000 HIVE', '@bob']);
    const detail = screen.getByText(wholeText('Memo: hi'));
    expect(kept(detail)).toEqual(['hi']);
    // The schema label is copy; the account it names is not.
    const from = screen.getByText('From:');
    expect(from).not.toHaveAttribute('translate');
    expect(from.nextElementSibling).toHaveAttribute('translate', 'no');
    expect(from.nextElementSibling).toHaveTextContent('@alice');
    expect(document.querySelector('pre')).toHaveAttribute('translate', 'no');
  });

  it('lets an authority warning be translated, but not the keys beside it', async () => {
    const op = [
      'account_update',
      {
        account: 'alice',
        posting: {
          weight_threshold: 1,
          account_auths: [['app', 1]],
          key_auths: [],
        },
        memo_key: 'STM1',
        json_metadata: '',
      },
    ];
    h.splat = `op/${btoa(JSON.stringify(op)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    h.search = {};
    render(<Sign />);
    const row = await screen.findByText(
      wholeText(
        'threshold 1; keys: NONE (your key is removed); accounts: @app (1)',
      ),
    );
    expect(row).not.toHaveAttribute('translate');
    expect(kept(row)).toEqual(['1', '@app (1)']);
  });
});

describe('in another language', () => {
  let undo = async () => {};
  afterEach(() => undo());
  const kept = (el: Element) =>
    Array.from(el.querySelectorAll('[translate="no"]'), (n) => n.textContent);

  it('reads in that language, with the request values exact and in its word order', async () => {
    undo = await installTestDictionary('fa', {
      sign: {
        confirm_transaction: 'تأیید تراکنش',
        going_redirect_to: 'به {host} هدایت می‌شوید.',
        signed_with_active: 'با کلید فعال شما امضا می‌شود',
        show_raw_one: 'نمایش عملیات خام',
      },
      summary: { transfer: '{to} ← {amount} ارسال' },
      authority: { active: 'فعال' },
    });
    h.splat = 'transfer';
    h.search = {
      from: 'alice',
      to: 'bob',
      amount: '1.000 HIVE',
      redirect_uri: 'https://app.example/done',
    };
    render(<Sign />);
    expect(
      await screen.findByRole('heading', { name: 'تأیید تراکنش' }),
    ).toBeInTheDocument();
    const title = screen.getByText(wholeText('@bob ← 1.000 HIVE ارسال'));
    expect(kept(title)).toEqual(['@bob', '1.000 HIVE']);
    const redirect = screen.getByText(
      wholeText('به app.example هدایت می‌شوید.'),
    );
    expect(redirect.querySelector('b')).toHaveAttribute('translate', 'no');
    expect(screen.getByText('فعال')).toBeInTheDocument();
    expect(screen.getByText('با کلید فعال شما امضا می‌شود')).toBeInTheDocument();
    expect(screen.getByText('نمایش عملیات خام')).toBeInTheDocument();
  });

  it('builds a summary line fresh when the language changes', async () => {
    // A page translator may have replaced its copy; reworking that text in
    // place would leave the old language beside the new one.
    h.splat = 'transfer';
    h.search = { from: 'alice', to: 'bob', amount: '1.000 HIVE' };
    render(<Sign />);
    const before = await screen.findByText(
      wholeText('Send 1.000 HIVE to @bob'),
    );
    undo = await installTestDictionary('fa', {
      summary: { transfer: '{to} ← {amount} ارسال' },
    });
    const after = screen.getByText(wholeText('@bob ← 1.000 HIVE ارسال'));
    expect(after).not.toBe(before);
    expect(before.isConnected).toBe(false);
  });

  it('counts operations with the plural form the language needs', async () => {
    undo = await installTestDictionary('ru', {
      sign: {
        contains_operations_one: '{count} операция',
        contains_operations_few: '{count} операции',
        contains_operations_many: '{count} операций',
        show_raw_few: 'Показать операции',
      },
    });
    const vote = [
      'vote',
      { voter: 'alice', author: 'a', permlink: 'p', weight: 100 },
    ];
    h.splat = `ops/${btoa(JSON.stringify([vote, vote, vote]))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')}`;
    h.search = {};
    render(<Sign />);
    expect(await screen.findByText('3 операции')).toBeInTheDocument();
    expect(screen.getByText('Показать операции')).toBeInTheDocument();
  });
});
