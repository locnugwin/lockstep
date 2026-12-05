import { Link } from 'react-router';

export default function LandingPage() {
  return (
    <main className="relative flex h-full items-center justify-center">
      <Link
        to="/live"
        className="absolute top-4 right-4 rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide md:top-6 md:right-6"
      >
        Let's Step Together
      </Link>
      <h1 className="text-5xl font-semibold tracking-tight md:text-7xl">lock.step</h1>
    </main>
  );
}