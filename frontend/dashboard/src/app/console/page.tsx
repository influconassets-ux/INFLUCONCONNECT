import { redirect } from 'next/navigation';

/** /console on its own is not a screen. Customers is where the work starts. */
export default function ConsoleIndex() {
  redirect('/console/customers');
}
