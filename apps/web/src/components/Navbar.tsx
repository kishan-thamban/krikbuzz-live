import { LogOut, Radio, User } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useAuthStore } from "../store/authStore.ts";

export function Navbar() {
  const { user, logout, openAuthModal } = useAuthStore();
  const location = useLocation();

  return (
    <header className="sticky top-0 z-40 border-b border-white/[0.07] bg-[#0A0E13]/90 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-6">
          <Link
            to="/"
            className="flex items-center gap-2 text-base font-bold tracking-tight text-white transition hover:opacity-90"
            aria-label="Krikbuzz Live home"
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Radio className="h-4 w-4" aria-hidden="true" />
            </span>
            <span>
              krikbuzz<span className="text-emerald-400">.live</span>
            </span>
          </Link>

          <nav aria-label="Primary navigation" className="hidden items-center gap-1 sm:flex">
            <Link
              to="/"
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                location.pathname === "/"
                  ? "bg-white/[0.07] text-white"
                  : "text-slate-400 hover:bg-white/[0.04] hover:text-white"
              }`}
            >
              Matches
            </Link>
            <Link
              to="/matches/demo"
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition ${
                location.pathname === "/matches/demo"
                  ? "bg-emerald-500/15 text-emerald-300"
                  : "text-slate-400 hover:bg-white/[0.04] hover:text-white"
              }`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-live-pulse" aria-hidden="true" />
              Demo Live
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-2">
          {user ? (
            <>
              <div className="flex items-center gap-2 rounded-full border border-white/[0.08] bg-[#111720] px-3 py-1 text-xs text-slate-200">
                <User className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span className="max-w-[110px] truncate font-medium">{user.name}</span>
                {user.role === "admin" && (
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300">
                    Admin
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => logout(false)}
                className="flex min-h-[36px] items-center gap-1.5 rounded-md border border-white/[0.08] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-white/20 hover:text-white"
                aria-label="Log out"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Log out</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => openAuthModal("login")}
                className="min-h-[36px] rounded-md px-3 py-1.5 text-sm font-medium text-slate-300 transition hover:bg-white/[0.05] hover:text-white"
              >
                Log in
              </button>
              <button
                type="button"
                onClick={() => openAuthModal("signup")}
                className="min-h-[36px] rounded-md bg-emerald-500 px-3.5 py-1.5 text-sm font-semibold text-[#062016] transition hover:bg-emerald-400"
              >
                Sign up
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
