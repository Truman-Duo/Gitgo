import {createContext, useContext} from "react";

// Preview rows may take focus on a pointer selection. Keyboard events still
// belong to the header until then. Hidden tabs and help provide no entry.
export const RuntimeContentFocus = createContext<(() => void) | undefined>(undefined);

export function useRuntimePointer(interactive: boolean, blocked = false) {
  const enter = useContext(RuntimeContentFocus);
  if (blocked || (!interactive && !enter)) return undefined;
  return function select<T extends unknown[]>(apply: (...args: T) => void) {
    return (...args: T) => {
      if (!interactive) enter?.();
      apply(...args);
    };
  };
}
