import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";

function useDesktopMenu() {
  const [desktop, setDesktop] = useState(() =>
    window.matchMedia("(hover: hover) and (pointer: fine)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(hover: hover) and (pointer: fine)");
    const sync = () => setDesktop(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  return desktop;
}

export function FieldSelect({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  const desktop = useDesktopMenu();
  if (!desktop) {
    return (
      <select
        className="moji-user-field"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }
  return <DesktopSelect value={value} onChange={onChange} options={options} />;
}

function DesktopSelect({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const current = options.find((option) => option.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className={`moji-user-picker${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="moji-user-field moji-user-field--menu"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((shown) => !shown)}
      >
        <span>{current?.label}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open ? (
        <ul className="moji-user-menu" role="listbox">
          {options.map((option) => (
            <li key={option.value} role="presentation">
              <button
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={option.value === value ? "is-on" : undefined}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                {option.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Same look as FieldSelect, but several options can be on; each shows a check mark. */
export function MultiFieldSelect({
  values,
  onChange,
  options,
  emptyLabel,
  manyLabel,
}: {
  values: string[];
  onChange: (values: string[]) => void;
  options: { value: string; label: string }[];
  /** Shown when nothing is picked (= no filter). */
  emptyLabel: string;
  /** Shown when more than two are picked. */
  manyLabel: (count: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const picked = options.filter((option) => values.includes(option.value));
  const label =
    picked.length === 0
      ? emptyLabel
      : picked.length <= 2
        ? picked.map((option) => option.label).join(", ")
        : manyLabel(picked.length);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function toggle(value: string) {
    onChange(values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
  }

  return (
    <div ref={root} className={`moji-user-picker${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="moji-user-field moji-user-field--menu"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((shown) => !shown)}
      >
        <span>{label}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open ? (
        <ul className="moji-user-menu moji-user-menu--multi" role="listbox" aria-multiselectable="true">
          <li role="presentation">
            <button
              type="button"
              role="option"
              aria-selected={values.length === 0}
              className={values.length === 0 ? "is-on" : undefined}
              onClick={() => onChange([])}
            >
              <Check size={14} aria-hidden="true" className={values.length === 0 ? "" : "invisible"} />
              {emptyLabel}
            </button>
          </li>
          {options.map((option) => {
            const on = values.includes(option.value);
            return (
              <li key={option.value} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={on}
                  className={on ? "is-on" : undefined}
                  onClick={() => toggle(option.value)}
                >
                  <Check size={14} aria-hidden="true" className={on ? "" : "invisible"} />
                  {option.label}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
