'use client';

import React, { useCallback, useEffect, useState } from 'react';

export type ToastType = 'success' | 'error' | 'info';

export interface ToastItem {
  id: string;
  type: ToastType;
  message: string;
}

interface ToastProps {
  toast: ToastItem;
  onDismiss: (id: string) => void;
}

function Toast({ toast, onDismiss }: ToastProps) {
  const [closing, setClosing] = useState(false);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused && !closing) return;
    const delay = closing ? (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 250)
      : toast.type === 'error' ? 8000 : 4000;
    const timer = setTimeout(() => closing ? onDismiss(toast.id) : setClosing(true), delay);
    return () => clearTimeout(timer);
  }, [toast.id, toast.type, onDismiss, closing, paused]);

  const icons: Record<ToastType, string> = {
    success: '✓',
    error: '✕',
    info: '◆',
  };

  return (
    <div className="purp-toast" data-type={toast.type} data-closing={closing}
      onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
      <span aria-hidden="true">{icons[toast.type]}</span>
      <span role={toast.type === 'error' ? 'alert' : 'status'}>{toast.message}</span>
      <button type="button" aria-label="Dismiss notification" onClick={() => setClosing(true)}>×</button>
    </div>
  );
}

interface ToastContainerProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
  if (toasts.length === 0) return null;
  return (
    <div className="purp-toast-stack">
      {toasts.map(t => (
        <Toast key={t.id} toast={t} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const addToast = (type: ToastType, message: string) => {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    setToasts(prev => [{ id, type, message }, ...prev.slice(0, 4)]);
  };

  const dismissToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  return {
    toasts,
    addToast,
    dismissToast,
    success: (msg: string) => addToast('success', msg),
    error: (msg: string) => addToast('error', msg),
    info: (msg: string) => addToast('info', msg),
  };
}
