import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { diagramsSettled, eagerDiagrams, setEagerDiagrams } from "./extensions/readerMermaid";
import "./theme.css";

declare global {
  interface Window {
    __mdrTest?: {
      setEagerDiagrams: typeof setEagerDiagrams;
      diagramsSettled: typeof diagramsSettled;
      eagerDiagrams: typeof eagerDiagrams;
    };
  }
}

// Test-only handle for the eager-diagram hooks the export flow drives.
if (import.meta.env.DEV) {
  window.__mdrTest = { setEagerDiagrams, diagramsSettled, eagerDiagrams };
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
