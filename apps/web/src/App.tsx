import { lazy, Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthModal } from "./components/AuthModal.tsx";
import { Navbar } from "./components/Navbar.tsx";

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
      <div className="h-44 animate-pulse rounded-xl border border-white/[0.06] bg-[#111720]" />
    </div>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <div className="min-h-screen bg-[#0A0E13] text-[#F1F5F9]">
          <Navbar />
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/matches/:id" element={<MatchPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
          <AuthModal />
        </div>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
