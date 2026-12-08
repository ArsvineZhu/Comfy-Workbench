import { useQuery } from "@tanstack/react-query";
import { resolveBackendUrl, workbenchApi } from "@/api/http";

const SHA256_RE = /^[0-9a-f]{64}$/i;

function isValidSha256(value: string | null | undefined): value is string {
  return typeof value === "string" && SHA256_RE.test(value.trim());
}

export function useSignedAssetUrl(sha256: string | null | undefined): {
  thumbUrl: string | null;
  blobUrl: string | null;
  maskUrl: string | null;
  isLoading: boolean;
} {
  const clean = isValidSha256(sha256) ? sha256.trim().toLowerCase() : "";
  const query = useQuery({
    queryKey: ["assets", "signed-urls", clean] as const,
    queryFn: ({ signal }) => workbenchApi.assets.getSignedUrls(clean, signal),
    enabled: clean.length === 64,
    staleTime: 10 * 60_000,
    gcTime: 14 * 60_000,
  });

  return {
    thumbUrl: query.data?.thumbUrl ? resolveBackendUrl(query.data.thumbUrl) : null,
    blobUrl: query.data?.blobUrl ? resolveBackendUrl(query.data.blobUrl) : null,
    maskUrl: query.data?.maskUrl ? resolveBackendUrl(query.data.maskUrl) : null,
    isLoading: query.isLoading,
  };
}
