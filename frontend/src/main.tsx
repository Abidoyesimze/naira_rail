import "./polyfills";
import "./index.css";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import { Landing } from "./landing/Landing";

// "/" is the public landing page; the wallet app lives under "/app" and is
// loaded only there, so the landing page stays light.
const App = lazy(() => import("./App").then((m) => ({ default: m.App })));

registerSW({ immediate: true });

const inApp = location.pathname === "/app" || location.pathname.startsWith("/app/");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {inApp ? (
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center">
            <img src="/icon.svg" alt="" className="size-14 animate-pulse rounded-2xl" />
          </div>
        }
      >
        <App />
      </Suspense>
    ) : (
      <Landing />
    )}
  </StrictMode>,
);
