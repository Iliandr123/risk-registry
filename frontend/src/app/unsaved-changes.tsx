import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from "react";

const discardMessage = "Несохранённые изменения будут потеряны. Продолжить?";
const UnsavedChangesContext = createContext<{
  track: () => () => void;
  confirmDiscard: () => boolean;
} | null>(null);

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

export function UnsavedChanges({ children }: { children: ReactNode }) {
  const dirtyForms = useRef(0);
  const track = useCallback(() => {
    if (++dirtyForms.current === 1) window.addEventListener("beforeunload", warnBeforeUnload);
    return () => {
      if (--dirtyForms.current === 0) window.removeEventListener("beforeunload", warnBeforeUnload);
    };
  }, []);
  const confirmDiscard = useCallback(() => dirtyForms.current === 0 || window.confirm(discardMessage), []);
  return <UnsavedChangesContext.Provider value={{ track, confirmDiscard }}>{children}</UnsavedChangesContext.Provider>;
}

export function useConfirmDiscard() {
  return useContext(UnsavedChangesContext)!.confirmDiscard;
}

export function useUnsavedChanges(dirty: boolean) {
  const { track } = useContext(UnsavedChangesContext)!;
  useEffect(() => {
    if (dirty) return track();
  }, [dirty, track]);
}
