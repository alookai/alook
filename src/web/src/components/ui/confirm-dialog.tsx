"use client";

import type { ReactNode } from "react";
import { LoaderCircle } from "@/components/icons/lucide";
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
import { Button } from "@/components/ui/button";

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
  cancelLabel = "Cancel",
  confirmLabel = "Remove",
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
  showLoadingSpinner = false,
  children,
}: ConfirmDialogProps) {
  const actionLabel = loading ? (loadingLabel ?? `${confirmLabel}...`) : confirmLabel;
  const spinner = loading && showLoadingSpinner
    ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
    : null;

  if (alert) {
    return (
      <AlertDialog open={open} onOpenChange={onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">{description}</AlertDialogDescription>
          </AlertDialogHeader>
          {children}
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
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
              {actionLabel}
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
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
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
            {actionLabel}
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
      title="Discard unsaved changes?"
      description="Your changes haven't been saved yet. If you close now, they will be lost."
      cancelLabel="Keep editing"
      confirmLabel="Discard"
      confirmVariant="destructive"
      onConfirm={onDiscard}
    />
  );
}
