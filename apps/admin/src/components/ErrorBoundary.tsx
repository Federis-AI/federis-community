import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
  fallbackTitle?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    message: ""
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "An unexpected rendering error occurred."
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[admin][ErrorBoundary]", error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div role="alert" style={{ padding: "2rem", fontFamily: "system-ui, sans-serif" }}>
          <h2>{this.props.fallbackTitle ?? "Something went wrong"}</h2>
          <p>{this.state.message}</p>
          <button type="button" onClick={() => this.setState({ hasError: false, message: "" })}>
            Try again
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
