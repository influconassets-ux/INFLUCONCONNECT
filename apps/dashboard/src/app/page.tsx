import { redirect } from 'next/navigation';

/**
 * There is one screen worth landing on. The inbox decides for itself
 * whether the person is signed in.
 */
export default function HomePage() {
  redirect('/inbox');
}
