"use client";

import { TOO_MUCH_AT_ONCE } from "@browsernet/contracts/entrance";
import { unstable_rethrow } from "next/navigation";
import { useActionState } from "react";
import { UNCLEAR } from "../lib/unclear.ts";
import { useIsReady } from "./use-is-ready.ts";

interface Refused {
  kind: "refused";
  message: string;
}

/**
 * React's `useActionState` for something that the server does. An answer that gets lost on the way would replace the
 * whole page with the one for errors, and what was typed with it. Here it says that it is not known what happened.
 */
export function useAnswer<T extends { kind: string }>(action: (previous: T | Refused | null, form: FormData) => Promise<T | Refused>, unclear: string = UNCLEAR.other) {
  const isReady = useIsReady();
  const careful = async (previous: T | Refused | null, form: FormData): Promise<T | Refused> => {
    try {
      return await action(previous, form);
    } catch (error) {
      // Going to another page comes as an error too.
      unstable_rethrow(error);
      const wasTurnedAway = error instanceof Error && error.message.trim() === TOO_MUCH_AT_ONCE;
      return { kind: "refused", message: wasTurnedAway ? TOO_MUCH_AT_ONCE : unclear };
    }
  };
  // Without scripts, a form can only be sent to the action itself.
  return useActionState<T | Refused | null, FormData>(isReady ? careful : action, null);
}
