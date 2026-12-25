/**
 * Placeholder shell.
 *
 * The real screens — inbox, lead board, booking calendar, reports, admin
 * panel — are built in Scope of Work packages 1.3 and 1.8, against the
 * designs approved in phase 0 (task 0.3.1).
 */
export default function HomePage() {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '3rem', maxWidth: '42rem' }}>
      <h1 style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>InfluCon Connect</h1>
      <p style={{ color: '#475569', lineHeight: 1.6 }}>
        Dashboard shell. Screens arrive with Scope of Work packages 1.3 (team inbox) and 1.8
        (reports and admin panel).
      </p>
    </main>
  );
}
