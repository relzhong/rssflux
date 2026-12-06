import { useSyncExternalStore } from "react";
import { createMediaQueryStore } from "@/lib/mediaQueryStore.js";

const mobile = createMediaQueryStore("(width < 1024px)");
const medium = createMediaQueryStore("(width < 768px)");
const small = createMediaQueryStore("(width < 640px)");

function useQuery(store) {
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );
}

export function useIsMobile() {
  return {
    isMobile: useQuery(mobile),
    isMedium: useQuery(medium),
    isSmall: useQuery(small),
  };
}
