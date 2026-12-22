'use client';

import { useWallet as useSolanaWallet } from '@solana/wallet-adapter-react';
import { useEffect, useRef, useState } from 'react';
import { PROFILE_LIMITS, profileMessage, profileProblem, tidyProfile, type ProfileDetails, type ProfileView } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/primitives';
import { NETWORK } from '@/lib/env';
import { cx } from '@/lib/format';
import { sendProfile, useProfile } from '@/lib/keeper';

const FIELD_BASE =
  'w-full rounded-[14px] border border-paper-700 bg-paper-800 px-3.5 text-[14px] text-ink-100 outline-none transition-[border-color,box-shadow] placeholder:text-ink-500 focus:border-brand/50 focus:bg-paper-850 focus:shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-brand)_14%,transparent)] disabled:opacity-60';
const FIELD = `${FIELD_BASE} h-11`;

const same = (a: ProfileDetails, b: ProfileDetails): boolean => a.username === b.username && a.bio === b.bio && a.x === b.x;

/** True when the wallet's owner said no: the one failure after which it is certain nothing was sent. */
function turnedDown(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = (e as { message?: string } | null)?.message ?? String(e);
  return /reject|denied|cancel/i.test(`${name} ${msg}`);
}

/** Has the wallet sign the profile as of now, and hands it to the keeper. Answers with the time it was signed at. */
async function signAndSend(sign: (message: Uint8Array) => Promise<Uint8Array>, address: string, details: ProfileDetails): Promise<number> {
  const at = Date.now();
  const signature = await sign(new TextEncoder().encode(profileMessage(NETWORK, address, details, at)));
  let text = '';
  for (const b of signature) text += String.fromCharCode(b);
  await sendProfile({ address, details, at, signature: window.btoa(text) });
  return at;
}

/**
 * The form a wallet sets its own name with. Saving asks the wallet to sign a
 * short message: no transaction, no fee. The keeper checks the signature and
 * keeps the profile; this form waits until it shows, or until the keeper says
 * why it did not take it.
 */
export function EditProfile({ address, current, onClose, onSaved }: { address: string; current: ProfileView | null; onClose: () => void; onSaved: (d: ProfileDetails) => void }) {
  const { signMessage } = useSolanaWallet();
  const [fields, setFields] = useState<ProfileDetails>({ username: current?.username ?? '', bio: current?.bio ?? '', x: current?.x ?? '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once a save is with the keeper: what was sent, and the time of the last refusal shown before it, so only a newer one is about this save.
  const [sent, setSent] = useState<{ details: ProfileDetails; refusedBefore: number; at: number } | null>(null);
  const profile = useProfile(address, sent !== null);

  const tidy = tidyProfile(fields);
  const problem = profileProblem(tidy);
  const typedName = fields.username.trim().length > 0;
  const p = profile.data;
  const kept = sent !== null && !!p && same({ username: p.profile.username ?? '', bio: p.profile.bio, x: p.profile.x }, sent.details);
  const refusal = sent !== null && !kept && p?.refused && p.refused.at > sent.refusedBefore ? p.refused.reason : null;
  const waiting = sent !== null && !kept && !refusal;
  const cannot = p && !p.canSave ? (p.cannotSave ?? 'Profiles cannot be saved right now.') : null;

  // The keeper kept it: hand the new name to the page, which moves to it and closes this.
  const saved = useRef(onSaved);
  useEffect(() => {
    saved.current = onSaved;
  });
  const keptDetails = kept ? sent.details : null;
  useEffect(() => {
    if (keptDetails) saved.current(keptDetails);
    // Once per save: the details are one object for as long as that save stands.
  }, [keptDetails]);

  const set = (k: keyof ProfileDetails) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setFields((f) => ({ ...f, [k]: e.target.value }));
    setError(null);
    if (!waiting) setSent(null);
  };

  const save = async (): Promise<void> => {
    setError(null);
    if (problem) {
      setError(problem);
      return;
    }
    if (!signMessage) {
      setError('This wallet cannot sign a message, so it cannot save a profile. Try another wallet app.');
      return;
    }
    setBusy(true);
    try {
      const refusedBefore = p?.refused?.at ?? 0;
      const at = await signAndSend(signMessage, address, tidy);
      setFields(tidy);
      setSent({ details: tidy, refusedBefore, at });
      void profile.refetch();
    } catch (e) {
      setError(
        turnedDown(e)
          ? 'You turned the request down in your wallet. Nothing was saved.'
          : /Failed to fetch|NetworkError/i.test(String(e))
            ? 'The server did not answer. Nothing was saved. Try again in a moment.'
            : ((e as { message?: string } | null)?.message ?? 'Something went wrong.').slice(0, 300),
      );
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || waiting;
  const bioLeft = PROFILE_LIMITS.bio - [...tidy.bio].length;

  return (
    <Modal open onClose={onClose} title={current?.username ? 'Edit your profile' : 'Pick your name'} width={460}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="block">
          <span className="text-[13px] font-medium text-ink-200">Name</span>
          <input
            value={fields.username}
            onChange={set('username')}
            disabled={locked}
            autoFocus
            maxLength={PROFILE_LIMITS.usernameMax}
            placeholder="your_name"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            aria-invalid={typedName && !!problem}
            className={cx(FIELD, 'mt-1.5')}
          />
          <span className="mt-1.5 block text-[12.5px] leading-relaxed text-ink-500">
            {PROFILE_LIMITS.usernameMin} to {PROFILE_LIMITS.usernameMax} letters, digits or underscores. One wallet, one name; capitals do not make a different name.
          </span>
        </label>

        <label className="block">
          <span className="flex items-baseline justify-between">
            <span className="text-[13px] font-medium text-ink-200">About you</span>
            <span className={cx('num text-[12px]', bioLeft < 0 ? 'text-down' : 'text-ink-500')}>{bioLeft}</span>
          </span>
          <textarea
            value={fields.bio}
            onChange={set('bio')}
            disabled={locked}
            rows={2}
            placeholder="One line, if you like"
            className={cx(FIELD_BASE, 'mt-1.5 resize-none py-2.5 leading-relaxed')}
          />
        </label>

        <label className="block">
          <span className="text-[13px] font-medium text-ink-200">X handle</span>
          <span className="mt-1.5 flex items-center gap-2">
            <span className="num text-[15px] text-ink-500">@</span>
            <input
              value={fields.x}
              onChange={set('x')}
              disabled={locked}
              maxLength={PROFILE_LIMITS.x + 1}
              placeholder="optional"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              className={FIELD}
            />
          </span>
          <span className="mt-1.5 block text-[12.5px] leading-relaxed text-ink-500">Shown as typed. Nobody checks that the account is yours.</span>
        </label>

        {(error || refusal || cannot) && (
          <p role="alert" className="rounded-[14px] bg-rose px-3.5 py-2.5 text-[13px] leading-relaxed text-rose-ink">
            {error ?? refusal ?? cannot}
          </p>
        )}
        {waiting && (
          <p role="status" className="rounded-[14px] bg-sky px-3.5 py-2.5 text-[13px] leading-relaxed text-sky-ink">
            Signed. Waiting for the keeper to check it, which takes a few seconds.
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-paper-750 p-3 pl-4">
          <p className="max-w-[15rem] text-[12.5px] leading-relaxed text-ink-500">Saving asks your wallet to sign a message. It costs nothing and moves nothing.</p>
          <Button type="submit" variant="primary" loading={locked} disabled={!!cannot || (typedName && !!problem && !error)}>
            {waiting ? 'Checking' : 'Sign and save'}
          </Button>
        </div>
        {typedName && problem && !error && <p className="text-[12.5px] text-warn">{problem}</p>}
      </form>
    </Modal>
  );
}
