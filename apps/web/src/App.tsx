import { lazy, Suspense, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthModal } from "./components/AuthModal.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { Navbar } from "./components/Navbar.tsx";
import { useAuthStore } from "./store/authStore.ts";

const HomePage = lazy(() =>
  import("./pages/HomePage.tsx").then((m) => ({ default: m.HomePage })),
);
const MatchPage = lazy(() =>
  import("./pages/MatchPage.tsx").then((m) => ({ default: m.MatchPage })),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function RouteFallback() {
  return (
    <div
      className="mx-auto max-w-7xl px-4 py-6 sm:px-6"
      aria-busy="true"
      aria-label="Loading page"
    >
      <div className="kb-card h-44 animate-pulse" />
    </div>
  );
}

export function App() {
  const hydrateSession = useAuthStore((s) => s.hydrateSession);

  useEffect(() => {
    if (useAuthStore.getState().authStatus === "hydrating") {
      void hydrateSession();
    }
  }, [hydrateSession]);

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <div className="min-h-screen bg-transparent text-text-primary">
          <Navbar />
          <ErrorBoundary>
            <Suspense fallback={<RouteFallback />}>
              <Routes>
                <Route path="/" element={<HomePage />} />
                <Route path="/matches/:id" element={<MatchPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
          <AuthModal />
        </div>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
