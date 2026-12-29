import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CurrentAccount } from '@/components/CurrentAccount';
import { ReportIssue } from '@/components/ReportIssue';
import { UnlockAndContinue } from '@/components/UnlockAndContinue';
import { Sentence } from '@/components/Untranslated';
import {
  alertError,
  alertWarn,
  btnPrimary,
  card,
  h1,
  link,
  mono,
  page,
} from '@/components/ui';
import { getKeys, stillSelected } from '@/lib/accounts';
import { getVestsToSp } from '@/lib/hive';
import { resolveCallback } from '@/lib/hive-uri';
import { reportIntegrationIssue } from '@/lib/integration-signal';
import {
  operationActors,
  operationFields,
  requiredAuthority,
  safeText,
  summarizeOperation,
  type TextPart,
} from '@/lib/operation-summary';
import { parseSignRequest, signRequestProblem } from '@/lib/parse-sign-request';
import { vestsToSpKey } from '@/lib/query-keys';
import {
  type BroadcastOutcome,
  broadcastOperations,
  openOutcome,
  resolveSigner,
  signOperations,
  successSeen,
  UnclearOutcome,
} from '@/lib/sign-tx';
import { useAccounts } from '@/lib/use-accounts';
import { useLeaveLatch } from '@/lib/use-leave-latch';

// /sign/<op>?params, /sign/op|ops|tx/<b64>. Decode, schema-process, confirm,
// and (when the selected account holds the required key) sign and broadcast
// through the SDK. The summary above the collapsed raw op is the redesign's
// answer to the raw-JSON complaint.
export const Route = createFileRoute('/sign/$')({
  component: Sign,
  // Another request is another screen: built fresh, never this one's state
  // (or its leave latch) carried over.
  remountDeps: ({ params, search }) => ({ params, search }),
  validateSearch: (search: Record<string, unknown>) =>
    search as Record<string, string>,
});

function useVestsToSp(): { rate: number; ready: boolean } {
  const { data, isSuccess } = useQuery({
    queryKey: vestsToSpKey(),
    queryFn: getVestsToSp,
    staleTime: 60_000,
  });
  // ready only once a real rate has actually loaded; until then callers must not
  // treat the fallback (1) as a usable HP conversion rate.
  return { rate: data ?? 1, ready: isSuccess };
}

/** This request's own URL, to come back to after import or unlock. */
function here(): string {
  return window.location.pathname + window.location.search;
}

/**
 * A link this app could not turn into a request. Says so, reports it as an
 * integration signal (the operation and the failing field, never a value),
 * and offers the user a report that carries the link itself.
 */
function InvalidSignRequest({
  splat,
  search,
  rate,
}: {
  splat: string;
  search: Record<string, string>;
  rate: number;
}) {
  const { t } = useTranslation();
  const op = splat.split('/')[0]?.split('?')[0] ?? '';
  const reason = signRequestProblem(splat, search, rate);
  useEffect(() => {
    reportIntegrationIssue('sign_request_invalid', { op, reason });
  }, [op, reason]);
  return (
    <section className={page}>
      {/* role="alert": it is the only thing on the page that explains why
          there is nothing to approve, and assistive tech should announce it. */}
      <div role="alert" className={alertError}>
        {t('errors.unknown')}
      </div>
      <ReportIssue kind="sign_request_invalid" reason={reason} tags={{ op }} />
    </section>
  );
}

/**
 * A summary line: the copy may be translated with the page, the request's
 * values never are. The parts of one line are fixed for a request, so React
 * never inserts or removes loose text among them.
 */
function Parts({
  parts,
  valueClassName,
}: {
  parts: TextPart[];
  valueClassName?: string;
}) {
  const { i18n } = useTranslation();
  // Keyed by language, like Sentence: another language builds the line fresh
  // instead of rewriting copy a page translator may already have replaced.
  return (
    <span key={i18n.language}>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          part
        ) : (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed line
            key={i}
            translate="no"
            className={valueClassName}
          >
            {part.value}
          </span>
        ),
      )}
    </span>
  );
}

function callbackHost(callback: string): string | null {
  try {
    return new URL(callback).host;
  } catch {
    return null;
  }
}

/** Fill the callback templates (or append ?id=) and send the browser there. */
function redirectToCallback(callback: string, outcome: BroadcastOutcome): void {
  let url = resolveCallback(callback, {
    sig: outcome.signature,
    id: outcome.id,
    block: outcome.blockNum?.toString(),
    txn: outcome.trxNum?.toString(),
  });
  if (url === callback) {
    // No template in the callback: append the tx id as a query param.
    url += `${callback.includes('?') ? '&' : '?'}id=${encodeURIComponent(outcome.id)}`;
  }
  window.location.assign(url);
}

function TransactionLink({ id }: { id: string }) {
  return (
    // This is the one thing on the success screen a user wants to act on, and
    // with no class it inherited body colour and no underline, so it read as
    // plain text.
    <a
      href={`https://hivexplorer.com/tx/${id}`}
      target="_blank"
      rel="noopener noreferrer"
      className={`${link} ${mono}`}
    >
      <span translate="no">{id.slice(0, 12)}</span>
      <span aria-hidden="true"> &#8599;</span>
    </a>
  );
}

/**
 * What a link asks for, whatever its way back is: by this it is known again after
 * a reload. An amount in HP follows the rate of the moment, so it is read at two
 * fixed rates instead: only an amount in HP differs between them, one in VESTS does
 * not. Nothing for what is only signed, and for a prepared transaction: that keeps
 * its id. As a digest, as it stays in the browser for a while: a memo is nobody
 * else's business.
 */
function askedFor(
  splat: string,
  search: Record<string, string>,
): string | undefined {
  const request = parseSignRequest(splat, search, 1);
  if (!request || request.noBroadcast || request.preservedTx) return undefined;
  const { signer, operations } = request;
  const atTwice = parseSignRequest(splat, search, 2)?.operations;
  return bytesToHex(
    sha256(utf8ToBytes(JSON.stringify([signer, operations, atTwice]))),
  );
}

function Sign() {
  const { t, i18n } = useTranslation();
  const { _splat } = Route.useParams();
  const search = Route.useSearch();
  const vestsToSp = useVestsToSp();
  const { selectedAccount, unlocked } = useAccounts();

  const [status, setStatus] = useState<'idle' | 'signing' | 'done' | 'error'>(
    'idle',
  );
  const [outcome, setOutcome] = useState<BroadcastOutcome | null>(null);
  // Not on the way to another page when it went through.
  const [isStaying, setIsStaying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  // Sent, now or before a reload, and nobody knows whether it arrived.
  const [unclear, setUnclear] = useState(() =>
    openOutcome(askedFor(_splat ?? '', search)),
  );
  const [isChecking, setIsChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState('');
  // The account a failure was for. Another one picked in place (#146) does
  // not inherit it: the screen stays mounted through a switch.
  const [failedFor, setFailedFor] = useState<string | null>(null);
  // An approve that waited on an unlock or a broadcast can finish after the
  // user switched account or went elsewhere; it must not act, or pull them
  // to the callback, then.
  const leave = useLeaveLatch();

  // Shown in a tab that nobody looks at, a success is not seen yet.
  useEffect(() => {
    if (!outcome || !isStaying) return;
    const see = () => {
      if (!document.hidden)
        successSeen(askedFor(_splat ?? '', search), outcome.id);
    };
    see();
    document.addEventListener('visibilitychange', see);
    return () => document.removeEventListener('visibilitychange', see);
  }, [outcome, isStaying, _splat, search]);

  const request = parseSignRequest(_splat ?? '', search, vestsToSp.rate);

  if (!request) {
    return (
      <InvalidSignRequest
        splat={_splat ?? ''}
        search={search}
        rate={vestsToSp.rate}
      />
    );
  }

  // Non-null after the guard above; capture it so the async closure narrows too.
  const req = request;
  const authority = requiredAuthority(req.operations);
  const host = req.callback ? callbackHost(req.callback) : null;
  const isUnlocked = !!selectedAccount && unlocked.includes(selectedAccount);
  const keys = selectedAccount ? getKeys(selectedAccount) : null;
  const signingKey = authority && keys ? keys[authority] : undefined;
  // An HP amount needs the live SP-per-VEST rate; block approval until it loads
  // so a fallback rate never signs the wrong VESTS amount.
  const rateBlocked = req.hpDependent && !vestsToSp.ready;
  const verbLabel = req.noBroadcast ? t('sign.sign') : t('sign.approve');
  // The `s` param names the account the request must be signed by. Refuse to
  // sign it from a different selected account (the old app threw here).
  const signerMismatch =
    !!req.signer && !!selectedAccount && req.signer !== selectedAccount;

  // Resolve `__signer` ONCE, with the SAME resolver the signer uses, and render
  // from the result. Resolving per-row instead let the placeholder leak into the
  // summary line and risked display and signing applying different rules - the
  // one divergence that would let a user sign something they did not read.
  const displaySigner = selectedAccount ?? req.signer ?? '';
  const displayOps = displaySigner
    ? resolveSigner(req.operations, displaySigner)
    : req.operations;
  // An operation may act AS an account other than the one signing (a treasury
  // the user co-manages). The rows name it; warn about it up front too.
  const foreignActors = selectedAccount
    ? [
        ...new Set(
          displayOps
            .flatMap(operationActors)
            .filter((a) => a !== selectedAccount),
        ),
      ]
    : [];

  async function approve() {
    const left = leave.mark();
    // Another tab selected someone else (adopted on the unlock): the screen
    // no longer shows the request as the user approved it.
    if (!selectedAccount || !stillSelected(selectedAccount)) return;
    // Read now, not from this render: an unlock in the same click has only
    // just put the keys in memory.
    const signingKey =
      authority && selectedAccount
        ? getKeys(selectedAccount)?.[authority]
        : undefined;
    if (!selectedAccount || !signingKey || rateBlocked || signerMismatch)
      return;
    setStatus('signing');
    let result: BroadcastOutcome;
    try {
      // A no_broadcast request only wants a signature; never broadcast it.
      // preservedTx keeps a pre-built /sign/tx transaction's ref-block fields and
      // expiration intact so the signature matches the caller's exact tx id.
      // displayOps is the exact array the cards above rendered, already resolved
      // with the same resolver the signer uses (resolving again is a no-op), so
      // what is signed is literally what was shown.
      result = req.noBroadcast
        ? await signOperations(
            displayOps,
            signingKey,
            selectedAccount,
            req.preservedTx,
          )
        : await broadcastOperations(
            displayOps,
            signingKey,
            selectedAccount,
            req.preservedTx,
            askedFor(_splat ?? '', search),
          );
    } catch (e) {
      setFailedFor(selectedAccount);
      setCheckedAt('');
      if (e instanceof UnclearOutcome) setUnclear(e);
      else fail(e instanceof Error ? e.message : String(e));
      return;
    }
    // Out of the try: nothing that goes wrong after this makes it a failure.
    succeed(result, left);
  }

  function succeed(result: BroadcastOutcome, left: () => boolean) {
    setOutcome(result);
    setIsStaying(!left());
    setStatus('done');
    if (!req.callback || left()) return;
    // The app takes over from here.
    successSeen(askedFor(_splat ?? '', search), result.id);
    redirectToCallback(req.callback, result);
  }

  function fail(message: string) {
    setErrorMsg(message);
    setStatus('error');
  }

  async function checkAgain(open: UnclearOutcome) {
    const left = leave.mark();
    setIsChecking(true);
    const settled = await open.settle();
    setIsChecking(false);
    if (settled === 'unknown') {
      setCheckedAt(new Date().toLocaleTimeString(i18n.language));
      return;
    }
    setUnclear(null);
    if (settled === 'included') succeed({ id: open.id }, left);
    else {
      // Whichever account is selected by now.
      setFailedFor(null);
      fail(t('sign.expired'));
    }
  }

  // The screens below are each a <section>. Keyed apart, React builds the next
  // screen fresh instead of reworking the confirm screen's children into it,
  // which removed text a page translator had already replaced and crashed.
  if (status === 'done' && outcome) {
    return (
      <section key="done" className={page}>
        <h1 className={h1}>
          {request.noBroadcast ? t('sign.sign') : t('sign.success_title')}
        </h1>
        {request.noBroadcast ? (
          <div className={`${card} text-[13px]`}>
            {t('message_signing.signature')}:{' '}
            <code className="break-all text-[11px]" translate="no">
              {outcome.signature}
            </code>
          </div>
        ) : (
          <div className={`${card} text-sm`}>
            {t('sign.transaction_id')}: <TransactionLink id={outcome.id} />
          </div>
        )}
      </section>
    );
  }

  // Instead of the request: approving it here would send a second transaction
  // beside one that may be on chain, whichever account is selected by now.
  if (unclear) {
    return (
      <section key="unclear" className={page}>
        <div role="alert" className={alertWarn}>
          <div className="font-semibold">{t('sign.unclear_title')}</div>
          <div className="mt-1">{t('sign.unclear_hint')}</div>
        </div>
        {host && (
          <div className={alertWarn}>
            <Sentence k="sign.going_redirect_to" values={{ host }} bold />
          </div>
        )}
        <div className={`${card} text-sm`}>
          {t('sign.transaction_id')}: <TransactionLink id={unclear.id} />
          {unclear.answer && (
            <div className="mt-1 break-words" translate="no">
              {`${t('sign.error_message')}: ${unclear.answer}`}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => checkAgain(unclear)}
          disabled={isChecking}
          className={btnPrimary}
        >
          {isChecking ? '…' : t('sign.check_again')}
        </button>
        <output className="block text-sm text-muted">
          {checkedAt && t('sign.still_unclear', { time: checkedAt })}
        </output>
      </section>
    );
  }

  return (
    <section key="confirm" className={page}>
      <h1 className={h1}>{t('sign.confirm_transaction')}</h1>

      {/* Account names, hosts, amounts and the operation itself are data, so
          a page translator is told to leave them alone (translate="no"): the
          user approves what the request says, not a translation of it. Text
          that can change while this screen is open is the only child of its
          element (see lib/translation-guard.ts). */}
      {host && (
        <div className={alertWarn}>
          <Sentence k="sign.going_redirect_to" values={{ host }} bold />
        </div>
      )}

      {foreignActors.length > 0 && (
        <div role="alert" className={alertWarn}>
          <Sentence
            k="sign.acts_as"
            values={{
              actors: foreignActors.map((a) => `@${a}`).join(', '),
              account: `@${selectedAccount ?? ''}`,
            }}
            bold
          />
        </div>
      )}

      {displayOps.length > 1 && (
        <div className="text-[13px] text-muted">
          <Sentence
            k="sign.contains_operations"
            count={displayOps.length}
            values={{}}
          />
        </div>
      )}

      {displayOps.map((op, i) => {
        const s = summarizeOperation(op);
        const fields = operationFields(op);
        const opAuthority = requiredAuthority([op]);
        return (
          <div key={`${op[0]}-${i}`} className={`${card} flex flex-col gap-2`}>
            <div className="flex flex-wrap items-baseline gap-2">
              <div className="min-w-0 flex-1 break-words text-lg font-bold hyphens-auto">
                {displayOps.length > 1 && `${i + 1}. `}
                <Parts parts={s.titleParts} />
              </div>
              {/* Per-op authority, so one active-key op among posting ops shows. */}
              <span
                className={`flex-none rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase ${
                  opAuthority === 'posting'
                    ? 'bg-ok-bg text-ok'
                    : 'bg-danger-bg text-danger'
                }`}
              >
                {t(`authority.${opAuthority ?? 'unknown'}`)}
              </span>
            </div>
            {s.detailParts && (
              <div className="break-all text-[13px] text-muted">
                <Parts parts={s.detailParts} />
              </div>
            )}
            {/* Show the material fields inline so nothing dangerous is hidden. */}
            {fields.map((f, fi) => (
              <div
                // Keyed by position: two distinct leaves can share a label.
                key={`${f.label}-${fi}`}
                className="flex gap-1.5 text-[12.5px]"
              >
                {/* A schema label ("Permlink", "posting authority") keeps its
                    shape: break-all on it rendered "P/e/r/m/l/i/n/k" at 320px
                    beside a long value. A label that is a JSON KEY is
                    caller-chosen, so it may be arbitrarily long and must wrap
                    instead of pushing the value off-screen, and it is data
                    (translate="no"), so it is isolated in its own direction:
                    it can carry bidi controls. */}
                <span
                  className={`${f.untrusted ? 'break-all' : 'shrink-0 whitespace-nowrap [unicode-bidi:isolate]'} text-muted`}
                  translate={f.untrusted ? 'no' : undefined}
                >
                  {`${f.label}:`}
                </span>
                {/* A value runs in its own direction and cannot reorder the
                    text around it (globals.css). */}
                {f.parts ? (
                  // break-words on the copy, break-all only on the values (keys
                  // are long unbroken strings): a translated warning must not
                  // split mid-word.
                  <span className="break-words [unicode-bidi:isolate]">
                    <Parts parts={f.parts} valueClassName="break-all" />
                  </span>
                ) : (
                  <span className="break-all" translate="no">
                    {f.value}
                  </span>
                )}
              </div>
            ))}
          </div>
        );
      })}

      {req.preservedTx && (
        <div className={`${card} text-[12.5px] break-words text-muted`}>
          <Sentence
            k="sign.own_header"
            values={{
              expiration: safeText(String(req.preservedTx.expiration)),
            }}
            bold
          />
          {Array.isArray(req.preservedTx.signatures) &&
            req.preservedTx.signatures.length > 0 && (
              <>
                {' '}
                <Sentence
                  k="sign.carries_signatures"
                  count={req.preservedTx.signatures.length}
                  values={{}}
                />
              </>
            )}
        </div>
      )}

      <div className={`${card} flex items-center gap-2 text-[13.5px]`}>
        {authority ? (
          <span>{t(`sign.signed_with_${authority}`)}</span>
        ) : (
          <span className="text-warn">{t('sign.mixed_authorities')}</span>
        )}
      </div>

      <details className={`${card} px-3.5 py-3`}>
        <summary className="cursor-pointer text-[13.5px] font-semibold text-muted">
          {t('sign.show_raw', { count: displayOps.length })}
        </summary>
        <pre
          className="mt-3 overflow-x-auto font-mono text-xs text-ink"
          translate="no"
        >
          {/* The resolved ops: exactly the bytes that will be signed. */}
          {JSON.stringify(displayOps, null, 2)}
        </pre>
      </details>

      {status === 'error' && [null, selectedAccount].includes(failedFor) && (
        <div role="alert" className={alertError}>
          <div className="font-semibold">{t('sign.failure_title')}</div>
          <div className="mt-1">{`${t('sign.error_message')}: ${errorMsg}`}</div>
        </div>
      )}

      <div className="flex flex-col gap-2.5">
        {/* Who has to sign, read before the account list open below it. */}
        {authority && signerMismatch && (
          <div className="text-[13px] text-warn">
            <Sentence
              k="sign.must_be_signed_by"
              values={{ account: `@${req.signer}` }}
              bold
            />
          </div>
        )}
        {authority && selectedAccount && (
          // Under a signer mismatch the selected account is NOT signing, so
          // the row must not say it is; it names the selection and the warning
          // above names who has to sign.
          <CurrentAccount
            username={selectedAccount}
            label={
              signerMismatch ? t('sign.selected_account') : t('sign.signing_as')
            }
            next={here()}
            busy={status === 'signing'}
            // The account that has to sign may be on this device: the list
            // is open to pick it.
            defaultOpen={signerMismatch}
          />
        )}
        {!authority || signerMismatch ? null : !selectedAccount ? (
          // `next` carries the request through import and unlock, as the
          // consent screen does. Without it a passcode user arriving from an
          // app deep link unlocked and landed on the account list, request gone.
          <Link to="/import" search={{ next: here() }} className={btnPrimary}>
            {t('common.continue')}
          </Link>
        ) : !isUnlocked ? (
          // The passcode here, and the same click approves (#145). An account
          // without the key this needs returns from approve() and the screen,
          // now unlocked, says which key is missing.
          <>
            {rateBlocked && (
              <div className="text-[13px] text-warn">
                {t('sign.loading_rate')}
              </div>
            )}
            <UnlockAndContinue
              key={`unlock:${selectedAccount}`}
              username={selectedAccount}
              action={verbLabel}
              disabled={rateBlocked}
              leave={leave}
              onUnlocked={approve}
            />
          </>
        ) : !signingKey ? (
          <>
            <div className="text-[13px] text-warn">
              <Sentence
                k={`sign.missing_${authority}_key`}
                values={{ account: `@${selectedAccount}` }}
              />
            </div>
            <Link to="/import" search={{ next: here() }} className={btnPrimary}>
              {t('accounts.add_another')}
            </Link>
          </>
        ) : (
          <>
            {rateBlocked && (
              <div className="text-[13px] text-warn">
                {t('sign.loading_rate')}
              </div>
            )}
            <button
              type="button"
              onClick={approve}
              disabled={status === 'signing' || rateBlocked}
              className={btnPrimary}
            >
              {status === 'signing' ? '…' : verbLabel}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
