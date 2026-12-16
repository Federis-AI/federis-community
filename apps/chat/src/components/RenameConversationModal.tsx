import { useEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";

// One dialog for renaming a conversation, opened from the title at the top of the chat and from
// the three-dot menu on a conversation in the list.

export const RenameConversationModal = ({ title, onSave, onClose }: { title: string; onSave: (title: string) => Promise<void>; onClose: () => void }) => {
  const [value, setValue] = useState(title);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const trimmed = value.trim();
  const canSave = trimmed.length > 0 && trimmed !== title && !saving;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    try {
      await onSave(trimmed);
    } finally {
      setSaving(false);
    }
    onClose();
  };

  return (
    <div className="rename-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <form className="rename-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-title" onSubmit={(event) => void submit(event)}>
        <div className="rename-head">
          <h2 id="rename-title">Rename conversation</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <label className="rename-field">
          Name
          <input ref={inputRef} value={value} maxLength={100} onChange={(event) => setValue(event.target.value)} aria-label="Conversation name" />
        </label>
        <div className="rename-actions">
          <button type="button" className="rename-cancel" onClick={onClose}>Cancel</button>
          <button type="submit" className="rename-save" disabled={!canSave}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </div>
  );
};
