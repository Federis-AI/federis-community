import { useMemo, useState } from "react";

export type DepartmentOption = {
  dept_id: string;
  name: string;
  code: string;
};

type DepartmentSelectProps = {
  value: string;
  onChange: (value: string) => void;
  options: DepartmentOption[];
  required?: boolean;
};

/**
 * Strict <select> bound to the tenant's real department catalog
 * (federis_departments, via fetchDepartments()) — for contexts where the
 * assignment must be a real, existing department, not free text (e.g. the
 * /access-iam user editor). Writes the department's `code`, same
 * convention as DepartmentAutocomplete below (department-admin.ts's
 * user-count query joins users on `u.department = d.code`).
 *
 * If the user's currently-stored value doesn't match any catalog code
 * (legacy free-text data, or the department was since renamed/archived),
 * it's still shown as a selectable option so editing the form doesn't
 * silently discard it — picking a different, real department is what
 * actually makes the assignment "real".
 */
export function DepartmentSelect({ value, onChange, options, required }: DepartmentSelectProps) {
  const currentIsKnown = options.some(
    (option) => option.code.toLowerCase() === value.trim().toLowerCase()
  );

  return (
    <select
      className="form-select"
      value={value}
      required={required}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">— Select department —</option>
      {value && !currentIsKnown && (
        <option value={value}>{value} (current — not in catalog)</option>
      )}
      {options.map((option) => (
        <option key={option.dept_id} value={option.code}>
          {option.name} ({option.code})
        </option>
      ))}
    </select>
  );
}

type DepartmentAutocompleteProps = {
  value: string;
  onChange: (value: string) => void;
  options: DepartmentOption[];
  placeholder?: string;
  required?: boolean;
};

/**
 * Free-text input with a tenant-scoped department suggestion list.
 *
 * Free typing is still allowed (this is not a strict <select>) so existing
 * free-text department values already stored on users aren't blocked.
 * Selecting a suggestion writes the department's `code` (not its display
 * name) — department-admin.ts's user-count query joins users on
 * `u.department = d.code`, so the value written here must match that.
 */
export function DepartmentAutocomplete({
  value,
  onChange,
  options,
  placeholder,
  required
}: DepartmentAutocompleteProps) {
  const [isOpen, setIsOpen] = useState(false);

  const matches = useMemo(() => {
    const query = value.trim().toLowerCase();
    if (!query) return options.slice(0, 8);
    return options
      .filter(
        (option) =>
          option.name.toLowerCase().includes(query) ||
          option.code.toLowerCase().includes(query)
      )
      .slice(0, 8);
  }, [options, value]);

  return (
    <div style={{ position: "relative" }}>
      <input
        type="text"
        className="form-input"
        placeholder={placeholder ?? "e.g. Compliance"}
        value={value}
        required={required}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setIsOpen(true)}
        onBlur={() => setTimeout(() => setIsOpen(false), 120)}
        autoComplete="off"
      />
      {isOpen && matches.length > 0 && (
        <ul
          className="form-autocomplete-list"
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            zIndex: 20,
            margin: 0,
            padding: "4px",
            listStyle: "none",
            background: "var(--bg-primary)",
            border: "1px solid var(--glass-border)",
            borderRadius: "8px",
            maxHeight: "220px",
            overflowY: "auto",
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.25)"
          }}
        >
          {matches.map((option) => (
            <li key={option.dept_id}>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange(option.code);
                  setIsOpen(false);
                }}
                style={{
                  width: "100%",
                  textAlign: "left",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  border: "none",
                  background: "transparent",
                  color: "var(--text-primary)",
                  cursor: "pointer",
                  fontSize: "13px"
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = "var(--bg-tertiary)")}
                onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
              >
                <span style={{ fontWeight: 600 }}>{option.name}</span>
                <span style={{ color: "var(--text-secondary)", marginLeft: "8px" }}>
                  {option.code}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
