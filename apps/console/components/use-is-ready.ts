"use client";

import { useSyncExternalStore } from "react";

const never = () => () => undefined;

/** False until the page's scripts run. Forms work before that, so whatever only a script can ask or show has to wait for it. */
export const useIsReady = (): boolean => useSyncExternalStore(never, () => true, () => false);
