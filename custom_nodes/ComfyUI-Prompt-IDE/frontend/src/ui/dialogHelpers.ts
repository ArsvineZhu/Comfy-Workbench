export function installDialogLightDismiss(
  dialog: HTMLDialogElement,
  onRequestClose: () => void = () => dialog.close(),
): () => void {
  dialog.setAttribute("closedby", "any");
  if ("closedBy" in HTMLDialogElement.prototype) return () => {};

  const isOutside = (event: PointerEvent) => {
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  let pressedOutside = false;
  const onPointerDown = (event: PointerEvent) => {
    pressedOutside = isOutside(event);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!pressedOutside || !isOutside(event)) return;
    pressedOutside = false;
    if (!dialog.querySelector("[data-prompt-ide-composing]")) onRequestClose();
  };
  dialog.addEventListener("pointerdown", onPointerDown);
  dialog.addEventListener("pointerup", onPointerUp);
  return () => {
    dialog.removeEventListener("pointerdown", onPointerDown);
    dialog.removeEventListener("pointerup", onPointerUp);
  };
}
