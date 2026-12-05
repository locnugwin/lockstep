import type { ReactNode } from 'react';

type PanelProps = {
  label: string;
  className?: string;
  children?: ReactNode;
};

export function Panel({ label, className = '', children }: PanelProps) {
  return (
    <section
      aria-label={label}
      className={`min-h-0 rounded-3xl border border-panel-edge bg-panel ${className}`}
    >
      {children}
    </section>
  );
}
