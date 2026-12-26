'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import { api, ApiError } from '@influcon/web/api';

/**
 * Signing in to the console.
 *
 * The dashboard has its own copy of this screen, and the duplication is
 * deliberate: these are two apps on two origins, and the one thing they
 * must not share is a sign-in page that could send an operator to a
 * customer's inbox or a receptionist to the console. Each lands where its
 * own app begins.
 *
 * The failure message is whatever the API returned, which is the same
 * sentence for a wrong password, an unknown address and a locked account.
 * This screen does not soften it or guess which one it was. It also does
 * not say that this is an InfluCon-only console: somebody typing a
 * customer's password in here learns nothing from being told so, and a
 * stranger learns something they should not.
 */
export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(null);
    setWorking(true);

    try {
      await api('/auth/sign-in', { method: 'POST', body: { email, password } });
      router.replace('/customers');
      router.refresh();
    } catch (error) {
      setProblem(
        error instanceof ApiError ? error.message : 'Could not reach the service. Try again.',
      );
      setWorking(false);
    }
  }

  return (
    <main className="gate">
      <form
        className="gate__sheet"
        onSubmit={(event) => {
          void submit(event);
        }}
        noValidate
      >
        <h1 className="gate__title">
          InfluCon <span className="masthead__role">Console</span>
        </h1>
        <p className="gate__blurb">Sign in to look after the businesses using Connect.</p>

        {problem ? (
          <p className="problem" role="alert" style={{ marginBottom: '1.25rem' }}>
            {problem}
          </p>
        ) : null}

        <div className="field">
          <label htmlFor="email">Work email</label>
          <input
            id="email"
            type="email"
            name="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
        </div>

        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            name="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
        </div>

        <button type="submit" className="act act--strong gate__act" disabled={working}>
          {working ? 'Signing in' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
