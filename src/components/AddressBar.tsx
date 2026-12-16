import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CornerDownLeft, RotateCw, Home, Lock, Server, Search } from 'lucide-react';
import { resolveAddress } from '../lib/address';

export interface AddressFillRequest { id: string; text: string }

export interface AddressBarProps {
  url: string;
  isLoading?: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onNavigate: (url: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onReload: () => void;
  onGoHome: () => void;
  label?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  fillRequest?: AddressFillRequest;
  onFillApplied?: (id: string) => void;
}

export function AddressBar({ url, isLoading, canGoBack, canGoForward, onNavigate,
  onGoBack, onGoForward, onReload, onGoHome, label = 'Address', disabled = false, autoFocus = false, fillRequest, onFillApplied }: AddressBarProps) {
  const [inputValue, setInputValue] = useState(url);
  const [isFocused, setIsFocused] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const applied = useRef<string>();
  useEffect(() => { if (!isFocused && !isDirty) setInputValue(url); }, [url, isFocused, isDirty]);
  useEffect(() => {
    if (!fillRequest) return;
    setIsFocused(true); setIsDirty(true); setInputValue(fillRequest.text);
  }, [fillRequest]);
  useEffect(() => {
    if (!fillRequest || applied.current === fillRequest.id || disabled || inputValue !== fillRequest.text) return;
    input.current?.focus(); input.current?.select();
    applied.current = fillRequest.id;
    onFillApplied?.(fillRequest.id);
  }, [fillRequest, inputValue, disabled, onFillApplied]);
  const isLocalhost = /https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url);
  const showGo = !disabled && Boolean(resolveAddress(inputValue)) && (isDirty || inputValue !== url);
  const buttonClass = 'p-1.5 rounded-md hover:bg-[var(--av-202e3b)] disabled:opacity-30 disabled:hover:bg-transparent transition-colors text-gray-400 hover:text-gray-100';
  return (
    <div className="flex flex-1 min-w-0 items-center gap-2">
      <div className="flex items-center gap-1 shrink-0">
        <button onClick={onGoBack} disabled={disabled || !canGoBack} className={buttonClass} title="Back" aria-label={`${label}: Back`}><ArrowLeft className="w-3.5 h-3.5" /></button>
        <button onClick={onGoForward} disabled={disabled || !canGoForward} className={buttonClass} title="Forward" aria-label={`${label}: Forward`}><ArrowRight className="w-3.5 h-3.5" /></button>
        <button onClick={onReload} disabled={disabled} className={buttonClass} title="Reload" aria-label={`${label}: Reload`}><RotateCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-purple-400' : ''}`} /></button>
        <button onClick={onGoHome} disabled={disabled} className={`${buttonClass} hidden lg:block`} title="Home" aria-label={`${label}: Home`}><Home className="w-3.5 h-3.5" /></button>
      </div>
      <form ref={form} className="flex-1 min-w-0" onSubmit={(event) => {
        event.preventDefault();
        const target = resolveAddress(inputValue);
        if (target && !disabled) {
          setIsDirty(false);
          setIsFocused(false);
          input.current?.blur?.();
          onNavigate(target);
        }
      }}>
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[var(--av-0a0e14)] border border-[var(--av-263545)] focus-within:border-purple-500/80 focus-within:ring-1 focus-within:ring-purple-500/50">
          {isLocalhost ? <Server className="w-3 h-3 text-purple-400 shrink-0" /> : url.startsWith('https://') ? <Lock className="w-3 h-3 text-emerald-400 shrink-0" /> : <Search className="w-3 h-3 text-gray-500 shrink-0" />}
          <input ref={input} type="text" aria-label={`${label} URL`} disabled={disabled} value={inputValue} autoFocus={autoFocus}
            onChange={(event) => { setInputValue(event.target.value); setIsDirty(true); }}
            onPaste={() => { setIsFocused(true); setIsDirty(true); }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setIsDirty(false);
                setIsFocused(false);
                setInputValue(url);
                input.current?.blur?.();
              }
            }}
            onFocus={(event) => { setIsFocused(true); event.target.select(); }}
            onBlur={(event) => {
              const next = event?.relatedTarget as Node | null | undefined;
              if (next && form.current?.contains?.(next)) return;
              setIsFocused(false);
              setIsDirty(false);
            }}
            placeholder="Port, URL, or search..." className="w-full min-w-0 bg-transparent text-gray-100 text-xs focus:outline-none placeholder-gray-500" />
          {showGo && (
            <button type="submit" onMouseDown={(event) => event.preventDefault()}
              className="shrink-0 flex items-center justify-center px-1.5 py-0.5 -my-0.5 -mr-1.5 rounded bg-purple-600/90 hover:bg-purple-500 text-white transition-colors"
              title="Go" aria-label={`${label}: Go`}>
              <CornerDownLeft className="w-3 h-3" />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
