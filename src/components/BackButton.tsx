import { Link } from 'react-router';

type BackButtonProps = {
  to?: string;
  label?: string;
  className?: string;
  onClick?: () => void;
};

export function BackButton({ to = '/', label = 'Home', className = '', onClick }: BackButtonProps) {
  return (
    <Link
      to={to}
      onClick={onClick}
      aria-label={`Back to ${label.toLowerCase()}`}
      className={`inline-flex items-center gap-2 rounded-full border-2 border-tide bg-canvas px-4 py-2 text-sm font-medium text-ink transition hover:bg-tide-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide ${className}`}
    >
      <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" aria-hidden>
        <path d="M12.5 4.5 7 10l5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {label}
    </Link>
  );
}
