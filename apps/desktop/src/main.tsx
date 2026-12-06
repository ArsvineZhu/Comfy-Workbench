// Establish Tailwind's cascade layers before component styles are imported.
import "./styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { applyAppearance, loadCachedAppearance } from "./lib/appearance";
import { initializeScrollbars } from "./lib/scrollbars";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root container #root not found");
}

const initialAppearance = loadCachedAppearance();
applyAppearance(initialAppearance);
initializeScrollbars();

createRoot(container).render(
  <StrictMode>
    <App initialAppearance={initialAppearance} />
  </StrictMode>,
);
