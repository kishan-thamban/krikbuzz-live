import { LogOut, User } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useAuthStore } from "../store/authStore.ts";
import { BrandMark } from "./ui/BrandMark.tsx";

const NAV_ITEMS = [
  { to: "/", label: "Matches", live: false },
  { to: "/matches/demo", label: "Demo Live", live: true },
] as const;

function NavLinks({ pathname, mobile = false }: { pathname: string; mobile?: boolean }) {
  return (
    <div
      className={
        mobile
          ? "grid w-full grid-cols-2 gap-1 rounded-full border border-border-subtle bg-canvas-subtle p-1"
          : "kb-pill-track"
      }
    >
      {NAV_ITEMS.map((item) => {
        const active =
          item.to === "/"
            ? pathname === "/"
            : pathname === item.to;
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? "page" : undefined}
            className={`kb-pill-tab whitespace-nowrap ${
              mobile ? "min-h-[38px] w-full text-xs" : ""
            } ${active ? "kb-pill-tab-active" : ""}`}
          >
            {item.live && (
              <span
                className={`h-1.5 w-1.5 rounded-full animate-live-pulse ${
                  active ? "bg-[#0c0e0b]" : "bg-accent"
                }`}
                aria-hidden="true"
              />
            )}
            {item.label}
          </Link>
        );
      })}
    </div>
  );
}

export function Navbar() {
  const { user, authStatus, logout, openAuthModal } = useAuthStore();
  const location = useLocation();

  return (
    <header className="kb-glass sticky top-0 z-40 border-b border-border-subtle shadow-[var(--shadow-header)]">
      <div className="mx-auto max-w-[1360px] px-4 sm:px-6">
        <div className="flex h-16 items-center justify-between gap-3">
          <Link
            to="/"
            className="shrink-0 rounded-full transition hover:opacity-90"
            aria-label="Krikbuzz Live home"
          >
            <BrandMark />
          </Link>

          <nav aria-label="Primary navigation" className="hidden sm:flex">
            <NavLinks pathname={location.pathname} />
          </nav>

          <div className="flex shrink-0 items-center gap-2">
            {authStatus === "hydrating" ? (
              <div
                aria-busy="true"
                aria-label="Verifying session"
                className="h-9 w-24 animate-pulse rounded-full border border-border-subtle bg-surface"
              />
            ) : user ? (
              <>
                <div className="flex min-h-[36px] items-center gap-2 rounded-full border border-border-subtle bg-surface px-3 text-xs text-text-primary">
                  <User className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  <span className="max-w-[96px] truncate font-medium sm:max-w-[128px]">
                    {user.name}
                  </span>
                  {user.role === "admin" && (
                    <span className="kb-badge kb-badge-warning px-1.5 py-0.5">
                      Admin
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => logout(false)}
                  className="kb-btn kb-btn-secondary min-h-[40px] px-3 text-xs"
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
                  className="kb-btn kb-btn-ghost min-h-[40px] px-3 text-xs sm:text-sm"
                >
                  Log in
                </button>
                <button
                  type="button"
                  onClick={() => openAuthModal("signup")}
                  className="kb-btn kb-btn-primary min-h-[40px] px-4 text-xs sm:text-sm"
                >
                  Sign up
                </button>
              </>
            )}
          </div>
        </div>

        {/* Accessible mobile navigation — always visible below 640px */}
        <nav aria-label="Mobile navigation" className="pb-2.5 sm:hidden">
          <NavLinks pathname={location.pathname} mobile />
        </nav>
      </div>
    </header>
  );
}
