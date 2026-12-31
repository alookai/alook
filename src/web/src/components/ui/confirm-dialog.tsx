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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  cancelLabel?: string;
  confirmLabel?: string;
  loadingLabel?: string;
  confirmVariant?: "destructive" | "default";
  loading?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  alert?: boolean;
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
  alert = false,
  confirmTestId,
  actionClassName,
  error,
  status,
  showLoadingSpinner = true,
  children,
}: ConfirmDialogProps) {
  const actionLabel = loading ? (loadingLabel ?? `${confirmLabel}…`) : confirmLabel;
  const spinner = loading && showLoadingSpinner ? <Spinner /> : null;

  if (alert) {
    return (
      <AlertDialog open={open} onOpenChange={onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">{description}</AlertDialogDescription>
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
        </DialogHeader>
        {children}
        {error ? <Alert variant="error" compact>{error}</Alert> : null}
        {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={loading}
          >
            {cancelLabel}
          </Button>
          <Button
            variant={confirmVariant}
            size="sm"
            data-testid={confirmTestId}
            onClick={onConfirm}
            disabled={loading || confirmDisabled}
          >
            {spinner}
            <span>{actionLabel}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
