import { ChevronDown, Info } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Layout primitives shared by the feature panels: a titled card section, stacked form fields,
 * an action row, a one-line note and a disclosure that keeps a form closed until it is needed.
 * They carry no data logic; panels compose them so every screen has the same rhythm.
 */

export function Section({
  title,
  label,
  count,
  description,
  actions,
  tone,
  className,
  children,
}: {
  title: ReactNode;
  /** Accessible region name; defaults to the title when it is plain text. */
  label?: string;
  count?: number;
  description?: ReactNode;
  actions?: ReactNode;
  tone?: "danger";
  className?: string;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <section
      className={cn("ds-section", tone && `ds-section-${tone}`, className)}
      aria-label={label}
      aria-labelledby={label ? undefined : id}
    >
      <header className="ds-section-head">
        <div className="ds-section-title">
          <h2 id={id}>{title}</h2>
          {count !== undefined && <span className="count-pill quiet">{count}</span>}
        </div>
        {actions && <div className="inline-actions">{actions}</div>}
        {description && <p className="ds-section-lede">{description}</p>}
      </header>
      {children !== undefined && <div className="ds-section-body">{children}</div>}
    </section>
  );
}

/** One labelled control: label above, control, then an optional hint. */
export function Field({
  id,
  label,
  hint,
  wide = false,
  children,
}: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  /** Spans the whole form row. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("ds-field", wide && "ds-field-wide")}>
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && <small>{hint}</small>}
    </div>
  );
}

/**
 * Grid of fields. By default as many columns as fit (never narrower than ~220 px); `dense` for
 * short numeric inputs; `pairs` for exactly two columns that collapse to one on small screens.
 */
export function FieldGrid({
  children,
  dense = false,
  pairs = false,
}: {
  children: ReactNode;
  dense?: boolean;
  pairs?: boolean;
}) {
  return <div className={cn("ds-field-grid", dense && "dense", pairs && "cols-2")}>{children}</div>;
}

/** Footer row of a form: an optional explanation on the left, actions on the right. */
export function FormActions({ note, children }: { note?: ReactNode; children: ReactNode }) {
  return (
    <div className="ds-form-actions">
      {note ? <p className="ds-note">{note}</p> : <span />}
      <div className="inline-actions">{children}</div>
    </div>
  );
}

/** A single quiet line of context. Replaces paragraphs of caveats. */
export function Note({ children, icon = true }: { children: ReactNode; icon?: boolean }) {
  return (
    <p className="ds-note">
      {icon && <Info size={14} aria-hidden="true" />}
      <span>{children}</span>
    </p>
  );
}

/** Key/value rows with a state on the right; the standard way to list services or resources. */
export function Rows({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <ul className="ds-rows" aria-label={label}>
      {children}
    </ul>
  );
}
export function Row({
  title,
  meta,
  aside,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="ds-row">
      <div className="ds-row-main">
        <div className="ds-row-title">{title}</div>
        {meta && <div className="ds-row-meta">{meta}</div>}
      </div>
      {aside && <div className="ds-row-aside">{aside}</div>}
      {children && <div className="ds-row-extra">{children}</div>}
    </li>
  );
}

/**
 * Keeps an action form folded behind one button so the page reads first and acts second.
 * `defaultOpen` lets an empty screen show its only useful form straight away.
 */
export function Disclosure({
  label,
  defaultOpen = false,
  children,
}: {
  label: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={cn("ds-disclosure", open && "open")}>
      <button
        type="button"
        className="ds-disclosure-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{label}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      <div id={id} hidden={!open} className="ds-disclosure-body">
        {children}
      </div>
    </div>
  );
}
