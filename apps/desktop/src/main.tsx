import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { ErrorAlert } from './components/ErrorAlert';
import { MirrorWindow } from './components/MirrorWindow';

const isMirrorPopup =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('window') === 'mirror';

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('USBMode UI render error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 p-6">
          <div className="w-full">
            <ErrorAlert
              rawError={this.state.error.message || 'The interface hit an unexpected error.'}
            />
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Reload USBMode
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      {isMirrorPopup ? <MirrorWindow /> : <App />}
    </ErrorBoundary>
  </StrictMode>
);
