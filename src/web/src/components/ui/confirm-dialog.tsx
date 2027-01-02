"use client";

import type { ReactNode } from "react";
import { common_action_cancel } from "#paraglide/messages/common_action_cancel";
import { common_action_remove } from "#paraglide/messages/common_action_remove";
import { common_discard } from "#paraglide/messages/common_discard";
import { common_discard_unsaved_desc } from "#paraglide/messages/common_discard_unsaved_desc";
import { common_discard_unsaved_title } from "#paraglide/messages/common_discard_unsaved_title";
import { common_keep_editing } from "#paraglide/messages/common_keep_editing";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  cancelLabel?: string;
  confirmLabel?: string;
  loadingLabel?: string;
  confirmVariant?: "destructive" | "default";
  loading?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  confirmTestId?: string;
  actionClassName?: string;
  error?: ReactNode;
  status?: ReactNode;
  showLoadingSpinner?: boolean;
  children?: ReactNode;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  cancelLabel = common_action_cancel(),
  confirmLabel = common_action_remove(),
  loadingLabel,
  confirmVariant = "destructive",
  loading = false,
  confirmDisabled = false,
  onConfirm,
  confirmTestId,
  actionClassName,
  error,
  status,
  showLoadingSpinner = true,
  children,
}: ConfirmDialogProps) {
  const actionLabel = loading ? (loadingLabel ?? `${confirmLabel}…`) : confirmLabel;
  const spinner = loading && showLoadingSpinner ? <Spinner /> : null;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next, details) => {
        if (!next && loading) {
          details?.cancel?.();
          return;
        }
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
          {description ? (
            <AlertDialogDescription className="wrap-anywhere">{description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {children}
        {error ? <Alert variant="error" compact>{error}</Alert> : null}
        {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel className={actionClassName} disabled={loading}>
            {cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={confirmVariant}
            data-testid={confirmTestId}
            onClick={onConfirm}
            disabled={loading || confirmDisabled}
            className={actionClassName}
          >
            {spinner}
            <span>{actionLabel}</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function UnsavedChangesDialog({
  open,
  onKeepEditing,
  onDiscard,
}: {
  open: boolean;
  onKeepEditing: () => void;
  onDiscard: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onKeepEditing();
      }}
      title={common_discard_unsaved_title()}
      description={common_discard_unsaved_desc()}
      cancelLabel={common_keep_editing()}
      confirmLabel={common_discard()}
      confirmVariant="destructive"
      onConfirm={onDiscard}
    />
  );
}
