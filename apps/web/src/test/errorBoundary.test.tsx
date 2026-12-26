import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorBoundary } from "../components/ErrorBoundary.tsx";

function Boom(): never {
  throw new Error("Sensitive internal stack detail");
}

describe("ErrorBoundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders children cleanly when no error occurs", () => {
    render(
      <ErrorBoundary>
        <div>Healthy match view</div>
      </ErrorBoundary>,
    );
    expect(screen.getByText("Healthy match view")).toBeInTheDocument();
  });

  it("catches render errors and displays safe recovery UI without leaking error details", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reload page/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /All matches/i })).toHaveAttribute("href", "/");
    expect(screen.queryByText(/Sensitive internal stack detail/i)).not.toBeInTheDocument();
  });
});
