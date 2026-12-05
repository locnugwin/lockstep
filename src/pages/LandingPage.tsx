import { Link } from 'react-router';
import Logo from '../components/Logo';

function Accent({ children }: { children: string }) {
  return (
    <span className="relative inline-block text-tide">
      {children}
      <span aria-hidden="true" className="absolute inset-x-0 -bottom-3 flex justify-between">
        {[0, 1, 2, 3, 4].map((i) => (
          <span
            key={i}
            className={`h-1.5 w-3.5 animate-fade-in rounded-full bg-frost motion-reduce:animate-none ${
              i % 2 ? 'translate-y-1.5 -rotate-12' : 'rotate-12'
            }`}
            style={{ animationDelay: `${2000 + i * 100}ms` }}
          />
        ))}
      </span>
    </span>
  );
}

export default function LandingPage() {
  return (
    <main className="relative flex h-full flex-col items-center justify-center overflow-hidden px-6">
      <nav className="absolute top-4 right-4 flex animate-fade-in flex-col-reverse items-end gap-3 [animation-delay:1600ms] motion-reduce:animate-none sm:flex-row md:top-6 md:right-6">
        <Link
          to="/assess"
          className="rounded-full border-2 border-tide px-6 py-3 text-base font-medium text-ink transition hover:bg-tide-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
        >
          Assess My Performance
        </Link>
        <Link
          to="/live"
          className="rounded-full border-2 border-frost bg-frost px-6 py-3 text-base font-medium text-ink transition hover:border-ink hover:bg-ink hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
        >
          Let's Step Together
        </Link>
      </nav>
      <h1 className="w-full max-w-2xl">
        <Logo className="h-auto w-full overflow-visible" />
      </h1>
      <div className="animate-fade-in [animation-delay:1600ms] motion-reduce:animate-none">
        <p className="mt-8 text-center text-3xl font-semibold tracking-tight md:text-5xl">
          Every step, <Accent>together</Accent>.
        </p>
      </div>
    </main>
  );
}
