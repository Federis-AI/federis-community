import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { syncAuthAcrossTabs } from "./lib/auth.js";
import { applyStoredDisplay } from "./lib/display.js";

const container = document.getElementById("root");

if (!container) {
  throw new Error("Root container not found.");
}

// Use the calm enterprise theme by default and apply the saved theme and
// accent before React renders to avoid a flash during startup.
applyStoredDisplay();
syncAuthAcrossTabs();

createRoot(container).render(
  <StrictMode>
    <BrowserRouter>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </BrowserRouter>
  </StrictMode>
);
