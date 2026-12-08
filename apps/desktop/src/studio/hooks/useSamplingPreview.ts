import { useCallback, useEffect, useRef, useState } from "react";
import type { StudioComfyEvent } from "@/api/studioEvents";

type SamplingEvent = Exclude<StudioComfyEvent, { type: "instance" }>;

function createStream() {
  return {
    pending: new Map<string, string>(),
    next: null as string | null,
    decoding: false,
  };
}

export function useSamplingPreview() {
  const stream = useRef(createStream());
  const [progress, setProgress] = useState<{ value: number; max: number } | null>(null);
  const [livePreviewUrl, setLivePreviewUrl] = useState<string | null>(null);

  const resetPreview = useCallback(() => {
    stream.current = createStream();
    setProgress(null);
    setLivePreviewUrl(null);
  }, []);

  useEffect(() => () => {
    stream.current = createStream();
  }, []);

  const decodeLatest = useCallback(function decodeLatest() {
    const current = stream.current;
    if (current.decoding || !current.next) return;
    const source = current.next;
    current.next = null;
    current.decoding = true;
    const image = new Image();
    image.src = source;
    void image.decode().then(() => {
      if (stream.current === current) setLivePreviewUrl(source);
    }, () => {
      // Keep the displayed frame when a preview cannot be decoded.
    }).finally(() => {
      current.decoding = false;
      if (stream.current === current) decodeLatest();
    });
  }, []);

  const onSamplingEvent = useCallback((event: SamplingEvent) => {
    const current = stream.current;
    if (event.type === "executing") {
      current.pending.clear();
      setProgress(null);
      return;
    }
    if (event.type === "preview") {
      if (event.dataUrl) current.pending.set(event.nodeId ?? "", event.dataUrl);
      return;
    }
    const { value, max, node } = event.data;
    if (typeof value !== "number" || typeof max !== "number" || !Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return;
    setProgress({ value, max });

    // ComfyUI sends the node's binary preview before the progress for that step.
    const key = node ?? "";
    const source = current.pending.get(key) ?? current.pending.get("");
    current.pending.delete(key);
    current.pending.delete("");
    const firstReadableStep = Math.min(max, Math.max(3, Math.ceil(max * 0.2)));
    if (source && value >= firstReadableStep) {
      current.next = source;
      decodeLatest();
    }
  }, [decodeLatest]);

  return { progress, livePreviewUrl, onSamplingEvent, resetPreview };
}
