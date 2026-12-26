'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import { api, ApiError } from '@influcon/web/api';

/**
 * Signing in.
 *
 * One sheet, two fields, nothing else. The person opening this is about to
 * answer a customer who is already waiting; there is nothing to sell them
 * and nothing to explore.
 *
 * The failure message is whatever the API returned, which is deliberately
 * the same sentence for a wrong password, an unknown address and a locked
 * account. The screen does not soften it or guess at which one it was.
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
      router.replace('/inbox');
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
        <h1 className="gate__title">InfluCon Connect</h1>
        <p className="gate__blurb">Sign in to answer your customers.</p>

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
