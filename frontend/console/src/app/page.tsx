import { redirect } from 'next/navigation';

/**
 * Customers is where the work starts. The screen decides for itself whether
 * the person is signed in and whether they are an operator at all.
 */
export default function HomePage() {
  redirect('/customers');
}
