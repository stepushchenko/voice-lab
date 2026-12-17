import { useEffect, useRef } from "react";

export interface ParentDeleteDialogProps {
  open: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Accessible two-step confirmation modal before wiping all stored child dialogue data. */
export function ParentDeleteDialog({
  open,
  busy,
  error,
  onCancel,
  onConfirm,
}: ParentDeleteDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      cancelBtnRef.current?.focus();
    } else if (typeof dialog.close === "function") {
      if (dialog.open) dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="parent-dialog"
      aria-labelledby="delete-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id="delete-dialog-title">Delete all child dialogue data?</h2>
      <p>
        This permanently erases all stored child utterances, agent replies, safety alerts,
        and false-alarm exclusions from the server and clears any open view. Only your
        access invite token stays saved.
      </p>
      {error && (
        <p className="parent-feedback" data-kind="error" role="alert">
          {error}
        </p>
      )}
      <div className="parent-dialog-actions">
        <button
          ref={cancelBtnRef}
          type="button"
          className="parent-btn"
          autoFocus
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="parent-btn"
          data-tone="danger"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "Deleting…" : "Confirm delete"}
        </button>
      </div>
    </dialog>
  );
}
