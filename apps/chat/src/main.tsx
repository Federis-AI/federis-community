import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { syncAuthAcrossTabs } from "./lib/auth.js";
import "./styles.css";

const root = document.getElementById("root");

if (!root) {
  throw new Error("Root container not found.");
}

syncAuthAcrossTabs();

createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
