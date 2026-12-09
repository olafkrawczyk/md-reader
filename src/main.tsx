import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { diagramsSettled, setEagerDiagrams } from "./extensions/readerMermaid";
import "./theme.css";

declare global {
  interface Window {
    __mdrTest?: { setEagerDiagrams: typeof setEagerDiagrams; diagramsSettled: typeof diagramsSettled };
  }
}

// Test-only handle for the eager-diagram hooks the export flow drives.
if (import.meta.env.DEV) {
  window.__mdrTest = { setEagerDiagrams, diagramsSettled };
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("missing #root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
