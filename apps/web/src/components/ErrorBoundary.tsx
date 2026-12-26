import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = { hasError: false };

  public static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  public override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep error details out of rendered DOM; recovery action reloads cleanly.
  }

  private handleReload = () => {
    window.location.reload();
  };

  public override render() {
    if (this.state.hasError) {
      return (
        <main className="mx-auto flex min-h-[60vh] max-w-lg items-center justify-center px-4 py-12">
          <div role="alert" className="kb-card w-full space-y-4 border-danger/35 p-6 text-center">
            <AlertTriangle className="mx-auto h-8 w-8 text-danger" aria-hidden="true" />
            <div>
              <h1 className="font-display text-lg font-semibold text-text-primary">
                Something went wrong
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-text-secondary">
                A display error interrupted this view. Reload to reconnect to the live match centre.
              </p>
            </div>
            <div className="flex justify-center gap-2">
              <button
                type="button"
                onClick={this.handleReload}
                className="kb-btn kb-btn-primary min-h-[40px] px-4 text-xs"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Reload page
              </button>
              <a href="/" className="kb-btn kb-btn-secondary min-h-[40px] px-4 text-xs">
                All matches
              </a>
            </div>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
