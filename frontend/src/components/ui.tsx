import type { ButtonHTMLAttributes, ReactNode } from "react";

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-2xl border border-line bg-card p-4 ${className}`}>{children}</div>;
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "ghost" | "danger";
  busy?: boolean;
};

export function Button({ variant = "primary", busy, children, className = "", disabled, ...rest }: ButtonProps) {
  const styles = {
    primary: "bg-accent text-accent-ink",
    ghost: "border border-line text-ink",
    danger: "border border-danger/40 text-danger",
  }[variant];
  return (
    <button
      {...rest}
      disabled={disabled || busy}
      className={`flex h-12 items-center justify-center gap-2 rounded-xl px-4 font-semibold transition active:scale-[0.98] disabled:opacity-50 ${styles} ${className}`}
    >
      {busy && <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {children}
    </button>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <p className="mb-1.5 text-sm font-medium text-muted">{children}</p>;
}

export const inputClass =
  "h-12 w-full rounded-xl border border-line bg-bg px-3 text-ink outline-none focus:border-accent placeholder:text-muted";

export function ErrorText({ error }: { error: string | null }) {
  if (!error) return null;
  return <p className="mt-2 text-sm text-danger">{error}</p>;
}

export function Badge({ tone, children }: { tone: "ok" | "wait" | "bad" | "muted"; children: ReactNode }) {
  const styles = {
    ok: "bg-accent/15 text-accent",
    wait: "bg-warn/15 text-warn",
    bad: "bg-danger/15 text-danger",
    muted: "bg-line text-muted",
  }[tone];
  return <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${styles}`}>{children}</span>;
}

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center" onClick={onClose}>
      <div
        className="safe-bottom max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-3xl border border-line bg-card p-5 sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button onClick={onClose} className="text-2xl leading-none text-muted" aria-label="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "NotAllowedError") return "Passkey request was cancelled.";
    return err.message;
  }
  return String(err);
}
