import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthModal } from "./components/AuthModal.tsx";
import { Navbar } from "./components/Navbar.tsx";
import { HomePage } from "./pages/HomePage.tsx";
import { MatchPage } from "./pages/MatchPage.tsx";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <div className="min-h-screen bg-[#0A0E13] text-[#F1F5F9]">
          <Navbar />
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/matches/:id" element={<MatchPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          <AuthModal />
        </div>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
