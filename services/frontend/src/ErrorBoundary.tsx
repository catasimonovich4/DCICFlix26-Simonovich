import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';

interface BoundaryProps {
  /** Changes on every navigation; a new value clears the error. */
  resetKey: string;
  children: ReactNode;
}

interface BoundaryState {
  error: Error | null;
  failedAt: string | null;
}

/** Catches render errors anywhere below it so a bug never leaves a blank page. */
class Boundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, failedAt: null };

  static getDerivedStateFromError(error: Error): Partial<BoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    if (state.error && state.failedAt === null) return { failedAt: props.resetKey };
    if (state.error && state.failedAt !== props.resetKey) return { error: null, failedAt: null };
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Render error caught by ErrorBoundary', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="page" role="alert">
        <h1>Algo salió mal</h1>
        <p className="hint">No pudimos mostrar esta página. Podés volver al inicio y seguir navegando.</p>
        <p className="error-page__actions">
          <Link to="/" className="button">
            Volver al inicio
          </Link>
        </p>
      </main>
    );
  }
}

export function AppErrorBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  return <Boundary resetKey={`${location.pathname}${location.search}`}>{children}</Boundary>;
}
