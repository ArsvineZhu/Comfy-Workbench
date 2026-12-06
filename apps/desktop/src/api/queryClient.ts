import { QueryClient } from "@tanstack/react-query";

export function createWorkbenchQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry: false,
      },
    },
  });
}
